package app.floatphone.shell

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Float 身旁陪伴一体化无障碍服务：
 *  - 实时感知当前前台 App 包名、中文名与连续停留时长
 *  - 节流抽取当前屏幕文字（尊重“走神中”和“隐私 App 名单”）
 *  - Android 11+ 无感静默截图（压缩为 JPEG Base64）
 *  - 检测应用约定锁定，触发拦截事件
 */
class FloatAccessibilityService : AccessibilityService() {

    data class FloatingAppInfo(
        val packageName: String,
        val label: String,
        val sinceMs: Long,
        val isPrivacy: Boolean,
        val layer: Int,
    )

    companion object {
        @Volatile var instance: FloatAccessibilityService? = null
        @Volatile var currentPackage: String = ""
        @Volatile var currentAppLabel: String = ""
        @Volatile var currentPackageSince: Long = 0L
        @Volatile var screenText: String = ""
        @Volatile var floatingApps: List<FloatingAppInfo> = emptyList()
        @Volatile var floatingScreenText: String = ""

        /** 最近一次应用切换监听器（供 KeepAliveService 原生计时/锁定使用） */
        @Volatile var onPackageChangedListener: ((pkg: String, label: String) -> Unit)? = null
        /** 约定锁定拦截回调 */
        @Volatile var onAppGateTriggeredListener: ((pkg: String, label: String, reason: String, unlockAt: Long) -> Unit)? = null

        fun isReady(): Boolean = instance != null

        /** 息屏/锁屏时人不算在使用任何 App：清掉旧的前台应用与屏幕文字，避免把上一个 App 当成现状 */
        fun clearPresenceForScreenInactive() {
            val hadPackage = currentPackage.isNotEmpty() || floatingApps.isNotEmpty()
            currentPackage = ""
            currentAppLabel = ""
            currentPackageSince = 0L
            screenText = ""
            floatingApps = emptyList()
            floatingScreenText = ""
            if (hadPackage) {
                // 通知外部（约定锁定遮挡等）当前已没有前台应用
                onPackageChangedListener?.invoke("", "")
            }
        }
    }

