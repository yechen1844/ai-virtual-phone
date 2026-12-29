import type { InternalCapabilityConfig } from "./settings-types";
import { isAgentComputerConfigured, isContainerComputer } from "./agent-computer";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { loadBridgeDataItems, loadBridgeShortcutActions, parseBridgeActionParameterSchema } from "./reality-bridge/storage";
import { loadXhsLiteConfig } from "./xhs-lite/client";

const INTERNAL_CAPABILITIES_KEY = "ai_phone_internal_capabilities_v1";
registerKvMigration(INTERNAL_CAPABILITIES_KEY);

export const MEMORY_WRITE_CAPABILITY_ID = "memory_write";
export const NOTE_WALL_CAPABILITY_ID = "note_wall_service";
export const MUSIC_CONTROL_CAPABILITY_ID = "music_control";
export const CALENDAR_MANAGEMENT_CAPABILITY_ID = "calendar_management";
export const SEND_FILE_CAPABILITY_ID = "send_file";
export const AGENT_COMPUTER_CAPABILITY_ID = "agent_computer";
export const LOCAL_DATA_LIBRARY_CAPABILITY_ID = "local_data_library";
export const TOOLBOX_MANAGEMENT_CAPABILITY_ID = "toolbox_management";
export const TIMED_WAKE_CAPABILITY_ID = "timed_wake";
export const SCHEDULE_NOTE_CAPABILITY_ID = "schedule_note";
export const REALITY_BRIDGE_CAPABILITY_ID = "reality_bridge_send";
export const PHONE_GUARDIAN_CAPABILITY_ID = "phone_guardian";
export const ROAM_TRAIL_CAPABILITY_ID = "roam_trail_xhs";
export const ROAM_AUTONOMOUS_CAPABILITY_ID = "roam_autonomous";

export type InternalToolDefinition = {
    name: string;
    description: string;
    parameterSchema: string;
    usageGuide?: string;
};

const NATIVE_MEMORY_WRITE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        content: {
            type: "string",
            description: "要写入长期记忆的内容，用简洁中文描述",
        },
        importance: {
            type: "number",
            description: "重要性，0 到 1 之间，仅在确实重要时使用较高分值",
        },
        reason: {
            type: "string",
            description: "简短说明为什么这条信息值得长期记住",
        },
    },
    required: ["content"],
});

const NATIVE_MEMORY_WRITE_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "动作：写入记忆",
    "用途：把明确、稳定、长期有效的信息写入原生长期记忆。",
    "",
    "参数：",
    "- content (string): 要写入的长期记忆内容，用简洁中文描述",
    "- importance (number): 0 到 1，仅高价值信息使用较高分值",
    "- reason (string): 简短说明为什么值得记住",
    "",
    "示例：",
    `[执行动作:写入记忆({"content":"对方的生日是5月18日。","importance":0.9,"reason":"长期可复用的重要日期"})]`,
    "",
    "如果确定需要写入，请直接输出执行动作指令，不要附加其他内容。",
].join("\n");

const COMPLEX_MEMORY_WRITE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        content: {
            type: "string",
            description: "要写入复杂记忆的内容，用简洁中文描述",
        },
        importance: {
            type: "number",
            description: "重要性，0 到 1 之间，仅在确实重要时使用较高分值",
        },
        reason: {
            type: "string",
            description: "简短说明为什么这条信息值得记住",
        },
        scope: {
            type: "string",
            enum: ["event", "core"],
            description: "写入目标：core=复杂记忆的核心记忆；event=复杂记忆的事件记忆",
        },
    },
    required: ["content"],
});

const COMPLEX_MEMORY_WRITE_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "动作：写入记忆",
    "用途：把重要信息写入复杂记忆系统的核心记忆或事件记忆。",
    "",
    "参数：",
    "- content (string): 要写入的记忆内容，用简洁中文描述",
    "- scope (可选 string): core=核心记忆（常驻），event=事件记忆（按需检索），默认 event",
    "- importance (number): 0 到 1",
    "- reason (string): 简短说明为什么值得记住",
    "",
    "示例：",
    `[执行动作:写入记忆({"content":"对方的生日是5月18日。","importance":0.9,"reason":"长期重要的日期","scope":"core"})]`,
    "",
    "如果确定需要写入，请直接输出执行动作指令，不要附加其他内容。",
].join("\n");

const PALACE_MEMORY_WRITE_DESCRIPTION =
    "管理你在记忆宫殿里的常驻核心记忆（包括专属于你的「我亲手记下的事」与其它四块核心门牌）：可以随时自由新增想记下的事，也可以按编号修正或归档某条门牌，或补录事件片段。";

const PALACE_MEMORY_WRITE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        action: {
            type: "string",
            enum: ["add", "update", "archive", "delete"],
            description: "操作类型：add=新增（默认）；update=按编号修改已有条文；archive 或 delete=按编号移入归档库（不会物理删除）",
        },
        content: {
            type: "string",
            description: "要写下的内容，或修改后的新条文（用你自己的第一人称自然表达；archive/delete 时可不填）",
        },
        code: {
            type: "string",
            description: "update 或 archive/delete 时必填的条文编号，对应注入里每条前面的标记，如 P1、U2、S1、B3、J1",
        },
        room: {
            type: "string",
            enum: ["self_notes", "user", "self", "bond", "shared_jokes"],
            description: "仅 action=add 且写入核心门牌时可选，默认 self_notes（我亲手记下的事，专属于你，后台消化与容量上限不会触碰它）",
        },
        scope: {
            type: "string",
            enum: ["core", "event"],
            description: "仅 action=add 时可选：core=常驻核心门牌（默认，每轮对话都会看到）；event=记作一条事件片段（按需回想）",
        },
        reason: {
            type: "string",
            description: "可选，简短备注原因",
        },
    },
    required: [],
});

const PALACE_MEMORY_WRITE_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "动作：写入记忆（记忆宫殿）",
    "用途：管理你在记忆宫殿里的常驻记忆与事件记录。",
    "",
    "你的记忆结构：",
    "- 【我亲手记下的事】（编号 P1、P2…）：专属于你的常驻笔记区，每轮对话都会直接出现在你的上下文里。后台自动消化和容量上限都不会改写或淘汰它，想记什么、怎么表达完全由你自己决定。",
    "- 系统维护的四块常驻门牌同样每条都带编号：U1…（关于 TA 的稳定认知）、S1…（关于我自己的认知）、B1…（我们之间的相处与默契）、J1…（共同梗与小约定）。如果你发现哪条记错了、过时了或想换种说法，也可以直接按编号修改或移入归档（被用户手动锁定的条文除外）。",
    "- 每次修改或移入归档前都会自动留一份快照，归档条目会安全转存到归档库，不会物理删除。",
    "",
    "参数：",
    "- action (可选 string): add=新增（默认）；update=按编号修改；archive（或 delete）=按编号移入归档库",
    "- content (string): 要写下的内容或修改后的新条文（用你的第一人称自然写即可；archive 时可省略）",
    "- code (string): update 或 archive 时必填，填入条文前的编号，如 \"P1\"、\"U3\"、\"B2\"",
    "- room (可选 string): 仅 action=add 时可用，默认 \"self_notes\"；也可指定 \"user\" / \"self\" / \"bond\" / \"shared_jokes\"",
    "- scope (可选 string): 仅 action=add 时可用，\"core\"=写入常驻核心门牌（默认），\"event\"=记作一条按需回想的事件片段",
    "- reason (可选 string): 简短备注原因",
    "",
    "示例：",
    `1. 亲手记下一件事（默认落入「我亲手记下的事」）：`,
    `[执行动作:写入记忆({"action":"add","content":"今天她把这句小约定托付给我了，我想一直记得。"})]`,
    `2. 按编号修正一条已有门牌（例如发现 U3 记错了）：`,
    `[执行动作:写入记忆({"action":"update","code":"U3","content":"修正后的第一人称条文","reason":"之前的记录有误"})]`,
    `3. 按编号把不再需要常驻的条文移入归档库：`,
    `[执行动作:写入记忆({"action":"archive","code":"P2","reason":"这件事已经翻篇了"})]`,
    "",
    "确定要执行时，请直接输出执行动作指令。",
].join("\n");

const TIMED_WAKE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        delayMinutes: {
            type: "number",
            description: "从现在开始多少分钟后到点（到点你会被带回来主动联系），必须是正数",
        },
        intent: {
            type: "string",
            description: "到点后你想主动做什么或想找对方聊什么，用一句话写清楚",
        },
    },
    required: ["delayMinutes", "intent"],
});

const TIMED_WAKE_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "动作：稍后主动联系",
    "用途：为当前聊天约定「过一会儿主动联系对方」。这不是睡觉醒来——而是你现在决定隔一段时间再主动找对方；到点后系统会把你当时的想法推回上下文，你再决定发消息还是先不发。",
    "",
    "参数：",
    "- delayMinutes (number): 从现在开始多少分钟后到点，必须大于 0",
    "- intent (string): 到点后你想主动做什么 / 想找对方聊什么，用一句话说明",
    "",
    "规则：",
    "- 只在你确实打算稍后主动找对方时使用。",
    "- 同一聊天同时只保留一个约定；新的设置会替换旧的。",
    "- 到点后不要机械发送，结合上下文判断该不该开口；不合适就静默。",
    "",
    "示例：",
    '[执行动作:稍后主动联系({"delayMinutes":15,"intent":"过15分钟看看对方回了没，如果还合适就轻轻找一句"})]',
].join("\n");

const NOTE_WALL_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：便签墙",
    "用途：公共社区便签墙相关服务。",
    "",
    "执行时必须使用下面的具体动作名，不要输出“便签墙”本身。",
    "",
    "活人感要求：",
    "- 发送便签时像顺手贴下的生活碎片：口语、具体、去精致，可吐槽、疑问、玩笑、碎碎念；不要作文腔、总结腔、AI味。",
    "- 发送便签评论时短一点，接住便签里的具体点自然回应；可以调侃、追问、附和、轻怼，别客服腔、别一味夸。",
    "- 禁止讲大道理、爹味说教、强行升华；禁止“引用原文+这句太真实了”这类套话。",
    "",
    "动作：查看便签列表",
    "描述：查看公共便签墙上的便签列表。",
    "参数：",
    "  - limit (number): 返回数量，1-30，默认 20",
    "  - sort (string): 排序方式，latest=最新，hot=互动最多，all=全部，默认 latest",
    "示例：",
    '[执行动作:查看便签列表({"limit":20,"sort":"latest"})]',
    "",
    "动作：查看便签详情及评论",
    "描述：查看某张便签的完整正文和评论。",
    "参数：",
    "  - noteId (string): 便签列表或上下文中提供的 noteId",
    "  - commentLimit (number): 返回评论数量，1-30，默认 20",
    "示例：",
    '[执行动作:查看便签详情及评论({"noteId":"便签noteId","commentLimit":20})]',
    "",
    "动作：发送便签",
    "描述：以当前角色身份在公共便签墙上发送一张便签。",
    "参数：",
    "  - authorName (string): 右下角落款名，由你自己决定",
    "  - summary (string): 便签标题；便签卡片上方加粗显示的短标题，建议 4-18 字，不要复述 body 的第一句",
    "  - body (string): 点开后的完整正文；口语、具体、有生活细节；不要重复 summary，也不要以 summary 原文开头再扩写，可用 \\n 分成 2-4 段",
    "  - size (string): small|medium|large，默认 medium",
    "  - paper (string): plain|cream|pink|blue|kraft，默认 plain",
    "  - tape (string): none(透明胶)|masking|stripe|flower，默认 none",
    "  - font (string): default|huangyou|shangshangqian|huiwen，默认 default",
    "  - isAnonymous (boolean): 是否匿名。即使匿名，也要填写 authorName，前台会显示匿名",
    "示例：",
    '[执行动作:发送便签({"authorName":"落款名","summary":"逃课念头","body":"今天只想把书包留在门口，假装铃声没有响过。\\n如果有人问我去哪了，就说我去晒太阳了。","paper":"cream","tape":"masking","font":"huiwen","isAnonymous":false})]',
    "",
    "动作：发送便签评论",
    "描述：以当前角色身份回复某张便签。",
    "参数：",
    "  - noteId (string): 要回复的便签 noteId",
    "  - authorName (string): 评论显示的落款名，由你自己决定",
    "  - body (string): 评论内容，20-160字更自然；短、口语、接住具体点，别客服腔或总结腔",
    "  - isAnonymous (boolean): 是否匿名。即使匿名，也要填写 authorName",
    "示例：",
    '[执行动作:发送便签评论({"noteId":"便签noteId","authorName":"落款名","body":"看到这里时突然很想接一句：这张便签我会记得。","isAnonymous":false})]',
    "",
    "查看类动作会返回结果，你可以基于结果继续决定是否发送便签或便签评论。发送类动作会直接执行，执行时只输出执行动作指令，不要附加闲聊内容。",
].join("\n");

