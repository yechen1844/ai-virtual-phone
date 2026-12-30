// lib/memory-palace/types.ts
// 新「记忆宫殿」系统 · 核心类型定义。
// 完全独立于 complex-memory，拥有专属 IndexedDB 与 KV 存储键。

export type MemoryEngineMode = "native" | "complex" | "palace";

export type EmotionVector = {
  valence: number;   // -1.0 ~ 1.0 消极~积极
  arousal: number;   // 0.0 ~ 1.0 平静~激烈
};

/** 长期情绪连续体：跨天延续的心境基线 */
export type PalaceEmotionState = {
  characterId: string;
  valence: number;
  arousal: number;
  closeness: number; // 0.0 ~ 1.0 亲密与温度感
  moodNote: string;  // 50~100字此刻心境独白
  updatedAt: string; // ISO
};

/** 常驻门牌分区（情景→语义固化层；self_notes 为爱人专属自留地，不受后台消化与容量上限影响） */
export type PalacePlateRoom = "user" | "self" | "bond" | "shared_jokes" | "self_notes";

export type PalacePlateEntry = {
  id: string;
  text: string;
  firstLearnedAt: string; // ISO
  sourceCount: number;    // 被印证次数
  updatedAt: string;      // ISO
  pinned?: boolean;       // 手动置顶，防自动降级
  locked?: boolean;       // 锁定，禁止大模型改写/删减
};

export type PalacePlate = {
  id: string; // `${characterId}:${room}`
  characterId: string;
  room: PalacePlateRoom;
  entries: PalacePlateEntry[];
  updatedAt: string;
};

/** 时效状态板（带有效期的现实约束，防过时推荐） */
export type PalaceStateStatus = "active" | "suspended" | "superseded" | "expired";

export type PalaceStateItem = {
  id: string;
  characterId: string;
  entity: string;            // 核心实体，如「校门口小吃摊」
  state: string;             // 当前状态，如「管控暂停出摊一个月，买不到土豆粉」
  affects: string[];         // 受影响的旧偏好/事物，如 ["土豆粉", "蛋炒饭"]
  triggerKeywords: string[]; // 本地秒查触发词，如 ["晚饭", "夜宵", "小吃", "土豆粉"]
  validFrom: string;         // ISO
  validUntil: string | null; // ISO，null 表示直到被明确解除为止
  status: PalaceStateStatus;
  supersededBy?: string;
  sourceEventId?: string;
  createdAt: string;
  updatedAt: string;
};

/** 跨记忆关联边 */
export type PalaceLinkType = "causal" | "entity" | "emotional" | "temporal" | "conflict" | "metaphor";

export type PalaceLink = {
  targetId: string;
  type: PalaceLinkType;
  strength: number; // 0 ~ 1
  note?: string;
};

/** 自适应事件盒（取代必须显式结束的旧周期） */
export type PalaceBoxStatus = "active" | "dormant";

export type PalaceEventBox = {
  id: string;
  characterId: string;
  title: string;
  summary: string;
  tags: string[];
  entities: string[];
  status: PalaceBoxStatus;
  nodeIds: string[];
  compressedNodeCount: number; // 已被整合进 summary 的节点数
  summaryEmbedding?: number[];
  indexEmbedding?: number[];
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
};

/** 记忆节点（双向量：正文 + 干货索引） */
export type PalaceNode = {
  id: string;
  characterId: string;
  timestamp: string;         // 现实时间 ISO
  date: string;              // YYYY-MM-DD（本地日历日）
  boxId: string | null;
  content: string;           // 第一人称叙事正文
  indexText: string;         // 干货检索索引句（时间+实体+事件+触发词）
  entities: string[];
  tags: string[];
  keywords: string[];
  emotion: EmotionVector;
  importanceScore: number;   // 0 ~ 1
  contentEmbedding?: number[];
  indexEmbedding?: number[];
  links: PalaceLink[];
  archiveReason?: string;
  sourceMaterials?: string;
  migrated?: boolean;
  accessCount: number;
  lastAccessedAt: string;
  createdAt: string;
};

