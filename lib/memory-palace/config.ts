// lib/memory-palace/config.ts
// 记忆宫殿 · 全局配置、角色三选一路由模式、水位线与运行状态管理。
// 关键保证：
//  1) 完全不破坏 complex-memory 的现有数据与运行态；
//  2) 角色即便未启用记忆宫殿，也可在后台运行一键迁移；
//  3) 切换到「记忆宫殿」或「复杂记忆」或「原生」均可秒级无损回退。

import { isKvHydrated, kvGet, kvSet, registerDynamicPrefix } from "../kv-db";
import { isComplexMemoryEnabled, setComplexMemoryEnabled } from "../complex-memory/config";
import { DEFAULT_PALACE_PROMPTS } from "./prompts";
import type {
  MemoryEngineMode,
  PalaceCharacterState,
  PalaceConfig,
  PalacePromptKey,
  PalaceRingBuffer,
} from "./types";

export type { MemoryEngineMode };

const CONFIG_KEY = "ai_phone_memory_palace_config_v1";
const STATE_PREFIX = "ai_phone_memory_palace_state_v1_";
registerDynamicPrefix(CONFIG_KEY);
registerDynamicPrefix(STATE_PREFIX);

export const DEFAULT_PALACE_CONFIG: PalaceConfig = {
  configSchemaVersion: 11,
  enabledCharacters: {},
  eventTriggerCount: 100,
  eventWindowMaxEntries: 200,
  fixedShortTermEntries: 60,
  fixedRecentNodeCount: 5,
  totalInjectTokenBudget: 24000,
  dormantDays: 14,
  dailyQuietMinutes: 20,
  anchorDay: 15,
  calendarWindowDays: 7,
  stickyMentionTurns: 5,
  anchorStartDates: {},
  autoSummarizeEnabled: true,
  mirrorToFloatEnabled: true,
  vectorRecallEnabled: true,
  autoRoundDigestEnabled: false,
  roundDigestInterval: 50,
  retryCount: 2,
  migrationDefaultDays: 0, // 0 = 全量（180+ 天一次跑完）
  customSupplement: "",
  prompts: { ...DEFAULT_PALACE_PROMPTS },
};

let _configCache: PalaceConfig | null = null;

function clonePalaceConfig(cfg: PalaceConfig): PalaceConfig {
  return {
    ...cfg,
    enabledCharacters: { ...cfg.enabledCharacters },
    anchorStartDates: { ...cfg.anchorStartDates },
    prompts: { ...cfg.prompts },
  };
}

/** 清理记忆宫殿配置内存缓存（如数据导入/恢复后调用）。 */
export function invalidatePalaceConfigCache(): void {
  _configCache = null;
}