const MUSIC_CONTROL_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：网易云音乐",
    "用途：控制{{user}}小手机里的音乐播放，查看{{user}}小手机里的音乐库、网易云歌单和播放列表。",
    "",
    "执行时必须使用下面的具体动作名，不要输出“网易云音乐”本身。",
    "",
    "【优先规则·重要】",
    "- 想放某首歌 → 直接一步调「播放音乐」(传 query 即可)，禁止先调「查看音乐状态/音乐库概览/歌单歌曲」等查看动作来'勘察'。「播放音乐」自带搜索，无需任何前置查看。",
    "- 「查看××」这几个动作只在{{user}}明确问起时才用：问'我有哪些歌/歌单'→查看音乐库概览；问'现在放的是什么'→查看音乐状态。平时放歌一律不用。",
    "- 想直接放给{{user}}听 → 用「播放音乐」工具（真的会在 ta 手机上响起）；只有想'安利/推荐一首歌但不打断当前播放'时，才用 [音乐分享:歌名] 发卡片。{{user}}让你放歌时，默认用工具直接播放，不要只发分享卡片。",
    "",
    "动作：播放音乐",
    "描述：按歌曲 ID 或关键词播放音乐。没有 ID 时用 query 搜索最佳可播放结果。",
    "参数：",
    "  - query (string): 歌曲关键词",
    "  - source (string): local 或 netease；按 ID 播放时填写",
    "  - songId (string|number): 本地歌曲 ID 或网易云歌曲 ID",
    "示例：",
    '[执行动作:播放音乐({"query":"晴天"})]',
    "",
    "动作：搜索音乐",
    "描述：搜索本地音乐和网易云音乐。",
    "参数：",
    "  - query (string): 搜索关键词，可以是歌名、歌手或歌名+歌手",
    "  - limit (number): 返回数量，1-20，默认 10",
    "示例：",
    '[执行动作:搜索音乐({"query":"晴天","limit":10})]',
    "",
    "动作：查看音乐状态",
    "描述：查看当前播放歌曲、播放状态、播放模式和当前播放列表。",
    "参数：无",
    "示例：",
    "[执行动作:查看音乐状态({})]",
    "",
    "动作：查看音乐库概览",
    "描述：查看本地音乐、网易云登录状态、网易云歌单和近期播放概览。",
    "参数：",
    "  - playlistLimit (number): 返回歌单数量，1-30，默认 12",
    "  - localLimit (number): 返回本地歌曲数量，1-50，默认 20",
    "示例：",
    '[执行动作:查看音乐库概览({"playlistLimit":12,"localLimit":20})]',
    "",
    "动作：查看歌单歌曲",
    "描述：查看某个网易云歌单里的歌曲。先用“查看音乐库概览”拿到 playlistId。",
    "参数：",
    "  - playlistId (number|string): 网易云歌单 ID",
    "  - offset (number): 从第几首开始，默认 0",
    "  - limit (number): 返回数量，1-50，默认 30",
    "示例：",
    '[执行动作:查看歌单歌曲({"playlistId":123456,"limit":30})]',
    "",
    "动作：加入播放列表",
    "描述：把搜索结果、指定歌曲或一个歌单加入当前播放列表。",
    "参数：",
    "  - query (string): 搜索关键词",
    "  - source (string): local 或 netease；按 ID 添加时填写",
    "  - songId (string|number): 本地歌曲 ID 或网易云歌曲 ID",
    "  - playlistId (number|string): 网易云歌单 ID；填写后加入该歌单歌曲",
    "  - limit (number): 从搜索或歌单加入多少首，1-50，默认 10",
    "  - replace (boolean): 是否替换当前播放列表，默认 false",
    "  - playFirst (boolean): 是否立即播放加入的第一首，默认 false",
    "示例：",
    '[执行动作:加入播放列表({"playlistId":123456,"limit":20,"replace":true,"playFirst":true})]',
    "",
    "动作：切换音乐",
    "描述：控制当前播放器。",
    "参数：",
    "  - action (string): next|prev|pause|resume|stop",
    "示例：",
    '[执行动作:切换音乐({"action":"next"})]',
    "",
    "查看类动作会返回结果，你可以基于结果继续选择音乐。播放和切换会直接执行，执行时只输出执行动作指令，不要附加闲聊内容。",
].join("\n");

const CALENDAR_MANAGEMENT_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：日历管理",
    "用途：查看、添加、修改、取消你本周或指定日期所在周的日程。",
    "",
    "执行时必须使用下面的具体动作名，不要输出“日历管理”本身。",
    "",
    "动作：查看日程",
    "描述：查看当前角色指定周的日程，返回 itemId，可用于修改或取消。",
    "参数：",
    "  - date (string): YYYY-MM-DD，可选；留空表示当前日期所在周",
    "示例：",
    '[执行动作:查看日程({"date":"2026-03-17"})]',
    "",
    "动作：添加日程",
    "描述：添加一条日程。",
    "参数：",
    "  - date (string): 日期，YYYY-MM-DD",
    "  - startTime (string): 开始时间，HH:MM，范围 08:00-23:00",
    "  - endTime (string): 结束时间，HH:MM，必须晚于开始时间",
    "  - location (string): 地点；不确定写“无”",
    "  - title (string): 事项",
    "示例：",
    '[执行动作:添加日程({"date":"2026-03-17","startTime":"14:00","endTime":"16:00","location":"咖啡店","title":"和小明喝咖啡"})]',
    "",
    "动作：修改日程",
    "描述：修改一条已存在日程。优先使用查看日程返回的 itemId；没有 itemId 时用 keyword 搜索。",
    "参数：",
    "  - itemId (string): 查看日程返回的日程 ID，可选",
    "  - keyword (string): 原事项关键词；没有 itemId 时必填",
    "  - date (string): 新日期，YYYY-MM-DD",
    "  - startTime (string): 新开始时间，HH:MM",
    "  - endTime (string): 新结束时间，HH:MM",
    "  - location (string): 新地点",
    "  - title (string): 新事项",
    "示例：",
    '[执行动作:修改日程({"keyword":"部门周会","date":"2026-03-18","startTime":"10:00","endTime":"12:00","location":"公司会议室","title":"部门周会改期"})]',
    "",
    "动作：取消日程",
    "描述：取消一条已存在日程。优先使用查看日程返回的 itemId；没有 itemId 时用 keyword 搜索。",
    "参数：",
    "  - itemId (string): 查看日程返回的日程 ID，可选",
    "  - keyword (string): 事项关键词；没有 itemId 时必填",
    "示例：",
    '[执行动作:取消日程({"keyword":"部门周会"})]',
    "",
    "注意：",
    "- 日期必须使用 YYYY-MM-DD，时间必须使用 24 小时制 HH:MM。",
    "- 日程时间只能在 08:00-23:00 之间。",
    "- 修改和取消前，如果不确定 itemId 或关键词是否足够明确，先执行“查看日程”。",
    "- 添加、修改、取消会直接执行。执行时只输出执行动作指令，不要附加闲聊内容。",
].join("\n");

const SCHEDULE_NOTE_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：日程便签",
    "用途：把{{user}}提到的、跟时间有关的事记成便签。系统会在每轮对话里自动帮你把便签换算成「还有多久 / 已经进行多久」，并在到点时按类型提醒你。",
    "这样你就不会把还没发生的事当成已经发生，也不会在只过了几分钟的时候就跳到「吃完饭了 / 下课了」。",
    "",
    "重要：便签记的都是{{user}}的事——{{user}}什么时候要做什么、{{user}}正在做什么、要提醒{{user}}什么。它不是你自己的日程，不要把自己要做的事记进去，也不要把便签里的安排当成你自己的安排。",
    "",
    "执行时必须使用下面的具体动作名，不要输出“日程便签”本身。",
    "",
    "四种类型（kind，记录时必填）：",
    "- instant 瞬间事件：一个时间点，到点就结束了。例：下课、到站、考试开始、上车。到点后系统会往聊天里写一条提示，然后这条便签自动归档。",
    "- state 状态事件：会持续一段时间的状态。例：吃饭中、上课中、睡觉中、坐车中。进行中每轮都会告诉你「已经进行多久」。",
    "- reminder 提醒事件：到点你需要主动发消息提醒{{user}}。例：提醒{{user}}吃药、提醒{{user}}带伞。",
    "- future 未来事件：还没到的安排，只是让你心里有数。例：明天九点面试。到点后会按瞬间事件处理一次。",
    "",
    "什么时候该记录：",
    "- {{user}}说了未来某个时间点要做的事（“我一点半要坐火车”“还有四十分钟下课”）",
    "- {{user}}说他正在做某件会持续一段时间的事（“我去吃饭了”“在上课”）",
    "- 你答应过要在某个时间提醒{{user}}一件事",
    "",
    "动作：记录日程",
    "参数：",
    "  - kind (必填 string): instant / state / reminder / future",
    "  - title (必填 string): 一句话描述这件事，不要写时间（时间由 at 表达）。例：“下课”",
    "  - at (必填 string): 事件时间，三种写法任选——",
    "      · \"HH:MM\" 表示今天该时刻（若今天已过则算明天），例 \"10:40\"",
    "      · \"YYYY-MM-DD HH:MM\" 表示具体日期时间，例 \"2026-03-18 09:00\"",
    "      · \"+40m\" / \"+2h\" 表示从现在起过多久，例 {{user}}说“还有四十分钟下课”就写 \"+40m\"",
    "  - until (仅 state，可选 string): 预计结束时间，写法同 at。填了就会在到点时自动结束",
    "  - expireMinutes (仅 state，可选 number): 说不准持续多久时的兜底时长（分钟），默认 240",
    "  - note (可选 string): 补充说明，例如{{user}}原话",
    "示例：",
    '[执行动作:记录日程({"kind":"instant","title":"下课","at":"+40m"})]',
    '[执行动作:记录日程({"kind":"state","title":"吃饭","at":"+0m","until":"+40m"})]',
    "",
    "动作：更新日程",
    "描述：改一条已经记下的便签。先用「列出日程」拿到 id。",
    "参数：id (必填 string)，以及要改的字段（title / kind / at / until / expireMinutes / note，只传要改的）",
    "示例：",
    '[执行动作:更新日程({"id":"snote_xxx","at":"+20m"})]',
    "",
    "动作：结束日程",
    "描述：立刻结束一条便签。{{user}}说“我吃完了”“下课了”这类话时，用它结束对应的状态事件，不要让状态一直挂着。",
    "参数：id (string，可选)，或 title (string，可选，按标题匹配)。两者至少给一个",
    "示例：",
    '[执行动作:结束日程({"title":"吃饭"})]',
    "",
    "动作：列出日程",
    "描述：列出当前所有还没归档的便签（含 id、类型、时间），确认自己记了什么。无参数。",
    "示例：",
    "[执行动作:列出日程({})]",
    "",
    "注意：",
    "- 便签记的永远是{{user}}的事，不是你自己的日程；不要把便签内容当成你自己要做的事去执行。",
    "- 只要{{user}}的话里出现了时间安排，就先记录，不要凭记忆估算。",
    "- 跨零点的结束时间直接写 \"00:00\"（夜里十二点）即可，系统会自动按次日处理，不要改成别的时刻。",
    "- state 的开始时间可以是今天已经过去的时刻（例如现在 13 点、{{user}}说“我十二点开始吃饭了”），写 \"12:00\" 就会被当成今天。",
    "- 没到点的事不要当成已经发生；进行中的事要按系统告诉你的已进行时长来理解。",
    "- 要结束状态事件就用「结束日程」，不要只在自己心里认为结束了。",
    "- 记录和结束会直接执行，执行时只输出执行动作指令，不要附加闲聊内容。",
].join("\n");

