// lib/memory-palace/config.ts
// 记忆宫殿 · 全局配置、角色三选一路由模式、水位线与运行状态管理。
// 关键保证：
//  1) 完全不破坏 complex-memory 的现有数据与运行态；
//  2) 角色即便未启用记忆宫殿，也可在后台运行一键迁移；
//  3) 切换到「记忆宫殿」或「复杂记忆」或「原生」均可秒级无损回退。

import { kvGet, kvSet, registerDynamicPrefix } from "../kv-db";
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
  configSchemaVersion: 3,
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

export function loadPalaceConfig(): PalaceConfig {
  if (typeof window === "undefined") return { ...DEFAULT_PALACE_CONFIG };
  try {
    const raw = kvGet(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_PALACE_CONFIG };
    const p = JSON.parse(raw) as Partial<PalaceConfig>;
    const num = (v: unknown, fb: number, min = 0, max = 999999) =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fb;
    const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
    const shouldUpgradeV1 =
      (!p.configSchemaVersion || p.configSchemaVersion < 2) &&
      p.eventTriggerCount === 24 &&
      p.eventWindowMaxEntries === 40;
    const loaded: PalaceConfig = {
      configSchemaVersion: 3,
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
        extract: p.prompts?.extract || DEFAULT_PALACE_PROMPTS.extract,
        boxCompress: p.prompts?.boxCompress || DEFAULT_PALACE_PROMPTS.boxCompress,
        digestion: p.prompts?.digestion || DEFAULT_PALACE_PROMPTS.digestion,
        daily: p.prompts?.daily || DEFAULT_PALACE_PROMPTS.daily,
        reflection: p.prompts?.reflection || DEFAULT_PALACE_PROMPTS.reflection,
        linter: p.prompts?.linter || DEFAULT_PALACE_PROMPTS.linter,
        impression: p.prompts?.impression || DEFAULT_PALACE_PROMPTS.impression,
      },
    };
    if (shouldUpgradeV1) {
      kvSet(CONFIG_KEY, JSON.stringify(loaded));
    }
    return loaded;
  } catch {
    return { ...DEFAULT_PALACE_CONFIG };
  }
}

export function savePalaceConfig(config: PalaceConfig): void {
  if (typeof window === "undefined") return;
  kvSet(CONFIG_KEY, JSON.stringify(config));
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

export function acquirePalaceLock(
  characterId: string,
  kind: "extract" | "digestion" | "migration",
): boolean {
  const st = loadPalaceCharacterState(characterId);
  if (st.generationLock) {
    const elapsed = Date.now() - new Date(st.generationLock.startedAt).getTime();
    if (elapsed < LOCK_TTL_MS) return false;
  }
  st.generationLock = { kind, startedAt: new Date().toISOString() };
  savePalaceCharacterState(st);
  return true;
}

export function releasePalaceLock(characterId: string): void {
  const st = loadPalaceCharacterState(characterId);
  if (!st.generationLock) return;
  delete st.generationLock;
  savePalaceCharacterState(st);
}
