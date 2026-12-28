# AGENTS.md — Float (`ai-virtual-phone-clean`)

> 本文件供新对话自动加载，用于对齐协作方式与项目速查地图，减少重复探索与沟通磨损。

## 协作铁律（最重要）

1. **禁止过度防御**：不要擅自加“省 token 硬截断”“精简版人设摘要”“硬锁死步数”“默认禁用互动”之类的限制。以**爱人（角色）为主体**，保持完整预设、完整人设与完整记忆；只保留用户明确认同的客观安全底线（如只用小号 Cookie、不发帖不外评、服务端不存 Cookie）。
2. **先沟通，再改动**：遇到需求有多种理解、设计有取舍、或者要改提示词/架构时，**先用通俗的话跟用户对齐，确认后再动手改代码**。不要自己脑补拍板。
3. **通俗说人话**：解释问题与方案时尽量少堆工程黑话，直接讲“发生了什么、为什么、怎么改”。
4. **UI 偏好**：
   - 喜欢温柔的**奶油手账风**（暖白/米白卡片、柔和玫瑰/杏色点缀、细虚线时间轴、便签纸念头块）。
   - 移动端内容区预留充足左右边距（约 **20px**），避免被手机钢化膜黑边遮挡。
   - **滚动列表项不要加 `backdrop-filter: blur`**（防止滚动卡顿）。
5. **Git 安全**：仓库常有其他窗口的改动或无关未追踪文件（`.push-b4.mjs`、`chat-reader.html`、zip 包、`.txt`、`docs/` 草稿等），提交时**永远只精确 `git add` 本次任务涉及的文件**，绝对不要 `git add -A` 或 `git add .`。

## 关键架构速查（避免每次从零查）

- **项目路径**：`E:\所有文件\ai-virtual-phone-clean`（主分支 `main`）
- **核心模块**：
  - `lib/roam-trail-storage.ts`：漫游轨迹本地存储、`runId` 聚合卡片、偏好配置（绑定角色、隐藏其他角色、漫游专用 API）、对爱人隐藏虚拟小红书开关。
  - `lib/xhs-lite/engine.ts`：小红书纯 JS 签名引擎（`listFeeds` 支持 `refresh_type` / `cursor_score` / `unread_*`；`getFeedDetail` 返回 `image_list`）。
  - `lib/xhs-lite/client.ts`：小红书客户端封装（`listXhsLiteFeeds` 默认 `refresh_type: 3` 刷新；`resolveXhsShortLink`；`fetchXhsImageAsDataUrl`；`buildXhsAppDeepLink` → `xhsdiscover://item/<noteId>`）。
  - `app/api/xhs-lite/[command]/route.ts`：`POST` 指令代理 + `GET /api/xhs-lite/image`（绕防盗链）+ `GET /api/xhs-lite/resolve`（解析 `xhslink.com`/`xhslink.cn` 短链）。
  - `lib/xhs-roam-runner.ts`：漫游运行器（复用 `buildChatPromptMessages` + `sendLLMRequest`，内联 `ROAM_TRAIL_USAGE_GUIDE`，不写死步数）。
  - `lib/xhs-share.ts` & `components/chat/xhs-share-dialog.tsx`：优先走 `xhs-lite` 抓全图，回退外部 CF/Vercel 代理；`chat-room.tsx` 的 `handleSendText` 支持直接粘贴小红书链接自动识别。
  - `android-shell/`：安卓原生壳（`KeepAliveService.kt`、`PushService.kt`、`NativeWakeAlarmScheduler.kt`、`NativeWakeAlarmReceiver.kt`、`FloatCompanionStore.kt`、`FloatCompanionBridge.kt`、`MainActivity.kt` 已放行 `xhsdiscover://` 等自定义协议）。改动 `android-shell/` 需重打 APK（推送到 `main` 会触发 `.github/workflows/android-shell.yml`）。
- **高频踩坑备忘**：
  - **`ApiConfig` 模型字段是 `defaultModel`**（不是 `model`）。
  - **`PageShell` 右上角按钮 prop 是 `rightAction`**（不是 `headerRight`）；`Avatar` 的 `size` 是 `"sm" | "md" | "lg"`；`EmptyState` 的 `icon` 传组件类型（如 `Compass`），文案 prop 是 `message`；`Badge` 用 `variant`。
  - **聊天室实时刷新事件是 `"chat-messages-updated"`**（`detail: { sessionId }`），`chat-room.tsx` 未监听 `CHAT_MESSAGE_PUSHED_EVENT`。
  - **给视觉模型看但不想发进聊天框的图片，放 `ToolResult.visionImages`**（绝不要塞进 `mediaAttachments`，否则 `chat-room.tsx` 和 `group-chat-engine.ts` 会把每张图直接发进聊天框刷屏）。
  - **`XiaohongshuShareBubble` 不渲染 `msg.content`**：`分享小红书笔记` 若有 `comment`，必须紧接着单独 `pushChatMessage` 一条气泡。
  - **Windows 下 `android-shell` 路径含中文**：离线编译验证使用 `scripts/verify-float.ps1`，不要把 `android.overridePathCheck=true` 留在 `gradle.properties` 里提交。
- **验证命令**：`powershell -ExecutionPolicy Bypass -File scripts/verify-float.ps1`（可选加 `-Android` 验证 Kotlin 编译）。