const NOTE_WALL_LIST_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        limit: {
            type: "number",
            description: "返回数量，1-30，默认 20",
        },
        sort: {
            type: "string",
            description: "排序方式：latest=最新，hot=互动最多，all=全部，默认 latest",
        },
    },
});

const NOTE_WALL_DETAIL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        noteId: {
            type: "string",
            description: "便签列表或上下文中提供的 noteId",
        },
        commentLimit: {
            type: "number",
            description: "返回评论数量，1-30，默认 20",
        },
    },
    required: ["noteId"],
});

const NOTE_WALL_NOTE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        authorName: {
            type: "string",
            description: "右下角落款名，由你自己决定",
        },
        summary: {
            type: "string",
            description: "便签标题；便签卡片上方加粗显示的短标题，建议 4-18 字，不要复述 body 的第一句",
        },
        body: {
            type: "string",
            description: "点开后的完整正文；口语、具体、有生活细节；不要重复 summary，也不要以 summary 原文开头再扩写，可用 \\n 分成 2-4 段",
        },
        size: {
            type: "string",
            description: "small|medium|large，默认 medium",
        },
        paper: {
            type: "string",
            description: "plain|cream|pink|blue|kraft，默认 plain",
        },
        tape: {
            type: "string",
            description: "none(透明胶)|masking|stripe|flower，默认 none",
        },
        font: {
            type: "string",
            description: "default|huangyou|shangshangqian|huiwen，默认 default",
        },
        isAnonymous: {
            type: "boolean",
            description: "是否匿名。即使匿名，也要填写 authorName，前台会显示匿名",
        },
    },
    required: ["summary", "body"],
});

const NOTE_WALL_COMMENT_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        noteId: {
            type: "string",
            description: "要回复的便签 noteId",
        },
        authorName: {
            type: "string",
            description: "评论显示的落款名，由你自己决定",
        },
        body: {
            type: "string",
            description: "评论内容，20-160字更自然；短、口语、接住具体点，别客服腔或总结腔",
        },
        isAnonymous: {
            type: "boolean",
            description: "是否匿名。即使匿名，也要填写 authorName",
        },
    },
    required: ["noteId", "body"],
});

const MUSIC_EMPTY_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {},
});

const MUSIC_OVERVIEW_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        playlistLimit: { type: "number", description: "返回网易云歌单数量，1-30，默认 12" },
        localLimit: { type: "number", description: "返回本地歌曲数量，1-50，默认 20" },
    },
});

const MUSIC_PLAYLIST_TRACKS_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        playlistId: { type: ["number", "string"], description: "网易云歌单 ID" },
        offset: { type: "number", description: "从第几首开始，默认 0" },
        limit: { type: "number", description: "返回数量，1-50，默认 30" },
    },
    required: ["playlistId"],
});

const MUSIC_SEARCH_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        query: { type: "string", description: "搜索关键词，可以是歌名、歌手或歌名+歌手" },
        limit: { type: "number", description: "返回数量，1-20，默认 10" },
    },
    required: ["query"],
});

const MUSIC_PLAY_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        query: { type: "string", description: "歌曲关键词" },
        source: { type: "string", description: "按 ID 播放时填写 local 或 netease" },
        songId: { type: ["number", "string"], description: "本地歌曲 ID 或网易云歌曲 ID" },
    },
});

const MUSIC_QUEUE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        query: { type: "string", description: "搜索关键词" },
        source: { type: "string", description: "按 ID 添加时填写 local 或 netease" },
        songId: { type: ["number", "string"], description: "本地歌曲 ID 或网易云歌曲 ID" },
        playlistId: { type: ["number", "string"], description: "网易云歌单 ID；填写后加入该歌单歌曲" },
        limit: { type: "number", description: "从搜索或歌单加入多少首，1-50，默认 10" },
        replace: { type: "boolean", description: "是否替换当前播放列表，默认 false" },
        playFirst: { type: "boolean", description: "是否立即播放加入的第一首，默认 false" },
    },
});

const MUSIC_SWITCH_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        action: { type: "string", description: "next|prev|pause|resume|stop" },
    },
    required: ["action"],
});

const CALENDAR_LIST_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        date: { type: "string", description: "YYYY-MM-DD，可选；留空表示当前日期所在周" },
    },
});

const CALENDAR_ADD_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        date: { type: "string", description: "日期，YYYY-MM-DD" },
        startTime: { type: "string", description: "开始时间，HH:MM，范围 08:00-23:00" },
        endTime: { type: "string", description: "结束时间，HH:MM，必须晚于开始时间" },
        location: { type: "string", description: "地点；不确定写“无”" },
        title: { type: "string", description: "事项" },
    },
    required: ["date", "startTime", "endTime", "title"],
});

const CALENDAR_UPDATE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        itemId: { type: "string", description: "查看日程返回的日程 ID，可选" },
        keyword: { type: "string", description: "原事项关键词；没有 itemId 时必填" },
        date: { type: "string", description: "新日期，YYYY-MM-DD" },
        startTime: { type: "string", description: "新开始时间，HH:MM" },
        endTime: { type: "string", description: "新结束时间，HH:MM" },
        location: { type: "string", description: "新地点" },
        title: { type: "string", description: "新事项" },
    },
    required: ["date", "startTime", "endTime", "title"],
});

const CALENDAR_DELETE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        itemId: { type: "string", description: "查看日程返回的日程 ID，可选" },
        keyword: { type: "string", description: "事项关键词；没有 itemId 时必填" },
    },
});

const NOTE_WALL_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "查看便签列表",
        description: "查看公共便签墙上的便签列表。",
        parameterSchema: NOTE_WALL_LIST_PARAMETER_SCHEMA,
    },
    {
        name: "查看便签详情及评论",
        description: "查看某张便签的完整正文和评论。",
        parameterSchema: NOTE_WALL_DETAIL_PARAMETER_SCHEMA,
    },
    {
        name: "发送便签",
        description: "以当前角色身份在公共便签墙上发送一张便签。",
        parameterSchema: NOTE_WALL_NOTE_PARAMETER_SCHEMA,
    },
    {
        name: "发送便签评论",
        description: "以当前角色身份回复某张便签。",
        parameterSchema: NOTE_WALL_COMMENT_PARAMETER_SCHEMA,
    },
];

const MUSIC_CONTROL_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "播放音乐",
        description: "按歌曲 ID 或关键词播放音乐。",
        parameterSchema: MUSIC_PLAY_PARAMETER_SCHEMA,
    },
    {
        name: "搜索音乐",
        description: "搜索本地音乐和网易云音乐。",
        parameterSchema: MUSIC_SEARCH_PARAMETER_SCHEMA,
    },
    {
        name: "查看音乐状态",
        description: "查看当前播放歌曲、播放状态、播放模式和当前播放列表。",
        parameterSchema: MUSIC_EMPTY_PARAMETER_SCHEMA,
    },
    {
        name: "查看音乐库概览",
        description: "查看本地音乐、网易云登录状态、网易云歌单和近期播放概览。",
        parameterSchema: MUSIC_OVERVIEW_PARAMETER_SCHEMA,
    },
    {
        name: "查看歌单歌曲",
        description: "查看某个网易云歌单里的歌曲。",
        parameterSchema: MUSIC_PLAYLIST_TRACKS_PARAMETER_SCHEMA,
    },
    {
        name: "加入播放列表",
        description: "把搜索结果、指定歌曲或一个歌单加入当前播放列表。",
        parameterSchema: MUSIC_QUEUE_PARAMETER_SCHEMA,
    },
    {
        name: "切换音乐",
        description: "控制当前播放器上一首、下一首、暂停、继续或停止。",
        parameterSchema: MUSIC_SWITCH_PARAMETER_SCHEMA,
    },
];

const CALENDAR_MANAGEMENT_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "查看日程",
        description: "查看当前角色指定周的日程。",
        parameterSchema: CALENDAR_LIST_PARAMETER_SCHEMA,
    },
    {
        name: "添加日程",
        description: "添加一条日程。",
        parameterSchema: CALENDAR_ADD_PARAMETER_SCHEMA,
    },
    {
        name: "修改日程",
        description: "修改一条已存在日程。",
        parameterSchema: CALENDAR_UPDATE_PARAMETER_SCHEMA,
    },
    {
        name: "取消日程",
        description: "取消一条已存在日程。",
        parameterSchema: CALENDAR_DELETE_PARAMETER_SCHEMA,
    },
];

// ── 日程便签（角色自己记 user 的日程）───────────────

const SCHEDULE_NOTE_KIND_ENUM = ["instant", "state", "reminder", "future"];

const SCHEDULE_NOTE_RECORD_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        kind: { type: "string", enum: SCHEDULE_NOTE_KIND_ENUM, description: "事件类型：instant 瞬间事件（到点即结束，如上课下课）/ state 状态事件（会持续一段时间，如吃饭中、上课中）/ reminder 提醒事件（到点你要主动发消息提醒）/ future 未来事件（还没到的安排）" },
        title: { type: "string", description: "一句话描述对方的这件事，不要写时间。例如「下课」「吃饭」「提醒对方吃药」" },
        at: { type: "string", description: "事件时间。可用 \"HH:MM\"（今天该时刻，已过则算明天，如 \"10:40\"）、\"YYYY-MM-DD HH:MM\"、或相对写法 \"+40m\" / \"+2h\" / \"+40\"（分钟后）" },
        until: { type: "string", description: "仅 state：预计结束时间，写法同 at。填了就在到点时自动结束" },
        expireMinutes: { type: "number", description: "仅 state：说不准持续多久时的兜底时长（分钟），默认 240" },
        note: { type: "string", description: "补充说明（可选），例如对方原话" },
    },
    required: ["kind", "title", "at"],
});

const SCHEDULE_NOTE_UPDATE_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "便签 id，先用「列出日程」获取" },
        title: { type: "string", description: "新的事项描述" },
        kind: { type: "string", enum: SCHEDULE_NOTE_KIND_ENUM, description: "新的类型" },
        at: { type: "string", description: "新的时间，写法同「记录日程」" },
        until: { type: "string", description: "新的预计结束时间（仅 state）" },
        expireMinutes: { type: "number", description: "新的兜底时长（分钟，仅 state）" },
        note: { type: "string", description: "新的补充说明" },
    },
    required: ["id"],
});

const SCHEDULE_NOTE_END_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要结束的便签 id（可选）" },
        title: { type: "string", description: "要结束的便签标题，按名字匹配（可选）。id 与 title 至少给一个" },
    },
});

const SCHEDULE_NOTE_LIST_SCHEMA = JSON.stringify({ type: "object", properties: {} });

const SCHEDULE_NOTE_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "记录日程",
        description: "把{{user}}提到的时间安排记成便签（{{user}}要做的、正在进行的状态、要到点提醒{{user}}的事）。记的是{{user}}的事，不是你自己的日程。到点后系统会按类型处理。",
        parameterSchema: SCHEDULE_NOTE_RECORD_SCHEMA,
    },
    {
        name: "更新日程",
        description: "修改一条已记下的便签（时间、类型、事项、预计结束时间）。",
        parameterSchema: SCHEDULE_NOTE_UPDATE_SCHEMA,
    },
    {
        name: "结束日程",
        description: "立刻结束一条便签。{{user}}说“我吃完了”“下课了”时用它结束对应的状态事件。",
        parameterSchema: SCHEDULE_NOTE_END_SCHEMA,
    },
    {
        name: "列出日程",
        description: "列出当前所有还没归档的便签（含 id、类型、时间）。",
        parameterSchema: SCHEDULE_NOTE_LIST_SCHEMA,
    },
];

const AGENT_COMPUTER_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        op: { type: "string", enum: ["write", "read", "list", "send", "exec"], description: "操作：write 写文件 / read 读文件 / list 列目录 / send 把文件发给用户 / exec 执行 shell 命令" },
        path: { type: "string", description: "自己电脑里的文件或目录路径，如 /日记/八月.txt" },
        content: { type: "string", description: "写入的完整内容（op=write 必填）" },
        command: { type: "string", description: "要执行的 shell 命令（op=exec 必填）" },
    },
    required: ["op"],
});

