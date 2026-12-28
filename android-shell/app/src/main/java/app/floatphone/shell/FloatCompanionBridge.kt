package app.floatphone.shell

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

/**
 * 暴露给 Float 网页层的 JS 桥：`window.FloatCompanion`
 * 负责连接前端「身旁」GUI / 提示词注入 与 原生无障碍/系统能力。
 */
class FloatCompanionBridge(
    private val context: Context,
    private val webView: WebView,
) {
    private var cachedAppsJson: String? = null
    private val inspectExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())

    fun destroy() {
        runCatching { inspectExecutor.shutdown() }
    }

    @JavascriptInterface
    fun isAccessibilityEnabled(): Boolean = FloatAccessibilityService.isReady()

    @JavascriptInterface
    fun openAccessibilitySettings() {
        runCatching {
            val i = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(i)
        }
    }

    @JavascriptInterface
    fun canDrawOverlays(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(context)

    @JavascriptInterface
    fun openOverlaySettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            runCatching {
                val i = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:${context.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(i)
            }
        }
    }

    @JavascriptInterface
    fun isIgnoringBatteryOptimizations(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    @JavascriptInterface
    fun requestIgnoreBatteryOptimization() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            runCatching {
                val i = Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:${context.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(i)
            }
        }
    }

    @JavascriptInterface
    fun canScheduleExactAlarms(): Boolean = NativeWakeAlarmScheduler.canScheduleExactAlarms(context)

    @JavascriptInterface
    fun openExactAlarmSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val opened = runCatching {
                val i = Intent(
                    Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                    Uri.parse("package:${context.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(i)
            }.isSuccess
            if (opened) return
        }
        runCatching {
            val fallback = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(fallback)
        }
    }

    @JavascriptInterface
    fun isNoAudioKeepAlive(): Boolean = FloatCompanionStore.isNoAudioKeepAlive(context)

    @JavascriptInterface
    fun setNoAudioKeepAlive(enabled: Boolean) {
        FloatCompanionStore.setNoAudioKeepAlive(context, enabled)
        KeepAliveService.instance?.applyKeepAliveMode()
        PushService.applyKeepAliveMode()
        NativeWakeAlarmScheduler.scheduleNext(context)
    }

    @JavascriptInterface
    fun hasUsageStatsPermission(): Boolean = PhoneStatsAlarmHelper.hasUsageStatsPermission(context)

    @JavascriptInterface
    fun openUsageAccessSettings() {
        PhoneStatsAlarmHelper.openUsageAccessSettings(context)
    }

    @JavascriptInterface
    fun getTodayAppUsageJson(): String = PhoneStatsAlarmHelper.getTodayAppUsageJson(context)

    @JavascriptInterface
    fun hasStepPermission(): Boolean = PhoneStatsAlarmHelper.hasStepPermission(context)

    @JavascriptInterface
    fun requestStepPermission() {
        (context as? MainActivity)?.requestStepCounterPermission()
    }

    @JavascriptInterface
    fun getTodayStepsJson(): String = PhoneStatsAlarmHelper.getTodayStepsJson(context)

    @JavascriptInterface
    fun setPhoneAlarmJson(hour: Int, minutes: Int, label: String, daysJson: String): String =
        PhoneStatsAlarmHelper.setPhoneAlarmJson(context, hour, minutes, label, daysJson)

    @JavascriptInterface
    fun getPhoneStateJson(): String = getPhoneStateJson(true)

    /** 获取当前真实手机综合状态 JSON（默认按需抓取屏幕文字，传 refreshText=false 时仅读轻量缓存） */
    @JavascriptInterface
    fun getPhoneStateJson(refreshText: Boolean): String {
        val pausedReading = FloatCompanionStore.isPausedReading(context)
        val inQuiet = FloatCompanionStore.isInQuietPeriod(context)
        val svc = FloatAccessibilityService.instance
        if (refreshText && svc != null && !pausedReading) {
            svc.refreshScreenTextNow()
        }

        val pkg = FloatAccessibilityService.currentPackage
        val appName = FloatAccessibilityService.currentAppLabel
        val since = FloatAccessibilityService.currentPackageSince
        val staySeconds = if (since > 0) ((System.currentTimeMillis() - since) / 1000L).coerceAtLeast(0L) else 0L
        val isPrivacyApp = FloatCompanionStore.isPrivacyPackage(context, pkg)

        val batteryIntent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val batteryPct = if (level >= 0 && scale > 0) (level * 100 / scale) else -1
        val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val isInteractive = pm?.isInteractive ?: true
        val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val keyguardLocked = km?.isKeyguardLocked == true
        // 息屏或锁屏都算"没在用手机"
        val screenIdle = !isInteractive || keyguardLocked

        // 人就在 Float 里时，无障碍看到的仍是切出去前的那个 App。这里统一改口，
        // 否则角色会一直以为对方还在刷小说，进而误判对方没睡、反复强行切回与追加主动消息。
        val floatForeground = MainActivity.isActivityForeground
        val nowMs = System.currentTimeMillis()
        val floatingList = if (screenIdle) emptyList() else FloatAccessibilityService.floatingApps
        val floatingArr = JSONArray()
        for (fa in floatingList) {
            floatingArr.put(
                JSONObject().apply {
                    put("packageName", fa.packageName)
                    put("name", fa.label)
                    put("staySeconds", ((nowMs - fa.sinceMs) / 1000L).coerceAtLeast(0L))
                    put("isPrivacyApp", fa.isPrivacy)
                },
            )
        }
        val effectiveAppName = when {
            floatForeground -> "Float（正在和你聊天）"
            screenIdle -> "（已息屏）"
            else -> appName
        }
        val effectiveStaySeconds = if (floatForeground || screenIdle) 0L else staySeconds
        val effectivePrivacy = if (floatForeground || screenIdle) false else isPrivacyApp
        val screenOffSeconds = if (screenIdle) FloatCompanionStore.getScreenOffSeconds(context) else 0L

        val screenText = when {
            screenIdle -> ""
            pausedReading -> ""
            floatForeground -> FloatAccessibilityService.floatingScreenText
            isPrivacyApp -> FloatAccessibilityService.floatingScreenText
            else -> FloatAccessibilityService.screenText
        }
        val bypassSummary = FloatCompanionStore.getBypassSummary(context)
        val activeBypassArr = JSONArray()
        for (b in bypassSummary.activeLocks) {
            activeBypassArr.put(
                JSONObject().apply {
                    put("packageName", b.packageName)
                    put("name", b.label)
                    put("sessionCount", b.sessionCount)
                    put("unlockAt", b.unlockAt)
                },
            )
        }
        val usageGranted = PhoneStatsAlarmHelper.hasUsageStatsPermission(context)
        val stepGranted = PhoneStatsAlarmHelper.hasStepPermission(context)
        val todaySteps = if (stepGranted) FloatCompanionStore.getTodayRecordedSteps(context) else 0
        val todayStepsDelta = if (stepGranted) FloatCompanionStore.peekStepDelta(context, todaySteps) else 0

        return JSONObject().apply {
            put("accessibilityReady", svc != null)
            put("pausedReading", pausedReading)
            put("manualClassMute", FloatCompanionStore.isManualClassMute(context))
            put("inQuietPeriod", inQuiet)
            put("currentPackage", pkg)
            put("currentAppName", effectiveAppName)
            put("staySeconds", effectiveStaySeconds)
            put("isPrivacyApp", effectivePrivacy)
            put("hasFloatingApp", floatingList.isNotEmpty())
            put("floatingApps", floatingArr)
            put("bypassTodayTotal", bypassSummary.todayTotal)
            put("activeLockBypasses", activeBypassArr)
            put("screenText", screenText)
            put("battery", batteryPct)
            put("charging", isCharging)
            put("screenOn", isInteractive)
            put("screenIdle", screenIdle)
            put("screenOffSeconds", screenOffSeconds)
            put("floatForeground", floatForeground)
            put("keepAliveRunning", KeepAliveService.instance != null)
            put("mediaSessionActive", KeepAliveService.isMediaSessionActive)
            put("noAudioKeepAlive", FloatCompanionStore.isNoAudioKeepAlive(context))
            put("exactAlarmGranted", NativeWakeAlarmScheduler.canScheduleExactAlarms(context))
            put("usageStatsGranted", usageGranted)
            put("stepPermissionGranted", stepGranted)
            put("todaySteps", todaySteps)
            put("todayStepsDelta", todayStepsDelta)
        }.toString()
    }

    /** 扫描本机桌面可启动的真实 App（带中文名、包名，可选是否含图标），结果缓存加速 */
    @JavascriptInterface
    fun getInstalledAppsJson(includeIcons: Boolean = true): String {
        if (includeIcons && cachedAppsJson != null) return cachedAppsJson!!
        val pm = context.packageManager
        val mainIntent = Intent(Intent.ACTION_MAIN, null).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
        }
        val resolveInfos = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(mainIntent, PackageManager.ResolveInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(mainIntent, 0)
            }
        }.getOrElse { emptyList() }

        val seen = HashSet<String>()
        val arr = JSONArray()
        for (ri in resolveInfos) {
            val pkg = ri.activityInfo?.packageName ?: continue
            if (pkg == context.packageName || !seen.add(pkg)) continue
            val label = ri.loadLabel(pm)?.toString()?.trim().orEmpty().ifEmpty { pkg }
            val obj = JSONObject().apply {
                put("name", label)
                put("packageName", pkg)
                if (includeIcons) {
                    val icon = runCatching { drawableToBase64(ri.loadIcon(pm)) }.getOrNull()
                    if (icon != null) put("icon", icon)
                }
            }
            arr.put(obj)
        }
        val json = arr.toString()
        if (includeIcons) cachedAppsJson = json
        return json
    }

    /** 异步截屏偷看（截屏前瞬时隐身桌宠悬浮窗，拍完立即恢复），回调 window.__onFloatScreenshot */
    @JavascriptInterface
    fun takeScreenshotAsync(callbackId: String) {
        val svc = FloatAccessibilityService.instance
        if (svc == null) {
            dispatchJsCallback(callbackId, false, "accessibility_not_enabled")
            return
        }
        KeepAliveService.instance?.setOverlayTemporarilyHidden(true)
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            svc.takeScreenshotBase64 { ok, dataOrErr ->
                KeepAliveService.instance?.setOverlayTemporarilyHidden(false)
                dispatchJsCallback(callbackId, ok, dataOrErr)
            }
        }, 70L)
    }

    private fun dispatchJsCallback(callbackId: String, ok: Boolean, payload: String) {
        val safeId = JSONObject.quote(callbackId)
        val safePayload = JSONObject.quote(payload)
        webView.post {
            webView.evaluateJavascript(
                "window.__onFloatScreenshot && window.__onFloatScreenshot($safeId, $ok, $safePayload);",
                null,
            )
        }
    }

    @JavascriptInterface
    fun setPausedReading(paused: Boolean) {
        FloatCompanionStore.setPausedReading(context, paused)
    }

    @JavascriptInterface
    fun setManualClassMute(muted: Boolean) {
        FloatCompanionStore.setManualClassMute(context, muted)
    }

    @JavascriptInterface
    fun saveCompanionRulesJson(json: String) {
        FloatCompanionStore.saveRulesJson(context, json)
    }

    @JavascriptInterface
    fun getCompanionRulesJson(): String = FloatCompanionStore.getRulesJson(context)

    @JavascriptInterface
    fun savePetConfigJson(json: String) {
        FloatCompanionStore.savePetConfigJson(context, json)
        KeepAliveService.instance?.refreshPetConfig()
    }

    @JavascriptInterface
    fun getPetConfigJson(): String = FloatCompanionStore.getPetConfigJson(context)

    @JavascriptInterface
    fun showPetBubble(text: String) {
        KeepAliveService.instance?.showPetBubble(text)
    }

    @JavascriptInterface
    fun sendPetReply(text: String) {
        KeepAliveService.instance?.receivePetChatReply(text)
    }

    @JavascriptInterface
    fun sendPetReplyBubblesJson(json: String) {
        KeepAliveService.instance?.receivePetChatReplyBubbles(json)
    }

    @JavascriptInterface
    fun syncPetHistoryJson(json: String) {
        KeepAliveService.instance?.syncPetHistoryJson(json)
    }

    @JavascriptInterface
    fun triggerCompanionCall(charName: String, reason: String) {
        KeepAliveService.instance?.triggerCompanionCallOrDowngrade(charName, reason)
    }

    @JavascriptInterface
    fun lockAppByName(appNameOrPkg: String, minutes: Int, reason: String): Boolean {
        val pkg = resolvePackageFromNameOrPkg(appNameOrPkg) ?: return false
        return FloatCompanionStore.lockApp(context, pkg, minutes, reason)
    }

    /** 跨应用主动窥屏：按中文名查找并打开目标 App -> 等待渲染读屏 + 可选截屏 -> 自动切回 Float */
    @JavascriptInterface
    fun peekAppAsync(callbackId: String, appNameOrPkg: String, captureImage: Boolean) {
        val svc = FloatAccessibilityService.instance
        if (svc == null) {
            dispatchInspectAppResult(callbackId, false, "accessibility_not_enabled", appNameOrPkg, "", "")
            return
        }
        if (FloatCompanionStore.isPausedReading(context)) {
            dispatchInspectAppResult(callbackId, false, "privacy_paused_reading", appNameOrPkg, "", "")
            return
        }
        val pkg = resolvePackageFromNameOrPkg(appNameOrPkg)
        if (pkg == null) {
            dispatchInspectAppResult(callbackId, false, "app_not_found:$appNameOrPkg", appNameOrPkg, "", "")
            return
        }
        if (FloatCompanionStore.isPrivacyPackage(context, pkg)) {
            dispatchInspectAppResult(callbackId, false, "privacy_app_blocked", appNameOrPkg, "", "")
            return
        }
        val launch = context.packageManager.getLaunchIntentForPackage(pkg)
        if (launch == null) {
            dispatchInspectAppResult(callbackId, false, "cannot_launch:$pkg", appNameOrPkg, "", "")
            return
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        inspectExecutor.execute {
            mainHandler.post { runCatching { context.startActivity(launch) } }

            val startWait = System.currentTimeMillis()
            while (System.currentTimeMillis() - startWait < 3000L) {
                if (FloatAccessibilityService.currentPackage == pkg) break
                runCatching { Thread.sleep(150L) }
            }
            runCatching { Thread.sleep(1800L) }

            svc.refreshScreenTextNow()
            val capturedText = FloatAccessibilityService.screenText
            val appLabel = FloatAccessibilityService.currentAppLabel.ifBlank { appNameOrPkg }

            if (captureImage && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val latch = java.util.concurrent.CountDownLatch(1)
                var shotData = ""
                KeepAliveService.instance?.setOverlayTemporarilyHidden(true)
                mainHandler.postDelayed({
                    svc.takeScreenshotBase64 { ok, dataOrErr ->
                        KeepAliveService.instance?.setOverlayTemporarilyHidden(false)
                        if (ok) shotData = dataOrErr
                        latch.countDown()
                    }
                }, 70L)
                runCatching { latch.await(6, java.util.concurrent.TimeUnit.SECONDS) }
                mainHandler.post { bringAppToFront("float") }
                runCatching { Thread.sleep(500L) }
                dispatchInspectAppResult(callbackId, true, "", appLabel, capturedText, shotData)
            } else {
                mainHandler.post { bringAppToFront("float") }
                runCatching { Thread.sleep(500L) }
                dispatchInspectAppResult(callbackId, true, "", appLabel, capturedText, "")
            }
        }
    }

    @JavascriptInterface
    fun saveNativeTimedWakesJson(json: String) {
        FloatCompanionStore.saveNativeTimedWakesJson(context, json)
        // 排队内容变了，立即重排系统闹钟
        NativeWakeAlarmScheduler.scheduleNext(context)
    }

    @JavascriptInterface
    fun saveNativeBgBundleJson(json: String) {
        FloatCompanionStore.saveNativeBgBundleJson(context, json)
        NativeWakeAlarmScheduler.scheduleNext(context)
    }

    @JavascriptInterface
    fun saveLlmConfigJson(json: String) {
        FloatCompanionStore.saveLlmConfigJson(context, json)
    }

    @JavascriptInterface
    fun hasPendingDeliveredWakes(): Boolean =
        FloatCompanionStore.hasPendingDeliveredWakes(context)

    @JavascriptInterface
    fun isNativeBgGenerating(): Boolean =
        KeepAliveService.hasActiveBgTask() || FloatCompanionStore.isProactiveInFlight(context)

    @JavascriptInterface
    fun tryClaimProactiveSlot(sessionId: String, source: String, cooldownMs: Long): Boolean =
        FloatCompanionStore.tryClaimProactiveSlot(context, sessionId, source, cooldownMs)

    @JavascriptInterface
    fun releaseProactiveSlot(sessionId: String, source: String, succeeded: Boolean) {
        FloatCompanionStore.releaseProactiveSlot(context, sessionId, source, succeeded)
    }

    @JavascriptInterface
    fun getLastSharedProactiveAt(sessionId: String): Long =
        FloatCompanionStore.getLastSharedProactiveAt(context, sessionId)

    @JavascriptInterface
    fun isNativeKeepAliveActive(): Boolean =
        KeepAliveService.instance != null

    @JavascriptInterface
    fun isNativeBackgroundActive(): Boolean =
        KeepAliveService.isBackgroundTakingOver()

    @JavascriptInterface
    fun commitReportedSteps(steps: Int) {
        FloatCompanionStore.commitReportedSteps(context, steps)
    }

    @JavascriptInterface
    fun peekDeliveredWakesJson(): String =
        FloatCompanionStore.peekDeliveredWakesJson(context)

    @JavascriptInterface
    fun ackDeliveredWakesJson(keysJson: String) {
        FloatCompanionStore.ackDeliveredWakesJson(context, keysJson)
    }

    @JavascriptInterface
    fun consumeDeliveredWakesJson(): String =
        FloatCompanionStore.consumeDeliveredWakesJson(context)

    @JavascriptInterface
    fun clearPendingNativeTurnsBefore(cutoffMs: Long) {
        FloatCompanionStore.clearPendingNativeTurnsBefore(context, cutoffMs)
    }

    @JavascriptInterface
    fun recordMainChatTurn(sessionId: String, role: String, text: String, ts: Long) {
        FloatCompanionStore.recordMainChatTurn(context, sessionId, role, text, ts)
    }

    @JavascriptInterface
    fun clearMainChatTailTurnsBefore(cutoffMs: Long) {
        FloatCompanionStore.clearMainChatTailTurnsBefore(context, cutoffMs)
    }

    @JavascriptInterface
    fun showBackgroundChatNotification(title: String, body: String) {
        if (title.isBlank() || body.isBlank()) return
        if (FloatCompanionStore.isInQuietPeriod(context)) return
        KeepAliveService.instance?.showWakeNotification(title, body)
    }

    /** 本机/局域网地址的原生 HTTP 通道（WebView 会拦 https→http://127.0.0.1） */
    @JavascriptInterface
    fun startLlmHttp(
        requestId: String,
        method: String,
        url: String,
        headersJson: String,
        body: String,
        stream: Boolean,
    ): Boolean = NativeLlmHttpBridge.start(requestId, method, url, headersJson, body, stream)

    @JavascriptInterface
    fun abortLlmHttp(requestId: String) {
        NativeLlmHttpBridge.abort(requestId)
    }

    @JavascriptInterface
    fun drainLlmHttpEventsJson(requestId: String): String =
        NativeLlmHttpBridge.drainEventsJson(requestId)

    private fun dispatchInspectAppResult(
        callbackId: String,
        ok: Boolean,
        error: String,
        appName: String,
        screenText: String,
        imageDataUrl: String,
    ) {
        val json = JSONObject().apply {
            put("ok", ok)
            put("error", error)
            put("appName", appName)
            put("screenText", screenText)
            put("imageDataUrl", imageDataUrl)
        }.toString()
        val safeId = JSONObject.quote(callbackId)
        val safeJson = JSONObject.quote(json)
        webView.post {
            webView.evaluateJavascript(
                "window.__onFloatInspectAppResult && window.__onFloatInspectAppResult($safeId, $safeJson);",
                null,
            )
        }
    }

    @JavascriptInterface
    fun unlockApp(packageName: String) {
        FloatCompanionStore.unlockApp(context, packageName)
    }

    @JavascriptInterface
    fun unlockAppByName(appNameOrPkg: String): Boolean {
        val (ok, _) = FloatCompanionStore.unlockAppByName(context, appNameOrPkg)
        return ok
    }

    @JavascriptInterface
    fun getAppLocksJson(): String = FloatCompanionStore.getAppLocks(context).toString()

    /** 轻敲切回 Float 或打开指定目标 App */
    @JavascriptInterface
    fun bringAppToFront(appNameOrPkg: String): Boolean {
        if (appNameOrPkg.isBlank() || appNameOrPkg == "float" || appNameOrPkg == context.packageName) {
            return runCatching {
                val i = Intent(context, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                }
                context.startActivity(i)
                true
            }.getOrDefault(false)
        }
        val pkg = resolvePackageFromNameOrPkg(appNameOrPkg) ?: return false
        val launch = context.packageManager.getLaunchIntentForPackage(pkg) ?: return false
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return runCatching { context.startActivity(launch); true }.getOrDefault(false)
    }

    private fun resolvePackageFromNameOrPkg(query: String): String? {
        val q = query.trim()
        if (q.isEmpty()) return null
        if (q.contains(".") && !q.contains(" ")) return q
        val apps = JSONArray(getInstalledAppsJson(false))
        for (i in 0 until apps.length()) {
            val obj = apps.optJSONObject(i) ?: continue
            if (obj.optString("name").equals(q, ignoreCase = true)) {
                return obj.optString("packageName")
            }
        }
        for (i in 0 until apps.length()) {
            val obj = apps.optJSONObject(i) ?: continue
            if (obj.optString("name").contains(q, ignoreCase = true)) {
                return obj.optString("packageName")
            }
        }
        return null
    }

    private fun drawableToBase64(drawable: Drawable): String? {
        val bmp = if (drawable is BitmapDrawable && drawable.bitmap != null) {
            drawable.bitmap
        } else {
            val w = drawable.intrinsicWidth.coerceIn(1, 96)
            val h = drawable.intrinsicHeight.coerceIn(1, 96)
            Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also {
                val canvas = Canvas(it)
                drawable.setBounds(0, 0, canvas.width, canvas.height)
                drawable.draw(canvas)
            }
        }
        val scaled = Bitmap.createScaledBitmap(bmp, 64, 64, true)
        val out = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.PNG, 85, out)
        if (scaled !== bmp) scaled.recycle()
        return "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }
}
