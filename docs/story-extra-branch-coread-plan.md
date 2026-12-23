# 剧情模式增强设计文档：番外模式 / 自由分支 / 收藏与下载 / 共读

> 状态：**设计草案 v2（已按你的反馈修订，待确认后开写）**
> 适用仓库：`e:\所有文件\ai-virtual-phone-clean`
> 关联现有模块：
> - [story-storage.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-storage.ts)
> - [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts)
> - [story-parser.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-parser.ts)
> - [story-app-base.tsx](file:///e:/所有文件/ai-virtual-phone-clean/components/story/story-app-base.tsx)
> - [short-term-assembler.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/short-term-assembler.ts)
> - [download-utils.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/download-utils.ts)
> - [reading-storage.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/reading-storage.ts)
> - [reading-types.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/reading-types.ts)

---

## 一、先一句话确认需求

在剧情模式（`AiPhoneStoryDB`）里新增 4 块能力：

| 功能 | 一句话说明 |
| --- | --- |
| **番外模式** | 和普通剧情唯一的区别是**单向隔离**：番外**正常看到自己这个分支的上下文**，也能读取主线记忆和其他 App 的上下文；但番外里的一切**绝不进入**短期时间线、长期记忆、记忆宫殿、复杂记忆或其他 App。 |
| **自由开分支** | 解除现在“每个角色只能有 1 条剧情会话”的限制，支持从**任意一条消息**往后分叉出新分支，自由切换、命名、删除。 |
| **收藏与下载** | 支持收藏整段会话/分支或单条精彩段落；支持导出为 `.md` / `.txt` / `.json`，复用 [download-utils.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/download-utils.ts) 兼容 Web 与安卓壳。 |
| **一键加入共读书架** | 把当前剧情 / 番外 / 分支 / 收藏片段一键转成一本书加入现有「共读」App 书架，并可选要邀请一起读的 `char`；**共读本身不做隔离**，直接复用现有共读 App 的全部能力。 |

---

## 二、现状摸底（影响方案的关键事实）

通过检查仓库代码，已确认以下 4 个关键现状：

1. **目前一个角色只允许 1 个剧情会话**
   - [story-storage.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-storage.ts#L93-L124) 中的 `normalizeStorySessions()` 按 `characterId` 去重，如果一个角色出现多条会话会**静默丢弃**其他会话。
   - **必须改造**：否则无法同时拥有“主线 + 番外 + 多条分支”。

2. **剧情写入所有记忆系统的出口其实很集中（好消息）**
   - 经全仓核查，三套记忆系统**全部共用同一条数据入口**：
     - Float 原生短期/长期记忆：[memory-summarizer.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/memory-summarizer.ts#L91-L94) → `loadNativeTimeline()` → `loadStoryProjectionEntries()`
     - 复杂记忆：[source.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/complex-memory/source.ts#L28-L37) → `loadNativeTimeline()` → `loadStoryProjectionEntries()`
     - 记忆宫殿：[extraction.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/memory-palace/extraction.ts#L16) / `digestion.ts` / `impressions.ts` / `migration.ts` → 全部调用 `loadSourceTimeline()` → `loadNativeTimeline()` → `loadStoryProjectionEntries()`
     - 其他 App 的 `recent_events` 时间线与记忆时间轴 UI：[short-term-assembler.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/short-term-assembler.ts#L609-L627) → `loadStoryProjectionEntries()`
   - **另外还有 2 处活动计数写入**（每次主线发剧情，给“触发自动记忆总结的计数器”加数）：
     - [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts#L192)：`recordCharacterActivity(characterId, character.name, 1)`（记 +1 次）
     - [story-app-base.tsx](file:///e:/所有文件/ai-virtual-phone-clean/components/story/story-app-base.tsx#L759)：`recordCharacterActivity(characterId, storyCharacter.name, 2)`（记 +2 次）
     - 白话解释：现在你**主线每发 1 轮剧情，系统不小心数了两遍**（总共 +3），会让自动总结记忆触发得比预期快。**番外模式下这两处都会直接跳过，完全不加数。**主线这边可以不动（维持原样），也可以顺手改成只数 1 遍。

3. **现有「共读」App 可以直接复用**
   - 现有阅读数据存在 `reading-db`（[reading-storage.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/reading-storage.ts)），直接提供了 `addBook()`、`saveChapters()`、`saveProgress()`。
   - 按你确认的方向：**共读本身不需要隔离**，所以不需要改 `reading-engine.ts`，也不需要在剧情里另造一套共读聊天窗——直接一键写进 `reading-db` 成为书架上的一本书即可。

4. **全量备份会自动涵盖 `AiPhoneStoryDB`**
   - [modules.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/data-management/modules.ts#L348) 已注册 `{ type: "indexeddb", dbName: "AiPhoneStoryDB", label: "故事" }`。
   - 因此分支、收藏只要放在 `AiPhoneStoryDB` 内（升级 Dexie schema），就能天然跟随数据管理备份/恢复，不需要额外改备份模块。

---

## 三、数据模型设计（`AiPhoneStoryDB` v2）

### 3.1 `StorySession` 扩展字段（兼容旧数据）

旧会话没有新字段时，全部默认视作 `mode: "main"`，零迁移风险。

```ts
export type StorySessionMode = "main" | "extra";

export type StorySession = {
  // ...既有字段保留...
  id: string;
  characterId: string;
  title?: string;
  updatedAt: string;
  // 新增字段：
  mode?: StorySessionMode;          // 默认 "main"；"extra" = 番外（单向隔离）
  excludeFromMemory?: boolean;      // mode === "extra" 时恒为 true；兜底双重锁
  isPrimaryMain?: boolean;          // 是否为该角色当前唯一写入主线记忆的“主线会话”
  rootSessionId?: string;           // 所属分支树的根会话 ID（根会话等于自身 id）
  parentSessionId?: string;         // 从哪条会话分叉出来
  forkFromMessageId?: string;       // 从哪条消息分叉出来（包含该条消息）
  branchLabel?: string;             // 分支标签，如「雨夜线」「HE分支」
  isFavorite?: boolean;             // 是否收藏整个会话/分支
  favoritedAt?: string;             // 收藏时间
  createdAt?: string;               // 会话创建时间
};
```

关键约束：
- **去掉** `normalizeStorySessions()` 的“一角色一会话”静默去重逻辑。
- 新增 `ensurePrimaryMainSession(characterId)`：保证每个角色至少有一个 `mode === "main"` 的主线会话（旧数据自动标为 `isPrimaryMain: true`）。

### 3.2 新增 1 张轻量表（在 `AiPhoneStoryDB` v2 内）

**`favorites`（单条消息/段落收藏）**
```ts
export type StoryFavoriteItem = {
  id: string;
  characterId: string;
  sessionId: string;
  messageId: string;
  excerpt: string;        // 收藏时抓取的纯文本摘要/节选（防原消息删除后完全变空白）
  note?: string;          // 用户的简短备注
  isExtraSnapshot?: boolean; // 标明是否来自番外，方便收藏夹筛选
  createdAt: string;
};
```
> 整条会话/分支收藏直接用 `StorySession.isFavorite`；单条消息/片段收藏用 `favorites` 表。
> 共读直接复用 `reading-db`，因此剧情数据库**不需要**再建 `coreadSessions` 表，结构非常精简。

Dexie v2 索引：
```ts
this.version(2).stores({
  sessions: "id, characterId, mode, rootSessionId, parentSessionId, updatedAt",
  messages: "id, sessionId, createdAt",
  favorites: "id, characterId, sessionId, messageId, createdAt",
});
```

---

## 四、模块 1：番外模式（单向隔离契约）

这是整个设计里最核心、最不能漏口子的部分。

### 4.1 读/写权限对照表

| 通道 | 主线（`main`） | 番外（`extra`） | 代码位置 |
| --- | --- | --- | --- |
| **读取当前这个分支自己的历史消息**（含分叉前继承的楼层） | 允许 | **允许** | [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts#L248-L253)（传入本分支 `history`） |
| 读取其他兄弟分支 / 原线分叉点之后的消息 | 禁止 | **禁止** | 每个分支独立 `sessionId`，天然互不可见 |
| 读取角色卡 / 人设 / 世界书 / 预设 / 正则 | 允许 | **允许** | [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts) `resolveStoryConfigs` |
| 读取核心记忆 / 长期记忆 | 允许 | **允许** | [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts#L255-L258) |
| 读取其他 App 短期时间线（`recentBlocks` / `unifiedRecentItems`） | 允许 | **允许** | [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts#L250-L253) |
| 读取日历行程 | 允许 | **允许** | [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts#L262-L273) |
| **写回 `loadStoryProjectionEntries()`** | 仅 `isPrimaryMain` 允许 | **禁止** | [story-storage.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-storage.ts#L262-L289) |
| **进入 `recent_events` / 其他 App 时间线** | 仅 `isPrimaryMain` 允许 | **禁止** | 由上一条源头阻断 |
| **进入 Float 原生长期记忆总结** | 仅 `isPrimaryMain` 允许 | **禁止** | 由上一条源头阻断 |
| **进入复杂记忆（L2 事件 / L3 日记 / 迁移）** | 仅 `isPrimaryMain` 允许 | **禁止** | 由上一条源头阻断 |
| **进入记忆宫殿（节点 / 事件盒 / 消化 / 印象）** | 仅 `isPrimaryMain` 允许 | **禁止** | 由上一条源头阻断 |
| **调用 `recordCharacterActivity()`** | 允许 | **禁止** | [story-engine.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/story-engine.ts#L192)、[story-app-base.tsx](file:///e:/所有文件/ai-virtual-phone-clean/components/story/story-app-base.tsx#L759) |
| **进入 `components/memory/memory-timeline.tsx`** | 仅 `isPrimaryMain` 允许 | **禁止** | 由 `loadStoryProjectionEntries()` 源头阻断 |

> 关键理解：
> - **向内看**：在番外某分支（比如分支 B）里续写时，AI **正常记得分支 B 的全部上下文**（包括分叉前拷贝过来的 1–3 楼 + 分支 B 自己新写的 4 楼以后），也看得到主线记忆和其他 App 的只读上下文；但**看不到**原线 A 的 4 楼以后或兄弟分支 C。
> - **向外看**：其他 App、记忆、记忆宫殿、复杂记忆**完全看不到**番外或非当前主线分支里发生过什么。
> - [short-term-assembler.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/short-term-assembler.ts#L1126-L1135) 的 `prepareShortTermContext(characterId, "story", { history })` 只会把本分支的 `history` 拼进当次请求的临时数组，**不会写回任何数据库**。

### 4.2 双重防漏规则（防误操作）

1. **创建即锁定**：新建会话时直接选「主线」还是「番外」；番外会话创建后默认 `mode: "extra"` 且 `excludeFromMemory: true`。
2. **建议不允许“番外直接升为主线”**：一旦番外里已经有消息，默认锁定隔离开关，避免误点把番外剧透一次性灌进主线记忆。真想保留成主线，走“手动复制”或明确二次确认的“另存为主线”。
3. **主线 → 番外可以单向分叉**：从主线某个节点分叉出「番外分支」非常自然，分支出来的那条新会话直接设为 `mode: "extra"`，主线原会话完全不受影响。
4. **界面醒目标识**（方便 ADHD 一眼区分，避免记混）：
   - 顶栏标题旁固定显示状态徽章：`主线` / `番外 · 不进记忆`。
   - 侧栏会话列表按两组分开显示：**主线与主线分支** / **番外（单向隔离）**，视觉上一眼分清。
5. **给 `generateStoryCompletion` 增加显式参数**：`excludeFromMemory?: boolean`。同时在函数内部根据 `sessionId` 二次核对一次会话状态，双重保险。
6. **兼容其他读取剧情会话的入口**：
   - [debug-prompt-panel.tsx](file:///e:/所有文件/ai-virtual-phone-clean/components/debug-prompt-panel.tsx#L504) 目前用 `.find(s => s.characterId === storyCharacterId)`，改为优先取 `isPrimaryMain` 或允许在调试面板下拉选择具体会话/番外。
   - [mascot-tools.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/mascot-tools.ts#L1935) 的 `resolveStorySession()` 已支持 `sessionName` 匹配与 `ctx.pageContext.fields.storySessionId`，只需在剧情页打开时确保匹配 `title || branchLabel || characterName`，以免多会话重名。

---

## 五、模块 2：自由开分支

### 5.1 方案选型：独立会话分叉（Fork-Session）

对比两种常见实现：

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| **A. 会话分叉（推荐）** | 与现有 `AiPhoneStoryDB` 完全贴合；每条分支有独立 `sessionId`、独立 CSS、独立折叠标签、独立导出；消息表零复杂度；删除分支不会误伤原线。 | 分叉那一刻需要拷贝节点之前的消息快照（文字体积很小，几百条也仅几百 KB）。 |
| B. 单会话内消息树（parentId 链表） | 零消息复制 | 需重写 `loadStoryMessages`、`replaceStoryMessages`、重试/删除以下、渲染缓存、滚动恢复等大量逻辑，极易引入串消息 bug。 |

**推荐方案 A（会话分叉）**：最稳、最小改动、最好理解。

### 5.2 分支规则

1. **从任意消息开分支**
   - 在现有消息长按/右键菜单（[story-app-base.tsx](file:///e:/所有文件/ai-virtual-phone-clean/components/story/story-app-base.tsx#L1290-L1310)）新增按钮：**「从这里开分支」**。
   - 弹出轻量化选项：
     - 分支名称（可选，默认 `分支 #N` 或 `从第 X 楼分叉`）
     - 分支模式：
       - 当前是**番外** → 自动锁定为**番外分支**（绝不意外转主线）。
       - 当前是**主线** → 可选「**番外分支（推荐，不进记忆）**」或「**主线分支**」。
   - 创建新 `StorySession`，把原会话 `<= targetMessage`（按顺序包含该条消息）复制一份新 `id` 写入新会话（`createdAt` 保持原顺序，确保上下文时间线正确），立即切换到新分支。
2. **主线记忆归属规则（防止多分支精神分裂）**
   - 同一角色同时可能有 1 条主线和 2 条主线分支。
   - **只有标记了 `isPrimaryMain: true` 的那 1 条主线会话**才会投影进 `loadStoryProjectionEntries()`。
   - 用户如果玩到某条主线分支更喜欢，可在侧栏手动点「设为当前主线」（明确弹出提示：此操作只影响后续短期/记忆投影来源）。
   - 所有 `mode === "extra"` 的会话**永远不能**被设为 `isPrimaryMain`。
3. **分支管理**
   - 侧栏展示该角色的会话树（主线 → 子分支缩进 / 番外 → 子分支缩进）。
   - 支持：重命名分支、收藏分支、删除单条分支（删除主线根会话时需二次确认；如果该会话有子分支，提示子分支会保留为独立会话，不会被连带误删）。
   - 原消息节点上显示一个轻量小徽章（例如 `已分出 2 个分支`），点击可快速跳到同源兄弟分支。

---

## 六、模块 3：收藏与下载

### 6.1 收藏功能

分两个粒度，入口都放在现成位置，不堆砌新页面：

1. **整段会话 / 分支收藏**：
   - 顶栏或侧栏会话卡片上的「星标」按钮，切换 `StorySession.isFavorite`。
2. **单条消息 / 片段收藏**：
   - 消息长按/右键菜单增加「收藏 / 取消收藏」。
   - 写入 `favorites` 表，保存 `excerpt`（去 HTML/折叠块后的前 180 字纯文本）与可选备注 `note`。
3. **收藏查看入口**：
   - 侧栏新增「收藏夹」Tab（或弹出面板），分两个小筛选：`全部 / 整篇 / 片段`，再按 `主线 / 番外` 快速过滤。
   - 点击收藏项直接跳转到对应会话并高亮定位到那条消息（如果原消息已被删除，仍能查看保存的 `excerpt` 快照，并提示“原消息已删除”）。
   - 每个收藏项都带「下载」与「邀请共读」快捷操作。

### 6.2 下载 / 导出功能

完全复用现有的 [download-utils.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/download-utils.ts)（`downloadFile(blob, filename)`），自动适配桌面浏览器、iOS 分享与安卓壳 `AndroidShell.downloadBlob`。

1. **导出范围**：
   - 当前会话 / 当前分支
   - 某条收藏片段
   - 整个分支树（选做，Phase 2）
2. **导出格式（3 种）**：
   - **纯净阅读版 `.md`**：去掉 `<think>` / `<thinking>` / 配置的折叠标签与草稿注释，仅保留正文和角色名标题；可选是否保留 `<摘要>` / `<summary>`。适合导入阅读软件或留档重读。
   - **纯净纯文本 `.txt`**：同上，去 Markdown 标记，适合手机记事本或直接传给阅读软件。
   - **完整备份 `.json`**：保留 `session` 元数据（含 `mode`、`branchLabel`、`parentSessionId`、`customCSS`、`foldTags`）和全部 `messages.rawContent`、`storySummary`，便于以后回导还原。
3. **导出选项弹窗（保持极简）**：
   - 勾选：`排除思考/折叠标签`（默认开）、`包含每轮摘要`（默认关）、`包含系统提示消息`（默认关）。
   - 文件名格式：`<角色名>-<番外或主线>-<分支名>-YYYYMMDD.<ext>`（自动清洗非法文件名字符）。
   - 额外补充：在 `.json` 导出基础上，后续可顺手支持「从 JSON 导入为新番外会话」，导入时默认强制勾选 `mode: "extra"`，防止旧文件误污染记忆。

---

## 七、模块 4：共读功能（一键加入共读书架）

已确认方案：**共读不需要隔离，直接一键加入现有「共读」App 书架**。

### 7.1 入口与交互

1. **剧情侧栏 / 导出菜单**：「加入共读书架」（转换当前整段会话 / 分支）。
2. **收藏夹卡片**：「加入共读书架」（把某条收藏片段或合集放进书架）。
3. 点击后弹出轻量确认框：
   - 书名（可编辑，默认 `《角色名 · 主线或番外 · 分支名》`）
   - 分章方式：默认按每轮（或每 1 条 AI 正文）自动拆成 1 章；也可选合并成 1 章。
   - 邀请共读的角色 `companionCharacterId`（默认当前剧情角色，也可以选别的角色卡，比如拉朋友来看你和男主的番外）。
   - 文本清洗选项：默认去除 `<think>` / `<thinking>` / 折叠标签与草稿注释，仅保留纯净正文（复用模块 3 的导出清洗函数）。
4. 确认后提示「已加入共读书架」，去「共读」App 打开即可直接用现有的翻页、字体、批注、随笔、读书笔记和共读讨论窗一起读。

### 7.2 底层调用（直接复用现有 [reading-storage.ts](file:///e:/所有文件/ai-virtual-phone-clean/lib/reading-storage.ts)）

不改 `reading-db` 表结构，不改 `reading-engine.ts`，只调用 3 个现成函数：

1. `addBook(book)`：写入 `Book`（`format: "txt"`，`totalChapters`，`author` 为角色名或 `user x char`）。
2. `saveChapters(book.id, chapters)`：写入 `BookChapter[]`（每章 `paragraphs` 按空行/换行切分好）。
3. `saveProgress(...)`：预写 `chapterIndex: 0, scrollPosition: 0, companionCharacterId`，这样用户点开书时受邀的 `char` 已经选好了。

> 注：如果用户之后继续写了新剧情、再点一次「加入共读书架」，会作为一本新的快照书加入（标题可带日期或轮次，避免悄悄覆盖之前的批注和随笔）。

---

## 八、分阶段实施路线与验证清单

为了每次改动都小而稳、方便你分批验收，建议拆成 4 个独立提交：

| 阶段 | 交付内容 | 预计改动文件 |
| --- | --- | --- |
| **Phase 1：番外模式 + 多会话底座** | Dexie v2 升级、解除单会话去重、番外单向隔离门禁（`loadStoryProjectionEntries` + 两处 `recordCharacterActivity`，同时确保本分支自身上下文完整可见）、侧栏分组（主线/番外）、新建番外、顶栏隔离徽章、修复 `debug-prompt-panel` 与 `mascot-tools` 多会话定位 | `lib/story-storage.ts`, `lib/story-engine.ts`, `components/story/story-app-base.tsx`, `components/debug-prompt-panel.tsx`, `lib/mascot-tools.ts` |
| **Phase 2：自由开分支** | 消息菜单「从这里开分支」、选择分支模式与命名、会话树侧栏展示、原消息分支角标与兄弟分支切换、设为当前主线、安全删除分支 | `lib/story-storage.ts`, `components/story/story-app-base.tsx`, `styles/story.css` |
| **Phase 3：收藏与下载** | `favorites` 表、整段/单条收藏与收藏夹视图、跳转定位 + 删除后快照兜底、`.md` / `.txt` / `.json` 导出（复用 `download-utils.ts`）+ 公共正文清洗函数（给下载和共读共用） | `lib/story-storage.ts`, `lib/story-export.ts`（新建）, `components/story/story-app-base.tsx`, `styles/story.css` |
| **Phase 4：一键加入共读书架** | 侧栏与收藏夹增加「加入共读书架」弹窗、选择书名/分章/受邀 `char`、调用 `addBook` + `saveChapters` + `saveProgress` 写入 `reading-db` | `lib/story-export.ts`, `components/story/story-app-base.tsx` |

### 关键验收用例（实施后逐项核对）

1. **番外单向隔离 + 分支内上下文**：
   - 在番外分支 B 发 3 轮对话后：
     - 分支 B 第 3 轮生成时，Prompt **包含**分支 B 前 2 轮（及分叉前拷贝的前置楼层），以及主线核心/长期记忆；
     - 分支 B 第 3 轮生成时，Prompt **不包含**原线分叉点之后或兄弟分支 C 的消息；
     - `loadStoryProjectionEntries(characterId)` **不含**任何番外消息的 `storySummary`；
     - 主聊天/朋友圈/日记的 `recent_events` **看不到**番外内容；
     - 番外发送时 `recordCharacterActivity` 调用次数为 **0**（长期记忆计数器不涨、复杂记忆/记忆宫殿不触发）。
2. **分支互不串味**：
   - 从第 3 楼分叉出分支 B，在 B 里删改消息或重新生成，切回原线 A 消息完全不变。
   - 主线分叉出的番外分支不改变原主线的 `isPrimaryMain`。
3. **收藏与导出**：
   - 删除原消息后，收藏夹里仍可看见保存的 `excerpt` 快照。
   - `.md` / `.txt` 导出默认不含 `<think>` / `<thinking>`；`.json` 保留原始 `rawContent` 和 `mode`。
   - 桌面 Web 浏览器可触发下载，安卓壳走 `AndroidShell.downloadBlob`。
4. **一键加入共读书架**：
   - 点击「加入共读书架」后，打开「共读」App 能在书架上看到该书、章节正文干净无 `<think>`、默认陪伴角色已选中受邀 `char`。
5. **静态检查**：
   - `.\node_modules\.bin\tsc.cmd --noEmit`（除仓库既有无关报错 `lib/xhs-lite/engine.ts` 外，本次改动 0 新增报错）。

---

## 九、开写前只剩 1 个小确认

1. **主线发剧情时的“数了两遍”**（上面第二部分第 2 条）：
   - 现状：主线每发 1 轮剧情，记忆总结计数器会 **+3**（`story-engine.ts` 加 1，界面层 `story-app-base.tsx` 又加 2）。
   - **番外模式无论选哪个都会是 0**。主线这边你是想：
     - **维持原样**（只管好番外不计数，不动主线既有习惯）
     - **顺手改成每轮 +1**（只数 1 遍，更准确）

确认这一条，我就可以从 **Phase 1（番外模式 + 多会话底座）** 开始动手。
