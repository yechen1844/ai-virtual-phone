package app.floatphone.shell

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.AnimatedImageDrawable
import android.graphics.drawable.GradientDrawable
import java.nio.ByteBuffer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject

/**
 * 系统级桌宠悬浮窗控制器（运行在 KeepAliveService 中）：
 *  - 极简圆形桌宠头像（支持拖拽移动、状态指示灯）
 *  - 头顶极简磨砂质感气泡弹窗
 *  - 可拖拽的「迷你直聊面板」（顶部栏支持拖动定位，无 emoji 极简卡片风格）
 *  - 应用约定锁定全屏拦截遮罩
 */
class FloatPetOverlay(
    private val context: Context,
    private val onBeforeOpenChatPanel: (() -> Unit)? = null,
    private val onSendChatMessage: (text: String, includeScreen: Boolean) -> Unit,
    private val onEmergencyBypassGranted: ((pkg: String, label: String, result: FloatCompanionStore.BypassGrantResult) -> Unit)? = null,
) {
    private val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val mainHandler = Handler(Looper.getMainLooper())

    private var petRootView: View? = null
    private var petLayoutParams: WindowManager.LayoutParams? = null
    private var avatarView: ImageView? = null
    private var statusDotView: View? = null

    private var bubbleView: View? = null
    private var bubbleStackContainer: LinearLayout? = null
    private val bubbleBatchRunnables = mutableListOf<Runnable>()
    private val hideBubbleRunnable = Runnable { hideBubble() }

    private var chatPanelView: View? = null
    private var chatPanelLp: WindowManager.LayoutParams? = null
    private var chatHistoryContainer: LinearLayout? = null
    private var chatScrollView: ScrollView? = null
    private var chatInputView: EditText? = null
    private var chatSendBtn: Button? = null
    private var previewBoxView: LinearLayout? = null
    private var previewTextView: TextView? = null
    private var includeScreenCheck: Boolean = true

    private var gateOverlayView: View? = null

    data class PetBubbleItem(
        val isUser: Boolean,
        val original: String,
        val translated: String = "",
        val imageUrl: String = "",
        val emoji: String = "",
    )

    private val recentMessages = mutableListOf<PetBubbleItem>()
    private val stickerBytesCache = mutableMapOf<String, ByteArray>()
    private val imageExecutor = java.util.concurrent.Executors.newCachedThreadPool()

    private var petName: String = "Char"
    private var petAvatarBitmap: Bitmap? = null
    private var isForegroundVisible = false

    private var isReplying: Boolean = false
    private var typingStep: Int = 0
    private var typingBubbleTextView: TextView? = null
    private var typingAnimRunnable: Runnable? = null
    private val replySafetyTimeoutRunnable = Runnable { setReplyingState(false) }

    fun setAppForeground(isForeground: Boolean) {
        isForegroundVisible = isForeground
        mainHandler.post {
            val config = runCatching { JSONObject(FloatCompanionStore.getPetConfigJson(context)) }.getOrNull()
            val petEnabled = config?.optBoolean("enabled", true) ?: true
            if (isForeground) {
                hideAllPetUi()
            } else if (petEnabled) {
                showPet()
            }
        }
    }

    fun refreshConfig() {
        mainHandler.post {
            val raw = FloatCompanionStore.getPetConfigJson(context)
            val cfg = runCatching { JSONObject(raw) }.getOrNull() ?: JSONObject()
            petName = cfg.optString("charName", "Char").ifBlank { "Char" }
            val avatarB64 = cfg.optString("avatarBase64", "")
            if (avatarB64.isNotBlank()) {
                runCatching {
                    val pure = avatarB64.substringAfter("base64,", avatarB64)
                    val bytes = Base64.decode(pure, Base64.DEFAULT)
                    petAvatarBitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                }
            }
            updateAvatarAppearance()
            if (!isForegroundVisible) {
                if (cfg.optBoolean("enabled", true)) showPet() else hideAllPetUi()
            }
        }
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), context.resources.displayMetrics).toInt()

    private fun overlayType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else
            @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE

    @SuppressLint("ClickableViewAccessibility")
    fun showPet() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) return
        if (petRootView != null) {
            updateAvatarAppearance()
            return
        }

        val size = dp(56)
        val lp = WindowManager.LayoutParams(
            size,
            size,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = context.resources.displayMetrics.widthPixels - size - dp(14)
            y = dp(240)
        }

        val container = FrameLayout(context)
        val img = ImageView(context).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#FFFFFF"))
                setStroke(dp(2), Color.parseColor("#E5E7EB"))
            }
            clipToOutline = true
            elevation = dp(4).toFloat()
        }
        val dot = View(context).apply {
            visibility = View.GONE
        }

        container.addView(img, FrameLayout.LayoutParams(size, size))
        val dotSize = dp(12)
        container.addView(
            dot,
            FrameLayout.LayoutParams(dotSize, dotSize, Gravity.BOTTOM or Gravity.END).apply {
                setMargins(0, 0, dp(2), dp(2))
            },
        )

        var downRawX = 0f
        var downRawY = 0f
        var startX = 0
        var startY = 0
        var panelStartX = 0
        var panelStartY = 0
        var moved = false

        container.setOnTouchListener { v, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = e.rawX
                    downRawY = e.rawY
                    startX = lp.x
                    startY = lp.y
                    panelStartX = chatPanelLp?.x ?: 0
                    panelStartY = chatPanelLp?.y ?: 0
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (e.rawX - downRawX).toInt()
                    val dy = (e.rawY - downRawY).toInt()
                    if (kotlin.math.abs(dx) > 10 || kotlin.math.abs(dy) > 10) moved = true
                    lp.x = startX + dx
                    lp.y = startY + dy
                    runCatching { wm.updateViewLayout(v, lp) }
                    val panel = chatPanelView
                    val pLp = chatPanelLp
                    if (panel != null && pLp != null) {
                        pLp.x = panelStartX + dx
                        pLp.y = panelStartY + dy
                        runCatching { wm.updateViewLayout(panel, pLp) }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) {
                        toggleChatPanel()
                    }
                    true
                }
                else -> false
            }
        }

        petRootView = container
        petLayoutParams = lp
        avatarView = img
        statusDotView = dot
        updateAvatarAppearance()

        runCatching { wm.addView(container, lp) }.onFailure {
            petRootView = null
        }
    }

    private fun updateAvatarAppearance() {
        val img = avatarView ?: return
        val dot = statusDotView
        val pausedReading = FloatCompanionStore.isPausedReading(context)
        val quiet = FloatCompanionStore.isInQuietPeriod(context)

        val bmp = petAvatarBitmap
        if (bmp != null) {
            img.setImageBitmap(bmp)
        } else {
            img.setImageResource(R.drawable.appicon)
        }
        img.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#FFFFFF"))
            setStroke(
                dp(if (isReplying) 3 else 2),
                Color.parseColor(if (isReplying) "#EC4899" else "#E5E7EB"),
            )
        }
        img.alpha = if (pausedReading) 0.52f else 1.0f

        if (dot != null) {
            when {
                isReplying -> {
                    dot.background = GradientDrawable().apply {
                        shape = GradientDrawable.OVAL
                        setColor(Color.parseColor("#EC4899"))
                        setStroke(dp(2), Color.WHITE)
                    }
                    dot.visibility = View.VISIBLE
                }
                pausedReading -> {
                    dot.background = GradientDrawable().apply {
                        shape = GradientDrawable.OVAL
                        setColor(Color.parseColor("#6B7280"))
                        setStroke(dp(2), Color.WHITE)
                    }
                    dot.visibility = View.VISIBLE
                }
                quiet -> {
                    dot.background = GradientDrawable().apply {
                        shape = GradientDrawable.OVAL
                        setColor(Color.parseColor("#F59E0B"))
                        setStroke(dp(2), Color.WHITE)
                    }
                    dot.visibility = View.VISIBLE
                }
                else -> dot.visibility = View.GONE
            }
        }
    }

    private fun runOnUi(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
    }

    /** 切换“正在等待 AI 回复”视觉动画（迷你聊天框动态省略号气泡 + 桌宠头像呼吸光环） */
    fun setReplyingState(waiting: Boolean) {
        runOnUi {
            mainHandler.removeCallbacks(replySafetyTimeoutRunnable)
            typingAnimRunnable?.let { mainHandler.removeCallbacks(it) }
            typingAnimRunnable = null

            isReplying = waiting
            if (!waiting) {
                typingStep = 0
                avatarView?.animate()?.cancel()
                avatarView?.scaleX = 1f
                avatarView?.scaleY = 1f
                statusDotView?.alpha = 1f
                chatSendBtn?.text = "发送"
                updateAvatarAppearance()
                refreshChatHistoryUi()
                return@runOnUi
            }

            mainHandler.postDelayed(replySafetyTimeoutRunnable, 720_000L)
            updateAvatarAppearance()
            refreshChatHistoryUi()

            val tick = object : Runnable {
                override fun run() {
                    if (!isReplying) return
                    typingStep = (typingStep + 1) % 3
                    val dots = when (typingStep) {
                        0 -> "·"
                        1 -> "··"
                        else -> "···"
                    }
                    typingBubbleTextView?.text = "$petName 正在回复 $dots"
                    chatSendBtn?.text = dots

                    val scale = if (typingStep % 2 == 0) 1.06f else 0.96f
                    avatarView?.animate()?.scaleX(scale)?.scaleY(scale)?.setDuration(360)?.start()
                    statusDotView?.alpha = if (typingStep % 2 == 0) 1.0f else 0.45f

                    mainHandler.postDelayed(this, 420L)
                }
            }
            typingAnimRunnable = tick
            tick.run()
        }
    }

    fun hideAllPetUi() {
        mainHandler.removeCallbacks(replySafetyTimeoutRunnable)
        typingAnimRunnable?.let { mainHandler.removeCallbacks(it) }
        typingAnimRunnable = null
        isReplying = false
        typingBubbleTextView = null
        hideBubble()
        hideChatPanel()
        petRootView?.let { runCatching { wm.removeView(it) } }
        petRootView = null
        avatarView = null
        statusDotView = null
    }

    /** 截屏前瞬时隐身悬浮窗，避免把桌宠和聊天框自己截进画面 */
    fun setTemporarilyHidden(hidden: Boolean) {
        mainHandler.post {
            val vis = if (hidden) View.INVISIBLE else View.VISIBLE
            petRootView?.visibility = vis
            bubbleView?.visibility = vis
            chatPanelView?.visibility = vis
        }
    }

    /** 桌宠头顶/侧边弹出一条聊天或吐槽气泡 */
    fun showBubble(text: String, autoHideMs: Long = 7500L) {
        if (isForegroundVisible) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) return
        val item = PetBubbleItem(false, text)
        mainHandler.post {
            appendHistory(false, text, "")
            if (chatPanelView != null) {
                refreshChatHistoryUi()
                return@post
            }
            showFloatingBubbles(listOf(item), autoHideMs)
        }
    }

    fun hideBubble() {
        mainHandler.removeCallbacks(hideBubbleRunnable)
        bubbleBatchRunnables.forEach { mainHandler.removeCallbacks(it) }
        bubbleBatchRunnables.clear()
        bubbleView?.let { runCatching { wm.removeView(it) } }
        bubbleView = null
        bubbleStackContainer = null
    }

    fun toggleChatPanel() {
        if (chatPanelView != null) hideChatPanel() else showChatPanel()
    }

    private fun computeChatPanelOrigin(panelWidthPx: Int): Pair<Int, Int> {
        val dm = context.resources.displayMetrics
        val screenW = dm.widthPixels
        val screenH = dm.heightPixels
        val ballLp = petLayoutParams
        val ballSize = dp(56)
        if (ballLp == null) {
            return (screenW - panelWidthPx) / 2 to dp(76)
        }
        val ballCenterX = ballLp.x + ballSize / 2
        val x = if (ballCenterX > screenW / 2) {
            (ballLp.x + ballSize - panelWidthPx).coerceIn(dp(8), (screenW - panelWidthPx - dp(8)).coerceAtLeast(dp(8)))
        } else {
            ballLp.x.coerceIn(dp(8), (screenW - panelWidthPx - dp(8)).coerceAtLeast(dp(8)))
        }
        val estPanelH = dp(240)
        val y = if (ballLp.y > screenH * 0.55f) {
            (ballLp.y - estPanelH - dp(8)).coerceAtLeast(dp(32))
        } else {
            (ballLp.y + ballSize + dp(8)).coerceAtMost((screenH - estPanelH - dp(24)).coerceAtLeast(dp(32)))
        }
        return x to y
    }

    private fun refreshScreenPreviewContent() {
        val tv = previewTextView ?: return
        val svc = FloatAccessibilityService.instance
        if (FloatCompanionStore.isPausedReading(context)) {
            tv.text = "当前为「走神中」，暂时不会读取屏幕内容。"
            return
        }
        if (svc == null) {
            tv.text = "无障碍服务未连接，请先在系统设置开启无障碍。"
            return
        }
        svc.refreshScreenTextNow()
        val pkg = FloatAccessibilityService.currentPackage
        val label = FloatAccessibilityService.currentAppLabel.ifBlank { pkg.ifBlank { "未知应用" } }
        val isPrivacy = pkg.isNotBlank() && FloatCompanionStore.isPrivacyPackage(context, pkg)
        val raw = if (isPrivacy) "（隐私名单应用，已自动屏蔽读屏）" else FloatAccessibilityService.screenText
        val snippet = if (raw.isBlank()) "（当前屏幕暂无可读文字）" else raw.take(360)
        tv.text = "当前应用：$label ($pkg)\n$snippet"
    }

    /** 展开可拖拽迷你直聊面板：跟随悬浮球位置，拖动顶部栏可带球一起移动 */
    @SuppressLint("ClickableViewAccessibility")
    fun showChatPanel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) return
        if (chatPanelView != null) return
        hideBubble()
        // 打开面板前先刷一次增量历史：把主聊天/原生刚产生、桌面气泡还没拿到的对话补进 recentMessages，
        // 避免用户点开面板看到的是切出前的旧列表
        runCatching { onBeforeOpenChatPanel?.invoke() }

        val screenW = context.resources.displayMetrics.widthPixels
        val widthPx = (screenW * 0.76f).toInt()
        val (initX, initY) = computeChatPanelOrigin(widthPx)
        val lp = WindowManager.LayoutParams(
            widthPx,
            WindowManager.LayoutParams.WRAP_CONTENT,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = initX
            y = initY
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        }

        val root = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), dp(10), dp(12), dp(10))
            background = GradientDrawable().apply {
                cornerRadius = dp(18).toFloat()
                setColor(Color.parseColor("#FAFFFFFF"))
                setStroke(dp(1), Color.parseColor("#E5E7EB"))
            }
            elevation = dp(10).toFloat()
        }

        // 顶部拖拽栏：拖拽移动整个聊天弹窗 + 状态胶囊 + 返回小手机 + 收起
        val header = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dp(6))
        }
        val titleTv = TextView(context).apply {
            text = petName
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#111827"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        fun makeChip(label: String, textColor: Int, bgColor: Int): TextView = TextView(context).apply {
            text = label
            textSize = 11f
            setTextColor(textColor)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            background = GradientDrawable().apply {
                cornerRadius = dp(99).toFloat()
                setColor(bgColor)
            }
        }

        val eyeBtn = makeChip(
            if (FloatCompanionStore.isPausedReading(context)) "走神中" else "陪看中",
            Color.parseColor("#374151"),
            Color.parseColor("#F3F4F6"),
        ).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = dp(4) }
            setOnClickListener {
                val next = !FloatCompanionStore.isPausedReading(context)
                FloatCompanionStore.setPausedReading(context, next)
                text = if (next) "走神中" else "陪看中"
                updateAvatarAppearance()
                if (previewBoxView?.visibility == View.VISIBLE) refreshScreenPreviewContent()
            }
        }
        val previewBtn = makeChip(
            "预览",
            Color.parseColor("#0369A1"),
            Color.parseColor("#E0F2FE"),
        ).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = dp(4) }
            setOnClickListener {
                val box = previewBoxView ?: return@setOnClickListener
                if (box.visibility == View.VISIBLE) {
                    box.visibility = View.GONE
                } else {
                    refreshScreenPreviewContent()
                    box.visibility = View.VISIBLE
                }
            }
        }
        val homeBtn = makeChip(
            "回小手机",
            Color.parseColor("#BE185D"),
            Color.parseColor("#FCE7F3"),
        ).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = dp(4) }
            setOnClickListener {
                hideChatPanel()
                val i = Intent(context, MainActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                )
                context.startActivity(i)
            }
        }
        val closeBtn = makeChip(
            "收起",
            Color.parseColor("#6B7280"),
            Color.parseColor("#F3F4F6"),
        ).apply {
            setOnClickListener { hideChatPanel() }
        }

        header.addView(titleTv)
        header.addView(eyeBtn)
        header.addView(previewBtn)
        header.addView(homeBtn)
        header.addView(closeBtn)

        // 为顶部栏添加拖拽事件，拖动顶部空白/标题即可带悬浮球一起移动
        var downX = 0f
        var downY = 0f
        var panelStartX = 0
        var panelStartY = 0
        var ballStartX = 0
        var ballStartY = 0
        header.setOnTouchListener { _, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX
                    downY = e.rawY
                    panelStartX = lp.x
                    panelStartY = lp.y
                    ballStartX = petLayoutParams?.x ?: 0
                    ballStartY = petLayoutParams?.y ?: 0
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (e.rawX - downX).toInt()
                    val dy = (e.rawY - downY).toInt()
                    lp.x = panelStartX + dx
                    lp.y = panelStartY + dy
                    runCatching { wm.updateViewLayout(root, lp) }
                    val ballView = petRootView
                    val ballLp = petLayoutParams
                    if (ballView != null && ballLp != null) {
                        ballLp.x = ballStartX + dx
                        ballLp.y = ballStartY + dy
                        runCatching { wm.updateViewLayout(ballView, ballLp) }
                    }
                    true
                }
                else -> false
            }
        }

        root.addView(header)

        // 可折叠的实时读屏预览盒（测试时直接看到 Char 读到了什么）
        val previewBox = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(dp(8), dp(6), dp(8), dp(6))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor("#F8FAFC"))
                setStroke(dp(1), Color.parseColor("#E2E8F0"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(6) }
        }
        val previewTop = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val previewTitle = TextView(context).apply {
            text = "实时读屏预览"
            textSize = 10.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0369A1"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val previewRefresh = TextView(context).apply {
            text = "刷新"
            textSize = 10.5f
            setTextColor(Color.parseColor("#0284C7"))
            setPadding(dp(6), dp(2), dp(6), dp(2))
            setOnClickListener { refreshScreenPreviewContent() }
        }
        previewTop.addView(previewTitle)
        previewTop.addView(previewRefresh)
        val previewTv = TextView(context).apply {
            textSize = 10.5f
            maxLines = 6
            setPadding(0, dp(3), 0, 0)
            setTextColor(Color.parseColor("#334155"))
        }
        previewBox.addView(previewTop)
        previewBox.addView(previewTv)
        previewBoxView = previewBox
        previewTextView = previewTv
        root.addView(previewBox)

        // 对话消息滚动区（紧凑沉浸高度）
        val scroll = ScrollView(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(110),
            )
        }
        val historyList = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(2), 0, dp(2))
        }
        scroll.addView(historyList)
        chatScrollView = scroll
        chatHistoryContainer = historyList
        root.addView(scroll)
        refreshChatHistoryUi()

        // 底部输入行
        val inputRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val et = EditText(context).apply {
            hint = "说点什么…"
            textSize = 13f
            setTextColor(Color.parseColor("#111827"))
            setHintTextColor(Color.parseColor("#9CA3AF"))
            maxLines = 2
            setPadding(dp(10), dp(7), dp(10), dp(7))
            background = GradientDrawable().apply {
                cornerRadius = dp(12).toFloat()
                setColor(Color.parseColor("#F3F4F6"))
            }
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val send = Button(context).apply {
            text = "发送"
            textSize = 12f
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                cornerRadius = dp(12).toFloat()
                setColor(Color.parseColor("#EC4899"))
            }
            val lpBtn = LinearLayout.LayoutParams(dp(56), dp(34)).apply { marginStart = dp(6) }
            layoutParams = lpBtn
            setOnClickListener {
                val content = et.text?.toString()?.trim().orEmpty()
                if (content.isEmpty()) return@setOnClickListener
                et.setText("")
                appendHistory(true, content, "")
                setReplyingState(true)
                onSendChatMessage(content, includeScreenCheck)
            }
        }
        chatInputView = et
        chatSendBtn = send
        inputRow.addView(et)
        inputRow.addView(send)
        root.addView(inputRow)

        chatPanelView = root
        chatPanelLp = lp
        runCatching { wm.addView(root, lp) }.onSuccess {
            et.requestFocus()
            mainHandler.postDelayed({
                val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                imm?.showSoftInput(et, InputMethodManager.SHOW_IMPLICIT)
            }, 120)
        }
    }

    fun hideChatPanel() {
        chatPanelView?.let { runCatching { wm.removeView(it) } }
        chatPanelView = null
        chatPanelLp = null
        chatHistoryContainer = null
        chatScrollView = null
        chatInputView = null
        chatSendBtn = null
        previewBoxView = null
        previewTextView = null
    }

    fun onChatReplyArrived(replyText: String) {
        mainHandler.post {
            setReplyingState(false)
            if (chatPanelView != null) {
                chatSendBtn?.text = "发送"
                appendHistory(false, replyText, "")
                refreshChatHistoryUi()
            } else {
                showBubble(replyText)
            }
        }
    }

    /** 接收主聊天拆分好的独立气泡 + 双语列表 + 表情包图片/Emoji：[{ original, translated, imageUrl, emoji }] */
    fun onChatReplyBubblesArrived(bubblesJson: String) {
        mainHandler.post {
            setReplyingState(false)
            val arr = runCatching { org.json.JSONArray(bubblesJson) }.getOrNull() ?: return@post
            val incoming = mutableListOf<PetBubbleItem>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val orig = obj.optString("original").trim()
                val trans = obj.optString("translated").trim()
                val img = obj.optString("imageUrl").trim()
                val emoji = obj.optString("emoji").trim()
                if (orig.isNotEmpty() || trans.isNotEmpty() || img.isNotEmpty() || emoji.isNotEmpty()) {
                    incoming.add(
                        PetBubbleItem(
                            isUser = false,
                            original = orig.ifEmpty { trans },
                            translated = if (orig.isNotEmpty()) trans else "",
                            imageUrl = img,
                            emoji = emoji,
                        )
                    )
                }
            }
            if (incoming.isEmpty()) return@post

            val alreadySyncedTail = recentMessages.size >= incoming.size &&
                recentMessages.subList(recentMessages.size - incoming.size, recentMessages.size) == incoming

            if (!alreadySyncedTail) {
                for (item in incoming) {
                    appendHistory(false, item.original, item.translated, item.imageUrl, item.emoji)
                }
            }

            chatSendBtn?.text = "发送"
            if (chatPanelView != null) {
                refreshChatHistoryUi()
            } else if (!isForegroundVisible) {
                showFloatingBubbles(incoming)
            }
        }
    }

    /** 从主聊天室全量同步最近几条真实消息，保持两边完全一致 */
    fun replaceChatHistoryJson(historyJson: String) {
        val applyNow: () -> Unit = {
            val arr = runCatching { org.json.JSONArray(historyJson) }.getOrNull()
            if (arr != null) {
                recentMessages.clear()
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val isUser = obj.optBoolean("isUser", false)
                    val orig = obj.optString("original").trim()
                    val trans = obj.optString("translated").trim()
                    val img = obj.optString("imageUrl").trim()
                    val emoji = obj.optString("emoji").trim()
                    if (orig.isNotEmpty() || trans.isNotEmpty() || img.isNotEmpty() || emoji.isNotEmpty()) {
                        recentMessages.add(
                            PetBubbleItem(
                                isUser = isUser,
                                original = orig.ifEmpty { trans },
                                translated = if (orig.isNotEmpty()) trans else "",
                                imageUrl = img,
                                emoji = emoji,
                            )
                        )
                    }
                }
                refreshChatHistoryUi()
            }
        }
        // 已在主线程时同步执行：点开面板前刷历史必须当场生效，否则会先画旧列表再画新列表
        if (Looper.myLooper() == Looper.getMainLooper()) applyNow() else mainHandler.post(applyNow)
    }

    /** 非聊天窗口时，逐条独立弹出浮窗气泡（文本、双语、表情包图片、大号 Emoji 各自成一条，不再拼成一大坨） */
    private fun showFloatingBubbles(items: List<PetBubbleItem>, autoHideMs: Long = 8000L) {
        if (isForegroundVisible || items.isEmpty()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) return
        hideBubble()

        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(72)
        }

        val stack = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(8), dp(2), dp(8), dp(4))
        }
        bubbleView = stack
        bubbleStackContainer = stack
        if (runCatching { wm.addView(stack, lp) }.isFailure) {
            bubbleView = null
            bubbleStackContainer = null
            return
        }

        val stepDelayMs = if (items.size > 1) 520L else 0L
        items.forEachIndexed { idx, item ->
            val r = Runnable {
                val container = bubbleStackContainer ?: return@Runnable
                val card = buildFloatingBubbleCard(item, showHeader = idx == 0)
                container.addView(card)
                while (container.childCount > 5) {
                    container.removeViewAt(0)
                }
            }
            bubbleBatchRunnables.add(r)
            if (stepDelayMs == 0L) r.run() else mainHandler.postDelayed(r, idx * stepDelayMs)
        }

        val totalStagger = (items.size - 1).coerceAtLeast(0) * stepDelayMs
        mainHandler.removeCallbacks(hideBubbleRunnable)
        mainHandler.postDelayed(hideBubbleRunnable, totalStagger + autoHideMs)
    }

    private fun buildFloatingBubbleCard(item: PetBubbleItem, showHeader: Boolean): View {
        val lpCard = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply {
            bottomMargin = dp(6)
        }
        val openChatOnTap = View.OnClickListener {
            hideBubble()
            showChatPanel()
        }

        // 纯图片表情包（无文字）直接独立显示图片卡片
        if (item.imageUrl.isNotBlank() && item.original.isBlank() && item.translated.isBlank()) {
            val stickerWrap = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER_HORIZONTAL
                layoutParams = lpCard
                setPadding(dp(8), dp(6), dp(8), dp(6))
                background = GradientDrawable().apply {
                    cornerRadius = dp(16).toFloat()
                    setColor(Color.parseColor("#F5FFFFFF"))
                    setStroke(dp(1), Color.parseColor("#E5E7EB"))
                }
                elevation = dp(6).toFloat()
                setOnClickListener(openChatOnTap)
            }
            val iv = ImageView(context).apply {
                layoutParams = LinearLayout.LayoutParams(dp(86), dp(86))
                scaleType = ImageView.ScaleType.FIT_CENTER
            }
            loadBubbleImageAsync(iv, item.imageUrl)
            stickerWrap.addView(iv)
            return stickerWrap
        }

        // 纯 Emoji 表情包（如内置表情）大号居中显示
        if (item.emoji.isNotBlank() && item.imageUrl.isBlank() && item.original.isBlank()) {
            return TextView(context).apply {
                text = item.emoji
                textSize = 32f
                layoutParams = lpCard
                setPadding(dp(12), dp(6), dp(12), dp(6))
                background = GradientDrawable().apply {
                    cornerRadius = dp(18).toFloat()
                    setColor(Color.parseColor("#F5FFFFFF"))
                    setStroke(dp(1), Color.parseColor("#E5E7EB"))
                }
                elevation = dp(6).toFloat()
                setOnClickListener(openChatOnTap)
            }
        }

        val box = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = lpCard
            setPadding(dp(14), dp(9), dp(14), dp(9))
            background = GradientDrawable().apply {
                cornerRadius = dp(18).toFloat()
                setColor(Color.parseColor("#F7FFFFFF"))
                setStroke(dp(1), Color.parseColor("#E5E7EB"))
            }
            elevation = dp(7).toFloat()
            setOnClickListener(openChatOnTap)
        }
        if (showHeader) {
            box.addView(TextView(context).apply {
                text = petName
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#EC4899"))
                setPadding(0, 0, 0, dp(2))
            })
        }
        if (item.imageUrl.isNotBlank()) {
            val iv = ImageView(context).apply {
                layoutParams = LinearLayout.LayoutParams(dp(84), dp(84)).apply {
                    bottomMargin = if (item.original.isNotBlank()) dp(4) else 0
                }
                scaleType = ImageView.ScaleType.FIT_CENTER
            }
            loadBubbleImageAsync(iv, item.imageUrl)
            box.addView(iv)
        }
        if (item.original.isNotBlank()) {
            box.addView(TextView(context).apply {
                text = item.original
                textSize = 13.5f
                maxWidth = dp(256)
                setTextColor(Color.parseColor("#111827"))
            })
        }
        if (item.translated.isNotBlank()) {
            box.addView(TextView(context).apply {
                text = item.translated
                textSize = 11.5f
                maxWidth = dp(256)
                setPadding(0, dp(3), 0, 0)
                setTextColor(Color.parseColor("#6B7280"))
            })
        }
        return box
    }

    private fun appendHistory(
        isUser: Boolean,
        original: String,
        translated: String,
        imageUrl: String = "",
        emoji: String = "",
    ) {
        recentMessages.add(PetBubbleItem(isUser, original, translated, imageUrl, emoji))
        while (recentMessages.size > 30) recentMessages.removeAt(0)
    }

    private fun resolveBubbleImageUrl(rawUrl: String): String {
        val u = rawUrl.trim()
        if (u.startsWith("/")) {
            return "${MainActivity.SITE_URL.trimEnd('/')}$u"
        }
        return u
    }

    private fun applyImageBytesToView(iv: ImageView, bytes: ByteArray, url: String) {
        val looksAnimatedGif = url.contains("image/gif", ignoreCase = true) ||
            url.substringBefore('?').endsWith(".gif", ignoreCase = true)
        if (looksAnimatedGif && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val drawable = runCatching {
                ImageDecoder.decodeDrawable(ImageDecoder.createSource(ByteBuffer.wrap(bytes)))
            }.getOrNull()
            if (drawable != null) {
                mainHandler.post {
                    if (iv.tag == url) {
                        iv.setImageDrawable(drawable)
                        if (drawable is AnimatedImageDrawable) drawable.start()
                    }
                }
                return
            }
        }
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return
        mainHandler.post {
            if (iv.tag == url) iv.setImageBitmap(bmp)
        }
    }

    private fun loadBubbleImageAsync(iv: ImageView, rawUrl: String) {
        val url = resolveBubbleImageUrl(rawUrl)
        iv.tag = url
        stickerBytesCache[url]?.let { cached ->
            imageExecutor.execute { applyImageBytesToView(iv, cached, url) }
            return
        }
        imageExecutor.execute {
            val bytes = runCatching {
                if (url.startsWith("data:image", ignoreCase = true)) {
                    val pure = url.substringAfter("base64,", "")
                    if (pure.isEmpty()) null else Base64.decode(pure, Base64.DEFAULT)
                } else if (url.startsWith("http://", ignoreCase = true) || url.startsWith("https://", ignoreCase = true)) {
                    java.net.URL(url).openStream().use { stream -> stream.readBytes() }
                } else null
            }.getOrNull()
            if (bytes != null && bytes.isNotEmpty()) {
                stickerBytesCache[url] = bytes
                applyImageBytesToView(iv, bytes, url)
            }
        }
    }

    private fun refreshChatHistoryUi() {
        val list = chatHistoryContainer ?: return
        list.removeAllViews()
        if (recentMessages.isEmpty()) {
            return
        }
        for (item in recentMessages) {
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = if (item.isUser) Gravity.END else Gravity.START
                setPadding(0, dp(3), 0, dp(3))
            }
            if (item.imageUrl.isNotBlank() && item.original.isBlank() && item.translated.isBlank()) {
                val imgView = ImageView(context).apply {
                    layoutParams = LinearLayout.LayoutParams(dp(84), dp(84))
                    scaleType = ImageView.ScaleType.FIT_CENTER
                }
                loadBubbleImageAsync(imgView, item.imageUrl)
                row.addView(imgView)
                list.addView(row)
                continue
            }
            if (item.emoji.isNotBlank() && item.imageUrl.isBlank() && item.original.isBlank()) {
                val emojiTv = TextView(context).apply {
                    text = item.emoji
                    textSize = 30f
                    setPadding(dp(4), dp(2), dp(4), dp(2))
                }
                row.addView(emojiTv)
                list.addView(row)
                continue
            }

            val bubbleBox = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(11), dp(7), dp(11), dp(7))
                background = GradientDrawable().apply {
                    cornerRadius = dp(14).toFloat()
                    setColor(if (item.isUser) Color.parseColor("#EC4899") else Color.parseColor("#F3F4F6"))
                }
            }
            if (item.imageUrl.isNotBlank()) {
                val imgView = ImageView(context).apply {
                    layoutParams = LinearLayout.LayoutParams(dp(84), dp(84)).apply {
                        bottomMargin = if (item.original.isNotBlank()) dp(4) else 0
                    }
                    scaleType = ImageView.ScaleType.FIT_CENTER
                }
                loadBubbleImageAsync(imgView, item.imageUrl)
                bubbleBox.addView(imgView)
            }
            if (item.original.isNotBlank()) {
                val origTv = TextView(context).apply {
                    text = item.original
                    textSize = 12.5f
                    maxWidth = dp(188)
                    setTextColor(if (item.isUser) Color.WHITE else Color.parseColor("#111827"))
                }
                bubbleBox.addView(origTv)
            }

            if (item.translated.isNotBlank()) {
                val transTv = TextView(context).apply {
                    text = item.translated
                    textSize = 11f
                    maxWidth = dp(188)
                    setPadding(0, dp(3), 0, 0)
                    setTextColor(if (item.isUser) Color.parseColor("#FCE7F3") else Color.parseColor("#6B7280"))
                }
                bubbleBox.addView(transTv)
            }
            row.addView(bubbleBox)
            list.addView(row)
        }
        typingBubbleTextView = null
        if (isReplying) {
            val typingRow = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.START
                setPadding(0, dp(3), 0, dp(3))
            }
            val typingBox = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(11), dp(7), dp(11), dp(7))
                background = GradientDrawable().apply {
                    cornerRadius = dp(14).toFloat()
                    setColor(Color.parseColor("#FDF2F8"))
                    setStroke(dp(1), Color.parseColor("#FBCFE8"))
                }
            }
            val dots = when (typingStep) {
                0 -> "·"
                1 -> "··"
                else -> "···"
            }
            val typingTv = TextView(context).apply {
                text = "$petName 正在回复 $dots"
                textSize = 12f
                setTextColor(Color.parseColor("#BE185D"))
            }
            typingBubbleTextView = typingTv
            typingBox.addView(typingTv)
            typingRow.addView(typingBox)
            list.addView(typingRow)
        }
        chatScrollView?.post { chatScrollView?.fullScroll(View.FOCUS_DOWN) }
    }

    // ── 应用约定锁定拦截遮罩 ──

    fun showAppGateOverlay(pkg: String, appLabel: String, reason: String, unlockAt: Long) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) return
        mainHandler.post {
            if (gateOverlayView != null) return@post
            val lp = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            )
            val root = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPadding(dp(28), dp(28), dp(28), dp(28))
                setBackgroundColor(Color.parseColor("#F5FFFFFF"))
            }
            val remainMin = ((unlockAt - System.currentTimeMillis()) / 60000L).coerceAtLeast(1L)
            val badge = TextView(context).apply {
                text = "我们的约定"
                textSize = 12f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#BE185D"))
                setPadding(dp(12), dp(4), dp(12), dp(4))
                background = GradientDrawable().apply {
                    cornerRadius = dp(99).toFloat()
                    setColor(Color.parseColor("#FCE7F3"))
                }
            }
            val title = TextView(context).apply {
                text = "$appLabel 已被 $petName 暂时锁定"
                textSize = 18f
                setTypeface(null, Typeface.BOLD)
                gravity = Gravity.CENTER
                setPadding(0, dp(14), 0, 0)
                setTextColor(Color.parseColor("#111827"))
            }
            val desc = TextView(context).apply {
                text = "$reason\n\n预计还有约 $remainMin 分钟解锁"
                textSize = 14f
                gravity = Gravity.CENTER
                setPadding(0, dp(12), 0, dp(24))
                setTextColor(Color.parseColor("#6B7280"))
            }
            val backBtn = Button(context).apply {
                text = "回到 Float 小手机"
                setTextColor(Color.WHITE)
                background = GradientDrawable().apply {
                    cornerRadius = dp(22).toFloat()
                    setColor(Color.parseColor("#EC4899"))
                }
                setPadding(dp(26), dp(10), dp(26), dp(10))
                setOnClickListener {
                    if (FloatAccessibilityService.floatingApps.any { it.packageName == pkg }) {
                        FloatCompanionStore.grantGateDismissGrace(pkg, 5)
                    }
                    hideAppGateOverlay()
                    val i = Intent(context, MainActivity::class.java).addFlags(
                        Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                    )
                    context.startActivity(i)
                }
            }
            val homeBtn = Button(context).apply {
                text = "回到桌面"
                setTextColor(Color.parseColor("#6B7280"))
                setBackgroundColor(Color.TRANSPARENT)
                setOnClickListener {
                    if (FloatAccessibilityService.floatingApps.any { it.packageName == pkg }) {
                        FloatCompanionStore.grantGateDismissGrace(pkg, 5)
                    }
                    hideAppGateOverlay()
                    FloatAccessibilityService.instance?.goHome()
                }
            }
            val usedCount = FloatCompanionStore.getLockBypassCount(context, pkg)
            val emergencyBtn = Button(context).apply {
                text = "应急放行 1 分钟（本次已用 $usedCount 次）"
                textSize = 12f
                setTextColor(Color.parseColor("#9CA3AF"))
                setBackgroundColor(Color.TRANSPARENT)
                setOnClickListener {
                    val result = FloatCompanionStore.grantEmergencyBypass(context, pkg, 60, appLabel)
                    hideAppGateOverlay()
                    onEmergencyBypassGranted?.invoke(pkg, appLabel, result)
                }
            }
            root.addView(badge)
            root.addView(title)
            root.addView(desc)
            root.addView(backBtn)
            root.addView(homeBtn)
            root.addView(emergencyBtn)
            gateOverlayView = root
            runCatching { wm.addView(root, lp) }.onFailure { gateOverlayView = null }
        }
    }

    fun hideAppGateOverlay() {
        gateOverlayView?.let { runCatching { wm.removeView(it) } }
        gateOverlayView = null
    }
}