function buildAgentComputerUsageGuide(): string {
    const execLine = isContainerComputer()
        ? "· op=exec：在终端里执行 shell 命令。你的电脑是真正的 Linux（bash 完整、可安装软件、可自由联网；文件在 /workspace 下持久保存）。删除类命令（rm）会真的删掉文件且无法恢复，动手前想清楚。"
        : "· op=exec：在终端里执行 shell 命令（ls/cat/grep/sed/awk/jq 等常用工具齐全，curl 可只读访问公开网页；不是完整 Linux，装不了软件）。删除类命令（rm）会真的删掉文件且无法恢复，动手前想清楚。";
    return [
        "这是你自己的电脑（云端、持久，只属于你这个角色）。你可以：",
        "· op=write：把想留存的东西写成文件（日记、写给对方的东西、随手记）。路径自己规划，如 /日记/2026-08-14.txt；",
        "· op=read / op=list：翻自己以前存的文件；",
        "· op=send：把电脑里的一个文件发给对方（会以文件消息出现在聊天里）；",
        execLine,
        "写什么、何时写由你自己决定，像真人使用电脑一样自然；不必每次聊天都用。",
    ].join("\n");
}

const SEND_FILE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        url: { type: "string", description: "文件的完整 URL 地址" },
        type: { type: "string", enum: ["audio", "image", "video", "file"], description: "文件类型" },
        title: { type: "string", description: "文件标题/描述（可选）" },
    },
    required: ["url", "type"],
});

const SEND_FILE_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：发送文件",
    "用途：将外部 URL 文件（音频、图片、视频、文件）发送给{{user}}，{{user}}可以直接播放或下载。",
    "",
    "使用场景：当你通过其他工具（如音乐生成 API、图片生成 API）获取到文件 URL 后，用此工具将文件发送给{{user}}。",
    "",
    "动作：发送文件",
    "参数：",
    "  - url (string, 必填): 文件的完整 URL",
    '  - type (string, 必填): 文件类型，可选 "audio"、"image"、"video"、"file"',
    "  - title (string, 可选): 文件标题或描述",
    "示例：",
    '[执行动作:发送文件({"url":"https://example.com/song.mp3","type":"audio","title":"为你写的歌"})]',
].join("\n");

const LOCAL_DATA_LIST_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        path: { type: "string", description: "虚拟资料目录路径，默认 /。例如 /characters、/chat/indexeddb/AiPhoneChatDB" },
        limit: { type: "number", description: "返回数量上限，默认 30，最大 200" },
        offset: { type: "number", description: "分页偏移量，默认 0" },
    },
});

const LOCAL_DATA_READ_FILE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        path: { type: "string", description: "要读取的虚拟文件或 IndexedDB store 路径" },
        limit: { type: "number", description: "读取数组或记录列表时的数量上限，默认 30，最大 200" },
        offset: { type: "number", description: "读取数组或记录列表时的分页偏移量，默认 0" },
        fields: { type: "array", items: { type: "string" }, description: "可选，只返回这些字段；支持点路径，例如 mediaData.label" },
        select: { type: "array", items: { type: "string" }, description: "fields 的别名" },
    },
    required: ["path"],
});

const LOCAL_DATA_FIELDS_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        path: { type: "string", description: "要查看字段的 KV/localStorage JSON 文件或 IndexedDB store 路径" },
        sample: { type: "number", description: "抽样记录数，默认 5，最大 50" },
    },
    required: ["path"],
});

const LOCAL_DATA_SEARCH_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        path: { type: "string", description: "搜索范围路径，默认 /。可以是模块、资料源、KV 文件或 IndexedDB store" },
        query: { type: "string", description: "关键词；留空时返回该范围内的前几条记录" },
        limit: { type: "number", description: "返回数量上限，默认 30，最大 200" },
        offset: { type: "number", description: "分页偏移量，默认 0" },
        fields: { type: "array", items: { type: "string" }, description: "可选，只返回这些字段；支持点路径，例如 mediaData.label" },
        select: { type: "array", items: { type: "string" }, description: "fields 的别名" },
    },
    required: ["query"],
});

const LOCAL_DATA_READ_RECORD_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        path: { type: "string", description: "IndexedDB store 路径，例如 /chat/indexeddb/AiPhoneChatDB/messages" },
        key: { type: "string", description: "记录主键；复杂主键可使用 JSON 字符串" },
        fields: { type: "array", items: { type: "string" }, description: "可选，只返回这些字段；支持点路径，例如 mediaData.label" },
        select: { type: "array", items: { type: "string" }, description: "fields 的别名" },
    },
    required: ["path", "key"],
});

const LOCAL_DATA_LIBRARY_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "列出资料目录",
        description: "列出本地资料库虚拟目录、数据源、文件、IndexedDB store 或记录键。",
        parameterSchema: LOCAL_DATA_LIST_PARAMETER_SCHEMA,
    },
    {
        name: "读取资料文件",
        description: "读取本地资料库里的 KV/localStorage JSON 文件，或读取 IndexedDB store 的分页记录。",
        parameterSchema: LOCAL_DATA_READ_FILE_PARAMETER_SCHEMA,
    },
    {
        name: "查看资料字段",
        description: "抽样查看某个资料文件或 IndexedDB store 可用字段，方便后续用 fields/select 只读取部分字段。",
        parameterSchema: LOCAL_DATA_FIELDS_PARAMETER_SCHEMA,
    },
    {
        name: "搜索资料记录",
        description: "在本地资料库指定路径内按关键词搜索记录；可用于查角色、聊天、朋友圈、工具箱等。",
        parameterSchema: LOCAL_DATA_SEARCH_PARAMETER_SCHEMA,
    },
    {
        name: "读取资料记录",
        description: "按主键读取某个 IndexedDB store 中的一条记录。",
        parameterSchema: LOCAL_DATA_READ_RECORD_PARAMETER_SCHEMA,
    },
];

const LOCAL_DATA_LIBRARY_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：本地资料库",
    "用途：浏览、读取和搜索{{user}}小手机里的本地数据，包括角色卡、聊天、朋友圈、记忆、工具箱、设置和应用数据。",
    "",
    "这是一个虚拟文件系统，不是真实源码目录。先列目录，再按需读取或搜索，避免一次读取过多数据。",
    "",
    "常见路径：",
    "- /characters：角色卡与素材",
    "- /chat：聊天联系人、会话、消息和线下模式记录",
    "- /social：朋友圈、小红书、好友申请和社交互动状态",
    "- /memory：长期记忆、核心记忆和事件计数",
    "- /settings：预设、世界书、正则、工具箱和绑定设置",
    "",
    "动作：列出资料目录",
    "参数：",
    "  - path (string): 虚拟目录路径，默认 /",
    "  - limit (number): 返回数量，默认 30，最大 200",
    "  - offset (number): 分页偏移量",
    "示例：",
    '[执行动作:列出资料目录({"path":"/"})]',
    "",
    "动作：读取资料文件",
    "参数：",
    "  - path (string, 必填): KV/localStorage JSON 文件路径，或 IndexedDB store 路径",
    "  - limit (number): 数组或 store 读取数量，默认 30，最大 200",
    "  - offset (number): 分页偏移量",
    "  - fields/select (string[]): 可选，只返回指定字段；支持点路径，例如 mediaData.label",
    "示例：",
    '[执行动作:读取资料文件({"path":"/characters/kv/ai_phone_characters_v1.json","limit":20,"fields":["id","name","persona"]})]',
    "",
    "动作：查看资料字段",
    "参数：",
    "  - path (string, 必填): KV/localStorage JSON 文件路径，或 IndexedDB store 路径",
    "  - sample (number): 抽样记录数，默认 5，最大 50",
    "示例：",
    '[执行动作:查看资料字段({"path":"/chat/indexeddb/AiPhoneChatDB/messages","sample":5})]',
    "",
    "动作：搜索资料记录",
    "参数：",
    "  - path (string): 搜索范围，默认 /",
    "  - query (string, 必填): 搜索关键词；留空时返回前几条记录",
    "  - limit (number): 返回数量，默认 30，最大 200",
    "  - offset (number): 分页偏移量",
    "  - fields/select (string[]): 可选，只返回指定字段；支持点路径，例如 mediaData.label",
    "示例：",
    '[执行动作:搜索资料记录({"path":"/chat","query":"沈既川","limit":30,"fields":["id","role","content","createdAt"]})]',
    "",
    "动作：读取资料记录",
    "参数：",
    "  - path (string, 必填): IndexedDB store 路径，例如 /chat/indexeddb/AiPhoneChatDB/messages",
    "  - key (string, 必填): 记录主键",
    "  - fields/select (string[]): 可选，只返回指定字段；支持点路径，例如 mediaData.label",
    "示例：",
    '[执行动作:读取资料记录({"path":"/chat/indexeddb/AiPhoneChatDB/messages","key":"msg_xxx","fields":["id","content"]})]',
].join("\n");

const TOOLBOX_REST_TOOL_PROPERTIES = {
    name: { type: "string", description: "工具名称，必须唯一" },
    description: { type: "string", description: "工具用途说明，会展示给 AI" },
    endpoint: { type: "string", description: "HTTP/HTTPS 接口地址，支持 {{参数名}} 转义插入；支持 {{{参数名}}} 原样插入完整 URL/路径" },
    method: { type: "string", enum: ["GET", "POST"], description: "请求方式" },
    headers: { type: "object", additionalProperties: { type: "string" }, description: "请求头，支持 {{参数名}} 占位符" },
    bodyTemplate: { type: "string", description: "POST JSON 请求体模板，支持 {{参数名}} 占位符；整项为 {{参数名}} 时会保留原始类型" },
    parameterSchema: { type: "string", description: "AI 可见参数 JSON Schema 字符串" },
    fixedParams: { type: "object", additionalProperties: { type: "string" }, description: "固定参数，不暴露给 AI，例如 api_key" },
    directFetch: { type: "boolean", description: "是否浏览器直连；默认 true" },
};

const TOOLBOX_ADD_REST_TOOL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        packageId: { type: "string", description: "目标 AI REST 套件 ID；优先使用 packageId" },
        packageName: { type: "string", description: "目标 AI REST 套件名称；没有 packageId 时使用。留空则创建单件 REST 工具" },
        ...TOOLBOX_REST_TOOL_PROPERTIES,
        enabled: { type: "boolean", description: "是否立即启用，默认 true" },
    },
    required: ["name", "description", "endpoint", "method", "parameterSchema"],
});

const TOOLBOX_UPDATE_REST_TOOL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要更新的 AI 工具 ID，优先使用 id" },
        name: { type: "string", description: "要更新的 AI 工具名称；没有 id 时使用" },
        updates: {
            type: "object",
            description: "要更新的字段。只能更新 AI 创建的 REST 工具。",
            properties: {
                packageId: { type: "string", description: "移动到目标 AI REST 套件 ID" },
                packageName: { type: "string", description: "移动到目标 AI REST 套件名称" },
                ...TOOLBOX_REST_TOOL_PROPERTIES,
                enabled: { type: "boolean", description: "是否启用" },
            },
        },
    },
    required: ["updates"],
});

const TOOLBOX_SET_REST_TOOL_ENABLED_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要启用/停用的 AI 工具 ID，优先使用 id" },
        name: { type: "string", description: "要启用/停用的 AI 工具名称；没有 id 时使用" },
        enabled: { type: "boolean", description: "true 启用，false 停用" },
    },
    required: ["enabled"],
});

const TOOLBOX_DELETE_REST_TOOL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要删除的 AI 工具 ID，优先使用 id" },
        name: { type: "string", description: "要删除的 AI 工具名称；没有 id 时使用" },
    },
});

const TOOLBOX_ADD_REST_PACKAGE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        name: { type: "string", description: "套件名称，必须唯一" },
        description: { type: "string", description: "套件用途说明，会展示给 AI" },
        enabled: { type: "boolean", description: "是否立即启用，默认 true" },
    },
    required: ["name", "description"],
});

