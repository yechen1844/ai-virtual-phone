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

/** 常驻门牌分区（情景→语义固化层） */
export type PalacePlateRoom = "user" | "self" | "bond" | "shared_jokes";

export type PalacePlateEntry = {
  id: string;
  text: string;
  firstLearnedAt: string; // ISO
  sourceCount: number;    // 被印证次数
  updatedAt: string;      // ISO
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
  createdAt: string;
  updatedAt: string;
};

export type PalacePromptKey = "extract" | "boxCompress" | "digestion" | "daily" | "reflection" | "linter";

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
  /** 自动开关 */
  autoSummarizeEnabled: boolean;
  mirrorToFloatEnabled: boolean;
  vectorRecallEnabled: boolean;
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
};

export type PalaceMigrationState = {
  status: "idle" | "running" | "paused" | "done";
  dates: string[];
  totalDays: number;
  doneDays: number;
  dayIndex: number;
  timelineCursor: number;
  currentDate: string | null;
  sinceTs?: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  error?: string;
  failedStep?: "extract" | "daily" | "reflection";
  llmCalls?: number;
  failedDates: string[];
  report?: PalaceMigrationReport;
};

export type PalaceCharacterState = {
  characterId: string;
  ringBuffer: PalaceRingBuffer;
  lastDailyDate: string | null;
  lastDailyCheckDate: string | null;
  failedDailyDates: Array<{ date: string; reason: string; at: string }>;
  migration?: PalaceMigrationState;
  generationLock?: {
    kind: "extract" | "digestion" | "migration";
    startedAt: string;
  };
};

export type PalaceRecallItem = {
  kind: "box" | "node" | "daily";
  id: string;
  timestamp: string;
  title?: string;
  content: string;
  score: number;
  matchedBy: string;
  boxId?: string | null;
  entities?: string[];
  suppressedNote?: string;
};

export type PalaceContextBundle = {
  coreMemory: string;
  activeStatesText: string;
  emotionText: string;
  recentNodesText: string;
  yesterdayDailyText: string;
  recalledText: string;
  recalledItems: PalaceRecallItem[];
  tokenEstimate: number;
};

export type PalaceFeedAuditKind = "extract" | "box" | "digestion" | "daily" | "migration" | "reflection" | "linter";

export type PalaceFeedAuditEntry = {
  id: string;
  characterId: string;
  characterName: string;
  kind: PalaceFeedAuditKind;
  date?: string;
  prompt: string;
  response: string;
  model?: string;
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

/** Phase 3 · 本轮召回回执（记录给爱人到底注入了什么） */
export type PalaceRecallReceipt = {
  id: string;
  characterId: string;
  timestamp: string;
  userQuery: string;
  platesCount: number;
  activeStates: string[];
  moodNote: string;
  activeTensionsCount: number;
  recentNodesCount: number;
  recalledItems: PalaceRecallItem[];
  tokenEstimate: number;
};
