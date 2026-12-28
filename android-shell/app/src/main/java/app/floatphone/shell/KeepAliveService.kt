package app.floatphone.shell

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioAttributes
import android.media.MediaMetadata
import android.media.MediaPlayer
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Float 原生保活 & 桌宠 & 身旁后台陪伴核心服务：
 *  - 标准 MediaSession + MediaStyle 媒体通知 + 微弱静音循环（系统控制中心正式识别为播放状态，高保活且不抢占用户音乐）
 *  - 托管 FloatPetOverlay（退出前台自动亮出 Char 桌宠、冒泡、悬浮迷你直聊）
 *  - 原生心跳与计步器（不依赖被冻结的 WebView 定时器，实时统计沉溺 App 停留时长与今日步数）
 */
class KeepAliveService : Service() {

    companion object {
        private const val CH = "float_keepalive"
        private const val NOTIF_ID = 81
        @Volatile var instance: KeepAliveService? = null
        @Volatile var isMediaSessionActive: Boolean = false

        /**
         * 正在执行的桌宠原生直聊数量。直聊期间必须让 Web 端认为“原生仍在生成”，
         * 否则 pollSchedules 会在回复还没落账时抢先合流并重编 nativeBgBundle，
         * 导致下一轮桌宠对话读到缺少上一轮 Char 回复的旧包。
         */
        private val activePetChatCount = java.util.concurrent.atomic.AtomicInteger(0)

        fun start(c: Context) {
            val i = Intent(c, KeepAliveService::class.java)
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i) else c.startService(i)
        }

        fun stop(c: Context) {
            NativeWakeAlarmScheduler.cancel(c)
            c.stopService(Intent(c, KeepAliveService::class.java))
        }

        private val wakeLockLock = Any()
        private var wakeLock: PowerManager.WakeLock? = null
        private val activeAlertTaskCount = java.util.concurrent.atomic.AtomicInteger(0)

        /** 闹钟到点/短时交接用：只唤醒 CPU 45 秒，够拉起服务并进入请求流程 */
        fun acquireWakeHandoff(c: Context, timeoutMs: Long = 45_000L) {
            acquireWakeLockInternal(c, timeoutMs)
        }

        /** 后台任务执行期间用：覆盖一次 LLM 请求的最长耗时（700 秒超时 + 余量） */
        fun acquireTaskWakeLock(c: Context, timeoutMs: Long = 720_000L) {
            acquireWakeLockInternal(c, timeoutMs)
        }