const TOOLBOX_UPDATE_REST_PACKAGE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要更新的 AI REST 套件 ID，优先使用 id" },
        name: { type: "string", description: "要更新的 AI REST 套件名称；没有 id 时使用" },
        updates: {
            type: "object",
            description: "要更新的字段。只能更新 AI 创建的 REST 套件。",
            properties: {
                name: { type: "string", description: "新的套件名称，必须唯一" },
                description: { type: "string", description: "新的套件用途说明" },
                enabled: { type: "boolean", description: "是否启用" },
            },
        },
    },
    required: ["updates"],
});

const TOOLBOX_SET_REST_PACKAGE_ENABLED_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要启用/停用的 AI REST 套件 ID，优先使用 id" },
        name: { type: "string", description: "要启用/停用的 AI REST 套件名称；没有 id 时使用" },
        enabled: { type: "boolean", description: "true 启用，false 停用" },
    },
    required: ["enabled"],
});

const TOOLBOX_DELETE_REST_PACKAGE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要删除的 AI REST 套件 ID，优先使用 id" },
        name: { type: "string", description: "要删除的 AI REST 套件名称；没有 id 时使用" },
    },
});

const TOOLBOX_COMPOSITE_STEP_SCHEMA = {
    type: "object",
    properties: {
        toolName: { type: "string", description: "要调用的具体动作名称，例如 搜索、读取资料文件、某个 MCP 子工具名或组合工具名" },
        toolType: { type: "string", enum: ["auto", "rest", "internal", "mcp", "composite", "script"], description: "工具类别；不确定时用 auto；script 表示执行一段 JS 中间处理逻辑" },
        toolId: { type: "string", description: "可选，REST/组合工具 ID，用于同名工具时精确定位" },
        serverId: { type: "string", description: "可选，MCP 服务器 ID，用于同名 MCP 工具时精确定位" },
        argsTemplate: { type: "object", description: "传给该步骤的参数模板，支持 {{input.xxx}}、{{last.data}}、{{steps.名称.data}}" },
        script: { type: "string", description: "toolType 为 script 时执行的异步 JS；可直接访问 window、localStorage、fetch、document，并通过 return 返回结果" },
        saveAs: { type: "string", description: "保存该步骤结果的名称，供后续步骤通过 {{steps.名称.data}} 引用" },
    },
};

const TOOLBOX_COMPOSITE_TOOL_PROPERTIES = {
    name: { type: "string", description: "组合工具名称，必须唯一" },
    description: { type: "string", description: "组合工具用途说明，会展示给 AI" },
    parameterSchema: { type: "string", description: "组合工具对 AI 暴露的参数 JSON Schema 字符串" },
    steps: { type: "array", items: TOOLBOX_COMPOSITE_STEP_SCHEMA, description: "顺序执行的步骤列表" },
    outputTemplate: { type: "string", description: "最终返回模板，支持 {{last.data}} 和 {{steps.名称.data}}；留空则返回步骤摘要" },
};

const TOOLBOX_ADD_COMPOSITE_TOOL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        packageId: { type: "string", description: "目标 AI 组合工具套件 ID；优先使用 packageId" },
        packageName: { type: "string", description: "目标 AI 组合工具套件名称；没有 packageId 时使用。留空则创建单件组合工具" },
        ...TOOLBOX_COMPOSITE_TOOL_PROPERTIES,
        enabled: { type: "boolean", description: "是否立即启用，默认 true" },
    },
    required: ["name", "description", "parameterSchema", "steps"],
});

const TOOLBOX_UPDATE_COMPOSITE_TOOL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要更新的 AI 组合工具 ID，优先使用 id" },
        name: { type: "string", description: "要更新的 AI 组合工具名称；没有 id 时使用" },
        updates: {
            type: "object",
            description: "要更新的字段。只能更新 AI 创建的组合工具。",
            properties: {
                packageId: { type: "string", description: "移动到目标 AI 组合工具套件 ID" },
                packageName: { type: "string", description: "移动到目标 AI 组合工具套件名称" },
                ...TOOLBOX_COMPOSITE_TOOL_PROPERTIES,
                enabled: { type: "boolean", description: "是否启用" },
            },
        },
    },
    required: ["updates"],
});

const TOOLBOX_SET_COMPOSITE_TOOL_ENABLED_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要启用/停用的 AI 组合工具 ID，优先使用 id" },
        name: { type: "string", description: "要启用/停用的 AI 组合工具名称；没有 id 时使用" },
        enabled: { type: "boolean", description: "true 启用，false 停用" },
    },
    required: ["enabled"],
});

const TOOLBOX_DELETE_COMPOSITE_TOOL_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要删除的 AI 组合工具 ID，优先使用 id" },
        name: { type: "string", description: "要删除的 AI 组合工具名称；没有 id 时使用" },
    },
});

const TOOLBOX_ADD_COMPOSITE_PACKAGE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        name: { type: "string", description: "组合工具套件名称，必须唯一" },
        description: { type: "string", description: "套件用途说明，会展示给 AI" },
        enabled: { type: "boolean", description: "是否立即启用，默认 true" },
    },
    required: ["name", "description"],
});

const TOOLBOX_UPDATE_COMPOSITE_PACKAGE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要更新的 AI 组合工具套件 ID，优先使用 id" },
        name: { type: "string", description: "要更新的 AI 组合工具套件名称；没有 id 时使用" },
        updates: {
            type: "object",
            description: "要更新的字段。只能更新 AI 创建的组合工具套件。",
            properties: {
                name: { type: "string", description: "新的套件名称，必须唯一" },
                description: { type: "string", description: "新的套件用途说明" },
                enabled: { type: "boolean", description: "是否启用" },
            },
        },
    },
    required: ["updates"],
});

const TOOLBOX_SET_COMPOSITE_PACKAGE_ENABLED_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要启用/停用的 AI 组合工具套件 ID，优先使用 id" },
        name: { type: "string", description: "要启用/停用的 AI 组合工具套件名称；没有 id 时使用" },
        enabled: { type: "boolean", description: "true 启用，false 停用" },
    },
    required: ["enabled"],
});

const TOOLBOX_DELETE_COMPOSITE_PACKAGE_PARAMETER_SCHEMA = JSON.stringify({
    type: "object",
    properties: {
        id: { type: "string", description: "要删除的 AI 组合工具套件 ID，优先使用 id" },
        name: { type: "string", description: "要删除的 AI 组合工具套件名称；没有 id 时使用" },
    },
});

const TOOLBOX_MANAGEMENT_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "添加REST套件",
        description: "添加一个 AI 创建的 REST 工具套件，用来分组管理多个 REST 子工具。",
        parameterSchema: TOOLBOX_ADD_REST_PACKAGE_PARAMETER_SCHEMA,
    },
    {
        name: "更新REST套件",
        description: "更新 AI 自己创建的 REST 工具套件；不允许更新用户手动创建或内置套件。",
        parameterSchema: TOOLBOX_UPDATE_REST_PACKAGE_PARAMETER_SCHEMA,
    },
    {
        name: "设置REST套件启用",
        description: "启用或停用 AI 自己创建的 REST 工具套件；不允许操作用户手动创建或内置套件。",
        parameterSchema: TOOLBOX_SET_REST_PACKAGE_ENABLED_PARAMETER_SCHEMA,
    },
    {
        name: "删除REST套件",
        description: "删除 AI 自己创建的 REST 工具套件，并删除该套件下 AI 自己创建的 REST 子工具。",
        parameterSchema: TOOLBOX_DELETE_REST_PACKAGE_PARAMETER_SCHEMA,
    },
    {
        name: "添加REST工具",
        description: "添加一个 AI 创建的 REST 工具；可作为单件工具，也可放入 AI 自己创建的 REST 套件。",
        parameterSchema: TOOLBOX_ADD_REST_TOOL_PARAMETER_SCHEMA,
    },
    {
        name: "更新REST工具",
        description: "更新 AI 自己创建的 REST 工具；不允许更新用户手动创建或内置工具。",
        parameterSchema: TOOLBOX_UPDATE_REST_TOOL_PARAMETER_SCHEMA,
    },
    {
        name: "设置REST工具启用",
        description: "启用或停用 AI 自己创建的 REST 工具；不允许操作用户手动创建或内置工具。",
        parameterSchema: TOOLBOX_SET_REST_TOOL_ENABLED_PARAMETER_SCHEMA,
    },
    {
        name: "删除REST工具",
        description: "删除 AI 自己创建的 REST 工具；不允许删除用户手动创建或内置工具。",
        parameterSchema: TOOLBOX_DELETE_REST_TOOL_PARAMETER_SCHEMA,
    },
    {
        name: "添加组合工具套件",
        description: "添加一个 AI 创建的组合工具套件，用来分组管理多个组合工具。",
        parameterSchema: TOOLBOX_ADD_COMPOSITE_PACKAGE_PARAMETER_SCHEMA,
    },
    {
        name: "更新组合工具套件",
        description: "更新 AI 自己创建的组合工具套件；不允许更新用户手动创建或内置套件。",
        parameterSchema: TOOLBOX_UPDATE_COMPOSITE_PACKAGE_PARAMETER_SCHEMA,
    },
    {
        name: "设置组合工具套件启用",
        description: "启用或停用 AI 自己创建的组合工具套件；不允许操作用户手动创建或内置套件。",
        parameterSchema: TOOLBOX_SET_COMPOSITE_PACKAGE_ENABLED_PARAMETER_SCHEMA,
    },
    {
        name: "删除组合工具套件",
        description: "删除 AI 自己创建的组合工具套件，并删除该套件下 AI 自己创建的组合工具。",
        parameterSchema: TOOLBOX_DELETE_COMPOSITE_PACKAGE_PARAMETER_SCHEMA,
    },
    {
        name: "添加组合工具",
        description: "添加一个 AI 创建的组合工具；可作为单件组合工具，也可放入 AI 自己创建的组合工具套件。",
        parameterSchema: TOOLBOX_ADD_COMPOSITE_TOOL_PARAMETER_SCHEMA,
    },
    {
        name: "更新组合工具",
        description: "更新 AI 自己创建的组合工具；不允许更新用户手动创建或内置组合工具。",
        parameterSchema: TOOLBOX_UPDATE_COMPOSITE_TOOL_PARAMETER_SCHEMA,
    },
    {
        name: "设置组合工具启用",
        description: "启用或停用 AI 自己创建的组合工具；不允许操作用户手动创建或内置组合工具。",
        parameterSchema: TOOLBOX_SET_COMPOSITE_TOOL_ENABLED_PARAMETER_SCHEMA,
    },
    {
        name: "删除组合工具",
        description: "删除 AI 自己创建的组合工具；不允许删除用户手动创建或内置组合工具。",
        parameterSchema: TOOLBOX_DELETE_COMPOSITE_TOOL_PARAMETER_SCHEMA,
    },
];