    /** 屏幕亮着且未锁屏才算"在用手机" */
    private fun isScreenUsable(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm?.isInteractive == false) return false
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        return km?.isKeyguardLocked != true
    }

    private val screenshotExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val workerThread = HandlerThread("float-a11y-worker").apply { start() }
    private val workerHandler = Handler(workerThread.looper)
    @Volatile private var lastTextUpdateAt = 0L
    @Volatile private var pendingTextUpdate = false
    @Volatile private var pendingSyncPackage = false

    private val labelCache = ConcurrentHashMap<String, String>()
    private val floatingSinceMap = ConcurrentHashMap<String, Long>()

    private data class WindowEntry(
        val pkg: String,
        val label: String,
        val layer: Int,
        val isActive: Boolean,
        val isFloating: Boolean,
        val isPrivacy: Boolean,
        val root: AccessibilityNodeInfo,
    )

    private data class VisibleExternalWindows(
        val primary: WindowEntry?,
        val floating: List<WindowEntry>,
    ) {
        fun recycleAll() {
            @Suppress("DEPRECATION")
            primary?.root?.recycle()
            for (f in floating) {
                @Suppress("DEPRECATION")
                f.root.recycle()
            }
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onDestroy() {
        clearState()
        workerThread.quitSafely()
        screenshotExecutor.shutdown()
        super.onDestroy()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        clearState()
        return super.onUnbind(intent)
    }

    override fun onInterrupt() {
        // 系统中断无障碍
    }

    private fun clearState() {
        instance = null
        currentPackage = ""
        currentAppLabel = ""
        currentPackageSince = 0L
        screenText = ""
        floatingApps = emptyList()
        floatingScreenText = ""
        floatingSinceMap.clear()
        mainHandler.removeCallbacksAndMessages(null)
        workerHandler.removeCallbacksAndMessages(null)
        pendingTextUpdate = false
        pendingSyncPackage = false
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val eventType = event.eventType

        // Float 在前台且上方没有任何悬浮小屏时，先于 isScreenUsable() IPC 直接短路，省掉每次滑动的 Binder 开销
        if (eventType == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED &&
            MainActivity.isActivityForeground &&
            floatingApps.isEmpty()
        ) {
            return
        }

        // 息屏/锁屏期间不接受"当前应用"更新：锁屏界面、通知栏事件不能当成用户正在用的 App
        if (!isScreenUsable()) return
        val pkg = event.packageName?.toString()?.trim().orEmpty()

        // 绝不让 Float 自身悬浮窗覆盖 currentPackage
        if (pkg.isNotEmpty() && pkg != packageName && shouldTrackPackage(pkg)) {
            if (!MainActivity.isActivityForeground && pkg != currentPackage) {
                currentPackage = pkg
                currentAppLabel = resolveAppLabel(pkg)
                currentPackageSince = System.currentTimeMillis()
                screenText = ""
                onPackageChangedListener?.invoke(pkg, currentAppLabel)
            }
            checkAppGate(pkg)
        }
        if (eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED ||
            eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
        ) {
            scheduleSyncActivePackage()
        }
        scheduleScreenTextRefresh()
    }

    fun syncActivePackageAsync() {
        scheduleSyncActivePackage()
    }

    private fun scheduleSyncActivePackage() {
        if (pendingSyncPackage) return
        pendingSyncPackage = true
        workerHandler.postDelayed({
            pendingSyncPackage = false
            syncActivePackageNow()
        }, 100L)
    }

    /** 过滤系统输入法、系统弹窗、权限框等短暂包名，避免频繁抖动重置计时 */
    private fun shouldTrackPackage(pkg: String): Boolean {
        val lower = pkg.lowercase()
        if (lower == "android" || lower == "com.android.systemui" || lower == "com.android.intentresolver") return false
        if (lower.contains("inputmethod") || lower.contains("keyboard") || lower.contains("sogou") || lower.contains("baidu.input")) {
            return false
        }
        if (lower.contains("permissioncontroller") ||
            lower.contains("permissionmanager") ||
            lower.contains("securitycenter") ||
            lower.contains("lbe.security") ||
            lower.contains("safecenter") ||
            lower.contains("systemmanager") ||
            lower.contains("packageinstaller") ||
            lower.contains("freeform")
        ) {
            return false
        }
        return true
    }

    private fun getScreenArea(): Long {
        val wm = getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return 0L
        return runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bounds = wm.currentWindowMetrics.bounds
                bounds.width().toLong().coerceAtLeast(0L) * bounds.height().toLong().coerceAtLeast(0L)
            } else {
                val dm = DisplayMetrics()
                @Suppress("DEPRECATION")
                wm.defaultDisplay.getRealMetrics(dm)
                dm.widthPixels.toLong().coerceAtLeast(0L) * dm.heightPixels.toLong().coerceAtLeast(0L)
            }
        }.getOrDefault(0L)
    }

    /**
     * 收集当前屏幕上全部可见的外部应用窗口（严格跳过 Float 自身窗口，绝不读取 Float 自身文字）。
     * 当 Float 在前台时，只把层级高于 Float 窗口（或画中画）的外部窗口识别为悬浮小屏，避免误抓背景旧应用。
     */
    private fun inspectVisibleExternalWindows(): VisibleExternalWindows {
        val winList = runCatching { windows }.getOrNull().orEmpty()
        val screenArea = getScreenArea()
        val floatFg = MainActivity.isActivityForeground
        var floatTopLayer = Int.MIN_VALUE

        // 每个窗口只调用一次 w.root（Binder IPC），避免以前遍历两遍重复拿 root
        data class RawWinRoot(val win: AccessibilityWindowInfo, val pkg: String, val root: AccessibilityNodeInfo)
        val rawRoots = ArrayList<RawWinRoot>(winList.size)
        for (w in winList) {
            if (w.type != AccessibilityWindowInfo.TYPE_APPLICATION) continue
            val r = runCatching { w.root }.getOrNull() ?: continue
            val pkg = r.packageName?.toString()?.trim().orEmpty()
            if (pkg == packageName) {
                if (w.layer > floatTopLayer) floatTopLayer = w.layer
                @Suppress("DEPRECATION")
                r.recycle()
                continue
            }
            if (pkg.isEmpty() || !shouldTrackPackage(pkg)) {
                @Suppress("DEPRECATION")
                r.recycle()
                continue
            }
            rawRoots.add(RawWinRoot(w, pkg, r))
        }

        val candidates = mutableListOf<WindowEntry>()
        val seenLayerPkg = mutableSetOf<String>()
        val rect = Rect()

        for (item in rawRoots) {
            val w = item.win
            val r = item.root
            val pkg = item.pkg
            val isPiP = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && runCatching { w.isInPictureInPictureMode }.getOrDefault(false)
            w.getBoundsInScreen(rect)
            val winArea = rect.width().toLong().coerceAtLeast(0L) * rect.height().toLong().coerceAtLeast(0L)
            if (winArea <= 0L) {
                @Suppress("DEPRECATION")
                r.recycle()
                continue
            }
            if (floatFg && floatTopLayer != Int.MIN_VALUE && w.layer <= floatTopLayer && !isPiP) {
                // Float 在前台时，位于 Float 下方的是背景历史窗口，不算当前可见悬浮小屏
                @Suppress("DEPRECATION")
                r.recycle()
                continue
            }
            val areaRatio = if (screenArea > 0L) winArea.toDouble() / screenArea.toDouble() else 1.0
            val isFloating = floatFg || isPiP || (screenArea > 0L && areaRatio < 0.85)
            val dedupKey = "$pkg@${w.layer}"
            if (!seenLayerPkg.add(dedupKey)) {
                @Suppress("DEPRECATION")
                r.recycle()
                continue
            }
            candidates.add(
                WindowEntry(
                    pkg = pkg,
                    label = resolveAppLabel(pkg),
                    layer = w.layer,
                    isActive = w.isActive,
                    isFloating = isFloating,
                    isPrivacy = FloatCompanionStore.isPrivacyPackage(this, pkg),
                    root = r,
                )
            )
        }

        if (candidates.isEmpty() && !floatFg) {
            val active = runCatching { rootInActiveWindow }.getOrNull()
            if (active != null) {
                val activePkg = active.packageName?.toString()?.trim().orEmpty()
                if (activePkg.isNotEmpty() && activePkg != packageName && shouldTrackPackage(activePkg)) {
                    return VisibleExternalWindows(
                        primary = WindowEntry(
                            pkg = activePkg,
                            label = resolveAppLabel(activePkg),
                            layer = 0,
                            isActive = true,
                            isFloating = false,
                            isPrivacy = FloatCompanionStore.isPrivacyPackage(this, activePkg),
                            root = active,
                        ),
                        floating = emptyList(),
                    )
                }
                @Suppress("DEPRECATION")
                active.recycle()
            }
            return VisibleExternalWindows(primary = null, floating = emptyList())
        }

        if (floatFg) {
            // Float 在前台时没有外部主窗口，所有位于 Float 之上的外部窗口均视为悬浮小屏
            candidates.sortByDescending { it.layer }
            return VisibleExternalWindows(primary = null, floating = candidates)
        }

        val fullCandidates = candidates.filter { !it.isFloating }
        val primary = fullCandidates.maxWithOrNull(
            compareBy<WindowEntry>({ if (it.isActive) 1 else 0 }, { it.layer }),
        )
        val floating = candidates
            .filter { it !== primary }
            .sortedByDescending { it.layer }
        return VisibleExternalWindows(primary = primary, floating = floating)
    }

    private fun updateFloatingAppsSnapshot(floatingWindows: List<WindowEntry>, now: Long): List<FloatingAppInfo> {
        val currentPkgs = mutableSetOf<String>()
        val result = mutableListOf<FloatingAppInfo>()
        for (fw in floatingWindows) {
            if (!currentPkgs.add(fw.pkg)) continue
            val since = floatingSinceMap.getOrPut(fw.pkg) { now }
            result.add(
                FloatingAppInfo(
                    packageName = fw.pkg,
                    label = fw.label,
                    sinceMs = since,
                    isPrivacy = fw.isPrivacy,
                    layer = fw.layer,
                )
            )
        }
        val stale = floatingSinceMap.keys.filter { it !in currentPkgs }
        for (s in stale) floatingSinceMap.remove(s)
        floatingApps = result
        return result
    }

    /** 检查所有可见外部应用窗口（含悬浮小屏）中是否仍有处于约定锁定中的应用 */
    fun hasAnyVisibleLockedApp(): Boolean {
        if (!isScreenUsable()) return false
        val curPkg = currentPackage
        if (!MainActivity.isActivityForeground && curPkg.isNotBlank() && curPkg != packageName) {
            if (FloatCompanionStore.getActiveLockFor(this, curPkg) != null) return true
        }
        for (fa in floatingApps) {
            if (FloatCompanionStore.getActiveLockFor(this, fa.packageName) != null) return true
        }
        return false
    }

    /** 供原生心跳主动校准当前前台外部应用与悬浮小屏（兜底漏掉的无障碍切窗事件） */
    fun syncActivePackageNow() {
        if (!isScreenUsable()) {
            clearPresenceForScreenInactive()
            return
        }
        val now = System.currentTimeMillis()
        runCatching {
            val snap = inspectVisibleExternalWindows()
            try {
                updateFloatingAppsSnapshot(snap.floating, now)
                if (!MainActivity.isActivityForeground) {
                    val primaryPkg = snap.primary?.pkg.orEmpty()
                    if (primaryPkg.isNotEmpty() && primaryPkg != currentPackage) {
                        currentPackage = primaryPkg
                        currentAppLabel = snap.primary?.label ?: resolveAppLabel(primaryPkg)
                        currentPackageSince = now
                        screenText = ""
                        onPackageChangedListener?.invoke(primaryPkg, currentAppLabel)
                    }
                    if (primaryPkg.isNotEmpty()) checkAppGate(primaryPkg)
                } else if (snap.floating.isEmpty()) {
                    screenText = ""
                    floatingScreenText = ""
                }
                for (fw in snap.floating) {
                    checkAppGate(fw.pkg)
                }
            } finally {
                snap.recycleAll()
            }
        }
    }

    private fun resolveAppLabel(pkg: String): String {
        labelCache[pkg]?.let { return it }
        val label = runCatching {
            val appInfo = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(appInfo).toString()
        }.getOrElse { pkg }
        labelCache[pkg] = label
        return label
    }

    private fun checkAppGate(pkg: String) {
        if (pkg == packageName || FloatCompanionStore.isProtectedPackage(this, pkg)) return
        val lock = FloatCompanionStore.getActiveLockFor(this, pkg) ?: return
        val reason = lock.optString("reason", "约定休息时间到啦，先陪我歇一会儿吧")
        val unlockAt = lock.optLong("unlockAt", 0L)
        if (KeepAliveService.instance == null) {
            KeepAliveService.start(this)
            mainHandler.postDelayed({
                onAppGateTriggeredListener?.invoke(pkg, resolveAppLabel(pkg), reason, unlockAt)
            }, 250L)
        } else {
            onAppGateTriggeredListener?.invoke(pkg, resolveAppLabel(pkg), reason, unlockAt)
        }
    }

    private fun scheduleScreenTextRefresh() {
        if (FloatCompanionStore.isPausedReading(this)) {
            screenText = ""
            floatingScreenText = ""
            return
        }
        if (MainActivity.isActivityForeground && floatingApps.isEmpty()) {
            return
        }
        val now = System.currentTimeMillis()
        val delay = (450L - (now - lastTextUpdateAt)).coerceAtLeast(0L)
        if (!pendingTextUpdate) {
            pendingTextUpdate = true
            workerHandler.postDelayed({
                pendingTextUpdate = false
                refreshScreenTextNow()
            }, delay)
        }
    }

    fun refreshScreenTextNow() {
        val now = System.currentTimeMillis()
        lastTextUpdateAt = now
        if (!isScreenUsable()) {
            clearPresenceForScreenInactive()
            return
        }
        if (FloatCompanionStore.isPausedReading(this)) {
            screenText = ""
            floatingScreenText = ""
            return
        }
        runCatching {
            val snap = inspectVisibleExternalWindows()
            try {
                updateFloatingAppsSnapshot(snap.floating, now)
                val floatFg = MainActivity.isActivityForeground

                // 先采集非隐私的悬浮小屏窗口文字（绝不会包含 Float 自身窗口）
                val floatParts = mutableListOf<String>()
                val floatQuota = if (!floatFg && snap.primary != null && !snap.primary.isPrivacy) 1200 else 2000
                var remainingFloat = floatQuota
                for (fw in snap.floating) {
                    if (fw.isPrivacy || remainingFloat <= 60) continue
                    val sb = StringBuilder()
                    collectNodeText(fw.root, sb, 0, 0, remainingFloat)
                    val txt = sb.toString().trim()
                    if (txt.isNotEmpty()) {
                        val segment = "[悬浮小屏·${fw.label}] $txt"
                        floatParts.add(segment)
                        remainingFloat -= segment.length
                    }
                }
                val fText = floatParts.joinToString("\n").let {
                    if (it.length > floatQuota) it.substring(0, floatQuota) else it
                }
                floatingScreenText = fText

                if (floatFg) {
                    // Float 在前台：只保留上方外部悬浮小屏的文字，绝不读 Float 自身文字
                    screenText = fText
                    return
                }

                val primary = snap.primary
                if (primary != null && primary.pkg != currentPackage) {
                    currentPackage = primary.pkg
                    currentAppLabel = primary.label
                    currentPackageSince = now
                    onPackageChangedListener?.invoke(primary.pkg, primary.label)
                }

                if (primary == null || primary.isPrivacy) {
                    screenText = fText
                    return
                }

                val mainQuota = if (fText.isNotEmpty()) (2000 - fText.length).coerceAtLeast(400) else 2000
                val mainSb = StringBuilder()
                collectNodeText(primary.root, mainSb, 0, 0, mainQuota)
                val mainTxt = mainSb.toString().trim()

                screenText = when {
                    fText.isEmpty() -> mainTxt
                    mainTxt.isEmpty() -> fText
                    else -> {
                        val merged = "$fText\n[主屏·${primary.label}] $mainTxt"
                        if (merged.length > 2000) merged.substring(0, 2000) else merged
                    }
                }
            } finally {
                snap.recycleAll()
            }
        }
    }

    private fun collectNodeText(
        node: AccessibilityNodeInfo?,
        sb: StringBuilder,
        depth: Int,
        count: Int,
        maxChars: Int = 2000,
    ): Int {
        if (node == null || depth > 24 || count > 140 || sb.length >= maxChars) return count
        // 跳过不可见子节点（防止微信/小红书等页面切换后把隐藏在底下的旧列表文字读进来）
        if (depth > 0 && !node.isVisibleToUser) return count
        var curCount = count
        val txt = node.text?.toString()?.trim().orEmpty()
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        val value = if (txt.isNotEmpty()) txt else desc
        if (value.length > 1) {
            if (sb.isNotEmpty()) sb.append(" | ")
            sb.append(if (value.length > 160) value.substring(0, 160) else value)
            curCount++
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                curCount = collectNodeText(child, sb, depth + 1, curCount, maxChars)
            } finally {
                @Suppress("DEPRECATION")
                runCatching { child.recycle() }
            }
            if (curCount > 140 || sb.length >= maxChars) break
        }
        return curCount
    }

    /** Android 11+ 无感静默截图，自动缩放到合理尺寸并转为 JPEG Base64 (Data URL) */
    fun takeScreenshotBase64(onResult: (ok: Boolean, dataOrErr: String) -> Unit) {
        if (FloatCompanionStore.isPausedReading(this)) {
            onResult(false, "privacy_paused_reading")
            return
        }
        if (FloatCompanionStore.isPrivacyPackage(this, currentPackage)) {
            onResult(false, "privacy_app_blocked")
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            onResult(false, "android_version_below_11")
            return
        }
        runCatching {
            takeScreenshot(Display.DEFAULT_DISPLAY, screenshotExecutor, object : TakeScreenshotCallback {
                override fun onSuccess(result: ScreenshotResult) {
                    runCatching {
                        val hwBitmap = Bitmap.wrapHardwareBuffer(result.hardwareBuffer, result.colorSpace)
                        result.hardwareBuffer.close()
                        if (hwBitmap == null) {
                            onResult(false, "empty_bitmap")
                            return
                        }
                        val soft = hwBitmap.copy(Bitmap.Config.ARGB_8888, false)
                        hwBitmap.recycle()

                        // 缩放至最大边 768px（512 与 1080 折中，约 346x768）+ JPEG 78 质量，兼顾文字辨识度与 Token 消耗
                        val maxSide = 768
                        val w = soft.width
                        val h = soft.height
                        val scaled = if (w > maxSide || h > maxSide) {
                            val ratio = minOf(maxSide.toFloat() / w, maxSide.toFloat() / h)
                            val nw = (w * ratio).toInt().coerceAtLeast(1)
                            val nh = (h * ratio).toInt().coerceAtLeast(1)
                            Bitmap.createScaledBitmap(soft, nw, nh, true).also {
                                if (it !== soft) soft.recycle()
                            }
                        } else {
                            soft
                        }

                        val baos = ByteArrayOutputStream()
                        scaled.compress(Bitmap.CompressFormat.JPEG, 78, baos)
                        scaled.recycle()
                        val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                        onResult(true, "data:image/jpeg;base64,$b64")
                    }.onFailure { e ->
                        onResult(false, e.message ?: "encode_error")
                    }
                }

                override fun onFailure(errorCode: Int) {
                    onResult(false, "take_screenshot_failed_$errorCode")
                }
            })
        }.onFailure { e ->
            onResult(false, e.message ?: "screenshot_exception")
        }
    }

    fun goHome(): Boolean = performGlobalAction(GLOBAL_ACTION_HOME)
    fun goBack(): Boolean = performGlobalAction(GLOBAL_ACTION_BACK)
}
