package app.floatphone.shell

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

/**
 * Float 身旁陪伴一体化无障碍服务：
 *  - 实时感知当前前台 App 包名、中文名与连续停留时长
 *  - 节流抽取当前屏幕文字（尊重“走神中”和“隐私 App 名单”）
 *  - Android 11+ 无感静默截图（压缩为 JPEG Base64）
 *  - 检测应用约定锁定，触发拦截事件
 */
class FloatAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile var instance: FloatAccessibilityService? = null
        @Volatile var currentPackage: String = ""
        @Volatile var currentAppLabel: String = ""
        @Volatile var currentPackageSince: Long = 0L
        @Volatile var screenText: String = ""

        /** 最近一次应用切换监听器（供 KeepAliveService 原生计时/锁定使用） */
        @Volatile var onPackageChangedListener: ((pkg: String, label: String) -> Unit)? = null
        /** 约定锁定拦截回调 */
        @Volatile var onAppGateTriggeredListener: ((pkg: String, label: String, reason: String, unlockAt: Long) -> Unit)? = null

        fun isReady(): Boolean = instance != null

        /** 息屏/锁屏时人不算在使用任何 App：清掉旧的前台应用与屏幕文字，避免把上一个 App 当成现状 */
        fun clearPresenceForScreenInactive() {
            val hadPackage = currentPackage.isNotEmpty()
            currentPackage = ""
            currentAppLabel = ""
            currentPackageSince = 0L
            screenText = ""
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
    private var lastTextUpdateAt = 0L
    private var pendingTextUpdate = false

    private val labelCache = mutableMapOf<String, String>()

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onDestroy() {
        clearState()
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
        mainHandler.removeCallbacksAndMessages(null)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        // 息屏/锁屏期间不接受"当前应用"更新：锁屏界面、通知栏事件不能当成用户正在用的 App
        if (!isScreenUsable()) return
        val pkg = event.packageName?.toString()?.trim().orEmpty()

        // 绝不让 Float 自身悬浮窗覆盖 currentPackage
        if (pkg.isNotEmpty() && pkg != packageName && shouldTrackPackage(pkg)) {
            if (pkg != currentPackage) {
                currentPackage = pkg
                currentAppLabel = resolveAppLabel(pkg)
                currentPackageSince = System.currentTimeMillis()
                screenText = ""
                onPackageChangedListener?.invoke(pkg, currentAppLabel)
            }
            checkAppGate(pkg)
            scheduleScreenTextRefresh()
        }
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

    /** 查找当前最顶层且处于活动状态的外部应用窗口根节点 */
    private fun findTopExternalWindowRoot(): AccessibilityNodeInfo? {
        val active = rootInActiveWindow
        if (active != null) {
            val activePkg = active.packageName?.toString().orEmpty()
            if (activePkg.isNotEmpty() && activePkg != packageName && shouldTrackPackage(activePkg)) {
                return active
            }
            @Suppress("DEPRECATION")
            active.recycle()
        }

        val winList = runCatching { windows }.getOrNull() ?: return null
        var bestWinRoot: AccessibilityNodeInfo? = null
        var bestScore = Int.MIN_VALUE
        for (w in winList) {
            if (w.type != AccessibilityWindowInfo.TYPE_APPLICATION) continue
            val r = w.root ?: continue
            val pkg = r.packageName?.toString().orEmpty()
            if (pkg.isEmpty() || pkg == packageName || !shouldTrackPackage(pkg)) {
                @Suppress("DEPRECATION")
                r.recycle()
                continue
            }
            val score = (if (w.isActive) 10000 else 0) +
                (if (pkg == currentPackage) 1000 else 0) +
                w.layer
            if (score > bestScore) {
                bestScore = score
                @Suppress("DEPRECATION")
                bestWinRoot?.recycle()
                bestWinRoot = r
            } else {
                @Suppress("DEPRECATION")
                r.recycle()
            }
        }
        return bestWinRoot
    }

    /** 供原生心跳主动校准当前前台外部应用（兜底漏掉的无障碍切窗事件） */
    fun syncActivePackageNow() {
        // Float 自己在前台时没有"外部窗口"可校准，而且上一个 App 的旧屏幕文字必须立刻清掉，
        // 否则会把小说页面的残留内容当成"此刻正在看的内容"继续喂给角色。
        if (!isScreenUsable()) {
            clearPresenceForScreenInactive()
            return
        }
        if (MainActivity.isActivityForeground) {
            screenText = ""
            return
        }
        runCatching {
            val root = findTopExternalWindowRoot() ?: return
            val pkg = root.packageName?.toString()?.trim().orEmpty()
            @Suppress("DEPRECATION")
            root.recycle()
            if (pkg.isNotEmpty() && pkg != packageName && shouldTrackPackage(pkg) && pkg != currentPackage) {
                currentPackage = pkg
                currentAppLabel = resolveAppLabel(pkg)
                currentPackageSince = System.currentTimeMillis()
                screenText = ""
                onPackageChangedListener?.invoke(pkg, currentAppLabel)
                checkAppGate(pkg)
                scheduleScreenTextRefresh()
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
        if (FloatCompanionStore.isPausedReading(this) || FloatCompanionStore.isPrivacyPackage(this, currentPackage)) {
            screenText = ""
            return
        }
        val now = System.currentTimeMillis()
        if (now - lastTextUpdateAt >= 450L) {
            refreshScreenTextNow()
        } else if (!pendingTextUpdate) {
            pendingTextUpdate = true
            mainHandler.postDelayed({
                pendingTextUpdate = false
                refreshScreenTextNow()
            }, 450L)
        }
    }

    fun refreshScreenTextNow() {
        lastTextUpdateAt = System.currentTimeMillis()
        // 人在 Float 里时不能再去抓屏：抓到的只会是上一个 App 的旧窗口，等于把小说内容当现状。
        if (MainActivity.isActivityForeground || !isScreenUsable()) {
            screenText = ""
            return
        }
        if (FloatCompanionStore.isPausedReading(this) || FloatCompanionStore.isPrivacyPackage(this, currentPackage)) {
            screenText = ""
            return
        }
        runCatching {
            // 只选取唯一一个真正处于前台的外部活动窗口，绝不把多个窗口混在一起
            val targetRoot = findTopExternalWindowRoot() ?: return
            val sb = StringBuilder()
            collectNodeText(targetRoot, sb, 0, 0)
            @Suppress("DEPRECATION")
            targetRoot.recycle()
            screenText = if (sb.length > 2000) sb.substring(0, 2000) else sb.toString()
        }
    }

    private fun collectNodeText(node: AccessibilityNodeInfo?, sb: StringBuilder, depth: Int, count: Int): Int {
        if (node == null || depth > 24 || count > 140 || sb.length >= 2000) return count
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
            curCount = collectNodeText(node.getChild(i), sb, depth + 1, curCount)
            if (curCount > 140 || sb.length >= 2000) break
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