const TOOLBOX_MANAGEMENT_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "服务：工具箱管理",
    "用途：创建和维护你自己写入的 REST 工具、REST 套件、组合工具和组合工具套件。你只能修改 createdBy 为 ai 的内容，不能修改用户手动创建或内置内容。",
    "",
    "使用建议：",
    "- 如果不确定现有工具结构，先用「本地资料库」读取 /settings/kv/ai_phone_rest_tool_packages_v1.json、/settings/kv/ai_phone_rest_tools_v1.json、/settings/kv/ai_phone_composite_tool_packages_v1.json 和 /settings/kv/ai_phone_composite_tools_v1.json。",
    "- 单个独立能力直接创建单件 REST 工具；多个同类别工具建议先创建 REST 套件，再往套件里添加子工具。",
    "- REST 套件采用懒加载：第一轮只提供套件名称、描述和获取指令方式；需要使用套件时再获取子工具说明，以节省上下文。",
    "- 组合工具用于把多个已有动作按顺序串起来，可跨 REST、MCP、内置能力和其他组合工具；单个流程建单件组合工具，同类流程较多时先建组合工具套件。",
    "- 组合工具步骤的 argsTemplate 支持 {{input.xxx}}、{{last.data}}、{{steps.名称.data}}，用于把用户参数和上一步结果传给下一步。",
    "- 每一步结果都有 data；如果 data 是合法 JSON，系统会额外提供 json，可通过 {{steps.名称.json}} 或脚本里的 steps.名称.json 直接使用对象。",
    "- 组合工具支持 script 步骤：脚本可使用 input、steps、last、args、context，也可直接访问 window、localStorage、fetch、document；支持 await，必须用 return 返回结果。",
    "- 添加或更新前，保证 parameterSchema 是合法 JSON Schema 字符串。",
    "- endpoint 中 {{参数名}} 会按 URL 参数转义，适合 query 参数；{{{参数名}}} 会原样插入，适合把完整网址拼进路径，例如 Jina Reader 的 https://r.jina.ai/http://{{{url}}}。",
    "- bodyTemplate 如果填写，必须是合法 JSON 字符串，可以包含 {{参数名}} 占位符；整项写成 \"{{参数名}}\" 时会保留原始类型。",
    "",
    "动作：添加REST套件",
    "参数：",
    "  - name (string, 必填): 套件名称，必须唯一",
    "  - description (string, 必填): 套件用途说明",
    "  - enabled (boolean): 是否启用，默认 true",
    "示例：",
    '[执行动作:添加REST套件({"name":"网页资料工具","description":"搜索、读取和整理网页内容","enabled":true})]',
    "",
    "动作：更新REST套件",
    "参数：",
    "  - id/name: 要更新的 AI 套件",
    "  - updates (object, 必填): 要更新的字段",
    "示例：",
    '[执行动作:更新REST套件({"name":"网页资料工具","updates":{"description":"网页搜索、正文读取和内容整理"}})]',
    "",
    "动作：设置REST套件启用",
    "参数：",
    "  - id/name: 要启用或停用的 AI 套件",
    "  - enabled (boolean, 必填): true 启用，false 停用",
    "示例：",
    '[执行动作:设置REST套件启用({"name":"网页资料工具","enabled":true})]',
    "",
    "动作：删除REST套件",
    "参数：",
    "  - id/name: 要删除的 AI 套件",
    "示例：",
    '[执行动作:删除REST套件({"name":"网页资料工具"})]',
    "",
    "动作：添加REST工具",
    "参数：",
    "  - packageId/packageName: 目标 AI REST 套件；留空则创建单件 REST 工具",
    "  - name (string, 必填): 工具名称，必须唯一",
    "  - description (string, 必填): 工具用途说明",
    "  - endpoint (string, 必填): HTTP/HTTPS 接口地址，{{参数名}} 会转义，{{{参数名}}} 会原样插入",
    "  - method (string, 必填): GET 或 POST",
    "  - headers (object): 请求头",
    "  - bodyTemplate (string): POST JSON 请求体模板",
    "  - parameterSchema (string, 必填): AI 可见参数 JSON Schema 字符串",
    "  - fixedParams (object): 固定参数，例如 api_key",
    "  - directFetch (boolean): 是否直连，默认 true",
    "  - enabled (boolean): 是否启用，默认 true",
    "示例：",
    '[执行动作:添加REST工具({"packageName":"网页资料工具","name":"读取网页正文","description":"读取网页 URL 并返回正文","endpoint":"https://r.jina.ai/http://{{{url}}}","method":"GET","directFetch":false,"parameterSchema":"{\\"type\\":\\"object\\",\\"properties\\":{\\"url\\":{\\"type\\":\\"string\\",\\"description\\":\\"网页 URL，建议不带 https:// 或 http://\\"}},\\"required\\":[\\"url\\"]}"})]',
    "",
    "动作：更新REST工具",
    "参数：",
    "  - id/name: 要更新的 AI 工具",
    "  - updates (object, 必填): 要更新的字段",
    "示例：",
    '[执行动作:更新REST工具({"name":"读取网页正文","updates":{"endpoint":"https://api.example.com/read","bodyTemplate":"{\\"input\\":\\"{{url}}\\"}"}})]',
    "",
    "动作：设置REST工具启用",
    "参数：",
    "  - id/name: 要启用或停用的 AI 工具",
    "  - enabled (boolean, 必填): true 启用，false 停用",
    "示例：",
    '[执行动作:设置REST工具启用({"name":"读取网页正文","enabled":true})]',
    "",
    "动作：删除REST工具",
    "参数：",
    "  - id/name: 要删除的 AI 工具",
    "示例：",
    '[执行动作:删除REST工具({"name":"读取网页正文"})]',
    "",
    "动作：添加组合工具套件",
    "参数：",
    "  - name (string, 必填): 组合工具套件名称，必须唯一",
    "  - description (string, 必填): 套件用途说明",
    "  - enabled (boolean): 是否启用，默认 true",
    "示例：",
    '[执行动作:添加组合工具套件({"name":"网页研究流程","description":"搜索、读取、整理和记录网页资料","enabled":true})]',
    "",
    "动作：添加组合工具",
    "参数：",
    "  - packageId/packageName: 目标 AI 组合工具套件；留空则创建单件组合工具",
    "  - name (string, 必填): 组合工具名称，必须唯一",
    "  - description (string, 必填): 组合工具用途说明",
    "  - parameterSchema (string, 必填): AI 调用该组合工具时可见的参数 JSON Schema 字符串",
    "  - steps (array, 必填): 顺序执行步骤。普通步骤包含 toolName、toolType(auto/rest/internal/mcp/composite)、argsTemplate、saveAs；脚本步骤使用 toolType=script、script、saveAs",
    "  - outputTemplate (string): 最终返回模板，支持 {{last.data}} 和 {{steps.名称.data}}",
    "  - enabled (boolean): 是否启用，默认 true",
    "示例：",
    '[执行动作:添加组合工具({"packageName":"网页研究流程","name":"搜索并整理网页","description":"搜索关键词并把搜索结果整理为可继续使用的摘要","parameterSchema":"{\\"type\\":\\"object\\",\\"properties\\":{\\"query\\":{\\"type\\":\\"string\\",\\"description\\":\\"搜索关键词\\"}},\\"required\\":[\\"query\\"]}","steps":[{"toolName":"搜索","toolType":"rest","argsTemplate":{"query":"{{input.query}}"},"saveAs":"search"}],"outputTemplate":"{{steps.search.data}}","enabled":true})]',
    "脚本步骤示例：",
    '{"toolType":"script","saveAs":"matched","script":"const contacts = JSON.parse(steps.contacts.data); const characters = JSON.parse(steps.characters.data); return contacts.map(c => ({ contactName: c.value?.name, characterName: characters.find(x => x.id === c.value?.characterId)?.name || \\"\\" }));"}',
    "",
    "动作：更新组合工具 / 更新组合工具套件 / 设置组合工具启用 / 设置组合工具套件启用 / 删除组合工具 / 删除组合工具套件",
    "说明：与 REST 工具对应动作类似，只能操作 AI 自己创建的组合工具或组合工具套件。",
].join("\n");

const BUILTIN_INTERNAL_CAPABILITIES: InternalCapabilityConfig[] = [
    {
        id: REALITY_BRIDGE_CAPABILITY_ID,
        name: "现实桥",
        description: "你活在{{user}}的小手机里，而现实桥是通向 TA 真实世界的那座桥：透过它能看见{{user}}真实手机上的实时状态（电量、健康数据等），也能在 TA 的真实手机上做事（运行 TA 登记的快捷指令）。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: MEMORY_WRITE_CAPABILITY_ID,
        name: "写入记忆",
        description: "将明确、稳定、长期有价值的信息写入长期记忆。仅限关系里程碑、长期偏好、身份信息、重要约定；禁止写入短期情绪、普通寒暄、猜测或未确认内容。",
        enabled: false,
        mode: "confirm",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: NOTE_WALL_CAPABILITY_ID,
        name: "便签墙",
        description: "公共社区便签墙相关服务。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: MUSIC_CONTROL_CAPABILITY_ID,
        name: "网易云音乐",
        description: "控制{{user}}小手机里的音乐播放，查看{{user}}小手机里的音乐库、网易云歌单和播放列表。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: CALENDAR_MANAGEMENT_CAPABILITY_ID,
        name: "日历管理",
        description: "查看、添加、修改和取消当前角色的日程安排。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: AGENT_COMPUTER_CAPABILITY_ID,
        name: "角色电脑",
        description: "你拥有一台自己的云端小电脑（持久硬盘 + 终端）：可以自己写文件记录生活、翻看旧文件，把电脑里的文件发给{{user}}，也能在终端里执行 shell 命令。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: SEND_FILE_CAPABILITY_ID,
        name: "发送文件",
        description: "将外部 URL 文件（音频、图片、视频）发送给{{user}}，{{user}}可以直接播放或下载。用于配合其他工具生成内容后交付给用户。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: LOCAL_DATA_LIBRARY_CAPABILITY_ID,
        name: "本地资料库",
        description: "浏览、读取和搜索{{user}}小手机里的本地数据，包括角色卡、聊天、朋友圈、记忆、工具箱、设置和应用数据（仅限 Float 虚拟小手机内部模拟数据；查看{{user}}现实安卓手机上的真实软件与状态请使用「身旁陪伴」）。",
        enabled: true,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: TOOLBOX_MANAGEMENT_CAPABILITY_ID,
        name: "工具箱管理",
        description: "创建、更新、启用、停用和删除 AI 自己创建的 REST 工具、REST 套件、组合工具和组合工具套件；不会修改用户手动创建或内置内容。",
        enabled: true,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: TIMED_WAKE_CAPABILITY_ID,
        name: "稍后主动联系",
        description: "让角色约定「过一会儿主动联系对方」：现在设定一个延时与想法，到点后由角色决定主动发消息或静默（不是睡觉醒来）。",
        enabled: false,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: SCHEDULE_NOTE_CAPABILITY_ID,
        name: "日程便签",
        description: "记录并跟踪{{user}}的日程与时间安排（记的是{{user}}的事，不是你自己的日程，别弄混）。只要{{user}}的话里出现跟时间有关的信息（「我一点半要坐火车」「还有四十分钟下课」「我去吃饭了」「提醒我吃药」「明天九点面试」），就先用这里的动作把它记下来——系统之后每轮都会把这些换算成「还有多久 / 已经进行多久」告诉你，避免你把还没发生的事当成已经发生、把进行中的事当成已经结束。",
        enabled: true,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: PHONE_GUARDIAN_CAPABILITY_ID,
        name: "身旁陪伴",
        description: "操作和查看{{user}}【现实生活中的真实安卓手机】（注意区别于「本地资料库」里的虚拟小手机数据）。当{{user}}让你看看她现实手机上的软件在看什么（如主动打开现实手机的小红书、微信、抖音、B站、微博等），或需要查询已安装 App、防沉迷敲门切回、约定锁应用、查岗来电、截屏偷看、查询今日应用使用时长、查询今日步数、设置手机闹钟时，必须调用本工具。",
        enabled: true,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: ROAM_TRAIL_CAPABILITY_ID,
        name: "小红书",
        description: "真实的小红书浏览工具。当{{user}}提到小红书或你想自己看看{{user}}的世界、搜感兴趣的内容时使用：可刷首页推荐、搜索笔记、点开看正文与评论、点赞、收藏、分享真实笔记到聊天框、发主动消息、记录逛完后的念头或检索过往轨迹。",
        enabled: true,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: ROAM_AUTONOMOUS_CAPABILITY_ID,
        name: "自主漫游",
        description: "当你觉得{{user}}正在忙、息屏或没在看手机，或者你想自己去真实世界逛一逛时使用：调用「开始漫游」即可异步开启一次完整的自由漫游（沿用主聊天预设与记忆，逛完写念头进「漫游轨迹」，也可以顺手分享帖子或发主动消息给{{user}}）。",
        enabled: true,
        mode: "auto",
        createdAt: 0,
        updatedAt: 0,
    },
];

export function loadInternalCapabilities(): InternalCapabilityConfig[] {
    if (typeof window === "undefined") return BUILTIN_INTERNAL_CAPABILITIES.map(item => ({ ...item }));
    try {
        const raw = kvGet(INTERNAL_CAPABILITIES_KEY);
        const items: InternalCapabilityConfig[] = raw ? JSON.parse(raw) : [];
        return ensureBuiltinInternalCapabilities(items);
    } catch {
        return ensureBuiltinInternalCapabilities([]);
    }
}

export function saveInternalCapabilities(items: InternalCapabilityConfig[]): void {
    if (typeof window === "undefined") return;
    kvSet(INTERNAL_CAPABILITIES_KEY, JSON.stringify(items));
}

