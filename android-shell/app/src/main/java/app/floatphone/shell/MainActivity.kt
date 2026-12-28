package app.floatphone.shell

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.Gravity
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * Float 小手机安卓壳：全屏 WebView 直接加载线上站点。
 * 网页每次部署即时生效，本壳只负责原生能力（推送长连接、文件上下行、外链）。
 */
class MainActivity : AppCompatActivity() {

    companion object {
        val SITE_URL: String = BuildConfig.SITE_URL
        const val VERSION = "1.0.0"
        /** 来电接听等场景的站内深链（必须以 SITE_URL 开头，否则忽略） */
        const val EXTRA_OPEN_URL = "open_url"
        /** 供 PushService（前台服务、无 Activity 上下文）往 WebView 投递 JS，
         *  例如收到 Realtime 广播弹通知后，触发前端拉取 outbox 合并进聊天。 */
        var webViewRef: WebView? = null
        /** Activity 真实前后台状态：KeepAliveService 刚被拉起时用它初始化，避免误判成"在后台" */
        @Volatile var isActivityForeground: Boolean = false
    }

    private lateinit var webView: WebView
    private var bleBridge: FloatBleBridge? = null
    private var companionBridge: FloatCompanionBridge? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        val data = result.data?.data
        callback.onReceiveValue(if (data != null) arrayOf(data) else emptyArray())
    }

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) PushService.start(this)
    }

    private val stepPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) KeepAliveService.instance?.ensureStepSensorRegistered()
    }

    fun requestStepCounterPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runOnUiThread {
                if (checkSelfPermission(Manifest.permission.ACTIVITY_RECOGNITION) != PackageManager.PERMISSION_GRANTED) {
                    stepPermissionLauncher.launch(Manifest.permission.ACTIVITY_RECOGNITION)
                } else {
                    KeepAliveService.instance?.ensureStepSensorRegistered()
                }
            }
        }
    }

    // 网页侧 getUserMedia（通话按住说话、语音条录音、视频通话摄像头）触发的
    // WebView 权限请求：先要系统运行时权限，拿到后再转授给页面。
    // 不实现 onPermissionRequest 时 WebView 会静默拒绝，页面永远拿不到麦克风。
    private var pendingWebPermissionRequest: android.webkit.PermissionRequest? = null

    private val webPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        val request = pendingWebPermissionRequest ?: return@registerForActivityResult
        pendingWebPermissionRequest = null
        val granted = request.resources.filter { resource ->
            webResourcePermissions(resource).all {
                ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
            }
        }
        if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
    }

    private fun webResourcePermissions(resource: String): List<String> = when (resource) {
        android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE -> listOf(Manifest.permission.RECORD_AUDIO)
        android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE -> listOf(Manifest.permission.CAMERA)
        else -> emptyList()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        // 进入 edge-to-edge 后再运行时补一次 adjustResize：manifest 里写的那次是在进入 edge-to-edge
        // 之前生效的，会被 setDecorFitsSystemWindows(false) 盖掉，导致键盘弹出时布局视口不缩、
        // 输入栏追不上键盘。roche 的壳就是在 applyImmersiveFullscreen() 之后补这一句的。
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        // 音量键默认调媒体流：WebView 里的语音条/TTS 都走媒体流播放，
        // 不设的话短音频没在播时按键调的是铃声，用户感觉"音量键无效、声音巨大"
        volumeControlStream = AudioManager.STREAM_MUSIC

        webView = WebView(this)
        webViewRef = webView
        // 把键盘高度落成「容器」的底部内边距：容器变矮 → WebView 变矮 → 网页的布局视口随之
        // 原生收窄，输入栏自动贴合键盘，不需要 JS 搬整个界面（那套 --mobile-keyboard-lift
        // 既卡、又因键盘升降是动画而时序敏感，实测会随机差几十像素）。
        //
        // 关键：绝不能直接给 WebView 设 setOnApplyWindowInsetsListener —— 那是单监听器 API，
        // 会顶掉 WebView 自己（Chromium）的监听，Chrome 从此收不到 IME → visualViewport 不再
        // 缩水、网页彻底不知道键盘存在（实测 vv 从 534 变成 904）。所以监听设在**外层容器**上。
        // 同时把 inset 标记为已消费：否则子 WebView 会再按 IME 收缩一次，等于重复扣一次键盘高度。
        // （沉浸式下状态栏/导航栏本就隐藏，消费掉它们对页面没有影响。）
        val container = FrameLayout(this)
        container.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        setContentView(container)
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            view.setPadding(0, 0, 0, imeBottom)
            WindowInsetsCompat.CONSUMED
        }
        // 一进界面就沉浸（不等 onWindowFocusChanged），避免初始一帧露出状态栏/导航栏
        window.decorView.post { hideSystemBars() }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            userAgentString = "$userAgentString FloatShell/$VERSION"
            // 允许 HTTPS 页面请求 HTTP 子资源。Chrome 浏览器对 127.0.0.1/localhost 有混合内容豁免，
            // 但 WebView 不做该豁免——不放开的话，GGateway 这类本机反代（http://127.0.0.1:18080）
            // 会被直接拦截，fetch 报 "Failed to fetch"。壳只加载自家 HTTPS 站点，风险可控。
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)

        val ble = FloatBleBridge(this, webView)
        val companion = FloatCompanionBridge(this, webView)
        bleBridge = ble
        companionBridge = companion
        webView.addJavascriptInterface(ShellBridge(), "AndroidShell")
        webView.addJavascriptInterface(ble, "FloatBle")
        webView.addJavascriptInterface(FloatKeepAliveJs(), "FloatKeepAlive")
        webView.addJavascriptInterface(companion, "FloatCompanion")
        requestBlePermissions()
        // 本地保活（无需登录/网络）
        KeepAliveService.start(this)
        // 离线推送：需要就自动启动（连上由前端喂给壳的 Supabase 配置）
        ensurePushService()

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                val scheme = url.scheme ?: return false
                // 站内导航留在壳里；http(s) 外链和自定义协议（shortcuts:// 等）交给系统
                if (scheme == "http" || scheme == "https") {
                    if (url.host == Uri.parse(SITE_URL).host) return false
                    return runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, url)); true
                    }.getOrDefault(true)
                }
                return runCatching {
                    startActivity(Intent(Intent.ACTION_VIEW, url)); true
                }.getOrDefault(true)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: android.webkit.PermissionRequest) {
                val supported = request.resources.filter { webResourcePermissions(it).isNotEmpty() }
                if (supported.isEmpty()) { request.deny(); return }
                val missing = supported.flatMap { webResourcePermissions(it) }
                    .distinct()
                    .filter { ContextCompat.checkSelfPermission(this@MainActivity, it) != PackageManager.PERMISSION_GRANTED }
                if (missing.isEmpty()) { request.grant(supported.toTypedArray()); return }
                if (pendingWebPermissionRequest != null) { request.deny(); return }
                pendingWebPermissionRequest = request
                webPermissionLauncher.launch(missing.toTypedArray())
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                filePathCallback?.onReceiveValue(emptyArray())
                filePathCallback = callback
                return runCatching {
                    fileChooserLauncher.launch(params.createIntent()); true
                }.getOrElse {
                    filePathCallback = null; false
                }
            }
        }

        // 备份导出等下载：交给系统下载管理器，落到公共下载目录
        webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            runCatching {
                if (url.startsWith("blob:") || url.startsWith("data:")) {
                    // blob/data 由页面内 JS 触发的 a[download] 处理；提示用户等待
                    Toast.makeText(this, "正在导出…", Toast.LENGTH_SHORT).show()
                    return@DownloadListener
                }
                val request = DownloadManager.Request(Uri.parse(url)).apply {
                    addRequestHeader("User-Agent", userAgent)
                    addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS,
                        android.webkit.URLUtil.guessFileName(url, contentDisposition, mimeType),
                    )
                }
                (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
                Toast.makeText(this, "已开始下载到「下载」目录", Toast.LENGTH_SHORT).show()
            }
        })

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
            }
        })

        // 冷启动带深链（如来电接听）直接加载目标；否则加载首页
        webView.loadUrl(consumeOpenUrl(intent) ?: SITE_URL)
    }

    /** singleTask：App 已在运行时（如全屏来电页接听）通过 onNewIntent 送达深链 */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val target = consumeOpenUrl(intent) ?: return
        // SPA 已加载：loadUrl 到同页 hash 只触发 hashchange，不会整页重载
        webView.loadUrl(target)
    }

    private fun consumeOpenUrl(intent: Intent?): String? {
        val target = intent?.getStringExtra(EXTRA_OPEN_URL) ?: return null
        intent.removeExtra(EXTRA_OPEN_URL)
        return target.takeIf { it.startsWith(SITE_URL) }
    }

    private fun ensurePushService() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            PushService.start(this)
        }
    }

    private fun requestBlePermissions() {
        val perms = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 31) {
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED)
                perms.add(Manifest.permission.BLUETOOTH_SCAN)
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED)
                perms.add(Manifest.permission.BLUETOOTH_CONNECT)
        } else if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            perms.add(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (perms.isNotEmpty()) requestPermissions(perms.toTypedArray(), 4001)
    }

    // 悬浮窗权限：未授权时引导用户去系统设置打开（才能显示系统悬浮球）
    private fun requestOverlayPermission() {
        if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(this)) {
            runCatching {
                startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:$packageName"),
                    ),
                )
            }
        }
    }

    /** 网页 JS 桥 `window.FloatKeepAlive`：启停保活服务（内含本地静音 + 悬浮球）。 */
    private inner class FloatKeepAliveJs {
        @android.webkit.JavascriptInterface
        fun start() {
            KeepAliveService.start(this@MainActivity)
        }
        @android.webkit.JavascriptInterface
        fun stop() {
            KeepAliveService.stop(this@MainActivity)
        }
        @android.webkit.JavascriptInterface
        fun status(): String = if (KeepAliveService.instance != null) "running" else "stopped"
        @android.webkit.JavascriptInterface
        fun showBall() {
            KeepAliveService.instance?.showBall()
            requestOverlayPermission()
        }
        @android.webkit.JavascriptInterface
        fun hideBall() {
            KeepAliveService.instance?.hideBall()
        }
    }

    // ── 沉浸式全屏：隐藏状态栏 + 导航栏，让 float 全屏沉浸 ──
    // 软键盘(IME)弹出不依赖系统栏，沉浸对输入无影响；网页放歌/语音也不受影响。
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    override fun onStart() {
        super.onStart()
        isActivityForeground = true
        KeepAliveService.instance?.setAppForeground(true)
    }

    override fun onPause() {
        webView.evaluateJavascript("window.__onFloatPauseSync && window.__onFloatPauseSync();", null)
        webView.onPause()
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        isActivityForeground = false
        KeepAliveService.instance?.setAppForeground(false)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        isActivityForeground = true
        KeepAliveService.instance?.setAppForeground(true)
        hideSystemBars()
        webView.post {
            webView.evaluateJavascript("window.__onFloatResumeSync && window.__onFloatResumeSync();", null)
        }
    }

    private fun hideSystemBars() {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun onDestroy() {
        CookieManager.getInstance().flush()
        bleBridge?.destroy()
        companionBridge?.destroy()
        bleBridge = null
        companionBridge = null
        if (webViewRef === webView) webViewRef = null
        webView.destroy()
        super.onDestroy()
    }

    /** 暴露给网页的原生桥（网页侧可用 window.AndroidShell 特性检测壳环境）。 */
    inner class ShellBridge {
        @JavascriptInterface
        fun getVersion(): String = VERSION

        /**
         * 网页把「在 float 设置里配好的 Supabase」(url + key) 推给壳，
         * 壳存进 SharedPreferences，PushService 优先用它连 Realtime——
         * 这样离线推送用的是你前端配的数据库，不依赖服务器环境变量。
         */
        @JavascriptInterface
        fun recordSupabase(url: String, key: String) {
            runCatching {
                getSharedPreferences("float_supabase", 0)
                    .edit()
                    .putString("url", (url ?: "").trim())
                    .putString("key", (key ?: "").trim())
                    .apply()
            }
        }

        /**
         * 网页下载 Blob（前端把文件转成 base64 传过来）。壳里 WebView 不会把
         * blob:/data: 交回浏览器下载，必须由原生解码后写进公共「下载」目录，
         * 否则所有 from-Blob 的导出（备份/主题/预设/音乐/报告等）在 APK 里全丢。
         */
        @JavascriptInterface
        fun downloadBlob(base64: String, filename: String, mimeType: String) {
            try {
                val safeName = android.webkit.URLUtil.guessFileName(
                    filename ?: "download",
                    null,
                    if (!mimeType.isNullOrBlank()) mimeType else "application/octet-stream",
                )
                val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                if (!dir.exists()) dir.mkdirs()
                val outFile = java.io.File(dir, safeName)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    // Android 10+：用 MediaStore 写公共 Downloads，无需任何存储权限
                    val values = android.content.ContentValues().apply {
                        put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                        put(android.provider.MediaStore.MediaColumns.MIME_TYPE, if (!mimeType.isNullOrBlank()) mimeType else "application/octet-stream")
                        put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    }
                    val resolver = this@MainActivity.contentResolver
                    val uri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    if (uri != null) {
                        resolver.openOutputStream(uri)?.use { it.write(bytes) }
                    } else {
                        outFile.writeBytes(bytes)
                    }
                } else {
                    // Android 9 及以下：直接写公共下载目录（Manifest 已带 WRITE_EXTERNAL_STORAGE）
                    outFile.writeBytes(bytes)
                }
                runOnUiThread {
                    Toast.makeText(this@MainActivity, "已保存到「下载」目录：$safeName", Toast.LENGTH_LONG).show()
                }
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                    runCatching {
                        @Suppress("DEPRECATION")
                        this@MainActivity.sendBroadcast(Intent(Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, Uri.fromFile(outFile)))
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    try {
                        Toast.makeText(this@MainActivity, "下载失败：${e.message}", Toast.LENGTH_LONG).show()
                    } catch (_: Exception) { /* 忽略 */ }
                }
            }
        }

        /**
         * 后台推送：网页在后台收到 char 新消息时调用，用安卓原生通道弹系统通知。
         * 不依赖浏览器 Notification API / ServiceWorker / Supabase。
         */
        @JavascriptInterface
        fun showNotification(title: String, body: String, tag: String?) {
            try {
                val nm = this@MainActivity.getSystemService(android.app.NotificationManager::class.java)
                val channelId = "float_bg_notify"
                if (Build.VERSION.SDK_INT >= 26) {
                    nm.createNotificationChannel(
                        android.app.NotificationChannel(channelId, "后台通知", android.app.NotificationManager.IMPORTANCE_HIGH)
                    )
                }
                val click = android.app.PendingIntent.getActivity(
                    this@MainActivity, 0,
                    Intent(this@MainActivity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    android.app.PendingIntent.FLAG_IMMUTABLE,
                )
                val notif = android.app.Notification.Builder(this@MainActivity, channelId)
                    .setSmallIcon(R.drawable.ic_stat)
                    .setContentTitle(title ?: "")
                    .setContentText(body ?: "")
                    .setAutoCancel(true)
                    .setContentIntent(click)
                    .build()
                val id = (tag?.hashCode() ?: (System.currentTimeMillis() % 100000).toInt())
                nm.notify(id, notif)
            } catch (e: Exception) {
                // ignore
            }
        }

        /** 打开本应用的系统设置页（引导用户关电池限制、开自启动）。 */
        @JavascriptInterface
        fun openAppSettings() {
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }

        /** 请求忽略电池优化（保活关键一步）。 */
        @SuppressLint("BatteryLife")
        @JavascriptInterface
        fun requestIgnoreBatteryOptimization() {
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }

        // ── 原生全量防丢保险箱桥接（存储于 filesDir/float_vault，独立于系统 WebView 缓存） ──

        @JavascriptInterface
        fun vaultGetSummaryJson(): String = NativeVaultStore.getSummaryJson(this@MainActivity)

        @JavascriptInterface
        fun vaultBeginWrite(): Boolean = NativeVaultStore.beginWrite(this@MainActivity)

        @JavascriptInterface
        fun vaultHasSource(sourceKey: String): Boolean =
            NativeVaultStore.hasSource(this@MainActivity, sourceKey)

        @JavascriptInterface
        fun vaultHasMedia(ref: String): Boolean =
            NativeVaultStore.hasMedia(this@MainActivity, ref)

        @JavascriptInterface
        fun vaultBeginSourceWrite(sourceKey: String): String =
            NativeVaultStore.beginSourceWrite(this@MainActivity, sourceKey)

        @JavascriptInterface
        fun vaultAppendSourceChunk(handleId: String, utf8Chunk: String): Boolean =
            NativeVaultStore.appendSourceChunk(handleId, utf8Chunk)

        @JavascriptInterface
        fun vaultFinishSourceWrite(handleId: String): Boolean =
            NativeVaultStore.finishSourceWrite(handleId)

        @JavascriptInterface
        fun vaultBeginMediaWrite(ref: String): Boolean =
            NativeVaultStore.beginMediaWrite(this@MainActivity, ref)

        @JavascriptInterface
        fun vaultAppendMediaChunk(ref: String, base64Chunk: String): Boolean =
            NativeVaultStore.appendMediaChunk(ref, base64Chunk)

        @JavascriptInterface
        fun vaultFinishMediaWrite(ref: String): Boolean =
            NativeVaultStore.finishMediaWrite(ref)

        @JavascriptInterface
        fun vaultCommitManifest(manifestJson: String, force: Boolean): String =
            NativeVaultStore.commitManifest(this@MainActivity, manifestJson, force)

        @JavascriptInterface
        fun vaultReadManifestJson(): String =
            NativeVaultStore.readManifestJson(this@MainActivity)

        @JavascriptInterface
        fun vaultReadSourceOpen(sourceKey: String): String =
            NativeVaultStore.readSourceOpen(this@MainActivity, sourceKey)

        @JavascriptInterface
        fun vaultReadSourceChunk(handleId: String, maxChars: Int): String =
            NativeVaultStore.readSourceChunk(handleId, maxChars)

        @JavascriptInterface
        fun vaultReadSourceClose(handleId: String) {
            NativeVaultStore.readSourceClose(handleId)
        }

        @JavascriptInterface
        fun vaultReadMediaOpen(ref: String): String =
            NativeVaultStore.readMediaOpen(this@MainActivity, ref)

        @JavascriptInterface
        fun vaultReadMediaChunk(handleId: String, maxBytes: Int): String =
            NativeVaultStore.readMediaChunk(handleId, maxBytes)

        @JavascriptInterface
        fun vaultReadMediaClose(handleId: String) {
            NativeVaultStore.readMediaClose(handleId)
        }
    }
}