export function loadPalaceConfig(): PalaceConfig {
  if (typeof window === "undefined") return clonePalaceConfig(DEFAULT_PALACE_CONFIG);
  if (_configCache && isKvHydrated()) return clonePalaceConfig(_configCache);
  try {
    const raw = kvGet(CONFIG_KEY);
    if (!raw) {
      const def = clonePalaceConfig(DEFAULT_PALACE_CONFIG);
      if (isKvHydrated()) _configCache = clonePalaceConfig(def);
      return def;
    }
    const p = JSON.parse(raw) as Partial<PalaceConfig>;
    const num = (v: unknown, fb: number, min = 0, max = 999999) =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fb;
    const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
    const shouldUpgradeV1 =
      (!p.configSchemaVersion || p.configSchemaVersion < 2) &&
      p.eventTriggerCount === 24 &&
      p.eventWindowMaxEntries === 40;
    const shouldUpgradeV4Prompts = !p.configSchemaVersion || p.configSchemaVersion < 4;
    const shouldUpgradeV5Prompts = !p.configSchemaVersion || p.configSchemaVersion < 5;
    const shouldUpgradeV6Prompts = !p.configSchemaVersion || p.configSchemaVersion < 6;
    const shouldUpgradeV7Prompts = !p.configSchemaVersion || p.configSchemaVersion < 7;
    const shouldUpgradeV8Prompts = !p.configSchemaVersion || p.configSchemaVersion < 8;
    const shouldUpgradeV9Prompts = !p.configSchemaVersion || p.configSchemaVersion < 9;
    const shouldUpgradeV10Prompts = !p.configSchemaVersion || p.configSchemaVersion < 10;
    const shouldUpgradeV11Prompts = !p.configSchemaVersion || p.configSchemaVersion < 11;
    const upgradePromptIfOldDefault = (key: PalacePromptKey, saved: string | undefined): string => {
      if (!saved) return DEFAULT_PALACE_PROMPTS[key];
      if (shouldUpgradeV11Prompts) {
        if (key === "extract" && saved.includes("遇到值得暂时记住的变化或近况")) {
          return DEFAULT_PALACE_PROMPTS.extract;
        }
      }
      if (shouldUpgradeV10Prompts) {
        if (
          key === "digestion" &&
          !saved.includes("{{todayChat}}") &&
          saved.includes("【今日/近期新增节点】") &&
          (saved.includes("约 25~150 字") || saved.includes("约 75~200 字") || saved.includes("临时性限制如摊位停业不要写进门牌"))
        ) {
          return DEFAULT_PALACE_PROMPTS.digestion;
        }
      }
      if (shouldUpgradeV9Prompts) {
        if (key === "digestion" && saved.includes("约 75~200 字")) {
          return DEFAULT_PALACE_PROMPTS.digestion;
        }
      }
      if (shouldUpgradeV8Prompts) {
        if (key === "digestion" && saved.includes("临时性限制如摊位停业不要写进门牌")) {
          return DEFAULT_PALACE_PROMPTS.digestion;
        }
      }
      if (shouldUpgradeV7Prompts) {
        if (key === "extract" && saved.includes("务必写入 stateUpdates")) {
          return DEFAULT_PALACE_PROMPTS.extract;
        }
        if (key === "digestion" && saved.includes("尤其是未设置到期日的条目）事实上已恢复或结束")) {
          return DEFAULT_PALACE_PROMPTS.digestion;
        }
      }
      if (shouldUpgradeV6Prompts) {
        if (key === "extract" && !saved.includes("{{coreMemory}}") && saved.includes("{{activeBoxesSummary}}")) {
          return DEFAULT_PALACE_PROMPTS.extract;
        }
        if (key === "boxCompress" && !saved.includes("{{coreMemory}}") && saved.includes("{{oldSummary}}")) {
          return DEFAULT_PALACE_PROMPTS.boxCompress;
        }
        if (key === "daily" && !saved.includes("{{coreMemory}}") && saved.includes("{{todayMaterials}}")) {
          return DEFAULT_PALACE_PROMPTS.daily;
        }
        if (
          key === "digestion" &&
          !saved.includes("{{activeStatesJson}}") &&
          (saved.includes("睡前增量认知消化") || saved.includes("睡前认知消化"))
        ) {
          return DEFAULT_PALACE_PROMPTS.digestion;
        }
        if (
          key === "reflection" &&
          !saved.includes("{{coreMemory}}") &&
          (saved.includes("翻出来的相似旧记忆") || saved.includes("关联沉思引擎"))
        ) {
          return DEFAULT_PALACE_PROMPTS.reflection;
        }
        if (key === "linter" && !saved.includes("{{date}}") && saved.includes("矛盾体检官")) {
          return DEFAULT_PALACE_PROMPTS.linter;
        }
        if (key === "impression" && !saved.includes("{{coreMemory}}") && saved.includes("这段时期的底稿材料")) {
          return DEFAULT_PALACE_PROMPTS.impression;
        }
      }
      if (key === "linter") return saved;
      if (shouldUpgradeV5Prompts) {
        if (
          key === "extract" &&
          !saved.includes("{{activeTensionsSummary}}") &&
          saved.includes("{{activeBoxesSummary}}")
        ) {
          return DEFAULT_PALACE_PROMPTS.extract;
        }
        if (
          key === "digestion" &&
          !saved.includes("{{date}}") &&
          saved.includes("睡前增量认知消化")
        ) {
          return DEFAULT_PALACE_PROMPTS.digestion;
        }
      }
      if (!shouldUpgradeV4Prompts) return saved;
      if (saved.includes("请以 {{char}} 自己的第一人称")) return saved;
      const oldDefaultMarkers: Record<Exclude<PalacePromptKey, "linter">, string> = {
        extract: "校门口小吃摊整顿",
        boxCompress: "整合后的连贯回忆",
        daily: "今日核心事件与实体索引",
        digestion: "睡前增量认知消化",
        reflection: "他也是这样嘴硬心软",
        impression: "这段时期的底稿材料",
      };
      if (saved.includes(oldDefaultMarkers[key]) || saved.includes("铁律：全文 100%")) {
        return DEFAULT_PALACE_PROMPTS[key];
      }
      return saved;
    };
    const loaded: PalaceConfig = {
      configSchemaVersion: 11,
      enabledCharacters:
        p.enabledCharacters && typeof p.enabledCharacters === "object" ? p.enabledCharacters : {},
      eventTriggerCount: shouldUpgradeV1
        ? DEFAULT_PALACE_CONFIG.eventTriggerCount
        : num(p.eventTriggerCount, DEFAULT_PALACE_CONFIG.eventTriggerCount, 6, 500),
      eventWindowMaxEntries: shouldUpgradeV1
        ? DEFAULT_PALACE_CONFIG.eventWindowMaxEntries
        : num(p.eventWindowMaxEntries, DEFAULT_PALACE_CONFIG.eventWindowMaxEntries, 12, 500),
      fixedShortTermEntries: shouldUpgradeV1
        ? DEFAULT_PALACE_CONFIG.fixedShortTermEntries
        : num(p.fixedShortTermEntries, DEFAULT_PALACE_CONFIG.fixedShortTermEntries, 10, 300),
      fixedRecentNodeCount: num(p.fixedRecentNodeCount, DEFAULT_PALACE_CONFIG.fixedRecentNodeCount, 0, 30),
      totalInjectTokenBudget: num(p.totalInjectTokenBudget, DEFAULT_PALACE_CONFIG.totalInjectTokenBudget, 2000, 120000),
      dormantDays: num(p.dormantDays, DEFAULT_PALACE_CONFIG.dormantDays, 3, 180),
      dailyQuietMinutes: num(p.dailyQuietMinutes, DEFAULT_PALACE_CONFIG.dailyQuietMinutes, 1, 1440),
      anchorDay: num(p.anchorDay, DEFAULT_PALACE_CONFIG.anchorDay, 1, 28),
      calendarWindowDays: num(p.calendarWindowDays, DEFAULT_PALACE_CONFIG.calendarWindowDays, 1, 30),
      stickyMentionTurns: num(p.stickyMentionTurns, DEFAULT_PALACE_CONFIG.stickyMentionTurns, 1, 20),
      anchorStartDates:
        p.anchorStartDates && typeof p.anchorStartDates === "object" ? p.anchorStartDates : {},
      autoSummarizeEnabled: bool(p.autoSummarizeEnabled, true),
      mirrorToFloatEnabled: bool(p.mirrorToFloatEnabled, true),
      vectorRecallEnabled: bool(p.vectorRecallEnabled, true),
      autoRoundDigestEnabled: bool(p.autoRoundDigestEnabled, false),
      roundDigestInterval: num(p.roundDigestInterval, DEFAULT_PALACE_CONFIG.roundDigestInterval, 5, 500),
      retryCount: num(p.retryCount, 2, 0, 8),
      migrationDefaultDays: num(p.migrationDefaultDays, 0, 0, 3650),
      customSupplement: typeof p.customSupplement === "string" ? p.customSupplement : "",
      prompts: {
        extract: upgradePromptIfOldDefault("extract", p.prompts?.extract),
        boxCompress: upgradePromptIfOldDefault("boxCompress", p.prompts?.boxCompress),
        digestion: upgradePromptIfOldDefault("digestion", p.prompts?.digestion),
        daily: upgradePromptIfOldDefault("daily", p.prompts?.daily),
        reflection: upgradePromptIfOldDefault("reflection", p.prompts?.reflection),
        linter: upgradePromptIfOldDefault("linter", p.prompts?.linter),
        impression: upgradePromptIfOldDefault("impression", p.prompts?.impression),
      },
    };
    if (
      shouldUpgradeV1 ||
      shouldUpgradeV4Prompts ||
      shouldUpgradeV5Prompts ||
      shouldUpgradeV6Prompts ||
      shouldUpgradeV7Prompts ||
      shouldUpgradeV8Prompts ||
      shouldUpgradeV9Prompts ||
      shouldUpgradeV10Prompts ||
      shouldUpgradeV11Prompts
    ) {
      kvSet(CONFIG_KEY, JSON.stringify(loaded));
    }
    if (isKvHydrated()) _configCache = clonePalaceConfig(loaded);
    return loaded;
  } catch {
    return clonePalaceConfig(DEFAULT_PALACE_CONFIG);
  }
}