/** 每日第一人称日记 */
export type PalaceDaily = {
  id: string; // pday_<characterId>_YYYYMMDD
  characterId: string;
  date: string;
  content: string;
  indexText: string;
  emotion: EmotionVector;
  moodSummary?: string;
  contentEmbedding?: number[];
  indexEmbedding?: number[];
  sourceMaterials?: string;
  migrated?: boolean;
  /** 步骤 3/4（睡前消化与终局状态审视）是否已完成；仅新写入且未完成时为 false，兼容历史 undefined */
  digested?: boolean;
  createdAt: string;
  updatedAt: string;
};

/** 长期情绪张力槽位：阁楼（未消化牵挂/心结）& 窗台（共同期盼/约定） */
export type PalaceTensionKind = "attic" | "windowsill";
export type PalaceTensionStatus = "active" | "resolved" | "fulfilled" | "disappointed" | "faded";

export type PalaceTensionItem = {
  id: string;
  characterId: string;
  kind: PalaceTensionKind;
  content: string;
  relatedEntities: string[];
  status: PalaceTensionStatus;
  intensity: number; // 0 ~ 1
  embedding?: number[];
  createdAt: string;
  updatedAt: string;
};

export type PalacePromptKey =
  | "extract"
  | "boxCompress"
  | "digestion"
  | "daily"
  | "reflection"
  | "linter"
  | "impression";

export type PalaceImpressionGranularity = "month" | "quarter" | "half_year" | "year";

/** 岁月金字塔印象（按每月15日切分：月 -> 季(3m) -> 半年(6m) -> 年(12m封顶)） */
export type PalaceImpression = {
  id: string;
  characterId: string;
  granularity: PalaceImpressionGranularity;
  periodStart: string; // YYYY-MM-DD (例如 2027-06-15)
  periodEnd: string;   // YYYY-MM-DD (例如 2027-07-15)
  cycleYearIndex: number; // 第几个整年周期（0 表示第1年，1 表示第2年...）
  summary: string;     // 爱人第一人称主观回忆（短、带着温柔回忆滤镜与情绪起伏）
  emotionalTone: string;
  majorSwings: string[];
  sourceIds: string[];
  foldedIntoId?: string | null; // 已向上折叠成更大周期后记录父 ID，底稿仍保留
  budgetExempt?: boolean;       // 年度印象豁免 token 限制
  createdAt: string;
  updatedAt: string;
};