        private fun acquireWakeLockInternal(c: Context, timeoutMs: Long) {
            synchronized(wakeLockLock) {
                val pm = c.applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
                val wl = wakeLock ?: pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "floatphone:NativeBgWake",
                ).apply {
                    setReferenceCounted(false)
                    wakeLock = this
                }
                runCatching { wl.acquire(timeoutMs) }
            }
        }

        fun releaseWakeLockIfIdle() {
            synchronized(wakeLockLock) {
                if (
                    activePetChatCount.get() > 0 ||
                    activeAlertTaskCount.get() > 0 ||
                    instance?.firingTimedWakeIds?.isNotEmpty() == true
                ) return
                runCatching {
                    if (wakeLock?.isHeld == true) wakeLock?.release()
                }
                wakeLock = null
            }
        }

        fun hasActiveBgTask(): Boolean =
            activePetChatCount.get() > 0 ||
                activeAlertTaskCount.get() > 0 ||
                instance?.firingTimedWakeIds?.isNotEmpty() == true

        fun isTaskFiring(id: String): Boolean =
            instance?.firingTimedWakeIds?.contains(id) == true

        fun isBackgroundTakingOver(): Boolean =
            instance?.let { !it.isAppForeground } == true
    }

    private var player: MediaPlayer? = null
    private var mediaSession: MediaSession? = null
    private var petOverlay: FloatPetOverlay? = null
    private val heartbeatHandler = Handler(Looper.getMainLooper())
    private val lastIndulgenceNotifyAt = mutableMapOf<String, Long>()
    private val indulgenceAccumMs = mutableMapOf<String, Long>()
    private val indulgenceLastSeenAt = mutableMapOf<String, Long>()
    private var lastHeartbeatAt = 0L
    private var lastCloudLeasePulseAt = 0L
    private var stepSensorRegistered = false
    private val stepSensorListener = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent?) {
            val raw = event?.values?.firstOrNull()?.toInt() ?: return
            FloatCompanionStore.recordStepCounterSensorValue(this@KeepAliveService, raw)
        }
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
    }
    private val firingTimedWakeIds = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private val completedBgTaskIds = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private val networkExecutor = Executors.newSingleThreadExecutor()
    private val petChatExecutor = Executors.newSingleThreadExecutor()
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(700, TimeUnit.SECONDS)
        .readTimeout(700, TimeUnit.SECONDS)
        .callTimeout(700, TimeUnit.SECONDS)
        .build()
    private var isAppForeground = false
    /** 最近一次从网页端同步过来的桌宠历史基准（点开面板/切后台时用它重新合并增量） */
    @Volatile private var lastSyncedPetBaseJson: String = "[]"

    private val heartbeatTask = object : Runnable {
        override fun run() {
            runCatching { checkCompanionHeartbeat() }
            heartbeatHandler.postDelayed(this, 15_000L)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        // 用 Activity 的真实状态初始化：服务被网页拉起时可能正处前台，不能默认当成后台，
        // 否则会立刻停掉网页端轮询并要求切回前台
        isAppForeground = MainActivity.isActivityForeground
        createChannel()
        applyKeepAliveModeInternal()
        ensureStepSensorRegistered()

        petOverlay = FloatPetOverlay(
            context = this,
            onBeforeOpenChatPanel = { refreshPetHistoryFromNative() },
            onSendChatMessage = { userText, includeScreen ->
                handleNativePetChatSend(userText, includeScreen)
            },
            onEmergencyBypassGranted = { pkg, label, result ->
                handleEmergencyBypassGranted(pkg, label, result)
            },
        )
        petOverlay?.refreshConfig()
        petOverlay?.setAppForeground(isAppForeground)

        // 注册无障碍约定锁定监听
        FloatAccessibilityService.onAppGateTriggeredListener = { pkg, label, reason, unlockAt ->
            petOverlay?.showAppGateOverlay(pkg, label, reason, unlockAt)
        }
        FloatAccessibilityService.onPackageChangedListener = { pkg, _ ->
            // 绝不能因为弹出本应用的约定锁定遮罩（pkg == packageName）或主屏切到背景应用而把悬浮小屏的锁误关掉
            if (pkg != packageName) {
                val svc = FloatAccessibilityService.instance
                val stillHasLocked = svc?.hasAnyVisibleLockedApp()
                    ?: (FloatCompanionStore.getActiveLockFor(this, pkg) != null)
                if (!stillHasLocked) {
                    petOverlay?.hideAppGateOverlay()
                }
            }
        }

        heartbeatHandler.postDelayed(heartbeatTask, 15_000L)
        // 启动即按当前 bundle 排一次系统闹钟，保证息屏休眠时也能准点唤醒
        NativeWakeAlarmScheduler.scheduleNext(this)
    }

    private fun startForegroundForMode(noAudio: Boolean) {
        val text = if (noAudio) "Float 后台陪伴中（无音频省电）" else "Float 身旁陪伴中"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val fgsType = if (noAudio) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                } else {
                    0
                }
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            }
            if (fgsType != 0) {
                startForeground(NOTIF_ID, buildNotif(text), fgsType)
            } else {
                startForeground(NOTIF_ID, buildNotif(text))
            }
        } else {
            startForeground(NOTIF_ID, buildNotif(text))
        }
    }

    /** 切换音频保活 / 无音频闹钟省电模式 */
    fun applyKeepAliveMode() {
        heartbeatHandler.post { applyKeepAliveModeInternal() }
    }

    private fun applyKeepAliveModeInternal() {
        val noAudio = FloatCompanionStore.isNoAudioKeepAlive(this)
        if (noAudio) {
            stopSilenceAudioAndMediaSession()
            runCatching { startForegroundForMode(noAudio = true) }
            NativeWakeAlarmScheduler.scheduleNext(this)
            heartbeatHandler.postDelayed({ releaseWakeLockIfIdle() }, 600L)
        } else {
            initMediaSession()
            runCatching { startForegroundForMode(noAudio = false) }
            if (player == null) startSilenceLoop()
        }
    }

    private fun stopSilenceAudioAndMediaSession() {
        runCatching { player?.stop() }
        runCatching { player?.release() }
        player = null

        runCatching {
            mediaSession?.isActive = false
            mediaSession?.release()
        }
        mediaSession = null
        isMediaSessionActive = false
    }

    private fun finishBgTask(taskId: String) {
        firingTimedWakeIds.remove(taskId)
        // 任务结束：释放唤醒锁并按最新排队情况重排闹钟
        NativeWakeAlarmScheduler.scheduleNext(this)
        releaseWakeLockIfIdle()
    }

    fun ensureStepSensorRegistered() {
        if (stepSensorRegistered) return
        if (!PhoneStatsAlarmHelper.hasStepPermission(this)) return
        val sm = getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return
        val sensor = sm.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) ?: return
        stepSensorRegistered = runCatching {
            sm.registerListener(stepSensorListener, sensor, SensorManager.SENSOR_DELAY_NORMAL)
        }.getOrDefault(false)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == NativeWakeAlarmScheduler.ACTION_ALARM_WAKEUP) {
            onWakeAlarmFired()
        }
        return START_NOT_STICKY
    }

    /** 系统闹钟到点：唤醒 CPU、立刻跑一次心跳检查到期任务，并续排下一次闹钟 */
    fun onWakeAlarmFired() {
        acquireWakeHandoff(this)
        heartbeatHandler.post {
            runCatching { checkCompanionHeartbeat() }
            NativeWakeAlarmScheduler.scheduleNext(this)
            releaseWakeLockIfIdle()
        }
    }

    /** 用户从系统“最近任务”划掉 Float 后台时，干脆清理悬浮窗并停止保活服务，不留幽灵球 */
    override fun onTaskRemoved(rootIntent: Intent?) {
        NativeWakeAlarmScheduler.cancel(this)
        petOverlay?.hideAllPetUi()
        petOverlay?.hideAppGateOverlay()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        // 系统低内存回收服务时保留已排好的闹钟，以便到点仍能拉起发主动消息；
        // 主动关闭服务走 KeepAliveService.stop() / onTaskRemoved() 时才会 cancel。
        releaseWakeLockIfIdle()
        heartbeatHandler.removeCallbacksAndMessages(null)
        if (stepSensorRegistered) {
            runCatching {
                (getSystemService(Context.SENSOR_SERVICE) as? SensorManager)?.unregisterListener(stepSensorListener)
            }
            stepSensorRegistered = false
        }
        FloatAccessibilityService.onAppGateTriggeredListener = null
        FloatAccessibilityService.onPackageChangedListener = null
        petOverlay?.hideAllPetUi()
        petOverlay?.hideAppGateOverlay()
        petOverlay = null

        stopSilenceAudioAndMediaSession()
        runCatching { networkExecutor.shutdown() }
        runCatching { petChatExecutor.shutdown() }
        instance = null
        super.onDestroy()
    }

    fun setAppForeground(isForeground: Boolean) {
        isAppForeground = isForeground
        // 用户刚切出 Float 时先补一次增量：桌宠里要立刻带上主聊天最新几句
        if (!isForeground) {
            refreshPetHistoryFromNative()
        }
        petOverlay?.setAppForeground(isForeground)
    }

    fun refreshPetConfig() {
        petOverlay?.refreshConfig()
    }

    /** 旧 JS 接口兼容 */
    fun showBall() {
        petOverlay?.showPet()
    }

    fun hideBall() {
        petOverlay?.hideAllPetUi()
    }

    fun showPetBubble(text: String) {
        petOverlay?.showBubble(text)
    }

    fun setOverlayTemporarilyHidden(hidden: Boolean) {
        petOverlay?.setTemporarilyHidden(hidden)
    }

    fun receivePetChatReply(replyText: String) {
        petOverlay?.onChatReplyArrived(replyText)
    }

    fun receivePetChatReplyBubbles(bubblesJson: String) {
        petOverlay?.onChatReplyBubblesArrived(bubblesJson)
    }

    private data class NativeReplyPrefs(
        val thinkingTag: String? = null,
        val stripTexts: List<String> = emptyList(),
        val outputRegexRules: List<PetReplyParser.OutputRegexRule> = emptyList(),
    )

    private fun parseThinkingPrefsFromSpec(spec: JSONObject?): NativeReplyPrefs {
        if (spec == null) return NativeReplyPrefs()
        val tag = spec.optString("onlineThinkingTag", "").trim().takeIf { it.isNotEmpty() }
        val arr = spec.optJSONArray("stripTexts")
        val stripList = if (arr != null) {
            (0 until arr.length()).mapNotNull { arr.optString(it, "").takeIf { s -> s.isNotEmpty() } }
        } else {
            emptyList()
        }
        val regexRules = PetReplyParser.parseOutputRegexRules(spec.optJSONArray("outputRegexRules"))
        return NativeReplyPrefs(tag, stripList, regexRules)
    }

    private fun resolveSessionReplyPrefs(bundle: JSONObject?, sessionId: String? = null): NativeReplyPrefs {
        if (bundle == null) return NativeReplyPrefs()
        val candidates = listOfNotNull(
            bundle.optJSONObject("petDirectChat"),
            bundle.optJSONObject("petProactive"),
            bundle.optJSONObject("indulgenceSpec"),
        )
        val matched = if (!sessionId.isNullOrBlank()) {
            candidates.firstOrNull { it.optString("sessionId") == sessionId }
        } else {
            null
        }
        val chosen = matched ?: candidates.firstOrNull()
        return parseThinkingPrefsFromSpec(chosen?.optJSONObject("requestSpec"))
    }

    /** 用最近一次同步的基准重新合并原生增量，刷新桌宠历史（主线程调用，立即生效） */
    fun refreshPetHistoryFromNative() {
        syncPetHistoryJson(lastSyncedPetBaseJson)
    }

    fun syncPetHistoryJson(historyJson: String) {
        // 空串不覆盖已有基准，避免某次空同步把桌宠历史清空后无法恢复
        val safeBaseJson = historyJson.ifBlank { "[]" }
        lastSyncedPetBaseJson = safeBaseJson
        val baseArr = runCatching { JSONArray(safeBaseJson) }.getOrElse { JSONArray() }
        val bundle = FloatCompanionStore.getNativeBgBundle(this)
        val directOrPro = bundle.optJSONObject("petDirectChat") ?: bundle.optJSONObject("petProactive")
        val sessionId = directOrPro?.optString("sessionId") ?: ""
        val prefs = parseThinkingPrefsFromSpec(directOrPro?.optJSONObject("requestSpec"))
        val bundleBuiltAt = bundle.optLong("builtAt", 0L)
        // 合并「原生增量 + 主聊天在包构建之后的增量」，否则刚在主聊天说完的话桌宠看不到
        val pending = loadMergedPendingTurns(sessionId, bundleBuiltAt)
        if (pending.length() > 0) {
            val stickersMap = bundle.optJSONObject("petStickers")
            val pendingList = mutableListOf<JSONObject>()
            for (i in 0 until pending.length()) {
                val turn = pending.optJSONObject(i) ?: continue
                val isUser = turn.optString("role") == "user"
                val text = turn.optString("text")
                if (isUser) {
                    if (text.isNotBlank()) {
                        pendingList.add(JSONObject().apply {
                            put("isUser", true)
                            put("original", text.trim())
                            put("translated", "")
                            put("imageUrl", "")
                            put("emoji", "")
                        })
                    }
                } else {
                    val parsed = PetReplyParser.parseToBubbles(
                        text,
                        stickersMap,
                        isUser = false,
                        prefs.thinkingTag,
                        prefs.stripTexts,
                        prefs.outputRegexRules,
                    )
                    for (j in 0 until parsed.length()) {
                        parsed.optJSONObject(j)?.let { pendingList.add(it) }
                    }
                }
            }
            // 去重：若前端已通过 consumeDeliveredWakes 把这段增量写入主聊天并传了过来，
            // 跳过与 baseArr 尾部重合的条目，避免桌宠出现两遍 user/char 消息
            fun bubbleEquals(a: JSONObject, b: JSONObject): Boolean {
                return a.optBoolean("isUser", false) == b.optBoolean("isUser", false) &&
                    a.optString("original").trim() == b.optString("original").trim() &&
                    a.optString("translated").trim() == b.optString("translated").trim() &&
                    a.optString("imageUrl").trim() == b.optString("imageUrl").trim() &&
                    a.optString("emoji").trim() == b.optString("emoji").trim()
            }
            var overlap = 0
            val maxOverlap = minOf(baseArr.length(), pendingList.size)
            for (k in maxOverlap downTo 1) {
                var matched = true
                for (idx in 0 until k) {
                    val baseItem = baseArr.optJSONObject(baseArr.length() - k + idx)
                    if (baseItem == null || !bubbleEquals(baseItem, pendingList[idx])) {
                        matched = false
                        break
                    }
                }
                if (matched) {
                    overlap = k
                    break
                }
            }
            for (idx in overlap until pendingList.size) {
                baseArr.put(pendingList[idx])
            }
        }
        petOverlay?.replaceChatHistoryJson(baseArr.toString())
    }

    /** 触发全屏查岗来电提醒（若处于安静免打扰期则自动降级为桌宠轻声气泡） */
    fun triggerCompanionCallOrDowngrade(charName: String, reason: String) {
        if (FloatCompanionStore.isInQuietPeriod(this)) {
            petOverlay?.showBubble("（轻声模式）$reason")
            return
        }
        val intent = Intent(this, IncomingCallActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra("caller_name", charName)
            putExtra("caller_subtitle", reason)
        }
        runCatching { startActivity(intent) }.onFailure {
            petOverlay?.showBubble(reason)
        }
    }

    /**
     * 桌宠迷你框直聊：优先在安卓原生后台直接 OkHttp 请求 AI，
     * 彻底摆脱“切出 Float 后 WebView 被系统冻结导致回复卡死”的问题；
     * 若尚未同步过主聊天模板，则回退通知存活中的 WebView 兜底。
     */
    private fun handleNativePetChatSend(userText: String, includeScreen: Boolean) {
        val trimmed = userText.trim()
        if (trimmed.isEmpty()) return
        FloatCompanionStore.setLastNativeProactiveAt(this, System.currentTimeMillis())
        petOverlay?.setReplyingState(true)

        val bundle = FloatCompanionStore.getNativeBgBundle(this)
        val directCfg = bundle.optJSONObject("petDirectChat") ?: bundle.optJSONObject("petProactive")
        val spec = directCfg?.optJSONObject("requestSpec")
        val wv = MainActivity.webViewRef
        // 前台小手机网页端处于活跃状态时，优先交给完整网页端引擎处理（全量工具、插件、媒体库直接生效）
        if (spec == null || (isAppForeground && wv != null)) {
            if (wv == null) {
                petOverlay?.onChatReplyArrived("请先打开一次小手机并打开过任意角色对话，再使用桌宠后台直聊~")
                return
            }
            val safeText = JSONObject.quote(trimmed)
            wv.post {
                wv.evaluateJavascript(
                    "window.__onFloatPetChatSend && window.__onFloatPetChatSend($safeText, $includeScreen);",
                    null,
                )
            }
            return
        }

        val sessionId = directCfg.optString("sessionId")
        val characterId = directCfg.optString("characterId")
        val charName = directCfg.optString("charName").ifBlank { "Char" }
        val allowVision = directCfg.optBoolean("allowVision", true)
        val stickersMap = bundle.optJSONObject("petStickers")
        val userTs = System.currentTimeMillis()
        val userSeq = FloatCompanionStore.nextTurnSeq(this)
        val userSchedId = "pet_user:${userTs}_$userSeq"
        val idleRuleId = resolveIdleRuleIdForSession(bundle, sessionId)

        FloatCompanionStore.recordNativeUserChatAt(this, sessionId, userTs)
        cancelCloudIdleAndFollowUpForPetChatAsync(sessionId, idleRuleId)

        // 计入「桌宠直聊生成中」：本轮回复落账之前，Web 端不得抢跑合流/重编 nativeBgBundle
        activePetChatCount.incrementAndGet()
        petChatExecutor.execute {
            try {
                val imageDataUrl = if (includeScreen && allowVision) captureScreenForPetSync() else ""
                val screenshotPath = if (imageDataUrl.isNotBlank()) FloatCompanionStore.savePetScreenshotFile(this, imageDataUrl) else ""
                var petUserWakeDelivered = false
                // 本条 user 消息只在「本轮真正结束」时投递给 Web 端，并与 assistant 回复保持先后顺序；
                // 提前投递会被 Web 端在生成中途消费，拼出一个不含本轮回复的旧原生包。
                fun deliverPetUserWakeOnce() {
                    if (petUserWakeDelivered) return
                    petUserWakeDelivered = true
                    if (sessionId.isBlank()) return
                    FloatCompanionStore.appendDeliveredWake(
                        this@KeepAliveService,
                        userSchedId,
                        sessionId,
                        characterId,
                        trimmed,
                        kind = "pet_user",
                        screenshotPath = screenshotPath,
                    )
                }

                // 先抓切到后台后还没回端合流的增量对话历史（含桌宠与主聊天增量），再把本条 user 消息压入增量栈
                val priorPendingTurns = loadMergedPendingTurns(sessionId, bundle.optLong("builtAt", 0L))
                FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "user", trimmed, userTs, screenshotPath)

                val realHint = buildLivePhoneHint(commitStepBaseline = true)
                val url = spec.optString("url").trim()
                val providerKind = spec.optString("providerKind", "openai-compatible")
                val headersObj = spec.optJSONObject("headers")
                val rawBody = spec.optJSONObject("body")
                val bodyObj = rawBody?.let { runCatching { JSONObject(it.toString()) }.getOrNull() }
                if (url.isBlank() || bodyObj == null) {
                    val errTip = "API 请求模板尚未就绪，请先回小手机聊天室检查配置"
                    deliverPetUserWakeOnce()
                    if (sessionId.isNotBlank()) {
                        FloatCompanionStore.appendDeliveredWake(
                            this,
                            "pet_err:${System.currentTimeMillis()}_${FloatCompanionStore.nextTurnSeq(this)}",
                            sessionId,
                            characterId,
                            "",
                            kind = "pet_error",
                            errorText = errTip,
                        )
                    }
                    petOverlay?.onChatReplyArrived("$errTip~")
                    return@execute
                }

                val streamEnabled = spec.optBoolean("streamEnabled", false)
                val toolNameMap = spec.optJSONObject("toolNameMap")
                val prefs = parseThinkingPrefsFromSpec(spec)
                val insertIdx = spec.optInt("pendingTurnsInsertIndex", -1)
                val userTurnText = buildString {
                    if (imageDataUrl.isNotBlank()) {
                        append("[桌宠屏幕截图]\n")
                    }
                    append(trimmed)
                    if (realHint.isNotBlank()) {
                        append("\n\n").append(realHint)
                    }
                }
                spliceBodyAtIndex(bodyObj, providerKind, insertIdx) { target ->
                    appendPendingTurnsToBody(target, providerKind, priorPendingTurns, skipImages = imageDataUrl.isNotBlank(), prefs = prefs)
                    appendTurnToBody(target, providerKind, "user", userTurnText, imageDataUrl)
                }

                val (ok, replyOrErr) = executePetChatWithToolLoop(
                    baseUrl = url,
                    providerKind = providerKind,
                    headersObj = headersObj,
                    bodyObj = bodyObj,
                    streamEnabled = streamEnabled,
                    toolNameMap = toolNameMap,
                    sessionId = sessionId,
                    characterId = characterId,
                    charName = charName,
                    prefs = prefs,
                )
                if (ok && replyOrErr.isNotBlank()) {
                    val aiTs = System.currentTimeMillis()
                    val aiSeq = FloatCompanionStore.nextTurnSeq(this)
                    val aiSchedId = "pet_ai:${aiTs}_$aiSeq"
                    val cleanedTurn = PetReplyParser.cleanNativeTurnForPrompt(
                        replyOrErr,
                        prefs.thinkingTag,
                        prefs.stripTexts,
                        prefs.outputRegexRules,
                    )
                    if (cleanedTurn.isNotBlank()) {
                        FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "assistant", cleanedTurn, aiTs)
                    }
                    // user 与 assistant 一起投递，顺序即 createdAt 顺序，避免 user 先被单独消费
                    deliverPetUserWakeOnce()
                    if (sessionId.isNotBlank()) {
                        FloatCompanionStore.appendDeliveredWake(
                            this,
                            aiSchedId,
                            sessionId,
                            characterId,
                            replyOrErr,
                            kind = "pet_assistant",
                        )
                    }
                    FloatCompanionStore.setLastNativeProactiveAt(this, aiTs)

                    val bubbles = PetReplyParser.parseToBubbles(
                        replyOrErr,
                        stickersMap,
                        isUser = false,
                        prefs.thinkingTag,
                        prefs.stripTexts,
                        prefs.outputRegexRules,
                    )
                    if (bubbles.length() > 0) {
                        petOverlay?.onChatReplyBubblesArrived(bubbles.toString())
                    } else {
                        petOverlay?.onChatReplyArrived("（已收到，暂时没有话要回~）")
                    }

                    val activeWv = MainActivity.webViewRef
                    if (isAppForeground && activeWv != null) {
                        activeWv.post {
                            activeWv.evaluateJavascript("window.__onFloatResumeSync && window.__onFloatResumeSync();", null)
                        }
                    }
                } else {
                    val msg = if (replyOrErr.isNotBlank()) replyOrErr.take(100) else "empty_reply"
                    deliverPetUserWakeOnce()
                    if (sessionId.isNotBlank()) {
                        FloatCompanionStore.appendDeliveredWake(
                            this,
                            "pet_err:${System.currentTimeMillis()}_${FloatCompanionStore.nextTurnSeq(this)}",
                            sessionId,
                            characterId,
                            "",
                            kind = "pet_error",
                            errorText = msg,
                        )
                    }
                    petOverlay?.onChatReplyArrived("刚才网络或模型开小差了（$msg），再试一次吧~")
                    val activeWv = MainActivity.webViewRef
                    if (isAppForeground && activeWv != null) {
                        activeWv.post {
                            activeWv.evaluateJavascript("window.__onFloatResumeSync && window.__onFloatResumeSync();", null)
                        }
                    }
                }
            } finally {
                activePetChatCount.decrementAndGet()
            }
        }
    }

    private fun captureScreenForPetSync(): String {
        val a11y = FloatAccessibilityService.instance ?: return ""
        val latch = java.util.concurrent.CountDownLatch(1)
        var resultDataUrl = ""
        petOverlay?.setTemporarilyHidden(true)
        runCatching { Thread.sleep(120L) }
        a11y.takeScreenshotBase64 { ok, dataOrErr ->
            if (ok && dataOrErr.startsWith("data:image", ignoreCase = true)) {
                resultDataUrl = dataOrErr
            }
            latch.countDown()
        }
        runCatching { latch.await(4L, TimeUnit.SECONDS) }
        petOverlay?.setTemporarilyHidden(false)
        return resultDataUrl
    }

    /** 亮屏且未锁屏、允许看图且非走神/隐私应用时，为后台冷场/主动消息自动拍一张当前屏幕截图 */
    private fun captureScreenForProactiveIfAllowed(allowVision: Boolean): Pair<String, String> {
        if (!allowVision) return Pair("", "")
        if (FloatCompanionStore.isPausedReading(this)) return Pair("", "")
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm?.isInteractive != true) return Pair("", "")
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        if (km?.isKeyguardLocked == true) return Pair("", "")
        FloatAccessibilityService.instance?.syncActivePackageNow()
        val curPkg = FloatAccessibilityService.currentPackage
        if (curPkg == packageName || FloatCompanionStore.isPrivacyPackage(this, curPkg)) return Pair("", "")
        val dataUrl = captureScreenForPetSync()
        if (dataUrl.isBlank()) return Pair("", "")
        val path = FloatCompanionStore.savePetScreenshotFile(this, dataUrl)
        return Pair(dataUrl, path)
    }

    /** 原生心跳检查：校准当前应用、容错累计沉溺时长、执行全部到期主动联系任务 */
    private fun checkCompanionHeartbeat() {
        val now = System.currentTimeMillis()
        val rawDelta = if (lastHeartbeatAt > 0L) (now - lastHeartbeatAt).coerceIn(0L, 30_000L) else 15_000L
        lastHeartbeatAt = now

        // 屏幕可用 = 亮屏且未锁屏；息屏或锁屏都算"没在用手机"
        val screenUsable = !isScreenIdleNow()
        if (screenUsable) {
            // 亮屏解锁：结束息屏计时
            FloatCompanionStore.clearScreenOffSince(this)
            // 仅在 Float 不在前台（或已有悬浮小屏）时才主动校准前台应用，避免前台滑动 Float 时每 15 秒卡主线程做无障碍 IPC
            if (!isAppForeground || FloatAccessibilityService.floatingApps.isNotEmpty()) {
                FloatAccessibilityService.instance?.syncActivePackageAsync()
            }
        } else {
            // 息屏/锁屏：记下息屏起点，并清空沉溺累计与旧的应用/屏幕状态（息屏不算在刷任何 App）
            FloatCompanionStore.markScreenOff(this, now)
            indulgenceAccumMs.clear()
            indulgenceLastSeenAt.clear()
            lastIndulgenceNotifyAt.clear()
            FloatAccessibilityService.clearPresenceForScreenInactive()
        }
        val curPkg = FloatAccessibilityService.currentPackage
        val curLabel = FloatAccessibilityService.currentAppLabel.ifBlank { curPkg }
        val floatingAppsNow = if (screenUsable) FloatAccessibilityService.floatingApps else emptyList()

        // 收集所有当前可见的外部应用（主屏外部应用 + 悬浮小屏应用；Float 在前台时只检查上方悬浮小屏）
        val visibleExternalMap = LinkedHashMap<String, Pair<String, Long>>()
        if (!isAppForeground && screenUsable && curPkg.isNotBlank() && curPkg != packageName) {
            visibleExternalMap[curPkg] = curLabel to FloatAccessibilityService.currentPackageSince
        }
        if (screenUsable) {
            for (fa in floatingAppsNow) {
                if (fa.packageName.isNotBlank() && fa.packageName != packageName && !visibleExternalMap.containsKey(fa.packageName)) {
                    visibleExternalMap[fa.packageName] = fa.label.ifBlank { fa.packageName } to fa.sinceMs
                }
            }
        }

        // 检查所有可见外部应用（含悬浮小屏）的约定锁定
        if (screenUsable) {
            for ((pkg, pair) in visibleExternalMap) {
                FloatCompanionStore.getActiveLockFor(this, pkg)?.let { lock ->
                    petOverlay?.showAppGateOverlay(
                        pkg,
                        pair.first,
                        lock.optString("reason", "约定休息时间到啦，先陪我歇一会儿吧"),
                        lock.optLong("unlockAt", 0L),
                    )
                }
            }
        }

        if (isAppForeground) {
            // 回到 Float 前台后：如果没有外部悬浮小屏，清空沉溺累计；有悬浮小屏则继续只追踪浮窗应用
            if (visibleExternalMap.isEmpty()) {
                indulgenceAccumMs.clear()
                indulgenceLastSeenAt.clear()
                return
            }
            if (FloatCompanionStore.isPausedReading(this) || !screenUsable) return
            updateIndulgenceForVisibleApps(visibleExternalMap, now, rawDelta)
            return
        }

        // 1. 后台原生直发到期的全部主动消息任务（TimedWake / FollowUp / IdleReconnect / 日程提醒 / 桌宠主动搭话）
        checkAndFireNativeBgTasks(now)
        checkAndFireNativeTimedWakes()

        if (FloatCompanionStore.isPausedReading(this)) return
        // 息屏/锁屏期间不算在刷任何 App：不唤醒 WebView JS、不累计、不触发沉溺提醒（上面的主动消息仍照常）
        if (!screenUsable) return

        val wv = MainActivity.webViewRef
        wv?.post {
            wv.evaluateJavascript("window.__onFloatNativeTick && window.__onFloatNativeTick();", null)
        }

        updateIndulgenceForVisibleApps(visibleExternalMap, now, rawDelta)
    }

    private fun updateIndulgenceForVisibleApps(
        visibleExternalMap: Map<String, Pair<String, Long>>,
        now: Long,
        rawDelta: Long,
    ) {
        val rules = FloatCompanionStore.getRulesObject(this)
        val indulgenceApps = rules.optJSONArray("indulgenceApps") ?: return

        // 清理已消失超过 60 秒的沉溺 App 累计时长（短弹窗/广告/切屏 60 秒内不重置）
        val stalePkgs = indulgenceLastSeenAt.entries
            .filter { it.key !in visibleExternalMap.keys && now - it.value > 60_000L }
            .map { it.key }
        for (pkg in stalePkgs) {
            indulgenceAccumMs.remove(pkg)
            indulgenceLastSeenAt.remove(pkg)
        }

        if (visibleExternalMap.isEmpty()) return

        for (i in 0 until indulgenceApps.length()) {
            val item = indulgenceApps.optJSONObject(i) ?: continue
            val targetPkg = item.optString("packageName")
            val info = visibleExternalMap[targetPkg] ?: continue

            val prevAccum = indulgenceAccumMs[targetPkg]
            val accumMs = if (prevAccum == null) {
                val since = info.second
                if (since > 0L) (now - since).coerceIn(0L, 120_000L) else rawDelta
            } else {
                prevAccum + rawDelta
            }
            indulgenceAccumMs[targetPkg] = accumMs
            indulgenceLastSeenAt[targetPkg] = now

            val limitMin = item.optInt("limitMinutes", 20).coerceAtLeast(1)
            val forceReturn = item.optBoolean("forceReturn", false)
            val stayMinutes = accumMs / 60_000L
            if (stayMinutes >= limitMin) {
                val lastNotify = lastIndulgenceNotifyAt[targetPkg] ?: 0L
                val cooldownMs = rules.optInt("cooldownMinutes", 10).coerceAtLeast(1) * 60_000L
                if (now - lastNotify >= cooldownMs) {
                    lastIndulgenceNotifyAt[targetPkg] = now
                    triggerNativeIndulgenceTimeout(targetPkg, info.first, stayMinutes, forceReturn)
                }
            }
        }
    }

    private fun handleEmergencyBypassGranted(
        appPkg: String,
        appLabel: String,
        result: FloatCompanionStore.BypassGrantResult,
    ) {
        if (result.sessionCount <= 4) return
        if (!FloatCompanionStore.tryClaimBypassAlert(this, appPkg, result.lockId, 60_000L)) return
        triggerNativeEmergencyBypassAlert(appPkg, appLabel, result)
    }

    private fun triggerNativeEmergencyBypassAlert(
        appPkg: String,
        appLabel: String,
        result: FloatCompanionStore.BypassGrantResult,
    ) {
        if (isScreenIdleNow()) return
        val bundle = FloatCompanionStore.getNativeBgBundle(this)
        val specWrapper = bundle.optJSONObject("indulgenceSpec")
        val spec = specWrapper?.optJSONObject("requestSpec") ?: return
        val stickersMap = bundle.optJSONObject("petStickers")
        val sessionId = specWrapper.optString("sessionId")
        val characterId = specWrapper.optString("characterId")
        val charName = specWrapper.optString("charName").ifBlank { "Char" }
        val userName = specWrapper.optString("userName").ifBlank { "你" }

        activeAlertTaskCount.incrementAndGet()
        acquireTaskWakeLock(this)
        networkExecutor.execute {
            try {
            val priorPendingTurns = if (sessionId.isNotBlank()) {
                FloatCompanionStore.getPendingNativeTurns(this, sessionId)
            } else {
                JSONArray()
            }
            val extraHint = buildString {
                append("<emergency_bypass_alert>\n")
                append("${userName}刚才在「$appLabel」的本次锁定遮罩上手动点击了「应急放行 1 分钟」。")
                append("本次锁定已累计放行 ${result.sessionCount} 次（今日累计 ${result.todayTotal} 次）。\n")
                append("</emergency_bypass_alert>")
            }
            val (ok, replyOrErr) = executeProviderRequestSpec(
                spec = spec,
                extraUserHint = extraHint,
                imageDataUrl = "",
                sessionId = sessionId,
                characterId = characterId,
                charName = charName,
                prefetchedPendingTurns = priorPendingTurns,
            )
            if (!ok || replyOrErr.isBlank()) {
                android.util.Log.w("KeepAliveService", "emergency bypass alert failed for $appPkg: $replyOrErr")
                return@execute
            }
            val prefs = parseThinkingPrefsFromSpec(spec)
            if (sessionId.isNotBlank()) {
                val nowTs = System.currentTimeMillis()
                FloatCompanionStore.appendDeliveredWake(
                    this,
                    "bypass:$nowTs",
                    sessionId,
                    characterId,
                    replyOrErr,
                    kind = "indulgence",
                )
                val cleanedTurn = PetReplyParser.cleanNativeTurnForPrompt(
                    replyOrErr,
                    prefs.thinkingTag,
                    prefs.stripTexts,
                    prefs.outputRegexRules,
                )
                if (cleanedTurn.isNotBlank()) {
                    FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "assistant", cleanedTurn, nowTs)
                }
                FloatCompanionStore.setLastNativeProactiveAt(this, nowTs)
            }
            emitNativeReplyBubbles(
                replyOrErr,
                stickersMap,
                showNotification = true,
                charName = charName,
                extraThinkingTag = prefs.thinkingTag,
                stripTexts = prefs.stripTexts,
                outputRegexRules = prefs.outputRegexRules,
            )
            } finally {
                activeAlertTaskCount.decrementAndGet()
                releaseWakeLockIfIdle()
            }
        }
    }

    private fun emitNativeReplyBubbles(
        replyText: String,
        stickersMap: JSONObject?,
        showNotification: Boolean,
        charName: String,
        fallbackBubble: String = "",
        extraThinkingTag: String? = null,
        stripTexts: List<String>? = null,
        outputRegexRules: List<PetReplyParser.OutputRegexRule>? = null,
    ) {
        val bubbles = PetReplyParser.parseToBubbles(
            replyText,
            stickersMap,
            isUser = false,
            extraThinkingTag,
            stripTexts,
            outputRegexRules,
        )
        if (bubbles.length() > 0) {
            petOverlay?.onChatReplyBubblesArrived(bubbles.toString())
        } else if (fallbackBubble.isNotBlank()) {
            petOverlay?.showBubble(fallbackBubble)
        }
        val preview = PetReplyParser.cleanForNotificationPreview(
            replyText,
            120,
            extraThinkingTag,
            stripTexts,
            outputRegexRules,
        ).ifBlank { fallbackBubble }
        if (showNotification && preview.isNotBlank() && !FloatCompanionStore.isInQuietPeriod(this)) {
            showWakeNotification(charName, preview)
        }
    }

    private fun triggerNativeIndulgenceTimeout(
        appPkg: String,
        appLabel: String,
        stayMinutes: Long,
        forceReturn: Boolean,
    ) {
        // 息屏或锁屏时不触发沉溺提醒：此时人根本没在用手机
        if (isScreenIdleNow()) return
        val bundle = FloatCompanionStore.getNativeBgBundle(this)
        val specWrapper = bundle.optJSONObject("indulgenceSpec")
        val spec = specWrapper?.optJSONObject("requestSpec")
        val stickersMap = bundle.optJSONObject("petStickers")
        val rules = FloatCompanionStore.getRulesObject(this)
        val fallbackTip = if (forceReturn) {
            "已经在「$appLabel」停留了 $stayMinutes 分钟，敲门喊你回来休息啦~"
        } else {
            "你在「$appLabel」已经连续停留 $stayMinutes 分钟啦，要不要先歇一会儿？"
        }

        val bringTargetToFront: () -> Boolean = {
            val doLaunch: () -> Boolean = {
                val returnTarget = rules.optString("returnTargetPackage", "")
                if (returnTarget.isNotBlank() && returnTarget != packageName) {
                    val launch = packageManager.getLaunchIntentForPackage(returnTarget)
                    if (launch != null) {
                        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        runCatching { startActivity(launch) }.isSuccess
                    } else {
                        false
                    }
                } else {
                    runCatching {
                        startActivity(
                            Intent(this, MainActivity::class.java).addFlags(
                                Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                            )
                        )
                    }.isSuccess
                }
            }
            if (Looper.myLooper() == Looper.getMainLooper()) {
                doLaunch()
            } else {
                val latch = java.util.concurrent.CountDownLatch(1)
                val okHolder = java.util.concurrent.atomic.AtomicBoolean(false)
                heartbeatHandler.post {
                    okHolder.set(runCatching { doLaunch() }.getOrDefault(false))
                    latch.countDown()
                }
                runCatching { latch.await(1L, TimeUnit.SECONDS) }
                okHolder.get()
            }
        }

        if (spec != null) {
            val sessionId = specWrapper.optString("sessionId")
            val characterId = specWrapper.optString("characterId")
            val charName = specWrapper.optString("charName").ifBlank { "Char" }
            val userName = specWrapper.optString("userName").ifBlank { "你" }
            val allowVision = specWrapper.optBoolean("allowVision", false) ||
                runCatching { JSONObject(FloatCompanionStore.getPetConfigJson(this)).optBoolean("allowVision", false) }.getOrDefault(false)

            activeAlertTaskCount.incrementAndGet()
            acquireTaskWakeLock(this)
            networkExecutor.execute {
                try {
                // 先在切回前快照挂起的桌宠增量对话与屏幕画面，避免 bringTargetToFront 触发合流后把 pendingTurns 清空导致本次召回漏历史
                val priorPendingTurns = if (sessionId.isNotBlank()) {
                    FloatCompanionStore.getPendingNativeTurns(this, sessionId)
                } else {
                    JSONArray()
                }
                // 勾选强制敲门切回且允许看图时：先在切回前拍一张当前屏幕快照，再切回 Float 并发消息
                val imageDataUrl = if (forceReturn && allowVision &&
                    !FloatCompanionStore.isPausedReading(this) &&
                    !FloatCompanionStore.isPrivacyPackage(this, appPkg)
                ) {
                    captureScreenForPetSync()
                } else {
                    ""
                }
                val screenshotPath = if (imageDataUrl.isNotBlank()) {
                    FloatCompanionStore.savePetScreenshotFile(this, imageDataUrl)
                } else {
                    ""
                }
                val broughtBack = if (forceReturn) bringTargetToFront() else false

                val extraHint = buildString {
                    if (imageDataUrl.isNotBlank()) append("[桌宠屏幕截图]\n")
                    append("<indulgence_timeout>\n")
                    append("${userName}已经在「$appLabel」连续停留了 $stayMinutes 分钟")
                    if (forceReturn) {
                        append(if (broughtBack) "，你刚刚敲门把对方切回来了" else "，你刚刚尝试敲门提醒对方回来")
                    }
                    append("。请结合人设")
                    if (imageDataUrl.isNotBlank()) append("与刚才瞥到的屏幕截图")
                    append("温柔自然地提醒或关心一下（简短 1-2 句即可）。\n</indulgence_timeout>")
                }
                val (ok, replyOrErr) = executeProviderRequestSpec(
                    spec = spec,
                    extraUserHint = extraHint,
                    imageDataUrl = imageDataUrl,
                    sessionId = sessionId,
                    characterId = characterId,
                    charName = charName,
                    prefetchedPendingTurns = priorPendingTurns,
                )
                val finalText = if (ok && replyOrErr.isNotBlank()) replyOrErr else fallbackTip
                val prefs = parseThinkingPrefsFromSpec(spec)
                if (ok && replyOrErr.isNotBlank() && sessionId.isNotBlank()) {
                    val nowTs = System.currentTimeMillis()
                    FloatCompanionStore.appendDeliveredWake(
                        this,
                        "indulgence:$nowTs",
                        sessionId,
                        characterId,
                        replyOrErr,
                        kind = "indulgence",
                        screenshotPath = screenshotPath,
                    )
                    val cleanedTurn = PetReplyParser.cleanNativeTurnForPrompt(
                        replyOrErr,
                        prefs.thinkingTag,
                        prefs.stripTexts,
                        prefs.outputRegexRules,
                    )
                    if (cleanedTurn.isNotBlank()) {
                        FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "assistant", cleanedTurn, nowTs)
                    }
                    FloatCompanionStore.setLastNativeProactiveAt(this, nowTs)
                }
                emitNativeReplyBubbles(
                    finalText,
                    stickersMap,
                    showNotification = true,
                    charName = charName,
                    fallbackBubble = fallbackTip,
                    extraThinkingTag = prefs.thinkingTag,
                    stripTexts = prefs.stripTexts,
                    outputRegexRules = prefs.outputRegexRules,
                )
                if (forceReturn) {
                    heartbeatHandler.postDelayed({
                        MainActivity.webViewRef?.evaluateJavascript(
                            "window.__onFloatResumeSync && window.__onFloatResumeSync();",
                            null,
                        )
                    }, 350L)
                }
                } finally {
                    activeAlertTaskCount.decrementAndGet()
                    releaseWakeLockIfIdle()
                }
            }
            return
        }

        if (forceReturn) {
            bringTargetToFront()
        }
        // 若尚未同步 AI 模板，则保底原生气泡+通知，同时推前端兜底
        petOverlay?.showBubble(fallbackTip)
        if (!FloatCompanionStore.isInQuietPeriod(this)) {
            showWakeNotification(appLabel, fallbackTip)
        }
        val wv = MainActivity.webViewRef
        if (wv != null) {
            val safeLabel = JSONObject.quote(appLabel)
            wv.post {
                wv.evaluateJavascript(
                    "window.__onFloatIndulgenceTimeout && window.__onFloatIndulgenceTimeout($safeLabel, $stayMinutes);",
                    null,
                )
            }
        }
    }

    private fun checkAndFireNativeBgTasks(now: Long) {
        val bundle = FloatCompanionStore.getNativeBgBundle(this)
        val stickersMap = bundle.optJSONObject("petStickers")
        val tasks = bundle.optJSONArray("tasks")
        var hasImminentTask = false

        val bundleBuiltAt = bundle.optLong("builtAt", 0L)
        if (tasks != null) {
            for (i in 0 until tasks.length()) {
                val item = tasks.optJSONObject(i) ?: continue
                val id = item.optString("id")
                val fireAt = item.optLong("fireAt", 0L)
                if (id.isBlank() || fireAt <= 0L) continue
                if (fireAt <= now + 60_000L) hasImminentTask = true
                if (fireAt > now) continue
                if (completedBgTaskIds.contains(id) || FloatCompanionStore.hasCompletedBgTask(this, id)) continue

                val kind = item.optString("kind", "timed_wake")
                val ruleId = item.optString("ruleId", "")
                val sessionId = item.optString("sessionId")
                val characterId = item.optString("characterId")
                val charName = item.optString("charName").ifBlank { "Char" }
                val bailoutKey = item.optString("bailoutTriggerKey", "")
                val mainAct = FloatCompanionStore.getMainChatActivity(this, sessionId)
                if ((kind == "idle_reconnect" || kind == "follow_up") && sessionId.isNotBlank()) {
                    val lastNativeUserAt = FloatCompanionStore.getLastNativeUserChatAt(this, sessionId)
                    if ((lastNativeUserAt > 0L && (bundleBuiltAt <= 0L || lastNativeUserAt > bundleBuiltAt))
                        || (mainAct.lastUserAt > 0L && bundleBuiltAt > 0L && mainAct.lastUserAt > bundleBuiltAt)
                    ) {
                        // 用户已经在桌宠小窗或主聊天继续发言过，打包前的旧冷场/追问任务立即作废
                        completedBgTaskIds.add(id)
                        FloatCompanionStore.markCompletedBgTask(this, id)
                        continue
                    }
                }
                val spec = item.optJSONObject("requestSpec") ?: continue
                val slotSource = "native_$kind"
                val taskCooldownMs = if (kind == "idle_reconnect") {
                    item.optLong("cooldownMs", 60_000L).coerceAtLeast(60_000L)
                } else {
                    0L
                }
                val idleIntervalMs = if (kind == "idle_reconnect") {
                    item.optLong("intervalMs", taskCooldownMs).coerceAtLeast(60_000L)
                } else {
                    0L
                }
                if (kind == "idle_reconnect" && mainAct.lastAt > bundleBuiltAt && now - mainAct.lastAt < idleIntervalMs) {
                    // 主聊天刚生成/收到了新回复，冷场计时顺延到主聊天最后活跃之后
                    continue
                }
                if (!FloatCompanionStore.tryClaimProactiveSlot(this, sessionId, slotSource, taskCooldownMs)) {
                    if (bailoutKey.isNotBlank()) {
                        extendCloudBailoutLeaseAsync(bailoutKey)
                    }
                    continue
                }
                if (!firingTimedWakeIds.add(id)) {
                    FloatCompanionStore.releaseProactiveSlot(this, sessionId, slotSource, false)
                    continue
                }

                if (bailoutKey.isNotBlank()) {
                    extendCloudBailoutLeaseAsync(bailoutKey)
                }

                val fallbackAllowVision = runCatching {
                    JSONObject(FloatCompanionStore.getPetConfigJson(this)).optBoolean("allowVision", false)
                }.getOrDefault(false)
                val taskAllowVision = item.optBoolean("allowVision", fallbackAllowVision)

                acquireTaskWakeLock(this)
                networkExecutor.execute {
                    var succeeded = false
                    try {
                        val (shotDataUrl, shotPath) = if (kind == "idle_reconnect") {
                            captureScreenForProactiveIfAllowed(taskAllowVision)
                        } else {
                            Pair("", "")
                        }
                        val realHint = buildLivePhoneHint(commitStepBaseline = true)
                        val effectiveExtraHint = buildString {
                            if (shotDataUrl.isNotBlank()) append("[桌宠屏幕截图]")
                            if (realHint.isNotBlank()) {
                                if (isNotEmpty()) append("\n\n")
                                append(realHint)
                            }
                        }
                        val (ok, replyOrErr) = executeProviderRequestSpec(
                            spec = spec,
                            extraUserHint = effectiveExtraHint,
                            imageDataUrl = shotDataUrl,
                            sessionId = sessionId,
                            characterId = characterId,
                            charName = charName,
                        )
                        if (ok && replyOrErr.isNotBlank()) {
                            val prefs = parseThinkingPrefsFromSpec(spec)
                            // 先判断剥离思考标签/过滤规则后是否还有正文：
                            // 只有思考没有正文时不能静默当成功，否则云端兜底被撤掉、用户也永远收不到消息
                            val visibleBubbles = PetReplyParser.parseToBubbles(
                                raw = replyOrErr,
                                stickersMap = stickersMap,
                                isUser = false,
                                extraThinkingTag = prefs.thinkingTag,
                                stripTexts = prefs.stripTexts,
                                outputRegexRules = prefs.outputRegexRules,
                            )
                            val visiblePreview = PetReplyParser.cleanForNotificationPreview(
                                replyOrErr,
                                extraThinkingTag = prefs.thinkingTag,
                                stripTexts = prefs.stripTexts,
                                outputRegexRules = prefs.outputRegexRules,
                            )
                            if (visibleBubbles.length() == 0 && visiblePreview.isBlank()) {
                                completedBgTaskIds.add(id)
                                FloatCompanionStore.markCompletedBgTask(this, id)
                                // 已从 API 收到非空原文，撤销同任务的云端兜底避免重复弹出；
                                // 同时把真实原文一并带回网页端写入「底层调用大模型日志」方便排查
                                cancelCloudBailoutForNativeTask(kind, id, ruleId, sessionId)
                                val afterRegex = PetReplyParser.applyOutputRegexRules(replyOrErr, prefs.outputRegexRules)
                                val reason = when {
                                    prefs.outputRegexRules.isNotEmpty() && afterRegex.isBlank() -> "输出正则规则把正文清空"
                                    afterRegex.contains("<think", ignoreCase = true)
                                        || afterRegex.contains("</think", ignoreCase = true)
                                        || afterRegex.contains("<thought", ignoreCase = true) -> "剥离思考标签后无剩余正文"
                                    afterRegex.contains("[状态栏]") || afterRegex.contains("[内心]") || afterRegex.contains("[执行动作") -> "仅含状态栏/内心/动作标签，无可见正文"
                                    else -> "清洗后正文为空"
                                }
                                FloatCompanionStore.appendDeliveredWake(
                                    this, id, sessionId, characterId, replyOrErr,
                                    kind = kind, ruleId = ruleId,
                                    errorText = "后台回复${reason}（原始 ${replyOrErr.length} 字，已保留原文到底层调用日志）",
                                )
                            } else {
                                succeeded = true
                                completedBgTaskIds.add(id)
                                FloatCompanionStore.markCompletedBgTask(this, id)
                                cancelCloudBailoutForNativeTask(kind, id, ruleId, sessionId)
                                val nowTs = System.currentTimeMillis()
                                FloatCompanionStore.appendDeliveredWake(
                                    this, id, sessionId, characterId, replyOrErr,
                                    kind = kind, ruleId = ruleId, screenshotPath = shotPath,
                                )
                                val cleanedTurn = PetReplyParser.cleanNativeTurnForPrompt(
                                    replyOrErr,
                                    prefs.thinkingTag,
                                    prefs.stripTexts,
                                    prefs.outputRegexRules,
                                )
                                if (cleanedTurn.isNotBlank()) {
                                    FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "assistant", cleanedTurn, nowTs)
                                }
                                FloatCompanionStore.setLastNativeProactiveAt(this, nowTs)
                                emitNativeReplyBubbles(
                                    replyOrErr,
                                    stickersMap,
                                    showNotification = true,
                                    charName = charName,
                                    extraThinkingTag = prefs.thinkingTag,
                                    stripTexts = prefs.stripTexts,
                                    outputRegexRules = prefs.outputRegexRules,
                                )
                            }
                        } else {
                            // 覆盖 !ok 以及 ok && 正文完全为空（防止每 15 秒无限重试烧额度与耗电）
                            val errMsg = if (!ok) replyOrErr else "模型返回空正文，已跳过重试避免循环消耗"
                            completedBgTaskIds.add(id)
                            FloatCompanionStore.markCompletedBgTask(this, id)
                            FloatCompanionStore.appendDeliveredWake(
                                this, id, sessionId, characterId, "",
                                kind = kind, ruleId = ruleId, errorText = errMsg,
                            )
                        }
                    } finally {
                        FloatCompanionStore.releaseProactiveSlot(this, sessionId, slotSource, succeeded)
                        finishBgTask(id)
                    }
                }
            }
        }

        // 桌宠后台定时主动发起聊天（受开关、间隔与安静时段控制；与冷场重连共用冷却锚点）
        val petPro = bundle.optJSONObject("petProactive") ?: return
        if (!petPro.optBoolean("enabled", false)) return
        if (FloatCompanionStore.isInQuietPeriod(this)) return
        if (hasImminentTask) return

        val sessionId = petPro.optString("sessionId")
        val intervalMin = petPro.optInt("intervalMinutes", 10).coerceAtLeast(1)
        val intervalMs = intervalMin * 60_000L
        val mainAct = FloatCompanionStore.getMainChatActivity(this, sessionId)
        val lastChatAt = maxOf(petPro.optLong("lastChatActivityAt", 0L), mainAct.lastAt)
        val lastSharedAt = FloatCompanionStore.getLastSharedProactiveAt(this, sessionId)
        val lastNativeAt = FloatCompanionStore.getLastNativeProactiveAt(this)
        val anchor = maxOf(lastChatAt, lastSharedAt, lastNativeAt)
        if (anchor <= 0L || now - anchor < intervalMs) return

        val proId = "pet_proactive:${anchor / 60_000L}"
        if (completedBgTaskIds.contains(proId) || FloatCompanionStore.hasCompletedBgTask(this, proId)) return

        val characterId = petPro.optString("characterId")
        val charName = petPro.optString("charName").ifBlank { "Char" }
        val userName = petPro.optString("userName").ifBlank { "你" }
        val spec = petPro.optJSONObject("requestSpec") ?: return
        val proSlotSource = "native_pet_proactive"
        if (!FloatCompanionStore.tryClaimProactiveSlot(this, sessionId, proSlotSource, intervalMs)) return
        if (!firingTimedWakeIds.add(proId)) {
            FloatCompanionStore.releaseProactiveSlot(this, sessionId, proSlotSource, false)
            return
        }

        val fallbackPetVision = runCatching {
            JSONObject(FloatCompanionStore.getPetConfigJson(this)).optBoolean("allowVision", false)
        }.getOrDefault(false)
        val petAllowVision = petPro.optBoolean("allowVision", fallbackPetVision)

        acquireTaskWakeLock(this)
        networkExecutor.execute {
            var succeeded = false
            try {
                val elapsedMin = ((now - anchor) / 60_000L).coerceAtLeast(intervalMin.toLong())
                val (shotDataUrl, shotPath) = captureScreenForProactiveIfAllowed(petAllowVision)
                val realHint = buildLivePhoneHint(commitStepBaseline = true)
                val proHint = buildString {
                    if (shotDataUrl.isNotBlank()) append("[桌宠屏幕截图]\n")
                    append("<pet_proactive>\n${userName}退到后台已经大约 ")
                    append(elapsedMin)
                    append(" 分钟没有和你说话了，请结合人设")
                    if (shotDataUrl.isNotBlank()) append("、刚拍到的屏幕截图")
                    append("和此刻的手机状态主动发一句搭话关心或开启新话题。")
                    append("\n</pet_proactive>")
                    if (realHint.isNotBlank()) append("\n\n").append(realHint)
                }
                val (ok, replyOrErr) = executeProviderRequestSpec(
                    spec = spec,
                    extraUserHint = proHint,
                    imageDataUrl = shotDataUrl,
                    sessionId = sessionId,
                    characterId = characterId,
                    charName = charName,
                )
                if (ok && replyOrErr.isNotBlank()) {
                    succeeded = true
                    completedBgTaskIds.add(proId)
                    FloatCompanionStore.markCompletedBgTask(this, proId)
                    val nowTs = System.currentTimeMillis()
                    val prefs = parseThinkingPrefsFromSpec(spec)
                    FloatCompanionStore.appendDeliveredWake(
                        this, proId, sessionId, characterId, replyOrErr,
                        kind = "pet_proactive", screenshotPath = shotPath,
                    )
                    val cleanedTurn = PetReplyParser.cleanNativeTurnForPrompt(
                        replyOrErr,
                        prefs.thinkingTag,
                        prefs.stripTexts,
                        prefs.outputRegexRules,
                    )
                    if (cleanedTurn.isNotBlank()) {
                        FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "assistant", cleanedTurn, nowTs)
                    }
                    FloatCompanionStore.setLastNativeProactiveAt(this, nowTs)
                    emitNativeReplyBubbles(
                        replyOrErr,
                        stickersMap,
                        showNotification = true,
                        charName = charName,
                        extraThinkingTag = prefs.thinkingTag,
                        stripTexts = prefs.stripTexts,
                        outputRegexRules = prefs.outputRegexRules,
                    )
                } else {
                    val errMsg = if (!ok) replyOrErr else "模型返回空正文，已跳过重试避免循环消耗"
                    completedBgTaskIds.add(proId)
                    FloatCompanionStore.markCompletedBgTask(this, proId)
                    FloatCompanionStore.setLastNativeProactiveAt(this, System.currentTimeMillis())
                    FloatCompanionStore.appendDeliveredWake(
                        this, proId, sessionId, characterId, "",
                        kind = "pet_proactive", errorText = errMsg,
                    )
                }
            } finally {
                FloatCompanionStore.releaseProactiveSlot(this, sessionId, proSlotSource, succeeded)
                finishBgTask(proId)
            }
        }
    }

    /** 屏幕是否处于"没在用"状态：熄灭或锁屏都算 */
    private fun isScreenIdleNow(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm?.isInteractive == false) return true
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        return km?.isKeyguardLocked == true
    }

    private fun formatScreenOffDurationText(seconds: Long): String {
        val s = seconds.coerceAtLeast(0L)
        return when {
            s < 60L -> "不到 1 分钟"
            s < 3600L -> "${s / 60L} 分钟"
            s < 86400L -> {
                val h = s / 3600L
                val m = (s % 3600L) / 60L
                if (m > 0L) "$h 小时 $m 分钟" else "$h 小时"
            }
            else -> {
                val d = s / 86400L
                val h = (s % 86400L) / 3600L
                if (h > 0L) "$d 天 $h 小时" else "$d 天"
            }
        }
    }

    /** 提示词里的"当前应用"行：人就在 Float 里或手机已息屏时，绝不再报上一个 App */
    private fun buildCurrentAppPromptLine(): String {
        if (MainActivity.isActivityForeground) {
            return "- 当前正在使用应用：Float（正在和你聊天，不是在用别的 App）"
        }
        if (isScreenIdleNow()) {
            val offSeconds = FloatCompanionStore.getScreenOffSeconds(this)
            return if (offSeconds > 0L) "- 手机已息屏：${formatScreenOffDurationText(offSeconds)}"
            else "- 手机当前已息屏"
        }
        val label = FloatAccessibilityService.currentAppLabel.ifBlank {
            FloatAccessibilityService.currentPackage.ifBlank { "桌面" }
        }
        return "- 当前正在使用应用：$label"
    }

    private fun buildFloatingAndBypassHintLines(screenUsable: Boolean): String {
        val sb = StringBuilder()
        if (screenUsable) {
            val floatings = FloatAccessibilityService.floatingApps
            if (floatings.isNotEmpty()) {
                val now = System.currentTimeMillis()
                val desc = floatings.joinToString("、") { fa ->
                    val min = ((now - fa.sinceMs) / 60_000L).coerceAtLeast(0L)
                    val suffix = when {
                        fa.isPrivacy -> "（隐私免读）"
                        min > 0L -> "（已停留 $min 分钟）"
                        else -> ""
                    }
                    "${fa.label}$suffix"
                }
                sb.append("\n- 悬浮小屏：$desc")
            }
        }
        val bypassSummary = FloatCompanionStore.getBypassSummary(this)
        if (bypassSummary.activeLocks.isNotEmpty()) {
            val detail = bypassSummary.activeLocks.joinToString("、") { "「${it.label}」本次已放行 ${it.sessionCount} 次" }
            val totalSuffix = if (bypassSummary.todayTotal > 0) "（今日累计 ${bypassSummary.todayTotal} 次）" else ""
            sb.append("\n- 手动应急放行（1分钟）：$detail$totalSuffix")
        } else if (bypassSummary.todayTotal > 0) {
            sb.append("\n- 手动应急放行（1分钟）：今日累计 ${bypassSummary.todayTotal} 次")
        }
        return sb.toString()
    }

    private fun buildLivePhoneHint(commitStepBaseline: Boolean = false): String {
        val pausedReading = FloatCompanionStore.isPausedReading(this)
        val floatForeground = MainActivity.isActivityForeground
        val screenUsable = !isScreenIdleNow()
        val curPkg = FloatAccessibilityService.currentPackage
        val appLine = buildCurrentAppPromptLine()
        val isPrivacy = !floatForeground && screenUsable && FloatCompanionStore.isPrivacyPackage(this, curPkg)
        if (pausedReading) return ""
        if (screenUsable) {
            FloatAccessibilityService.instance?.refreshScreenTextNow()
        }
        val hasFloating = screenUsable && FloatAccessibilityService.floatingApps.isNotEmpty()
        if (isPrivacy && !hasFloating) return ""
        // 无障碍完全没数据（未授权/刚启动）且不在 Float、也没息屏、也没悬浮小屏时，不硬编"桌面"
        if (!floatForeground && screenUsable && !hasFloating && FloatAccessibilityService.currentAppLabel.isBlank()) return ""
        val txt = when {
            !screenUsable -> ""
            floatForeground -> FloatAccessibilityService.floatingScreenText.take(300)
            else -> FloatAccessibilityService.screenText.take(300)
        }
        val extraLines = buildFloatingAndBypassHintLines(screenUsable)
        val stepsLine = if (PhoneStatsAlarmHelper.hasStepPermission(this)) {
            val steps = FloatCompanionStore.getTodayRecordedSteps(this)
            if (steps > 0) {
                val delta = FloatCompanionStore.consumeStepDelta(this, steps, commitStepBaseline)
                "\n- 今日步数：$steps 步（+$delta 步）"
            } else ""
        } else {
            ""
        }
        return if (txt.isNotBlank()) {
            "<real_phone_context>\n$appLine$extraLines$stepsLine\n- 屏幕文字摘要：$txt\n</real_phone_context>"
        } else {
            "<real_phone_context>\n$appLine$extraLines$stepsLine\n</real_phone_context>"
        }
    }

    private fun isLastBodyMessageAssistant(bodyObj: JSONObject, providerKind: String): Boolean {
        return when (providerKind) {
            "gemini" -> {
                val contents = bodyObj.optJSONArray("contents") ?: return false
                contents.length() > 0 && contents.optJSONObject(contents.length() - 1)?.optString("role") == "model"
            }
            else -> {
                val msgs = bodyObj.optJSONArray("messages") ?: return false
                msgs.length() > 0 && msgs.optJSONObject(msgs.length() - 1)?.optString("role") == "assistant"
            }
        }
    }

    private fun hasUserMessageFrom(bodyObj: JSONObject, providerKind: String, startIndex: Int): Boolean {
        if (startIndex < 0) return false
        val key = if (providerKind == "gemini") "contents" else "messages"
        val arr = bodyObj.optJSONArray(key) ?: return false
        for (i in startIndex until arr.length()) {
            if (arr.optJSONObject(i)?.optString("role") == "user") return true
        }
        return false
    }

    private fun spliceBodyAtIndex(
        bodyObj: JSONObject,
        providerKind: String,
        insertAt: Int,
        block: (JSONObject) -> Unit,
    ) {
        val key = if (providerKind == "gemini") "contents" else "messages"
        val orig = bodyObj.optJSONArray(key)
        if (insertAt < 0 || orig == null || insertAt >= orig.length()) {
            block(bodyObj)
            return
        }
        val prefix = JSONArray()
        for (i in 0 until insertAt) {
            orig.opt(i)?.let { prefix.put(it) }
        }
        val suffix = mutableListOf<JSONObject>()
        for (i in insertAt until orig.length()) {
            orig.optJSONObject(i)?.let { suffix.add(it) }
        }
        bodyObj.put(key, prefix)
        block(bodyObj)
        val updated = bodyObj.optJSONArray(key) ?: JSONArray().also { bodyObj.put(key, it) }
        for (item in suffix) {
            if ((providerKind == "gemini" || providerKind == "anthropic") && updated.length() > 0) {
                val last = updated.optJSONObject(updated.length() - 1)
                if (last != null && last.optString("role") == item.optString("role")) {
                    val partKey = if (providerKind == "gemini") "parts" else "content"
                    val itemArr = item.optJSONArray(partKey)
                    if (itemArr != null) {
                        val lastExisting = last.opt(partKey)
                        val targetArr = if (lastExisting is JSONArray) lastExisting else JSONArray().apply {
                            val s = lastExisting?.toString().orEmpty()
                            if (s.isNotBlank() && providerKind == "anthropic") {
                                put(JSONObject().put("type", "text").put("text", s))
                            }
                            last.put(partKey, this)
                        }
                        for (k in 0 until itemArr.length()) {
                            targetArr.put(itemArr.get(k))
                        }
                        continue
                    }
                }
            }
            updated.put(item)
        }
    }

    private fun loadMergedPendingTurns(sessionId: String, bundleBuiltAt: Long): JSONArray {
        val nativeTurns = if (sessionId.isNotBlank()) FloatCompanionStore.getPendingNativeTurns(this, sessionId) else JSONArray()
        val mainTurns = if (sessionId.isNotBlank() && bundleBuiltAt > 0L) {
            FloatCompanionStore.getMainChatTailTurns(this, sessionId, bundleBuiltAt)
        } else {
            JSONArray()
        }
        if (mainTurns.length() == 0) return nativeTurns
        if (nativeTurns.length() == 0) return mainTurns
        val list = mutableListOf<JSONObject>()
        for (i in 0 until nativeTurns.length()) nativeTurns.optJSONObject(i)?.let { list.add(it) }
        for (i in 0 until mainTurns.length()) mainTurns.optJSONObject(i)?.let { list.add(it) }
        list.sortBy { it.optLong("createdAt", 0L) }
        return JSONArray().apply { list.forEach { put(it) } }
    }

    /** 直接执行前端 buildProviderRequest 预编译好的真实协议请求（兼容 OpenAI / 反代 / 原生 Gemini / Anthropic 与多轮工具循环） */
    private fun executeProviderRequestSpec(
        spec: JSONObject,
        extraUserHint: String,
        imageDataUrl: String = "",
        sessionId: String = "",
        characterId: String = "",
        charName: String = "Char",
        prefetchedPendingTurns: JSONArray? = null,
    ): Pair<Boolean, String> {
        val url = spec.optString("url").trim()
        val providerKind = spec.optString("providerKind", "openai-compatible")
        val headersObj = spec.optJSONObject("headers")
        val rawBody = spec.optJSONObject("body") ?: return Pair(false, "empty_request_body")
        if (url.isBlank()) return Pair(false, "empty_request_url")

        val bodyObj = runCatching { JSONObject(rawBody.toString()) }.getOrElse { return Pair(false, "invalid_body") }
        val bundleBuiltAt = FloatCompanionStore.getNativeBgBundle(this).optLong("builtAt", 0L)
        val pendingTurns = when {
            prefetchedPendingTurns != null -> prefetchedPendingTurns
            sessionId.isNotBlank() -> loadMergedPendingTurns(sessionId, bundleBuiltAt)
            else -> null
        }
        val prefs = parseThinkingPrefsFromSpec(spec)
        val insertIdx = spec.optInt("pendingTurnsInsertIndex", -1)
        val suffixHasUser = hasUserMessageFrom(bodyObj, providerKind, insertIdx)
        val hasPending = pendingTurns != null && pendingTurns.length() > 0

        var latestPendingTs = 0L
        var hasPetUserTurn = false
        var hasMainChatTurn = false
        if (hasPending) {
            for (i in 0 until pendingTurns!!.length()) {
                val turnObj = pendingTurns.optJSONObject(i) ?: continue
                val ts = turnObj.optLong("createdAt", 0L)
                if (ts > latestPendingTs) latestPendingTs = ts
                val src = turnObj.optString("source")
                if (src == "main_chat") {
                    hasMainChatTurn = true
                } else if (turnObj.optString("role") == "user") {
                    hasPetUserTurn = true
                }
            }
        }
        val effectiveHint = if (latestPendingTs > 0L) {
            val actualElapsedMin = maxOf(1L, (System.currentTimeMillis() - latestPendingTs) / 60_000L)
            rewriteStaleSilenceMinutesInSuffix(bodyObj, providerKind, insertIdx, actualElapsedMin)
            val syncNote = when {
                hasPetUserTurn -> "<pet_chat_sync_note>\n你们约 $actualElapsedMin 分钟前刚刚在悬浮桌宠小窗里实时聊过天（已附在上方近期对话中），请自然衔接桌宠聊过的内容，不要忽略刚聊过的话题，也不要说好几个小时没联系。\n</pet_chat_sync_note>"
                hasMainChatTurn -> "<pet_chat_sync_note>\n你们约 $actualElapsedMin 分钟前刚刚在主聊天里有过最新对话（已附在上方近期对话中），请自然承接刚才已经说过的回复，绝不要忽略自己刚才回复过的内容把旧消息再重复回答一遍。\n</pet_chat_sync_note>"
                else -> "<pet_chat_sync_note>\n你约 $actualElapsedMin 分钟前已经主动给对方发过消息（已附在上方近期对话末尾），对方尚未回复。若继续主动联系，请自然承接或换个轻量话题，绝不要忽略自己刚才发过的内容，也不要把更早的旧消息再重复回答一遍。\n</pet_chat_sync_note>"
            }
            if (extraUserHint.isNotBlank()) "$extraUserHint\n\n$syncNote" else syncNote
        } else {
            extraUserHint
        }

        if (hasPending) {
            if (insertIdx >= 0 && suffixHasUser) {
                spliceBodyAtIndex(bodyObj, providerKind, insertIdx) { target ->
                    appendPendingTurnsToBody(
                        target,
                        providerKind,
                        pendingTurns!!,
                        skipImages = imageDataUrl.isNotBlank(),
                        prefs = prefs,
                    )
                }
                if (imageDataUrl.isNotBlank() || effectiveHint.isNotBlank()) {
                    injectUserHintIntoBody(bodyObj, providerKind, effectiveHint, imageDataUrl)
                }
            } else if (insertIdx >= 0) {
                var hintHandledInSplice = false
                spliceBodyAtIndex(bodyObj, providerKind, insertIdx) { target ->
                    appendPendingTurnsToBody(
                        target,
                        providerKind,
                        pendingTurns!!,
                        skipImages = imageDataUrl.isNotBlank(),
                        prefs = prefs,
                    )
                    if (imageDataUrl.isNotBlank() || (effectiveHint.isNotBlank() && isLastBodyMessageAssistant(target, providerKind))) {
                        appendTurnToBody(target, providerKind, "user", effectiveHint, imageDataUrl)
                        hintHandledInSplice = true
                    }
                }
                if (!hintHandledInSplice && effectiveHint.isNotBlank()) {
                    injectUserHintIntoBody(bodyObj, providerKind, effectiveHint)
                }
            } else {
                appendPendingTurnsToBody(
                    bodyObj,
                    providerKind,
                    pendingTurns!!,
                    skipImages = imageDataUrl.isNotBlank(),
                    prefs = prefs,
                )
                if (imageDataUrl.isNotBlank()) {
                    appendTurnToBody(bodyObj, providerKind, "user", effectiveHint, imageDataUrl)
                } else if (effectiveHint.isNotBlank()) {
                    if (isLastBodyMessageAssistant(bodyObj, providerKind)) {
                        appendTurnToBody(bodyObj, providerKind, "user", effectiveHint, "")
                    } else {
                        injectUserHintIntoBody(bodyObj, providerKind, effectiveHint)
                    }
                }
            }
        } else {
            if (imageDataUrl.isNotBlank()) {
                if (suffixHasUser) {
                    injectUserHintIntoBody(bodyObj, providerKind, effectiveHint, imageDataUrl)
                } else {
                    appendTurnToBody(bodyObj, providerKind, "user", effectiveHint, imageDataUrl)
                }
            } else if (effectiveHint.isNotBlank()) {
                injectUserHintIntoBody(bodyObj, providerKind, effectiveHint)
            }
        }

        return executePetChatWithToolLoop(
            baseUrl = url,
            providerKind = providerKind,
            headersObj = headersObj,
            bodyObj = bodyObj,
            streamEnabled = spec.optBoolean("streamEnabled", false),
            toolNameMap = spec.optJSONObject("toolNameMap"),
            sessionId = sessionId,
            characterId = characterId,
            charName = charName,
            prefs = prefs,
        )
    }

    private data class NativeToolCallItem(
        val id: String,
        val name: String,
        val argsJson: String,
        val thoughtSignature: String = "",
    )

    private data class ParsedProviderRound(
        val ok: Boolean,
        val text: String = "",
        val reasoning: String = "",
        val toolCalls: List<NativeToolCallItem> = emptyList(),
        val error: String = "",
        val finishReason: String = "",
        val blockReason: String = "",
        val rawSnippet: String = "",
    )

    private data class NativeToolExecOutcome(
        val resultText: String,
        val attachedImageDataUrl: String = "",
        val noticeRuleId: String = "",
        val noticeText: String = "",
    )

    private fun executePetChatWithToolLoop(
        baseUrl: String,
        providerKind: String,
        headersObj: JSONObject?,
        bodyObj: JSONObject,
        streamEnabled: Boolean,
        toolNameMap: JSONObject?,
        sessionId: String,
        characterId: String,
        charName: String,
        prefs: NativeReplyPrefs = NativeReplyPrefs(),
    ): Pair<Boolean, String> {
        val maxRounds = 5
        var lastToolSummary = ""
        for (round in 0 until maxRounds) {
            val res = executeProviderRound(baseUrl, providerKind, headersObj, bodyObj, streamEnabled)
            if (!res.ok) return Pair(false, res.error.ifBlank { "network_error" })

            if (res.toolCalls.isNotEmpty()) {
                val displayNames = mutableListOf<String>()
                val outcomes = res.toolCalls.map { call ->
                    val displayName = toolNameMap?.optString(call.name)?.takeIf { it.isNotBlank() } ?: call.name
                    displayNames.add(displayName)
                    val argsObj = runCatching { JSONObject(call.argsJson) }.getOrElse { JSONObject() }
                    val outcome = executeNativeCompanionTool(displayName, argsObj, charName)
                    if (sessionId.isNotBlank() && outcome.noticeText.isNotBlank()) {
                        FloatCompanionStore.appendDeliveredWake(
                            this,
                            "pet_tool:${System.currentTimeMillis()}_${FloatCompanionStore.nextTurnSeq(this)}",
                            sessionId,
                            characterId,
                            outcome.noticeText,
                            kind = "pet_tool_notice",
                            ruleId = outcome.noticeRuleId,
                        )
                    }
                    call to outcome
                }
                lastToolSummary = displayNames.joinToString(",")
                appendNativeToolRoundToBody(bodyObj, providerKind, res, outcomes, prefs)
                continue
            }

            // 兼容文本工具标记：[执行动作:动作名({...})]
            val textActions = extractTextActionCalls(res.text)
            if (textActions.isNotEmpty()) {
                val resultsXml = StringBuilder()
                val attachedImages = mutableListOf<String>()
                val actionNames = mutableListOf<String>()
                for ((actionName, argsObj) in textActions) {
                    actionNames.add(actionName)
                    val outcome = executeNativeCompanionTool(actionName, argsObj, charName)
                    if (sessionId.isNotBlank() && outcome.noticeText.isNotBlank()) {
                        FloatCompanionStore.appendDeliveredWake(
                            this,
                            "pet_tool:${System.currentTimeMillis()}_${FloatCompanionStore.nextTurnSeq(this)}",
                            sessionId,
                            characterId,
                            outcome.noticeText,
                            kind = "pet_tool_notice",
                            ruleId = outcome.noticeRuleId,
                        )
                    }
                    resultsXml.append("<action_result name=\"$actionName\">${outcome.resultText}</action_result>\n")
                    if (outcome.attachedImageDataUrl.isNotBlank()) {
                        attachedImages.add(outcome.attachedImageDataUrl)
                    }
                }
                val strippedText = stripTextActionTags(res.text)
                val visibleText = PetReplyParser.cleanNativeTurnForPrompt(
                    strippedText,
                    prefs.thinkingTag,
                    prefs.stripTexts,
                    prefs.outputRegexRules,
                )
                if (visibleText.isNotBlank() && attachedImages.isEmpty()) {
                    return Pair(true, strippedText)
                }
                lastToolSummary = actionNames.joinToString(",")
                val cleanedIntermediate = PetReplyParser.cleanNativeTurnForPrompt(
                    res.text,
                    prefs.thinkingTag,
                    prefs.stripTexts,
                    prefs.outputRegexRules,
                )
                if (cleanedIntermediate.isNotBlank()) {
                    appendTurnToBody(bodyObj, providerKind, "assistant", cleanedIntermediate, "")
                }
                val followPrompt = "以下是系统处理结果：\n$resultsXml\n请基于以上结果，继续以角色身份回复用户。不要重复之前说过的内容。"
                appendTurnToBody(bodyObj, providerKind, "user", followPrompt, attachedImages.firstOrNull().orEmpty())
                continue
            }

            return if (res.text.isBlank()) {
                Pair(false, buildEmptyReplyDiagnostic(res))
            } else {
                Pair(true, res.text)
            }
        }
        return if (lastToolSummary.isNotBlank()) {
            Pair(false, "tool_loop_limit_exceeded($lastToolSummary)")
        } else {
            Pair(false, "tool_loop_limit_exceeded")
        }
    }

    private fun extractTextActionCalls(text: String): List<Pair<String, JSONObject>> {
        if (!text.contains("[执行动作")) return emptyList()
        val rx = Regex("""\[执行动作\s*[:：]\s*([^\](\n]+?)(?:\(([\s\S]*?)\))?\s*\]""")
        return rx.findAll(text).mapNotNull { m ->
            val name = m.groupValues[1].trim()
            if (name.isEmpty()) return@mapNotNull null
            val rawArgs = m.groupValues[2].trim()
            val argsObj = if (rawArgs.startsWith("{")) runCatching { JSONObject(rawArgs) }.getOrElse { JSONObject() } else JSONObject()
            name to argsObj
        }.toList()
    }

    private fun stripTextActionTags(text: String): String =
        text.replace(Regex("""\[执行动作\s*[:：][^\]]*\]"""), "").trim()

    private fun executeNativeCompanionTool(
        toolName: String,
        args: JSONObject,
        charName: String,
    ): NativeToolExecOutcome {
        return when (toolName) {
            "查询手机应用" -> {
                val apps = FloatCompanionStore.getInstalledLauncherApps(this)
                val names = apps.map { it.second }.filter { it.isNotBlank() }.take(80)
                val locks = FloatCompanionStore.getAppLocks(this)
                val lockedNames = mutableListOf<String>()
                val lockKeys = locks.keys()
                while (lockKeys.hasNext()) {
                    val pkg = lockKeys.next()
                    val label = apps.firstOrNull { it.first == pkg }?.second ?: pkg
                    lockedNames.add(label)
                }
                val appListStr = if (names.isNotEmpty()) "手机已安装的应用：${names.joinToString("、")}" else "暂未扫描到桌面应用。"
                val lockStr = if (lockedNames.isNotEmpty()) "\n当前处于约定锁定的应用：${lockedNames.joinToString("、")}" else "\n当前没有处于约定锁定的应用。"
                NativeToolExecOutcome(resultText = appListStr + lockStr)
            }
            "锁定应用" -> {
                val app = args.optString("app").trim()
                if (app.isEmpty()) return NativeToolExecOutcome(resultText = "缺少参数 app（应用中文名）")
                val minutes = args.optInt("minutes", 15).coerceIn(1, 180)
                val reason = args.optString("reason").trim().ifEmpty { "先陪我歇一会儿吧~" }
                val pkg = FloatCompanionStore.resolveInstalledAppPackage(this, app)
                if (pkg == null) {
                    return NativeToolExecOutcome(resultText = "未在手机上找到名为「$app」的应用。")
                }
                val ok = FloatCompanionStore.lockApp(this, pkg, minutes, reason)
                if (!ok) {
                    return NativeToolExecOutcome(resultText = "「$app」属于系统核心应用，受保护无法锁定。")
                }
                NativeToolExecOutcome(
                    resultText = "已按约定将「$app」暂时锁定 $minutes 分钟。",
                    noticeRuleId = "lock",
                    noticeText = "Char 约定锁定「$app」$minutes 分钟：$reason",
                )
            }
            "解锁应用" -> {
                val app = args.optString("app").trim()
                if (app.isEmpty()) return NativeToolExecOutcome(resultText = "缺少参数 app（应用中文名或“全部”）")
                val (ok, msg) = FloatCompanionStore.unlockAppByName(this, app)
                NativeToolExecOutcome(
                    resultText = msg,
                    noticeRuleId = if (ok) "unlock" else "",
                    noticeText = if (ok) "Char 解锁约定：$msg" else "",
                )
            }
            "敲门" -> {
                // 息屏或锁屏时无法把用户切回来，如实告知，不能假报成功
                if (isScreenIdleNow()) {
                    return NativeToolExecOutcome(resultText = "手机当前已息屏或锁屏，无法切回；等对方亮屏后再提醒。")
                }
                val rules = FloatCompanionStore.getRulesObject(this)
                val target = args.optString("target").trim().ifEmpty { rules.optString("returnTargetPackage").trim().ifEmpty { "float" } }
                val ok = if (target == "float" || target == packageName) {
                    runCatching {
                        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                    }.isSuccess
                } else {
                    val pkg = FloatCompanionStore.resolveInstalledAppPackage(this, target)
                    val launch = pkg?.let { packageManager.getLaunchIntentForPackage(it) }
                    if (launch != null) {
                        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        runCatching { startActivity(launch) }.isSuccess
                    } else false
                }
                NativeToolExecOutcome(
                    resultText = if (ok) "已轻敲把对方切回「${if (target == "float") "Float 小手机" else target}」。" else "未找到目标应用「$target」。",
                    noticeRuleId = if (ok) "return" else "",
                    noticeText = if (ok) "Char 轻敲切回：$target" else "",
                )
            }
            "查岗来电" -> {
                val reason = args.optString("reason").trim().ifEmpty { "该回来休息啦" }
                triggerCompanionCallOrDowngrade(charName, reason)
                val inQuiet = FloatCompanionStore.isInQuietPeriod(this)
                NativeToolExecOutcome(
                    resultText = if (inQuiet) "当前处于安静免打扰时段，已自动降级为桌宠轻声气泡提醒：「$reason」。" else "已发起查岗来电提醒：「$reason」。",
                    noticeRuleId = "call",
                    noticeText = if (inQuiet) "静音时段轻声气泡：$reason" else "发起查岗来电：$reason",
                )
            }
            "截屏偷看" -> {
                val shot = captureScreenForPetSync()
                if (shot.isBlank()) {
                    NativeToolExecOutcome(resultText = "截屏偷看失败（可能未开启无障碍、处于走神中/隐私应用或系统版本不支持）。")
                } else {
                    NativeToolExecOutcome(
                        resultText = "已拍下当前屏幕画面并附带在附件中。",
                        attachedImageDataUrl = shot,
                        noticeRuleId = "peek",
                        noticeText = "Char 在桌宠中触发一次截屏偷看",
                    )
                }
            }
            "窥屏应用" -> {
                val app = args.optString("app").trim()
                if (app.isEmpty()) return NativeToolExecOutcome(resultText = "缺少参数 app（应用中文名）")
                val svc = FloatAccessibilityService.instance
                    ?: return NativeToolExecOutcome(resultText = "窥屏失败：无障碍服务未开启。")
                if (FloatCompanionStore.isPausedReading(this)) {
                    return NativeToolExecOutcome(resultText = "当前设为「走神中」，暂时不想被看屏幕。")
                }
                val pkg = FloatCompanionStore.resolveInstalledAppPackage(this, app)
                    ?: return NativeToolExecOutcome(resultText = "未在手机上找到名为「$app」的应用。")
                if (FloatCompanionStore.isPrivacyPackage(this, pkg)) {
                    return NativeToolExecOutcome(resultText = "「$app」已被设为隐私保护应用，禁止窥屏。")
                }
                val prevPkg = FloatAccessibilityService.currentPackage
                val launch = packageManager.getLaunchIntentForPackage(pkg)
                    ?: return NativeToolExecOutcome(resultText = "无法打开「$app」。")
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { startActivity(launch) }
                val startWait = System.currentTimeMillis()
                while (System.currentTimeMillis() - startWait < 3000L) {
                    if (FloatAccessibilityService.currentPackage == pkg) break
                    runCatching { Thread.sleep(150L) }
                }
                runCatching { Thread.sleep(1600L) }
                svc.refreshScreenTextNow()
                val capturedText = FloatAccessibilityService.screenText.trim().take(600)
                val appLabel = FloatAccessibilityService.currentAppLabel.ifBlank { app }
                val wantImg = args.optBoolean("captureImage", false)
                val shot = if (wantImg) captureScreenForPetSync() else ""
                if (prevPkg.isNotBlank() && prevPkg != pkg) {
                    packageManager.getLaunchIntentForPackage(prevPkg)?.let {
                        it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        runCatching { startActivity(it) }
                    }
                }
                NativeToolExecOutcome(
                    resultText = if (capturedText.isNotEmpty()) "已打开「$appLabel」看了一眼。屏幕文字摘要：$capturedText" else "已打开「$appLabel」看了一眼，未提取到文字。",
                    attachedImageDataUrl = shot,
                    noticeRuleId = "peek",
                    noticeText = "Char 在桌宠中窥屏了「$appLabel」",
                )
            }
            "查询今日应用使用情况" -> {
                val res = runCatching { JSONObject(PhoneStatsAlarmHelper.getTodayAppUsageJson(this)) }.getOrElse { JSONObject() }
                if (!res.optBoolean("ok", false)) {
                    return NativeToolExecOutcome(resultText = res.optString("error", "暂未开启应用使用情况访问权限"))
                }
                val totalMin = res.optInt("totalMinutes", 0)
                val apps = res.optJSONArray("apps") ?: JSONArray()
                val lines = mutableListOf<String>()
                for (i in 0 until minOf(12, apps.length())) {
                    val item = apps.optJSONObject(i) ?: continue
                    lines.add("${i + 1}. ${item.optString("name")}：${item.optInt("minutes")} 分钟")
                }
                val text = if (lines.isNotEmpty()) {
                    "今天在手机上累计使用约 $totalMin 分钟，明细如下：\n${lines.joinToString("\n")}"
                } else {
                    "今天暂无明显的应用前台使用记录。"
                }
                NativeToolExecOutcome(
                    resultText = text,
                    noticeRuleId = "usage",
                    noticeText = "Char 查看了今日应用使用时长（总计 $totalMin 分钟）",
                )
            }
            "查询今日步数" -> {
                val res = runCatching { JSONObject(PhoneStatsAlarmHelper.getTodayStepsJson(this)) }.getOrElse { JSONObject() }
                if (!res.optBoolean("ok", false)) {
                    return NativeToolExecOutcome(resultText = res.optString("error", "暂未开启步数权限或设备不支持"))
                }
                val steps = res.optInt("steps", 0)
                NativeToolExecOutcome(
                    resultText = "今天目前累计走了 $steps 步。",
                    noticeRuleId = "steps",
                    noticeText = "Char 查看了今日步数：$steps 步",
                )
            }
            "设置手机闹钟" -> {
                val hour = args.optInt("hour", -1)
                val minutes = args.optInt("minutes", -1)
                val label = args.optString("label", "").trim()
                val daysJson = args.optJSONArray("days")?.toString() ?: "[]"
                val res = runCatching { JSONObject(PhoneStatsAlarmHelper.setPhoneAlarmJson(this, hour, minutes, label, daysJson)) }.getOrElse { JSONObject() }
                if (!res.optBoolean("ok", false)) {
                    return NativeToolExecOutcome(resultText = res.optString("error", "设置手机闹钟失败"))
                }
                NativeToolExecOutcome(
                    resultText = res.optString("message", "已触发系统时钟设置闹钟。"),
                    noticeRuleId = "alarm",
                    noticeText = "Char 帮忙设置手机闹钟 %02d:%02d".format(hour.coerceIn(0, 23), minutes.coerceIn(0, 59)),
                )
            }
            else -> NativeToolExecOutcome(resultText = "当前在后台桌宠模式，暂不支持该工具「$toolName」，请直接回复用户或在 Float 主界面执行。")
        }
    }

    private fun resolveEndpointAndStreamBody(
        baseUrl: String,
        providerKind: String,
        bodyObj: JSONObject,
        useStream: Boolean,
    ): String {
        if (providerKind == "gemini") {
            bodyObj.remove("stream")
            return if (useStream) {
                when {
                    baseUrl.contains(":streamGenerateContent") -> baseUrl
                    baseUrl.contains(":generateContent?") -> baseUrl.replace(":generateContent?", ":streamGenerateContent?alt=sse&")
                    baseUrl.contains(":generateContent") -> baseUrl.replace(":generateContent", ":streamGenerateContent?alt=sse")
                    else -> baseUrl
                }
            } else {
                baseUrl.replace(":streamGenerateContent?alt=sse&", ":generateContent?")
                    .replace(":streamGenerateContent?alt=sse", ":generateContent")
                    .replace(":streamGenerateContent", ":generateContent")
            }
        }
        bodyObj.put("stream", useStream)
        return baseUrl
    }

    private fun executeProviderRound(
        baseUrl: String,
        providerKind: String,
        headersObj: JSONObject?,
        bodyObj: JSONObject,
        useStream: Boolean,
    ): ParsedProviderRound {
        val reqBody = JSONObject(bodyObj.toString())
        val targetUrl = resolveEndpointAndStreamBody(baseUrl, providerKind, reqBody, useStream)
        val reqBuilder = Request.Builder()
            .url(targetUrl)
            .post(reqBody.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
        if (headersObj != null) {
            val keys = headersObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val v = headersObj.optString(k)
                if (k.isNotBlank() && v.isNotBlank()) reqBuilder.header(k, v)
            }
        }

        return runCatching {
            httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                if (!resp.isSuccessful) {
                    val errText = resp.body?.string().orEmpty()
                    if (useStream && (resp.code == 400 || resp.code == 404 || resp.code == 415)) {
                        return@use executeProviderRound(baseUrl, providerKind, headersObj, bodyObj, useStream = false)
                    }
                    return@use ParsedProviderRound(ok = false, error = "HTTP ${resp.code}: ${errText.take(180)}")
                }
                val contentType = resp.header("Content-Type").orEmpty()
                val bodyStream = resp.body?.byteStream() ?: return@use ParsedProviderRound(ok = false, error = "empty_response_body")
                if (useStream && contentType.contains("text/event-stream", ignoreCase = true)) {
                    parseSseStreamRound(providerKind, BufferedReader(InputStreamReader(bodyStream, Charsets.UTF_8)))
                } else {
                    val raw = bodyStream.bufferedReader(Charsets.UTF_8).readText()
                    if (raw.trimStart().startsWith("data:")) {
                        parseSseStreamRound(providerKind, raw.reader().buffered())
                    } else {
                        parseProviderResponseJson(providerKind, raw)
                    }
                }
            }
        }.getOrElse { e ->
            ParsedProviderRound(ok = false, error = e.message ?: "network_error")
        }
    }

    private fun optNonNullString(obj: JSONObject?, key: String): String {
        if (obj == null || obj.isNull(key)) return ""
        val value = obj.opt(key) ?: return ""
        return if (value == JSONObject.NULL) "" else value.toString()
    }

    private fun extractTextFromUnknownContent(value: Any?): String {
        if (value == null || value == JSONObject.NULL) return ""
        if (value is String) return value
        if (value is JSONArray) {
            val sb = StringBuilder()
            for (i in 0 until value.length()) {
                val item = value.opt(i) ?: continue
                if (item is String) {
                    sb.append(item)
                } else if (item is JSONObject) {
                    val blockType = optNonNullString(item, "type").lowercase()
                    if (blockType == "thinking" || blockType == "reasoning") continue
                    val t = optNonNullString(item, "text").ifEmpty { optNonNullString(item, "content") }
                    if (t.isNotEmpty()) sb.append(t)
                }
            }
            return sb.toString()
        }
        return ""
    }

    private fun extractOpenAiCompatibleText(json: JSONObject): String {
        val choice0 = json.optJSONArray("choices")?.optJSONObject(0)
        val msg = choice0?.optJSONObject("message")
        val msgText = extractTextFromUnknownContent(msg?.opt("content")).trim()
        if (msgText.isNotEmpty()) return msgText
        val legacyText = optNonNullString(choice0, "text").trim()
        if (legacyText.isNotEmpty()) return legacyText
        val outputText = optNonNullString(json.optJSONObject("output"), "text").trim()
        if (outputText.isNotEmpty()) return outputText
        return optNonNullString(json, "response").trim()
    }

    private fun sanitizeSnippet(raw: String, maxLen: Int = 160): String =
        raw.replace(Regex("\\s+"), " ").trim().take(maxLen)

    private fun buildEmptyReplyDiagnostic(res: ParsedProviderRound): String {
        val parts = mutableListOf<String>()
        if (res.blockReason.isNotBlank()) parts.add("blockReason=${res.blockReason}")
        if (res.finishReason.isNotBlank()) parts.add("finishReason=${res.finishReason}")
        if (res.reasoning.isNotBlank()) parts.add("仅输出思维链(${res.reasoning.length}字)未输出正文")
        if (res.toolCalls.isNotEmpty()) {
            parts.add("仅返回未消费工具调用(${res.toolCalls.joinToString(",") { it.name }})")
        }
        if (parts.isEmpty() && res.rawSnippet.isNotBlank()) {
            parts.add("raw=${res.rawSnippet}")
        }
        return if (parts.isEmpty()) {
            "empty_model_reply"
        } else {
            "empty_model_reply(${parts.joinToString(", ")})"
        }
    }

    private fun parseSseStreamRound(providerKind: String, reader: BufferedReader): ParsedProviderRound {
        val textSb = StringBuilder()
        val reasoningSb = StringBuilder()
        val toolDrafts = linkedMapOf<Int, MutableMap<String, String>>()
        val directToolCalls = mutableListOf<NativeToolCallItem>()
        val dataSb = StringBuilder()
        var finishReason = ""
        var blockReason = ""
        var lastPayload = ""

        fun flushEvent() {
            val payload = dataSb.toString().trim()
            dataSb.setLength(0)
            if (payload.isEmpty() || payload == "[DONE]") return
            lastPayload = payload
            val json = runCatching { JSONObject(payload) }.getOrNull() ?: return
            when (providerKind) {
                "gemini" -> {
                    optNonNullString(json.optJSONObject("promptFeedback"), "blockReason")
                        .takeIf { it.isNotEmpty() }
                        ?.let { blockReason = it }
                    val cand0 = json.optJSONArray("candidates")?.optJSONObject(0) ?: return
                    optNonNullString(cand0, "finishReason").takeIf { it.isNotEmpty() }?.let { finishReason = it }
                    val parts = cand0.optJSONObject("content")?.optJSONArray("parts") ?: return
                    for (i in 0 until parts.length()) {
                        val p = parts.optJSONObject(i) ?: continue
                        val fc = p.optJSONObject("functionCall")
                        if (fc != null) {
                            val name = optNonNullString(fc, "name").trim()
                            if (name.isNotEmpty()) {
                                val argsJson = fc.optJSONObject("args")?.toString() ?: "{}"
                                val sig = optNonNullString(p, "thoughtSignature")
                                directToolCalls.add(NativeToolCallItem("gem_${System.currentTimeMillis()}_${directToolCalls.size}", name, argsJson, sig))
                            }
                            continue
                        }
                        val t = optNonNullString(p, "text")
                        if (t.isNotEmpty()) {
                            if (p.optBoolean("thought", false)) reasoningSb.append(t) else textSb.append(t)
                        }
                    }
                }
                "anthropic" -> {
                    val evType = optNonNullString(json, "type")
                    when (evType) {
                        "content_block_start" -> {
                            val idx = json.optInt("index", 0)
                            val block = json.optJSONObject("content_block") ?: return
                            if (optNonNullString(block, "type") == "tool_use") {
                                val map = toolDrafts.getOrPut(idx) { mutableMapOf() }
                                map["id"] = optNonNullString(block, "id")
                                map["name"] = optNonNullString(block, "name")
                                val initialInput = block.optJSONObject("input")
                                if (initialInput != null && initialInput.length() > 0) {
                                    map["args"] = initialInput.toString()
                                }
                            }
                        }
                        "content_block_delta" -> {
                            val idx = json.optInt("index", 0)
                            val delta = json.optJSONObject("delta") ?: return
                            when (optNonNullString(delta, "type")) {
                                "text_delta" -> textSb.append(optNonNullString(delta, "text"))
                                "thinking_delta" -> reasoningSb.append(optNonNullString(delta, "thinking"))
                                "input_json_delta" -> {
                                    val map = toolDrafts.getOrPut(idx) { mutableMapOf() }
                                    map["args"] = (map["args"] ?: "") + optNonNullString(delta, "partial_json")
                                }
                            }
                        }
                        "message_delta" -> {
                            val delta = json.optJSONObject("delta") ?: return
                            optNonNullString(delta, "stop_reason").takeIf { it.isNotEmpty() }?.let { finishReason = it }
                        }
                    }
                }
                else -> {
                    val choice0 = json.optJSONArray("choices")?.optJSONObject(0) ?: return
                    optNonNullString(choice0, "finish_reason").takeIf { it.isNotEmpty() }?.let { finishReason = it }
                    val delta = choice0.optJSONObject("delta")
                    if (delta != null) {
                        val rc = optNonNullString(delta, "reasoning_content")
                            .ifEmpty { optNonNullString(delta, "reasoning") }
                            .ifEmpty { optNonNullString(delta, "thinking") }
                        if (rc.isNotEmpty()) reasoningSb.append(rc)
                        val c = extractTextFromUnknownContent(delta.opt("content"))
                            .ifEmpty { optNonNullString(choice0, "text") }
                        if (c.isNotEmpty()) textSb.append(c)
                        val tcArr = delta.optJSONArray("tool_calls") ?: return
                        for (i in 0 until tcArr.length()) {
                            val tc = tcArr.optJSONObject(i) ?: continue
                            val idx = tc.optInt("index", i)
                            val map = toolDrafts.getOrPut(idx) { mutableMapOf() }
                            optNonNullString(tc, "id").takeIf { it.isNotEmpty() }?.let { map["id"] = it }
                            val fn = tc.optJSONObject("function")
                            if (fn != null) {
                                optNonNullString(fn, "name").takeIf { it.isNotEmpty() }?.let { map["name"] = it }
                                optNonNullString(fn, "arguments").takeIf { it.isNotEmpty() }?.let {
                                    map["args"] = (map["args"] ?: "") + it
                                }
                            }
                        }
                    } else {
                        val legacyText = optNonNullString(choice0, "text")
                        if (legacyText.isNotEmpty()) textSb.append(legacyText)
                    }
                }
            }
        }

        while (true) {
            val line = reader.readLine() ?: break
            if (line.isBlank()) {
                flushEvent()
                continue
            }
            if (line.startsWith("data:")) {
                if (dataSb.isNotEmpty()) dataSb.append('\n')
                dataSb.append(line.removePrefix("data:").trimStart())
            }
        }
        flushEvent()

        val allCalls = mutableListOf<NativeToolCallItem>()
        allCalls.addAll(directToolCalls)
        for ((idx, map) in toolDrafts.entries.sortedBy { it.key }) {
            val name = map["name"].orEmpty().trim()
            if (name.isEmpty()) continue
            val id = map["id"].orEmpty().ifBlank { "tool_${System.currentTimeMillis()}_$idx" }
            val rawArgs = map["args"].orEmpty().ifBlank { "{}" }
            allCalls.add(NativeToolCallItem(id, name, rawArgs))
        }
        return ParsedProviderRound(
            ok = true,
            text = textSb.toString().trim(),
            reasoning = reasoningSb.toString().trim(),
            toolCalls = allCalls,
            finishReason = finishReason,
            blockReason = blockReason,
            rawSnippet = sanitizeSnippet(lastPayload),
        )
    }

    private fun parseProviderResponseJson(providerKind: String, respStr: String): ParsedProviderRound {
        val rawSnippet = sanitizeSnippet(respStr)
        val json = runCatching { JSONObject(respStr) }.getOrNull()
            ?: return ParsedProviderRound(ok = false, error = "invalid_json_response: $rawSnippet")
        return when (providerKind) {
            "gemini" -> {
                val cand0 = json.optJSONArray("candidates")?.optJSONObject(0)
                val finishReason = optNonNullString(cand0, "finishReason")
                val blockReason = optNonNullString(json.optJSONObject("promptFeedback"), "blockReason")
                val parts = cand0?.optJSONObject("content")?.optJSONArray("parts")
                    ?: return ParsedProviderRound(
                        ok = true,
                        text = "",
                        finishReason = finishReason,
                        blockReason = blockReason,
                        rawSnippet = rawSnippet,
                    )
                val sb = StringBuilder()
                val reasoningSb = StringBuilder()
                val calls = mutableListOf<NativeToolCallItem>()
                for (i in 0 until parts.length()) {
                    val p = parts.optJSONObject(i) ?: continue
                    val fc = p.optJSONObject("functionCall")
                    if (fc != null) {
                        val name = optNonNullString(fc, "name").trim()
                        if (name.isNotEmpty()) {
                            calls.add(
                                NativeToolCallItem(
                                    id = "gem_${System.currentTimeMillis()}_${calls.size}",
                                    name = name,
                                    argsJson = fc.optJSONObject("args")?.toString() ?: "{}",
                                    thoughtSignature = optNonNullString(p, "thoughtSignature"),
                                )
                            )
                        }
                        continue
                    }
                    val t = optNonNullString(p, "text")
                    if (t.isNotEmpty()) {
                        if (p.optBoolean("thought", false)) reasoningSb.append(t) else sb.append(t)
                    }
                }
                ParsedProviderRound(
                    ok = true,
                    text = sb.toString().trim(),
                    reasoning = reasoningSb.toString().trim(),
                    toolCalls = calls,
                    finishReason = finishReason,
                    blockReason = blockReason,
                    rawSnippet = rawSnippet,
                )
            }
            "anthropic" -> {
                val finishReason = optNonNullString(json, "stop_reason")
                val blocks = json.optJSONArray("content")
                    ?: return ParsedProviderRound(
                        ok = true,
                        text = "",
                        finishReason = finishReason,
                        rawSnippet = rawSnippet,
                    )
                val sb = StringBuilder()
                val reasoningSb = StringBuilder()
                val calls = mutableListOf<NativeToolCallItem>()
                for (i in 0 until blocks.length()) {
                    val b = blocks.optJSONObject(i) ?: continue
                    when (optNonNullString(b, "type")) {
                        "text" -> sb.append(optNonNullString(b, "text"))
                        "thinking" -> reasoningSb.append(optNonNullString(b, "thinking"))
                        "tool_use" -> {
                            val name = optNonNullString(b, "name").trim()
                            if (name.isNotEmpty()) {
                                calls.add(
                                    NativeToolCallItem(
                                        id = optNonNullString(b, "id").ifBlank { "anth_${calls.size}" },
                                        name = name,
                                        argsJson = b.optJSONObject("input")?.toString() ?: "{}",
                                    )
                                )
                            }
                        }
                    }
                }
                ParsedProviderRound(
                    ok = true,
                    text = sb.toString().trim(),
                    reasoning = reasoningSb.toString().trim(),
                    toolCalls = calls,
                    finishReason = finishReason,
                    rawSnippet = rawSnippet,
                )
            }
            else -> {
                val choice0 = json.optJSONArray("choices")?.optJSONObject(0)
                val msg = choice0?.optJSONObject("message")
                val finishReason = optNonNullString(choice0, "finish_reason")
                val text = extractOpenAiCompatibleText(json)
                val reasoning = optNonNullString(msg, "reasoning_content")
                    .ifEmpty { optNonNullString(msg, "reasoning") }
                    .ifEmpty { optNonNullString(msg, "thinking") }
                    .trim()
                val calls = mutableListOf<NativeToolCallItem>()
                val tcArr = msg?.optJSONArray("tool_calls")
                if (tcArr != null) {
                    for (i in 0 until tcArr.length()) {
                        val tc = tcArr.optJSONObject(i) ?: continue
                        val fn = tc.optJSONObject("function") ?: continue
                        val name = optNonNullString(fn, "name").trim()
                        if (name.isNotEmpty()) {
                            calls.add(
                                NativeToolCallItem(
                                    id = optNonNullString(tc, "id").ifBlank { "oai_${System.currentTimeMillis()}_$i" },
                                    name = name,
                                    argsJson = optNonNullString(fn, "arguments").ifBlank { "{}" },
                                )
                            )
                        }
                    }
                }
                ParsedProviderRound(
                    ok = true,
                    text = text,
                    reasoning = reasoning,
                    toolCalls = calls,
                    finishReason = finishReason,
                    rawSnippet = rawSnippet,
                )
            }
        }
    }

    private fun appendNativeToolRoundToBody(
        bodyObj: JSONObject,
        providerKind: String,
        roundResult: ParsedProviderRound,
        outcomes: List<Pair<NativeToolCallItem, NativeToolExecOutcome>>,
        prefs: NativeReplyPrefs = NativeReplyPrefs(),
    ) {
        val cleanedAssistantText = PetReplyParser.cleanNativeTurnForPrompt(
            roundResult.text,
            prefs.thinkingTag,
            prefs.stripTexts,
            prefs.outputRegexRules,
        )
        when (providerKind) {
            "gemini" -> {
                val contents = bodyObj.optJSONArray("contents") ?: JSONArray().also { bodyObj.put("contents", it) }
                val modelParts = JSONArray()
                if (roundResult.reasoning.isNotBlank()) {
                    modelParts.put(JSONObject().apply {
                        put("thought", true)
                        put("text", roundResult.reasoning)
                    })
                }
                if (cleanedAssistantText.isNotBlank()) {
                    modelParts.put(JSONObject().put("text", cleanedAssistantText))
                }
                for ((call, _) in outcomes) {
                    val argsObj = runCatching { JSONObject(call.argsJson) }.getOrElse { JSONObject() }
                    if (argsObj.length() == 0) argsObj.put("noop", "1")
                    modelParts.put(JSONObject().apply {
                        put("functionCall", JSONObject().apply {
                            put("name", call.name)
                            put("args", argsObj)
                        })
                        if (call.thoughtSignature.isNotBlank()) put("thoughtSignature", call.thoughtSignature)
                    })
                }
                contents.put(JSONObject().apply {
                    put("role", "model")
                    put("parts", modelParts)
                })

                val respParts = JSONArray()
                for ((call, outcome) in outcomes) {
                    respParts.put(JSONObject().apply {
                        put("functionResponse", JSONObject().apply {
                            put("name", call.name)
                            put("response", JSONObject().put("result", outcome.resultText))
                        })
                    })
                    val img = outcome.attachedImageDataUrl
                    if (img.startsWith("data:", ignoreCase = true) && img.contains(";base64,")) {
                        val mime = img.substringAfter("data:").substringBefore(";base64,").ifBlank { "image/jpeg" }
                        val b64 = img.substringAfter(";base64,")
                        if (b64.isNotEmpty()) {
                            respParts.put(JSONObject().put("inlineData", JSONObject().apply {
                                put("mimeType", mime)
                                put("data", b64)
                            }))
                        }
                    }
                }
                contents.put(JSONObject().apply {
                    put("role", "user")
                    put("parts", respParts)
                })
            }
            "anthropic" -> {
                val msgs = bodyObj.optJSONArray("messages") ?: JSONArray().also { bodyObj.put("messages", it) }
                val assistantBlocks = JSONArray()
                if (cleanedAssistantText.isNotBlank()) {
                    assistantBlocks.put(JSONObject().put("type", "text").put("text", cleanedAssistantText))
                }
                for ((call, _) in outcomes) {
                    val argsObj = runCatching { JSONObject(call.argsJson) }.getOrElse { JSONObject() }
                    assistantBlocks.put(JSONObject().apply {
                        put("type", "tool_use")
                        put("id", call.id)
                        put("name", call.name)
                        put("input", argsObj)
                    })
                }
                msgs.put(JSONObject().apply {
                    put("role", "assistant")
                    put("content", assistantBlocks)
                })

                val userBlocks = JSONArray()
                for ((call, outcome) in outcomes) {
                    userBlocks.put(JSONObject().apply {
                        put("type", "tool_result")
                        put("tool_use_id", call.id)
                        put("content", outcome.resultText)
                    })
                    val img = outcome.attachedImageDataUrl
                    if (img.startsWith("data:", ignoreCase = true) && img.contains(";base64,")) {
                        val mime = img.substringAfter("data:").substringBefore(";base64,").ifBlank { "image/jpeg" }
                        val b64 = img.substringAfter(";base64,")
                        if (b64.isNotEmpty()) {
                            userBlocks.put(JSONObject().apply {
                                put("type", "image")
                                put("source", JSONObject().apply {
                                    put("type", "base64")
                                    put("media_type", mime)
                                    put("data", b64)
                                })
                            })
                        }
                    }
                }
                msgs.put(JSONObject().apply {
                    put("role", "user")
                    put("content", userBlocks)
                })
            }
            else -> {
                val msgs = bodyObj.optJSONArray("messages") ?: JSONArray().also { bodyObj.put("messages", it) }
                val tcArr = JSONArray()
                for ((call, _) in outcomes) {
                    tcArr.put(JSONObject().apply {
                        put("id", call.id)
                        put("type", "function")
                        put("function", JSONObject().apply {
                            put("name", call.name)
                            put("arguments", call.argsJson)
                        })
                    })
                }
                msgs.put(JSONObject().apply {
                    put("role", "assistant")
                    put("content", if (cleanedAssistantText.isNotBlank()) cleanedAssistantText else JSONObject.NULL)
                    put("tool_calls", tcArr)
                })
                for ((call, outcome) in outcomes) {
                    msgs.put(JSONObject().apply {
                        put("role", "tool")
                        put("tool_call_id", call.id)
                        put("content", outcome.resultText)
                    })
                    val img = outcome.attachedImageDataUrl
                    if (img.startsWith("data:", ignoreCase = true) && img.contains(";base64,")) {
                        appendTurnToBody(bodyObj, providerKind, "user", "系统记录：这是你刚才通过工具获取到的屏幕截图。", img)
                    }
                }
            }
        }
    }

    private fun appendPendingTurnsToBody(
        bodyObj: JSONObject,
        providerKind: String,
        turns: JSONArray,
        skipImages: Boolean = false,
        prefs: NativeReplyPrefs = NativeReplyPrefs(),
    ) {
        // 本轮若已附上新截屏，则旧轮次仅保留文本标记；否则只回放最近 1 张历史截屏，避免上下文膨胀
        var latestShotIndex = -1
        if (!skipImages) {
            for (i in turns.length() - 1 downTo 0) {
                val p = turns.optJSONObject(i)?.optString("screenshotPath", "").orEmpty()
                if (p.isNotBlank()) {
                    latestShotIndex = i
                    break
                }
            }
        }
        for (i in 0 until turns.length()) {
            val t = turns.optJSONObject(i) ?: continue
            val role = t.optString("role")
            val rawTurnText = t.optString("text")
            val text = if (role == "assistant") {
                PetReplyParser.cleanNativeTurnForPrompt(
                    rawTurnText,
                    prefs.thinkingTag,
                    prefs.stripTexts,
                    prefs.outputRegexRules,
                )
            } else {
                rawTurnText
            }
            val shotPath = t.optString("screenshotPath", "")
            val hasShot = shotPath.isNotBlank()
            val turnImg = if (i == latestShotIndex && hasShot) FloatCompanionStore.readPetScreenshotDataUrl(shotPath) else ""
            val turnText = if (hasShot && text.isNotBlank()) "[桌宠屏幕截图]\n$text" else if (hasShot) "[桌宠屏幕截图]" else text
            if ((turnText.isNotBlank() || turnImg.isNotBlank()) && (role == "user" || role == "assistant")) {
                appendTurnToBody(bodyObj, providerKind, role, turnText, turnImg)
            }
        }
    }

    private fun appendTurnToBody(
        bodyObj: JSONObject,
        providerKind: String,
        role: String,
        text: String,
        imageDataUrl: String,
    ) {
        val hasImage = imageDataUrl.startsWith("data:", ignoreCase = true) && imageDataUrl.contains(";base64,")
        val mime = if (hasImage) imageDataUrl.substringAfter("data:").substringBefore(";base64,").ifBlank { "image/jpeg" } else ""
        val b64 = if (hasImage) imageDataUrl.substringAfter(";base64,") else ""

        when (providerKind) {
            "gemini" -> {
                val contents = bodyObj.optJSONArray("contents") ?: JSONArray().also { bodyObj.put("contents", it) }
                val gemRole = if (role == "assistant") "model" else "user"
                val newParts = JSONArray().apply {
                    put(JSONObject().put("text", text))
                    if (hasImage && b64.isNotEmpty()) {
                        put(JSONObject().put("inlineData", JSONObject().apply {
                            put("mimeType", mime)
                            put("data", b64)
                        }))
                    }
                }
                val last = if (contents.length() > 0) contents.optJSONObject(contents.length() - 1) else null
                if (last != null && last.optString("role") == gemRole) {
                    val lastParts = last.optJSONArray("parts") ?: JSONArray().also { last.put("parts", it) }
                    for (k in 0 until newParts.length()) {
                        lastParts.put(newParts.get(k))
                    }
                } else {
                    contents.put(JSONObject().apply {
                        put("role", gemRole)
                        put("parts", newParts)
                    })
                }
            }
            "anthropic" -> {
                val msgs = bodyObj.optJSONArray("messages") ?: JSONArray().also { bodyObj.put("messages", it) }
                val anthRole = if (role == "assistant") "assistant" else "user"
                val newBlocks = JSONArray().apply {
                    put(JSONObject().put("type", "text").put("text", text))
                    if (hasImage && b64.isNotEmpty()) {
                        put(JSONObject().apply {
                            put("type", "image")
                            put("source", JSONObject().apply {
                                put("type", "base64")
                                put("media_type", mime)
                                put("data", b64)
                            })
                        })
                    }
                }
                val last = if (msgs.length() > 0) msgs.optJSONObject(msgs.length() - 1) else null
                if (last != null && last.optString("role") == anthRole) {
                    val existing = last.opt("content")
                    val arr = if (existing is JSONArray) existing else JSONArray().apply {
                        val s = existing?.toString().orEmpty()
                        if (s.isNotBlank()) put(JSONObject().put("type", "text").put("text", s))
                    }
                    for (k in 0 until newBlocks.length()) arr.put(newBlocks.get(k))
                    last.put("content", arr)
                } else {
                    msgs.put(JSONObject().apply {
                        put("role", anthRole)
                        put("content", if (hasImage) newBlocks else text)
                    })
                }
            }
            else -> {
                val msgs = bodyObj.optJSONArray("messages") ?: JSONArray().also { bodyObj.put("messages", it) }
                val oaiRole = if (role == "assistant") "assistant" else "user"
                if (hasImage) {
                    val contentArr = JSONArray().apply {
                        put(JSONObject().put("type", "text").put("text", text))
                        put(JSONObject().apply {
                            put("type", "image_url")
                            put("image_url", JSONObject().apply {
                                put("url", imageDataUrl)
                                put("detail", "auto")
                            })
                        })
                    }
                    msgs.put(JSONObject().apply {
                        put("role", oaiRole)
                        put("content", contentArr)
                    })
                } else {
                    msgs.put(JSONObject().apply {
                        put("role", oaiRole)
                        put("content", text)
                    })
                }
            }
        }
    }

    private fun injectUserHintIntoBody(
        bodyObj: JSONObject,
        providerKind: String,
        hint: String,
        imageDataUrl: String = "",
    ) {
        val hasImage = imageDataUrl.startsWith("data:", ignoreCase = true) && imageDataUrl.contains(";base64,")
        val mime = if (hasImage) imageDataUrl.substringAfter("data:").substringBefore(";base64,").ifBlank { "image/jpeg" } else ""
        val b64 = if (hasImage) imageDataUrl.substringAfter(";base64,") else ""
        when (providerKind) {
            "gemini" -> {
                val contents = bodyObj.optJSONArray("contents") ?: return
                for (idx in contents.length() - 1 downTo 0) {
                    val item = contents.optJSONObject(idx) ?: continue
                    if (item.optString("role") == "user") {
                        val parts = item.optJSONArray("parts") ?: JSONArray().also { item.put("parts", it) }
                        if (hint.isNotBlank()) parts.put(JSONObject().apply { put("text", "\n\n$hint") })
                        if (hasImage && b64.isNotEmpty()) {
                            parts.put(JSONObject().put("inlineData", JSONObject().apply {
                                put("mimeType", mime)
                                put("data", b64)
                            }))
                        }
                        return
                    }
                }
                appendTurnToBody(bodyObj, providerKind, "user", hint, imageDataUrl)
            }
            "anthropic" -> {
                val msgs = bodyObj.optJSONArray("messages") ?: return
                for (idx in msgs.length() - 1 downTo 0) {
                    val item = msgs.optJSONObject(idx) ?: continue
                    if (item.optString("role") == "user") {
                        val c = item.opt("content")
                        if (c is JSONArray) {
                            if (hint.isNotBlank()) c.put(JSONObject().apply { put("type", "text"); put("text", "\n\n$hint") })
                            if (hasImage && b64.isNotEmpty()) {
                                c.put(JSONObject().apply {
                                    put("type", "image")
                                    put("source", JSONObject().apply {
                                        put("type", "base64")
                                        put("media_type", mime)
                                        put("data", b64)
                                    })
                                })
                            }
                        } else if (hasImage && b64.isNotEmpty()) {
                            val arr = JSONArray()
                            val prev = c?.toString().orEmpty()
                            val merged = listOf(prev, hint).filter { it.isNotBlank() }.joinToString("\n\n")
                            if (merged.isNotBlank()) arr.put(JSONObject().put("type", "text").put("text", merged))
                            arr.put(JSONObject().apply {
                                put("type", "image")
                                put("source", JSONObject().apply {
                                    put("type", "base64")
                                    put("media_type", mime)
                                    put("data", b64)
                                })
                            })
                            item.put("content", arr)
                        } else if (hint.isNotBlank()) {
                            item.put("content", "${c?.toString().orEmpty()}\n\n$hint".trim())
                        }
                        return
                    }
                }
                appendTurnToBody(bodyObj, providerKind, "user", hint, imageDataUrl)
            }
            else -> {
                val msgs = bodyObj.optJSONArray("messages") ?: return
                for (idx in msgs.length() - 1 downTo 0) {
                    val item = msgs.optJSONObject(idx) ?: continue
                    if (item.optString("role") == "user") {
                        val c = item.opt("content")
                        if (c is JSONArray) {
                            if (hint.isNotBlank()) c.put(JSONObject().apply { put("type", "text"); put("text", "\n\n$hint") })
                            if (hasImage) {
                                c.put(JSONObject().apply {
                                    put("type", "image_url")
                                    put("image_url", JSONObject().apply {
                                        put("url", imageDataUrl)
                                        put("detail", "auto")
                                    })
                                })
                            }
                        } else if (hasImage) {
                            val arr = JSONArray()
                            val prev = c?.toString().orEmpty()
                            val merged = listOf(prev, hint).filter { it.isNotBlank() }.joinToString("\n\n")
                            if (merged.isNotBlank()) arr.put(JSONObject().put("type", "text").put("text", merged))
                            arr.put(JSONObject().apply {
                                put("type", "image_url")
                                put("image_url", JSONObject().apply {
                                    put("url", imageDataUrl)
                                    put("detail", "auto")
                                })
                            })
                            item.put("content", arr)
                        } else if (hint.isNotBlank()) {
                            item.put("content", "${c?.toString().orEmpty()}\n\n$hint".trim())
                        }
                        return
                    }
                }
                appendTurnToBody(bodyObj, providerKind, "user", hint, imageDataUrl)
            }
        }
    }

    private fun parseReplyFromProviderBody(providerKind: String, respStr: String): String {
        return parseProviderResponseJson(providerKind, respStr).text
    }

    private fun checkAndFireNativeTimedWakes() {
        val wakes = FloatCompanionStore.getNativeTimedWakes(this)
        if (wakes.length() == 0) return
        val now = System.currentTimeMillis()
        for (i in 0 until wakes.length()) {
            val item = wakes.optJSONObject(i) ?: continue
            val id = item.optString("id")
            val fireAt = item.optLong("fireAt", 0L)
            if (id.isBlank() || fireAt <= 0L || fireAt > now) continue
            val sessionId = item.optString("sessionId")
            val legacySlotSource = "native_legacy_timed_wake"
            if (!FloatCompanionStore.tryClaimProactiveSlot(this, sessionId, legacySlotSource, 0L)) continue
            if (!firingTimedWakeIds.add(id)) {
                FloatCompanionStore.releaseProactiveSlot(this, sessionId, legacySlotSource, false)
                continue
            }

            FloatCompanionStore.removeNativeTimedWake(this, id)
            val characterId = item.optString("characterId")
            val charName = item.optString("charName").ifBlank { "Char" }
            val messagesJson = item.optString("messagesJson", "[]")
            val apiUrl = item.optString("apiUrl").trim()
            val apiKey = item.optString("apiKey").trim()
            val model = item.optString("model").trim()

            acquireTaskWakeLock(this)
            networkExecutor.execute {
                var succeeded = false
                try {
                    val reply = requestLlmWithPresetSnapshot(messagesJson, apiUrl, apiKey, model, sessionId)
                    if (reply.isNotBlank()) {
                        succeeded = true
                        val bundle = FloatCompanionStore.getNativeBgBundle(this)
                        val stickersMap = bundle.optJSONObject("petStickers")
                        val prefs = resolveSessionReplyPrefs(bundle, sessionId)
                        FloatCompanionStore.appendDeliveredWake(this, id, sessionId, characterId, reply)
                        val cleanedTurn = PetReplyParser.cleanNativeTurnForPrompt(
                            reply,
                            prefs.thinkingTag,
                            prefs.stripTexts,
                            prefs.outputRegexRules,
                        )
                        if (cleanedTurn.isNotBlank()) {
                            FloatCompanionStore.appendPendingNativeTurn(this, sessionId, "assistant", cleanedTurn, System.currentTimeMillis())
                        }
                        emitNativeReplyBubbles(
                            reply,
                            stickersMap,
                            showNotification = true,
                            charName = charName,
                            extraThinkingTag = prefs.thinkingTag,
                            stripTexts = prefs.stripTexts,
                            outputRegexRules = prefs.outputRegexRules,
                        )
                    }
                } finally {
                    FloatCompanionStore.releaseProactiveSlot(this, sessionId, legacySlotSource, succeeded)
                    finishBgTask(id)
                }
            }
        }
    }

    /** 直接原封不动发送由前端主聊天预设组装器生成的 messagesJson 快照，绝不瞎拼假提示词 */
    private fun requestLlmWithPresetSnapshot(
        messagesJson: String,
        overrideUrl: String,
        overrideKey: String,
        overrideModel: String,
        sessionId: String = "",
    ): String {
        val llm = FloatCompanionStore.getLlmConfig(this)
        val rawUrl = overrideUrl.ifBlank { llm.optString("apiUrl").trim() }
        val apiKey = overrideKey.ifBlank { llm.optString("apiKey").trim() }
        val model = overrideModel.ifBlank { llm.optString("model").trim() }
        if (rawUrl.isBlank() || model.isBlank()) return ""

        val messagesArr = runCatching { JSONArray(messagesJson) }.getOrNull() ?: return ""
        if (messagesArr.length() == 0) return ""

        if (sessionId.isNotBlank()) {
            val pending = FloatCompanionStore.getPendingNativeTurns(this, sessionId)
            if (pending.length() > 0) {
                val bundle = FloatCompanionStore.getNativeBgBundle(this)
                val prefs = resolveSessionReplyPrefs(bundle, sessionId)
                val pendingObjs = mutableListOf<JSONObject>()
                for (i in 0 until pending.length()) {
                    val t = pending.optJSONObject(i) ?: continue
                    val role = t.optString("role")
                    if (role != "user" && role != "assistant") continue
                    val rawTurnText = t.optString("text")
                    val text = if (role == "assistant") {
                        PetReplyParser.cleanNativeTurnForPrompt(
                            rawTurnText,
                            prefs.thinkingTag,
                            prefs.stripTexts,
                            prefs.outputRegexRules,
                        )
                    } else {
                        rawTurnText
                    }
                    if (text.isNotBlank()) {
                        pendingObjs.add(JSONObject().apply {
                            put("role", role)
                            put("content", text)
                        })
                    }
                }
                if (pendingObjs.isNotEmpty()) {
                    var insertAt = -1
                    for (j in 0 until messagesArr.length()) {
                        val m = messagesArr.optJSONObject(j) ?: continue
                        if (m.optString("role") == "system" && m.optString("content").contains("</shortTermMemory>")) {
                            insertAt = j
                            break
                        }
                    }
                    if (insertAt >= 0) {
                        val rebuilt = JSONArray()
                        for (j in 0 until insertAt) rebuilt.put(messagesArr.get(j))
                        for (p in pendingObjs) rebuilt.put(p)
                        for (j in insertAt until messagesArr.length()) rebuilt.put(messagesArr.get(j))
                        while (messagesArr.length() > 0) messagesArr.remove(messagesArr.length() - 1)
                        for (j in 0 until rebuilt.length()) messagesArr.put(rebuilt.get(j))
                    } else {
                        for (p in pendingObjs) messagesArr.put(p)
                    }
                }
            }
        }

        // 附加此刻真实手机状态到末尾（仅当允许陪伴读屏时）
        val floatForeground = MainActivity.isActivityForeground
        val screenUsable = !isScreenIdleNow()
        val appLine = buildCurrentAppPromptLine()
        val pausedReading = FloatCompanionStore.isPausedReading(this)
        val isPrivacy = !floatForeground && screenUsable && FloatCompanionStore.isPrivacyPackage(this, FloatAccessibilityService.currentPackage)
        if (!pausedReading && screenUsable) {
            FloatAccessibilityService.instance?.refreshScreenTextNow()
        }
        val hasFloating = screenUsable && FloatAccessibilityService.floatingApps.isNotEmpty()
        val hasRealContext = floatForeground || !screenUsable || hasFloating || FloatAccessibilityService.currentAppLabel.isNotBlank()
        if (!pausedReading && (!isPrivacy || hasFloating) && hasRealContext) {
            val txt = when {
                !screenUsable -> ""
                floatForeground -> FloatAccessibilityService.floatingScreenText.take(300)
                else -> FloatAccessibilityService.screenText.take(300)
            }
            val extraLines = buildFloatingAndBypassHintLines(screenUsable)
            val realHint = if (txt.isNotBlank()) {
                "<real_phone_context>\n$appLine$extraLines\n- 屏幕文字摘要：$txt\n</real_phone_context>"
            } else {
                "<real_phone_context>\n$appLine$extraLines\n</real_phone_context>"
            }
            messagesArr.put(JSONObject().apply {
                put("role", "system")
                put("content", realHint)
            })
        }

        val endpoint = when {
            rawUrl.endsWith("/chat/completions") -> rawUrl
            rawUrl.endsWith("/v1") -> "$rawUrl/chat/completions"
            else -> "${rawUrl.trimEnd('/')}/v1/chat/completions"
        }

        val bodyObj = JSONObject().apply {
            put("model", model)
            put("messages", messagesArr)
        }

        val reqBuilder = Request.Builder()
            .url(endpoint)
            .post(bodyObj.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
        if (apiKey.isNotBlank()) {
            reqBuilder.addHeader("Authorization", "Bearer $apiKey")
        }
        return runCatching {
            httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                if (!resp.isSuccessful) return ""
                val text = resp.body?.string().orEmpty()
                val json = JSONObject(text)
                json.optJSONArray("choices")
                    ?.optJSONObject(0)
                    ?.optJSONObject("message")
                    ?.optString("content")
                    ?.trim()
                    .orEmpty()
            }
        }.getOrElse { "" }
    }

    fun showWakeNotification(title: String, body: String) {
        runCatching {
            val nm = getSystemService(NotificationManager::class.java)
            val chId = "float_bg_notify"
            if (Build.VERSION.SDK_INT >= 26) {
                nm.createNotificationChannel(
                    NotificationChannel(chId, "后台通知", NotificationManager.IMPORTANCE_HIGH)
                )
            }
            val click = PendingIntent.getActivity(
                this, 0,
                Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = Notification.Builder(this, chId)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(click)
                .build()
            nm.notify((System.currentTimeMillis() % 100000).toInt(), notif)
        }
    }

    // ── 标准 MediaSession + 微弱静音保活 ──

    private fun initMediaSession() {
        runCatching {
            val session = MediaSession(this, "FloatKeepAliveSession")
            val state = PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE)
                .setState(PlaybackState.STATE_PLAYING, 0L, 1.0f)
                .build()
            session.setPlaybackState(state)
            session.setMetadata(
                MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, "Float 身旁陪伴")
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, "后台陪伴运行中")
                    .build()
            )
            session.isActive = true
            mediaSession = session
            isMediaSessionActive = true
        }.onFailure {
            isMediaSessionActive = false
        }
    }

    private fun startSilenceLoop() {
        runCatching {
            val p = MediaPlayer()
            p.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            val afd = resources.openRawResourceFd(R.raw.silence)
            p.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            afd.close()
            p.isLooping = true
            // 使用极微弱接近 0 的音量而非 0f，避免部分国产系统将纯零音频静音通道挂起；人耳不可闻
            p.setVolume(0.001f, 0.001f)
            // 息屏播放期间保持 CPU 唤醒，避免音频通道被系统挂起
            p.setWakeMode(applicationContext, PowerManager.PARTIAL_WAKE_LOCK)
            p.prepare()
            p.start()
            player = p
        }.onFailure {
            player = null
        }
    }

    private fun resolveIdleRuleIdForSession(bundle: JSONObject, sessionId: String): String {
        if (sessionId.isBlank()) return ""
        val bySession = bundle.optJSONObject("idleRuleIdsBySession")
        val direct = bySession?.optString(sessionId, "")?.trim().orEmpty()
        if (direct.isNotEmpty()) return direct
        val tasks = bundle.optJSONArray("tasks") ?: return ""
        for (i in 0 until tasks.length()) {
            val t = tasks.optJSONObject(i) ?: continue
            if (t.optString("kind") == "idle_reconnect" && t.optString("sessionId") == sessionId) {
                val r = t.optString("ruleId").trim()
                if (r.isNotEmpty()) return r
            }
        }
        return ""
    }

    private fun rewriteStaleSilenceMinutesInSuffix(
        bodyObj: JSONObject,
        providerKind: String,
        insertIdx: Int,
        actualMinutes: Long,
    ) {
        val key = if (providerKind == "gemini") "contents" else "messages"
        val arr = bodyObj.optJSONArray(key) ?: return
        val start = if (insertIdx >= 0 && insertIdx < arr.length()) insertIdx else 0
        val rx = Regex("""(距离你和[^。\n]*?上一次说话已经过了\s*)\d+(\s*分钟)""")
        fun patchText(raw: String): String =
            if (raw.contains("上一次说话已经过了")) rx.replace(raw) { m -> "${m.groupValues[1]}$actualMinutes${m.groupValues[2]}" } else raw

        for (i in start until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val contentKey = if (providerKind == "gemini") "parts" else "content"
            val c = item.opt(contentKey)
            if (c is String) {
                val updated = patchText(c)
                if (updated != c) item.put(contentKey, updated)
            } else if (c is JSONArray) {
                for (j in 0 until c.length()) {
                    val block = c.optJSONObject(j) ?: continue
                    if (block.isNull("text")) continue
                    val origText = block.opt("text") as? String ?: continue
                    val updated = patchText(origText)
                    if (updated != origText) block.put("text", updated)
                }
            }
        }
    }

    private fun readPersonalCloudCredentials(): Pair<String, String>? {
        val sp = getSharedPreferences("float_supabase", Context.MODE_PRIVATE)
        val url = sp.getString("url", "")?.trim()?.trimEnd('/') ?: ""
        val key = sp.getString("key", "")?.trim() ?: ""
        if (url.isBlank() || key.isBlank()) return null
        return Pair(url, key)
    }

    private fun sendPersonalCloudJobsRequest(method: String, payload: JSONObject) {
        val (url, key) = readPersonalCloudCredentials() ?: return
        val endpoint = "$url/functions/v1/ai-phone-push?action=jobs"
        val reqBody = payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
        val builder = Request.Builder()
            .url(endpoint)
            .header("x-ai-phone-service-key", key)
            .header("Content-Type", "application/json")
        when (method) {
            "PATCH" -> builder.patch(reqBody)
            "DELETE" -> builder.delete(reqBody)
            else -> return
        }
        runCatching {
            httpClient.newCall(builder.build()).enqueue(object : okhttp3.Callback {
                override fun onFailure(call: okhttp3.Call, e: java.io.IOException) {}
                override fun onResponse(call: okhttp3.Call, response: okhttp3.Response) {
                    response.close()
                }
            })
        }
    }

    /** 只要 APK 进程仍存活（含前台 WebView 运行时），每 45 秒为即将到期的待办云端兜底任务续租，避免云端在本地仍在线时抢跑 */
    private fun pulsePendingCloudBailoutLeases(now: Long) {
        if (now - lastCloudLeasePulseAt < 45_000L) return
        lastCloudLeasePulseAt = now
        val bundle = FloatCompanionStore.getNativeBgBundle(this)
        val tasks = bundle.optJSONArray("tasks") ?: return
        val seenKeys = mutableSetOf<String>()
        for (i in 0 until tasks.length()) {
            val item = tasks.optJSONObject(i) ?: continue
            val id = item.optString("id")
            val fireAt = item.optLong("fireAt", 0L)
            val bailoutKey = item.optString("bailoutTriggerKey", "")
            if (id.isBlank() || bailoutKey.isBlank() || fireAt <= 0L) continue
            if (fireAt > now + 180_000L) continue
            if (completedBgTaskIds.contains(id) || FloatCompanionStore.hasCompletedBgTask(this, id)) continue
            if (seenKeys.add(bailoutKey)) {
                extendCloudBailoutLeaseAsync(bailoutKey)
            }
        }
    }

    /** 原生刚接手执行某条主动任务时，先给个人云同一预约续命推迟 90 秒，防止原生生成期间云端 15 秒抢跑撞车 */
    private fun extendCloudBailoutLeaseAsync(triggerKey: String) {
        if (triggerKey.isBlank()) return
        sendPersonalCloudJobsRequest("PATCH", JSONObject().put("triggerKey", triggerKey))
    }

    /** 桌宠小窗由用户发消息时，同步撤销个人云上带着旧历史快照的冷场重连和追问兜底 */
    private fun cancelCloudIdleAndFollowUpForPetChatAsync(sessionId: String, idleRuleId: String) {
        if (sessionId.isNotBlank()) {
            sendPersonalCloudJobsRequest("DELETE", JSONObject().put("triggerPrefix", "followup:$sessionId:"))
        }
        if (idleRuleId.isNotBlank()) {
            sendPersonalCloudJobsRequest("DELETE", JSONObject().put("triggerPrefix", "idle:$idleRuleId:"))
        }
    }

    /** 原生后台先发出主动消息时，异步撤销个人云同一预约，避免十余秒后云端离线推送重复补发 */
    private fun cancelCloudBailoutForNativeTask(
        kind: String,
        taskId: String,
        ruleId: String,
        sessionId: String,
    ) {
        val payload = JSONObject()
        when (kind) {
            "timed_wake", "schedule_reminder" -> payload.put("triggerKey", taskId)
            "idle_reconnect" -> if (ruleId.isNotBlank()) payload.put("triggerPrefix", "idle:$ruleId:") else return
            "follow_up" -> if (sessionId.isNotBlank()) payload.put("triggerPrefix", "followup:$sessionId:") else return
            else -> return
        }
        sendPersonalCloudJobsRequest("DELETE", payload)
    }

    // ── 通知 ──

    private fun createChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CH, "Float 媒体保活与桌宠", NotificationManager.IMPORTANCE_LOW)
        )
    }

    private fun buildNotif(text: String): Notification {
        val builder = Notification.Builder(this, CH)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Float 小手机")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(
                PendingIntent.getActivity(
                    this, 0,
                    Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_IMMUTABLE,
                )
            )
        mediaSession?.let { session ->
            builder.style = Notification.MediaStyle().setMediaSession(session.sessionToken)
        }
        return builder.build()
    }
}
