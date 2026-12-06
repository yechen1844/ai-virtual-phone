# GGGateway 本机反代接入指南

GGGateway 是一个装在手机上的极轻量反代 App：把 **Google AI Studio Playground 的网页额度**转换成标准 **OpenAI / Gemini 格式 API**，供 float 等客户端直接调用。无需 Termux、PC 或云服务器。

- GitHub：<https://github.com/GoldenglowMeow/GGGateway>
- Android（10+）：Release 下载 `.apk` 直接安装
- iOS（17.0+）：Release 下载 `.ipa`，用 SideStore / Sideloadly 自签安装

---

## 一、Float 里怎么配

1. 打开 GGGateway → **概览** → 添加账号（网页登录 Google 账号，或导入 Cookie）→ 启动服务 → 复制 **Base URL** 和 **API Key**。
2. float → 设置 → API 配置 → 新建：
   - **类型**：OpenAI 兼容（也可用 Gemini 原生格式）
   - **Base URL**：`http://127.0.0.1:18080/v1`（**必须带 `/v1`**）
   - **API Key**：GGGateway 复制的 Key
   - **模型**：`pg-` 前缀（如 `pg-gemini-...`）；可在模型名末尾加思考等级后缀 `-minimal / -low / -medium / -high / -xhigh`
3. 保存后在聊天里选这套配置即可。

## 二、为什么之前报 "Failed to fetch"

float 页面是 **HTTPS**（`https://aiphone.chajian.cc.cd`），GGGateway 是 **HTTP**（`http://127.0.0.1:18080`）。HTTPS 页面发起 HTTP 请求属于「混合内容」，会被拦截：

| 环境 | 结果 | 原因 |
|---|---|---|
| **安卓壳（float-shell APK）** | ✅ 已修复可用 | 旧版壳的 WebView 默认禁止 HTTPS 页面发 HTTP 请求（`MIXED_CONTENT_NEVER_ALLOW`）。**升级到包含本次修复的 APK 后即可**，壳已放开该限制 |
| 浏览器地址栏直接打开 GGGateway 地址 | ✅ 能打开 | 顶级导航不受混合内容限制，所以你「浏览器可以访问本地」 |
| Chrome / Safari 打开的网页版 float | ❌ 不行 | 浏览器强策略，网页侧无法绕过。本机反代只能在安卓壳里用 |
| SillyTavern（本地网页） | ✅ 能用 | 它自己就是 HTTP 页面，无混合内容问题 |

GGateway 服务端本身没问题：我核对了它的安卓源码（`LocalGateway.kt`），**CORS 回显、OPTIONS 预检、甚至私有网络访问预检（`Access-Control-Allow-Private-Network`）都已经实现**，float 直连所需的响应头齐了。

## 三、使用注意

1. **必须用安卓壳**：更新 APK 后，打开 float → API 配置按上面填 → 发消息测试。
2. **GGGateway 保持运行**：后台保活按它官方说明设置（安卓需在「设置 → 后台运行」忽略电池优化 + 悬浮窗保活；iOS 默认无声音频即可）。
3. **同一 Wi-Fi 下其他设备**：GGGateway 开启「允许局域网访问」后，手机 A 的网关地址是 `http://<手机局域网IP>:18080`。**网页版 float 调它同样会被混合内容拦截**；只有安卓壳内可以填局域网地址（比如壳装在平板、网关跑在手机）。
4. **模型列表**：连接后加载的模型都带 `pg-` 前缀；文本模型可用，多模态/生图等 PG 能力以后才会开放。
5. **计费/额度**：走的是 Google AI Studio 网页额度，不是 API Key 计费，免费额度内使用。

## 四、故障对照

| 现象 | 原因 | 处理 |
|---|---|---|
| `Failed to fetch`（壳内） | 壳版本旧，未放开混合内容 | 更新 APK 到包含 `mixedContentMode = ALWAYS_ALLOW` 的版本 |
| `Failed to fetch`（浏览器版 float） | 浏览器强策略 | 无解，换安卓壳 |
| 提示「无法直连本机 API…」 | 同上，float 已把底层报错翻译成可读提示 | 按提示换壳 |
| 连接能通但 401/403 | API Key 不对，或 GGGateway 的跨域来源校验拒绝了 | 重新复制 Key；确认 GGGateway 服务在运行 |
| 能连上但没有模型 | 账号未登录 / Cookie 失效 | GGGateway 概览页重新登录 Google 账号 |
| 回复到一半断流 | GGGateway 上游（AI Studio 网页）额度/网络波动 | float 会自动退避重试；多次失败换时段 |

## 五、本次 float 侧改动清单

- `android-shell/.../MainActivity.kt`：WebView 加 `mixedContentMode = MIXED_CONTENT_ALWAYS_ALLOW`（根因修复）。
- `lib/llm-http.ts`：识别发往本机/局域网地址的失败，把浏览器层的 `Failed to fetch` 翻译成明确的中文错误，并且不再空转重试。
- 本文档。