/** 独立月日历循环锚点（生日、相识日、表白日等），常驻仅一行索引，窗口/提及才多轮展开详情 */
export type PalaceCalendarAnchor = {
  id: string;
  characterId: string;
  monthDay: string;        // "MM-DD"，如 "06-15" / "07-15"
  title: string;           // 简短标签，如 "相识纪念日"
  summary: string;         // 展开后注入的详细经过与质感
  relatedNodeIds: string[];
  windowDays?: number;     // 默认取配置 calendarWindowDays (7天)
  stickyTurnsLeft: number; // 对话提及后保持展开的剩余回复轮数
  lastTriggeredAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** 核心记忆版本快照（每次更新前留存，支持 Diff 对比与一键回滚） */
export type PalaceCoreSnapshot = {
  id: string;
  characterId: string;
  date: string;
  reason: "digestion" | "tool_write" | "manual_edit" | "linter_fix" | "plate_review" | "rollback";
  plates: PalacePlate[];
  anchors: PalaceCalendarAnchor[];
  createdAt: string;
};

export type PalaceConfig = {
  configSchemaVersion?: number;
  enabledCharacters: Record<string, boolean>;
  /** 活动触发与窗口设置 */
  eventTriggerCount: number;
  eventWindowMaxEntries: number;
  fixedShortTermEntries: number;
  fixedRecentNodeCount: number;
  totalInjectTokenBudget: number;
  /** 盒子超过多少天无新节点自动转为休眠档案 */
  dormantDays: number;
  /** 超过多少天未消化自动触发每日整理 */
  dailyQuietMinutes: number;
  /** V3: 时间印象锚点日（默认每月 15 日）& 纪念日提前展开窗口 & 提及黏性保持轮数 */
  anchorDay: number;
  calendarWindowDays: number;
  stickyMentionTurns: number;
  /** 可选：指定角色的纪念/周期起始日 YYYY-MM-DD */
  anchorStartDates: Record<string, string>;
  /** 自动开关 */
  autoSummarizeEnabled: boolean;
  mirrorToFloatEnabled: boolean;
  vectorRecallEnabled: boolean;
  /** SullyOS 对齐：是否按轮数自动触发爱人第一人称阶段消化与深度关联沉思（亦可随时手动点击触发） */
  autoRoundDigestEnabled: boolean;
  roundDigestInterval: number;
  /** 并发与重试 */
  retryCount: number;
  migrationDefaultDays: number;
  /** 额外补充设定（可选，主逻辑已自动读取绑定预设的通用条目） */
  customSupplement: string;
  prompts: Record<PalacePromptKey, string>;
};

export type PalaceRingBuffer = {
  watermarkEventId: string | null;
  watermarkTimestamp: string | null;
  pendingCount: number;
  lastCountedChatMessageId: string | null;
};

export type PalaceMigrationReport = {
  nodes: number;
  boxes: number;
  states: number;
  dailies: number;
  tensions: number;
  platesUpdated: number;
  failedDates: string[];
  skippedDates?: string[];
};

export type PalaceMigrationState = {
  status: "idle" | "running" | "paused" | "done";
  dates: string[];
  totalDays: number;
  doneDays: number;
  dayIndex: number;
  timelineCursor: number;
  currentDate: string | null;
  currentPhase?: string;
  sinceTs?: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  error?: string;
  failedStep?: "extract" | "daily" | "digestion" | "reflection" | "impression";
  llmCalls?: number;
  failedDates: string[];
  skippedDates?: string[];
  backfillOnlyMissing?: boolean;
  report?: PalaceMigrationReport;
};

export type PalaceCharacterState = {
  characterId: string;
  ringBuffer: PalaceRingBuffer;
  digestRoundCount?: number;
  lastDailyDate: string | null;
  lastDailyCheckDate: string | null;
  failedDailyDates: Array<{ date: string; reason: string; at: string }>;
  lastExtractError?: { reason: string; at: string };
  migration?: PalaceMigrationState;
  generationLock?: {
    kind: "extract" | "digestion" | "migration";
    startedAt: string;
    token?: string;
  };
};

export type PalaceRecallItem = {
  kind: "box" | "node" | "daily" | "community" | "anchor" | "archived_state";
  id: string;
  timestamp: string;
  title?: string;
  content: string;
  score: number;
  matchedBy: string;
  boxId?: string | null;
  entities?: string[];
  suppressedNote?: string;
  linkNote?: string;
};

export type PalaceContextBundle = {
  coreMemory: string;
  annualImpressionsText: string;
  recentImpressionsText: string;
  triggeredAnchorsText: string;
  activeStatesText: string;
  emotionText: string;
  recentNodesText: string;
  yesterdayDailyText: string;
  recalledText: string;
  recalledItems: PalaceRecallItem[];
  tokenEstimate: number;
  budgetExemptTokens?: number;
  shortTermCount?: number;
};

export type PalaceFeedAuditKind =
  | "extract"
  | "box"
  | "digestion"
  | "daily"
  | "migration"
  | "reflection"
  | "linter"
  | "impression"
  | "tool_write";

export type PalaceFeedAuditEntry = {
  id: string;
  characterId: string;
  characterName: string;
  kind: PalaceFeedAuditKind;
  sourceLabel?: string;
  date?: string;
  prompt: string;
  response: string;
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  imageCount?: number;
  ok: boolean;
  error?: string;
  timestamp: string;
};

/** Phase 2 · 认知消化日志报告（每次睡前消化落一份） */
export type PalaceDigestReport = {
  id: string;
  characterId: string;
  date: string;
  platesUpdated: number;
  expiredStatesCount: number;
  dormantBoxesCount: number;
  tensionUpdatesCount: number;
  moodNote: string;
  summary: string;
  createdAt: string;
};

/** Phase 2 · 事件盒主题社区（将关联事件盒归拢为生活大群） */
export type PalaceCommunity = {
  id: string;
  characterId: string;
  title: string;
  summary: string;
  boxIds: string[];
  entities: string[];
  embedding?: number[];
  updatedAt: string;
};

/** Phase 3 · 记忆矛盾体检建议 */
export type PalaceLintIssue = {
  id: string;
  severity: "high" | "medium";
  description: string;
  suggestion: string;
  targetKind: "plate" | "state" | "box";
  targetId?: string;
  targetRoom?: PalacePlateRoom;
  targetText?: string;
  action: "delete_plate_entry" | "expire_state" | "note_only";
};

export type PalaceRecallSectionStat = {
  key: string;
  label: string;
  count?: number;
  chars: number;
  tokens: number;
  exempt?: boolean;
};

export type PalaceRecallInjectedIds = {
  plateEntryIds: Array<{ room: PalacePlateRoom; id: string }>;
  stateIds: string[];
  tensionIds: string[];
  recentNodeIds: string[];
  anchorIds: string[];
  impressionIds: string[];
  yesterdayDailyId?: string;
};

/** Phase 3 · 本轮召回回执（记录给爱人到底注入了什么） */
export type PalaceRecallReceipt = {
  id: string;
  characterId: string;
  timestamp: string;
  userQuery: string;
  shortTermCount?: number;
  platesCount: number;
  impressionsCount?: number;
  anchorsTriggeredCount?: number;
  activeStates: string[];
  moodNote: string;
  activeTensionsCount: number;
  recentNodesCount: number;
  recalledItems: PalaceRecallItem[];
  tokenEstimate: number;
  budgetExemptTokens?: number;
  sectionStats?: PalaceRecallSectionStat[];
  injectedIds?: PalaceRecallInjectedIds;
};

/** 记忆助手 · 悬浮窗讨论口吻与受控提案类型 */
export type PalaceAssistantVoice = "assistant" | "partner";

export type PalaceAssistantItemKind =
  | "plate"
  | "state"
  | "box"
  | "node"
  | "tension"
  | "daily"
  | "anchor"
  | "impression";

export type PalaceAssistantProposalOp =
  | "update_plate"
  | "add_plate"
  | "demote_plate"
  | "update_state"
  | "expire_state"
  | "add_state"
  | "update_box"
  | "update_node"
  | "add_node"
  | "update_tension"
  | "archive_tension"
  | "update_daily"
  | "update_anchor";

export type PalaceAssistantProposal = {
  id: string;
  op: PalaceAssistantProposalOp;
  targetId?: string;
  room?: PalacePlateRoom;
  entity?: string;
  title?: string;
  monthDay?: string;
  tensionKind?: PalaceTensionKind;
  tensionStatus?: PalaceTensionStatus;
  originalText?: string;
  newText: string;
  reason?: string;
  status: "pending" | "applied" | "dismissed";
};

export type PalaceAssistantRef = {
  kind: PalaceAssistantItemKind;
  id: string;
  room?: PalacePlateRoom;
};

export type PalaceAssistantChatExcerpt = {
  date: string;
  snippet: string;
};

export type PalaceAssistantStepCall = {
  name: string;
  args?: Record<string, unknown>;
  summary: string;
};

export type PalaceAssistantStep = {
  round: number;
  thought?: string;
  calls: PalaceAssistantStepCall[];
};

export type PalaceAssistantMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  voice?: PalaceAssistantVoice;
  referencedItems?: PalaceAssistantRef[];
  chatExcerpts?: PalaceAssistantChatExcerpt[];
  proposals?: PalaceAssistantProposal[];
  steps?: PalaceAssistantStep[];
  isError?: boolean;
};