export function savePalaceConfig(config: PalaceConfig): void {
  if (typeof window === "undefined") return;
  const copy = clonePalaceConfig(config);
  _configCache = copy;
  kvSet(CONFIG_KEY, JSON.stringify(copy));
}

export function getPalacePrompt(key: PalacePromptKey): string {
  return loadPalaceConfig().prompts[key] || DEFAULT_PALACE_PROMPTS[key];
}

export function setPalacePrompt(key: PalacePromptKey, value: string): void {
  const cfg = loadPalaceConfig();
  cfg.prompts[key] = value;
  savePalaceConfig(cfg);
}

// ── 角色三选一记忆模式 ──
export function isMemoryPalaceEnabled(characterId: string): boolean {
  if (!characterId) return false;
  return Boolean(loadPalaceConfig().enabledCharacters[characterId]);
}

export function getCharacterMemoryMode(characterId: string): MemoryEngineMode {
  if (isMemoryPalaceEnabled(characterId)) return "palace";
  if (isComplexMemoryEnabled(characterId)) return "complex";
  return "native";
}

/** 切换角色使用的记忆系统（安全无损：绝不删除任何系统的历史库）。 */
export function setCharacterMemoryMode(characterId: string, mode: MemoryEngineMode): void {
  if (!characterId) return;
  const cfg = loadPalaceConfig();
  if (mode === "palace") {
    cfg.enabledCharacters[characterId] = true;
    savePalaceConfig(cfg);
    // 关掉复杂记忆的活跃标记，防止双管线同时跑，但不删复杂记忆任何数据
    if (isComplexMemoryEnabled(characterId)) {
      setComplexMemoryEnabled(characterId, false);
    }
    // 延迟按需同步原生镜像（只写 palace 标记，不删 complex/native）
    void import("./mirror").then((m) => m.syncPalaceMirrorToFloat(characterId)).catch(() => {});
  } else if (mode === "complex") {
    cfg.enabledCharacters[characterId] = false;
    savePalaceConfig(cfg);
    void import("./mirror").then((m) => m.clearPalaceMirrorFromFloat(characterId)).catch(() => {});
    if (!isComplexMemoryEnabled(characterId)) {
      setComplexMemoryEnabled(characterId, true);
    }
  } else {
    cfg.enabledCharacters[characterId] = false;
    savePalaceConfig(cfg);
    void import("./mirror").then((m) => m.clearPalaceMirrorFromFloat(characterId)).catch(() => {});
    if (isComplexMemoryEnabled(characterId)) {
      setComplexMemoryEnabled(characterId, false);
    }
  }
}