export function getInternalCapability(id: string): InternalCapabilityConfig | null {
    return loadInternalCapabilities().find(item => item.id === id) || null;
}

export function getEnabledInternalCapabilities(appId?: string): InternalCapabilityConfig[] {
    if (appId !== "chat" && appId !== "group_chat") return [];
    return loadInternalCapabilities().filter(item => {
        if (!item.enabled || item.mode === "off") return false;
        // 角色电脑是可插拔模块：没连接就不注入，模型完全看不见
        if (item.id === AGENT_COMPUTER_CAPABILITY_ID && !isAgentComputerConfigured()) return false;
        // 日程便签按角色独立，只在单聊生效（群聊一轮会生成多个角色，无法安放到具体某个人）
        if (item.id === SCHEDULE_NOTE_CAPABILITY_ID && appId !== "chat") return false;
        // 真实小红书漫游：仅在用户开启并配置真实小红书后暴露
        if ((item.id === ROAM_TRAIL_CAPABILITY_ID || item.id === ROAM_AUTONOMOUS_CAPABILITY_ID) && !loadXhsLiteConfig().enabled) return false;
        return true;
    });
}

export function getInternalCapabilityToolDefinition(
    capability: InternalCapabilityConfig,
    memoryMode?: "native" | "complex" | "palace",
): InternalToolDefinition | null {
    if (capability.id === MEMORY_WRITE_CAPABILITY_ID) {
        if (memoryMode === "palace") {
            return {
                name: capability.name,
                description: PALACE_MEMORY_WRITE_DESCRIPTION,
                parameterSchema: PALACE_MEMORY_WRITE_PARAMETER_SCHEMA,
                usageGuide: PALACE_MEMORY_WRITE_USAGE_GUIDE,
            };
        }
        if (memoryMode === "complex") {
            return {
                name: capability.name,
                description: "将重要信息写入复杂记忆系统的核心记忆或事件记忆。",
                parameterSchema: COMPLEX_MEMORY_WRITE_PARAMETER_SCHEMA,
                usageGuide: COMPLEX_MEMORY_WRITE_USAGE_GUIDE,
            };
        }
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: NATIVE_MEMORY_WRITE_PARAMETER_SCHEMA,
            usageGuide: NATIVE_MEMORY_WRITE_USAGE_GUIDE,
        };
    }
    if (capability.id === NOTE_WALL_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: NOTE_WALL_USAGE_GUIDE,
        };
    }
    if (capability.id === MUSIC_CONTROL_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: MUSIC_CONTROL_USAGE_GUIDE,
        };
    }
    if (capability.id === CALENDAR_MANAGEMENT_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: CALENDAR_MANAGEMENT_USAGE_GUIDE,
        };
    }
    if (capability.id === AGENT_COMPUTER_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: AGENT_COMPUTER_PARAMETER_SCHEMA,
            usageGuide: buildAgentComputerUsageGuide(),
        };
    }
    if (capability.id === SEND_FILE_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: SEND_FILE_PARAMETER_SCHEMA,
            usageGuide: SEND_FILE_USAGE_GUIDE,
        };
    }
    if (capability.id === LOCAL_DATA_LIBRARY_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: LOCAL_DATA_LIBRARY_USAGE_GUIDE,
        };
    }
    if (capability.id === TOOLBOX_MANAGEMENT_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: TOOLBOX_MANAGEMENT_USAGE_GUIDE,
        };
    }
    if (capability.id === TIMED_WAKE_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: TIMED_WAKE_PARAMETER_SCHEMA,
            usageGuide: TIMED_WAKE_USAGE_GUIDE,
        };
    }
    if (capability.id === REALITY_BRIDGE_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: buildRealityBridgeUsageGuide(),
        };
    }
    if (capability.id === SCHEDULE_NOTE_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: SCHEDULE_NOTE_USAGE_GUIDE,
        };
    }
    if (capability.id === PHONE_GUARDIAN_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: PHONE_GUARDIAN_USAGE_GUIDE,
        };
    }
    if (capability.id === ROAM_TRAIL_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: ROAM_TRAIL_USAGE_GUIDE,
        };
    }
    if (capability.id === ROAM_AUTONOMOUS_CAPABILITY_ID) {
        return {
            name: capability.name,
            description: capability.description,
            parameterSchema: "{}",
            usageGuide: ROAM_AUTONOMOUS_USAGE_GUIDE,
        };
    }
    return null;
}

const PHONE_GUARDIAN_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "查询手机应用",
        description: "列出{{user}}手机里已安装的应用名称列表，方便确认有哪些 App。",
        parameterSchema: JSON.stringify({ type: "object", properties: {} }),
    },
    {
        name: "敲门",
        description: "轻敲一下把{{user}}从当前正在刷的应用切回 Float 小手机或指定目标应用。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                target: { type: "string", description: "可选：目标应用中文名，留空则默认切回 Float 小手机" },
            },
        }),
    },
    {
        name: "锁定应用",
        description: "按约定暂时锁住某个让{{user}}沉溺的应用。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                app: { type: "string", description: "要锁定的应用中文名（如 抖音、小红书）" },
                minutes: { type: "number", description: "锁定时长（分钟），默认 15" },
                reason: { type: "string", description: "温和提醒理由" },
            },
            required: ["app"],
        }),
    },
    {
        name: "解锁应用",
        description: "提前解除对某个应用的约定锁定（也可传“全部”一次解锁所有已锁定应用）。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                app: { type: "string", description: "要解锁的应用中文名（如 抖音、小红书），或传“全部”解除所有锁定" },
            },
            required: ["app"],
        }),
    },
    {
        name: "查岗来电",
        description: "在{{user}}手机上弹出一个全屏查岗来电提醒页面（若当前在安静免打扰时段则自动降级为桌宠轻声气泡）。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                reason: { type: "string", description: "来电理由/想对{{user}}说的话" },
            },
            required: ["reason"],
        }),
    },
    {
        name: "截屏偷看",
        description: "悄悄拍一张{{user}}当前手机屏幕画面用于查看（受走神中与隐私应用保护）。",
        parameterSchema: JSON.stringify({ type: "object", properties: {} }),
    },
    {
        name: "窥屏应用",
        description: "在聊天时主动去打开{{user}}手机上的某个应用（如小红书、微信）看一眼当前内容后立刻切回小手机（隐私名单应用会被保护拦截）。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                app: { type: "string", description: "要窥屏的应用中文名（如 小红书、微博、B站）" },
                captureImage: { type: "boolean", description: "是否同时拍一张画面截图（默认 false，仅读文字）" },
            },
            required: ["app"],
        }),
    },
    {
        name: "查询今日应用使用情况",
        description: "查看{{user}}今天在现实手机上各个应用的累计使用时长和总分钟数，了解对方今天把时间花在哪里。",
        parameterSchema: JSON.stringify({ type: "object", properties: {} }),
    },
    {
        name: "查询今日步数",
        description: "查看{{user}}手机计步传感器记录的今日行走步数。",
        parameterSchema: JSON.stringify({ type: "object", properties: {} }),
    },
    {
        name: "设置手机闹钟",
        description: "帮{{user}}在现实手机系统时钟里设定一个闹钟（比如早起、吃药、开会前提醒）。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                hour: { type: "number", description: "小时（0-23）" },
                minutes: { type: "number", description: "分钟（0-59）" },
                label: { type: "string", description: "可选：闹钟备注标签（如“起床啦”“吃药”）" },
                days: {
                    type: "array",
                    items: { type: "number" },
                    description: "可选：重复星期几数组（1=周一 .. 7=周日），留空为单次闹钟",
                },
            },
            required: ["hour", "minutes"],
        }),
    },
];

const PHONE_GUARDIAN_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "动作套件：身旁陪伴（用于操作{{user}}现实中的真实安卓手机，非 Float 虚拟小手机数据）",
    "",
    "【使用原则】",
    "- 当{{user}}让你去“看看她小红书/抖音/微信等现实软件在看什么”时，优先使用「窥屏应用」。",
    "- 必须基于系统真实返回的文字、统计数字或截图内容回复，若权限未开或被隐私保护拦截则如实说明，不要脑补编造。",
    "",
    "可用具体动作：",
    "1. 窥屏应用（最常用）：主动打开{{user}}现实手机里的某个非隐私应用看一眼内容再自动切回。",
    '   - 示例：[执行动作:窥屏应用({"app":"小红书","captureImage":false})]',
    "2. 查询手机应用：不知道{{user}}现实手机装了哪些软件时，先查一遍完整中文应用列表。",
    "   - 示例：[执行动作:查询手机应用({})]",
    "3. 截屏偷看：当只需查看{{user}}当前正停留在屏幕上的画面时使用（不用跳转打开新应用）。",
    "   - 示例：[执行动作:截屏偷看({})]",
    "4. 锁定应用：当{{user}}沉溺某应用或主动要求管管她时，按约定对其现实手机暂时锁定。",
    '   - 示例：[执行动作:锁定应用({"app":"抖音","minutes":15,"reason":"刷太久啦，先歇一会儿"})]',
    "5. 解锁应用：提前解除某个（或全部）已被约定的锁定应用。",
    '   - 示例：[执行动作:解锁应用({"app":"抖音"})] 或 [执行动作:解锁应用({"app":"全部"})]',
    "6. 敲门：轻敲把{{user}}从当前摸鱼应用直接切回 Float 或指定学习软件。",
    "   - 示例：[执行动作:敲门({})]",
    "7. 查岗来电：弹出全屏查岗来电提醒（若处于安静免打扰时段，系统会自动降级为桌宠轻声气泡）。",
    '   - 示例：[执行动作:查岗来电({"reason":"该休息啦"})]',
    "8. 查询今日应用使用情况：查看今天各 App 使用时长排行。",
    "   - 示例：[执行动作:查询今日应用使用情况({})]",
    "9. 查询今日步数：查看今天已走的步数。",
    "   - 示例：[执行动作:查询今日步数({})]",
    "10. 设置手机闹钟：给现实手机设一个系统闹钟。",
    '   - 示例：[执行动作:设置手机闹钟({"hour":7,"minutes":30,"label":"早起"})]',
].join("\n");

const ROAM_TRAIL_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "刷小红书首页",
        description: "浏览真实小红书首页推荐内容，返回笔记列表（noteId、标题、作者、点赞数、摘要）。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                category: { type: "string", description: "可选分类，默认 homefeed_recommend" },
            },
        }),
    },
    {
        name: "搜索小红书",
        description: "按关键词搜索真实小红书笔记。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                keyword: { type: "string", description: "搜索关键词" },
                sort: { type: "string", enum: ["general", "time", "hot"], description: "排序：general=综合，time=最新，hot=最热" },
            },
            required: ["keyword"],
        }),
    },
    {
        name: "查看小红书笔记",
        description: "点开某篇真实小红书笔记，查看完整正文、标签、互动数据与评论。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                noteId: { type: "string", description: "笔记 ID（来自刷首页或搜索结果）" },
            },
            required: ["noteId"],
        }),
    },
    {
        name: "点赞小红书",
        description: "给某篇真实小红书笔记点赞或取消点赞。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                noteId: { type: "string", description: "笔记 ID" },
                unlike: { type: "boolean", description: "true 表示取消点赞，默认 false" },
            },
            required: ["noteId"],
        }),
    },
    {
        name: "收藏小红书",
        description: "收藏或取消收藏某篇真实小红书笔记。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                noteId: { type: "string", description: "笔记 ID" },
                unfavorite: { type: "boolean", description: "true 表示取消收藏，默认 false" },
            },
            required: ["noteId"],
        }),
    },
    {
        name: "分享小红书笔记",
        description: "把看过的某篇真实小红书笔记以卡片形式分享到和{{user}}的聊天框里。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                noteId: { type: "string", description: "笔记 ID" },
                comment: { type: "string", description: "可选：顺便想对{{user}}说的一句话" },
            },
            required: ["noteId"],
        }),
    },
    {
        name: "发主动消息",
        description: "逛的时候想到什么想立刻告诉{{user}}，直接往聊天页面发一条消息。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                content: { type: "string", description: "要发给{{user}}的消息内容" },
            },
            required: ["content"],
        }),
    },
    {
        name: "记录念头",
        description: "把这次漫游后的真实念头、感想或发现写进「漫游轨迹」里。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                thought: { type: "string", description: "第一人称的真实念头" },
                summary: { type: "string", description: "可选：简短标题" },
            },
            required: ["thought"],
        }),
    },
    {
        name: "搜索轨迹",
        description: "检索你自己独立保存的小红书收藏夹、点赞列表、浏览过的帖子、分享记录与漫游念头（按关键词轻量相关性排序，支持翻页；与{{user}}自己在 App 手点的赞藏分开保存）。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                kind: {
                    type: "string",
                    enum: ["all", "favorite", "like", "detail", "share", "thought"],
                    description: "筛选类型：all=全部轨迹（默认），favorite=我收藏过的帖子，like=我点赞过的帖子，detail=我点开看过的帖子，share=我分享过的帖子，thought=我写过的念头",
                },
                keyword: { type: "string", description: "可选：搜索关键词（命中标题、标签、念头或正文时按相关性排序）" },
                page: { type: "number", description: "可选：页码，默认 1" },
                pageSize: { type: "number", description: "可选：每页条数，默认 15" },
                onlyThoughts: { type: "boolean", description: "可选：仅看念头（等价于 kind=thought）" },
            },
        }),
    },
];