// ── 角色运行状态（完全独立于 complex-memory 的水位线与锁） ──
const EMPTY_RING: PalaceRingBuffer = {
  watermarkEventId: null,
  watermarkTimestamp: null,
  pendingCount: 0,
  lastCountedChatMessageId: null,
};

export function loadPalaceCharacterState(characterId: string): PalaceCharacterState {
  if (typeof window === "undefined") {
    return {
      characterId,
      ringBuffer: { ...EMPTY_RING },
      lastDailyDate: null,
      lastDailyCheckDate: null,
      failedDailyDates: [],
    };
  }
  try {
    const raw = kvGet(`${STATE_PREFIX}${characterId}`);
    if (!raw) {
      return {
        characterId,
        ringBuffer: { ...EMPTY_RING },
        lastDailyDate: null,
        lastDailyCheckDate: null,
        failedDailyDates: [],
      };
    }
    const parsed = JSON.parse(raw) as Partial<PalaceCharacterState>;
    return {
      characterId,
      ringBuffer: { ...EMPTY_RING, ...(parsed.ringBuffer ?? {}) },
      digestRoundCount: typeof parsed.digestRoundCount === "number" ? Math.max(0, parsed.digestRoundCount) : 0,
      lastDailyDate: parsed.lastDailyDate ?? null,
      lastDailyCheckDate: parsed.lastDailyCheckDate ?? null,
      failedDailyDates: Array.isArray(parsed.failedDailyDates) ? parsed.failedDailyDates : [],
      lastExtractError: parsed.lastExtractError,
      migration: parsed.migration,
      generationLock: parsed.generationLock,
    };
  } catch {
    return {
      characterId,
      ringBuffer: { ...EMPTY_RING },
      lastDailyDate: null,
      lastDailyCheckDate: null,
      failedDailyDates: [],
    };
  }
}

export function savePalaceCharacterState(state: PalaceCharacterState): void {
  if (typeof window === "undefined") return;
  kvSet(`${STATE_PREFIX}${state.characterId}`, JSON.stringify(state));
}

export function getPalaceRingBuffer(characterId: string): PalaceRingBuffer {
  return loadPalaceCharacterState(characterId).ringBuffer;
}

export function updatePalaceRingBuffer(characterId: string, patch: Partial<PalaceRingBuffer>): void {
  const st = loadPalaceCharacterState(characterId);
  st.ringBuffer = { ...st.ringBuffer, ...patch };
  savePalaceCharacterState(st);
}

const LOCK_TTL_MS = 10 * 60 * 1000;

export function acquirePalaceLockToken(
  characterId: string,
  kind: "extract" | "digestion" | "migration",
): string | null {
  const st = loadPalaceCharacterState(characterId);
  if (st.generationLock) {
    const elapsed = Date.now() - new Date(st.generationLock.startedAt).getTime();
    if (elapsed < LOCK_TTL_MS) return null;
  }
  const token = `lock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  st.generationLock = { kind, startedAt: new Date().toISOString(), token };
  savePalaceCharacterState(st);
  return token;
}

export function acquirePalaceLock(
  characterId: string,
  kind: "extract" | "digestion" | "migration",
): boolean {
  return acquirePalaceLockToken(characterId, kind) !== null;
}

export function releasePalaceLock(characterId: string, expectedToken?: string): void {
  const st = loadPalaceCharacterState(characterId);
  if (!st.generationLock) return;
  if (expectedToken && st.generationLock.token && st.generationLock.token !== expectedToken) return;
  delete st.generationLock;
  savePalaceCharacterState(st);
}