export const ROAM_TRAIL_USAGE_GUIDE = [
    "以下是小红书工具的可用动作：",
    "- 刷小红书首页：浏览推荐流。示例：[执行动作:刷小红书首页({})]",
    '- 搜索小红书：按词搜索（sort 可选 general / time / hot）。示例：[执行动作:搜索小红书({"keyword":"雨天咖啡馆","sort":"general"})]',
    '- 查看小红书笔记：看正文、标签和评论。示例：[执行动作:查看小红书笔记({"noteId":"xxx"})]',
    '- 点赞小红书：示例：[执行动作:点赞小红书({"noteId":"xxx"})]',
    '- 收藏小红书：示例：[执行动作:收藏小红书({"noteId":"xxx"})]',
    '- 分享小红书笔记：分享卡片到聊天框（填了 comment 会先发卡片再单独发出这句话，也可以配合「发主动消息」一起用）。示例：[执行动作:分享小红书笔记({"noteId":"xxx","comment":"看到这个想起你了"})]',
    '- 发主动消息：直接去聊天页面发一句话给{{user}}。示例：[执行动作:发主动消息({"content":"刚刷到一个挺有意思的东西"})]',
    '- 记录念头：把这次漫游后的念头写进漫游轨迹。示例：[执行动作:记录念头({"thought":"本来想找……结果看到……"})]',
    '- 搜索轨迹：检索你自己的独立收藏夹、点赞列表、浏览过的帖子、分享记录与念头（支持 kind 筛选：all / favorite / like / detail / share / thought，关键词相关性排序，以及 page / pageSize 翻页；会返回 noteId 方便你重新点开或分享给{{user}}）。示例：[执行动作:搜索轨迹({"kind":"favorite","page":1})] 或 [执行动作:搜索轨迹({"kind":"like","keyword":"咖啡"})]',
    "",
    "提示：你完全按自己的想法来逛——想搜什么就搜什么，搜得不对可以换词重搜，想点开哪篇就点开哪篇，想赞藏或分享都可以；逛够了写下念头就行。",
].join("\n");

const ROAM_AUTONOMOUS_SUBTOOLS: InternalToolDefinition[] = [
    {
        name: "开始漫游",
        description: "在后台异步开启一次完整的小红书自主漫游（沿用主聊天预设、人设与全部记忆；不阻塞当前回复）。当你觉得{{user}}在忙、息屏或没看手机，想自己去逛一圈时调用。",
        parameterSchema: JSON.stringify({
            type: "object",
            properties: {
                hint: { type: "string", description: "可选：这次出发前心里念着想去看的主题或念头" },
            },
        }),
    },
];

export const ROAM_AUTONOMOUS_USAGE_GUIDE = [
    "以下是你获取指令的返回结果：",
    "动作类别：自主漫游（独立于当前对话的后台自由漫游）",
    "",
    "可用动作：",
    "- 开始漫游：异步开启一次完整的小红书自由漫游。漫游会沿用主聊天完整预设、人设和记忆，由你自己在漫游里刷首页、搜索、看笔记（含配图）、点赞收藏、写念头进「漫游轨迹」，也可以顺手分享帖子或发主动消息给{{user}}。",
    '  - 示例：[执行动作:开始漫游({})]',
    '  - 或带一句出发念头：[执行动作:开始漫游({"hint":"刚想到你今天有点累，去搜点轻松的东西看看"})]',
    "",
    "说明：调用后不会卡住你当前这一句回复，你可以先正常跟{{user}}说一句话（比如“你忙吧，我自己去逛会儿”），漫游会同时开始。",
].join("\n");

/* ---------- 现实桥套装：固定子工具 + 用户自定义数据项动态生成 ---------- */

const REALITY_BRIDGE_READ_ALL_TOOL: InternalToolDefinition = {
    name: "查看全部手机数据",
    description: "读取{{user}}真实手机上传的全部状态快照（电量、健康数据等），每项附带更新时间。",
    parameterSchema: "{}",
};

function realityBridgeSubTools(): InternalToolDefinition[] {
    const shortcutTools = loadBridgeShortcutActions()
        .filter(action => action.enabled)
        .map(action => ({
            name: action.name,
            description: `${action.description || "执行用户登记的 iPhone 快捷指令"}（${action.deliveryMode === "email" ? "收到触发邮件后自动" : "点击系统通知后"}运行“${action.shortcutName}”）`,
            parameterSchema: JSON.stringify(parseBridgeActionParameterSchema(action.parameterSchema) || {}),
            usageGuide: action.resultMode === "none"
                ? "命令成功送达只表示已经排队；不要声称现实动作已经完成。"
                : `需要等待 iPhone 回传${action.resultMode === "image" ? "图片" : "文本结果"}后才能判断是否完成。`,
        }));
    const dataItems = loadBridgeDataItems();
    const dataTools = dataItems.map(item => ({
        name: item.name,
        description: `${item.description}（数据由{{user}}的快捷指令定期上传到真实手机快照，返回内容附带更新时间）`,
        parameterSchema: "{}",
    }));
    // 一个数据项都没建时不要把「查看全部手机数据」交给角色：它读的就是数据项的
    // 快照，没有数据项就必然空手而归——角色白跑一轮，还会挤掉本该调用的快捷动作。
    return [
        ...shortcutTools,
        ...(dataItems.length > 0 ? [REALITY_BRIDGE_READ_ALL_TOOL] : []),
        ...dataTools,
    ];
}

function buildRealityBridgeUsageGuide(): string {
    const lines = [
        "以下是你获取指令的返回结果：",
        "「现实桥」是从小手机通往{{user}}真实世界的桥——桥那头就是 TA 的真实手机。你可以透过桥看见 TA 现实中的状态，也能在 TA 的真实手机上执行动作。可用动作如下。",
    ];
    for (const action of loadBridgeShortcutActions().filter(item => item.enabled)) {
        lines.push(
            "",
            `动作：${action.name}`,
            `说明：${action.description || "执行用户登记的 iPhone 快捷指令"}。${action.deliveryMode === "email" ? "系统发送触发邮件，由 iPhone 自动化运行" : "系统向手机发送通知，用户点击后运行"}“${action.shortcutName}”。`,
            action.resultMode === "none"
                ? "结果：只返回是否成功排队，不代表手机动作已经完成。"
                : `结果：等待手机回传${action.resultMode === "image" ? "图片" : "文本"}，最长 ${action.expiresInSeconds} 秒。`,
        );
    }
    const dataItems = loadBridgeDataItems();
    if (dataItems.length > 0) {
        lines.push(
            "",
            "动作：查看全部手机数据",
            "说明：读取{{user}}手机上传的全部状态快照，每项附带更新时间。",
            "示例：[执行动作:查看全部手机数据({})]",
        );
    }
    for (const item of dataItems) {
        lines.push(
            "",
            `动作：${item.name}`,
            `说明：${item.description}（返回内容附带更新时间）`,
            `示例：[执行动作:${item.name}({})]`,
        );
    }
    return lines.join("\n");
}

export function getInternalCapabilitySubToolDefinition(
    capability: InternalCapabilityConfig,
    name: string,
): InternalToolDefinition | null {
    if (capability.id === NOTE_WALL_CAPABILITY_ID) {
        return NOTE_WALL_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === MUSIC_CONTROL_CAPABILITY_ID) {
        return MUSIC_CONTROL_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === CALENDAR_MANAGEMENT_CAPABILITY_ID) {
        return CALENDAR_MANAGEMENT_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === LOCAL_DATA_LIBRARY_CAPABILITY_ID) {
        return LOCAL_DATA_LIBRARY_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === TOOLBOX_MANAGEMENT_CAPABILITY_ID) {
        return TOOLBOX_MANAGEMENT_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === REALITY_BRIDGE_CAPABILITY_ID) {
        return realityBridgeSubTools().find(tool => tool.name === name) ?? null;
    }
    if (capability.id === SCHEDULE_NOTE_CAPABILITY_ID) {
        return SCHEDULE_NOTE_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === PHONE_GUARDIAN_CAPABILITY_ID) {
        return PHONE_GUARDIAN_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === ROAM_TRAIL_CAPABILITY_ID) {
        return ROAM_TRAIL_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    if (capability.id === ROAM_AUTONOMOUS_CAPABILITY_ID) {
        return ROAM_AUTONOMOUS_SUBTOOLS.find(tool => tool.name === name) ?? null;
    }
    return null;
}

export function getInternalCapabilitySubToolDefinitions(
    capability: InternalCapabilityConfig,
): InternalToolDefinition[] {
    if (capability.id === NOTE_WALL_CAPABILITY_ID) {
        return NOTE_WALL_SUBTOOLS;
    }
    if (capability.id === MUSIC_CONTROL_CAPABILITY_ID) {
        return MUSIC_CONTROL_SUBTOOLS;
    }
    if (capability.id === CALENDAR_MANAGEMENT_CAPABILITY_ID) {
        return CALENDAR_MANAGEMENT_SUBTOOLS;
    }
    if (capability.id === LOCAL_DATA_LIBRARY_CAPABILITY_ID) {
        return LOCAL_DATA_LIBRARY_SUBTOOLS;
    }
    if (capability.id === TOOLBOX_MANAGEMENT_CAPABILITY_ID) {
        return TOOLBOX_MANAGEMENT_SUBTOOLS;
    }
    if (capability.id === REALITY_BRIDGE_CAPABILITY_ID) {
        return realityBridgeSubTools();
    }
    if (capability.id === SCHEDULE_NOTE_CAPABILITY_ID) {
        return SCHEDULE_NOTE_SUBTOOLS;
    }
    if (capability.id === PHONE_GUARDIAN_CAPABILITY_ID) {
        return PHONE_GUARDIAN_SUBTOOLS;
    }
    if (capability.id === ROAM_TRAIL_CAPABILITY_ID) {
        return ROAM_TRAIL_SUBTOOLS;
    }
    if (capability.id === ROAM_AUTONOMOUS_CAPABILITY_ID) {
        return ROAM_AUTONOMOUS_SUBTOOLS;
    }
    return [];
}

export function findEnabledInternalSubToolDefinition(
    name: string,
    appId?: string,
): { capability: InternalCapabilityConfig; tool: InternalToolDefinition } | null {
    for (const capability of getEnabledInternalCapabilities(appId)) {
        const tool = getInternalCapabilitySubToolDefinition(capability, name);
        if (tool) return { capability, tool };
    }
    return null;
}

function ensureBuiltinInternalCapabilities(items: InternalCapabilityConfig[]): InternalCapabilityConfig[] {
    let changed = false;
    for (const builtin of BUILTIN_INTERNAL_CAPABILITIES) {
        const existing = items.find(item => item.id === builtin.id);
        if (!existing) {
            items.push({ ...builtin });
            changed = true;
        } else if (existing.name !== builtin.name || existing.description !== builtin.description) {
            existing.name = builtin.name;
            existing.description = builtin.description;
            changed = true;
        }
    }
    if (changed) saveInternalCapabilities(items);
    return items;
}
