// lib/memory-palace/migration.ts
// 记忆宫殿 · 180+ 天历史一键迁移（时间正序逐日回放 · 断点续跑 · 过夜自驱动）。
// 关键保证：
//   1) 不要求角色提前启用「记忆宫殿」，未启用时后台照样可跑；
//   2) 未启用时绝不干扰前台正在使用的「复杂记忆」聊天，也不覆写原生镜像；
//   3) 单日多次重试失败后自动记入 failedDates 并继续推进后续日期，保证整晚挂机不卡死。

import { loadSourceTimeline } from "../complex-memory/source";
import {
  loadPalaceCharacterState,
  loadPalaceConfig,
  savePalaceCharacterState,
  updatePalaceRingBuffer,
} from "./config";
import { countPalaceByCharacter, deletePalaceCharacterAll } from "./db";
import { runPalaceDailyAndDigestion } from "./digestion";
import { extractPalaceWindow } from "./extraction";
import { runPalaceDeepReflection } from "./reflection";
import type { PalaceMigrationState } from "./types";
import { dateFromTimestamp, dateString } from "./utils";

const drivers = new Map<string, boolean>();
let stepBusy = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getPalaceMigrationState(characterId: string): PalaceMigrationState | null {
  return loadPalaceCharacterState(characterId).migration ?? null;
}

function saveMigrationState(characterId: string, migration: PalaceMigrationState | undefined): void {
  const st = loadPalaceCharacterState(characterId);
  st.migration = migration;
  savePalaceCharacterState(st);
}

export function computePalaceMigrationDates(
  characterId: string,
  days: number,
  range?: { start?: string; end?: string },
): string[] {
  const timeline = loadSourceTimeline(characterId, { full: true });
  const today = dateString(0);
  const startBound = range?.start?.trim() || (days > 0 ? dateString(-days) : "");
  const endBound = range?.end?.trim() || "";

  const set = new Set<string>();
  for (const e of timeline) {
    const d = dateFromTimestamp(e.timestamp);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (d > today) continue;
    if (startBound && d < startBound) continue;
    if (endBound && d > endBound) continue;
    set.add(d);
  }
  return [...set].sort();
}

export async function startPalaceMigration(
  characterId: string,
  characterName: string,
  options: { days?: number; range?: { start?: string; end?: string }; wipeBeforeStart?: boolean } = {},
): Promise<{ success: boolean; error?: string; state?: PalaceMigrationState }> {
  if (options.wipeBeforeStart) {
    await deletePalaceCharacterAll(characterId);
  }

  const dates = computePalaceMigrationDates(characterId, options.days ?? 0, options.range);
  if (dates.length === 0) {
    return { success: false, error: "所选范围内没有可用于整理的历史消息" };
  }

  const nowIso = new Date().toISOString();
  const state: PalaceMigrationState = {
    status: "running",
    dates,
    totalDays: dates.length,
    doneDays: 0,
    dayIndex: 0,
    timelineCursor: 0,
    currentDate: dates[0],
    startedAt: nowIso,
    updatedAt: nowIso,
    failedDates: [],
  };
  saveMigrationState(characterId, state);
  void drivePalaceMigration(characterId, characterName);
  return { success: true, state };
}

export function pausePalaceMigration(characterId: string): void {
  const ms = getPalaceMigrationState(characterId);
  if (!ms || ms.status !== "running") return;
  saveMigrationState(characterId, {
    ...ms,
    status: "paused",
    updatedAt: new Date().toISOString(),
  });
}

export function resumePalaceMigration(characterId: string, characterName: string): void {
  const ms = getPalaceMigrationState(characterId);
  if (!ms || ms.status === "done") return;
  saveMigrationState(characterId, {
    ...ms,
    status: "running",
    error: undefined,
    updatedAt: new Date().toISOString(),
  });
  void drivePalaceMigration(characterId, characterName);
}

export function clearPalaceMigrationState(characterId: string): void {
  saveMigrationState(characterId, undefined);
}

export async function runPalaceMigrationStep(
  characterId: string,
  characterName: string,
): Promise<{ success: boolean; done?: boolean; error?: string }> {
  if (stepBusy) return { success: false, error: "迁移步骤执行中" };
  const ms = getPalaceMigrationState(characterId);
  if (!ms || ms.status !== "running") return { success: true, done: true };

  if (ms.dayIndex >= ms.dates.length) {
    // 迁移收尾：对整套 180 天库跑一次全局关联沉思与主题社区聚类
    await runPalaceDeepReflection(characterId, characterName, { recentLimit: 14 }).catch(() => {});
    const counts = await countPalaceByCharacter(characterId);
    const timeline = loadSourceTimeline(characterId, { full: true });
    const last = timeline[timeline.length - 1];
    if (last) {
      updatePalaceRingBuffer(characterId, {
        watermarkEventId: last.id,
        watermarkTimestamp: last.timestamp,
        pendingCount: 0,
      });
    }
    saveMigrationState(characterId, {
      ...ms,
      status: "done",
      doneDays: ms.dates.length,
      currentDate: null,
      updatedAt: new Date().toISOString(),
      report: {
        nodes: counts.nodes,
        boxes: counts.boxes,
        states: counts.activeStates,
        dailies: counts.dailies,
        tensions: counts.activeTensions,
        platesUpdated: counts.plates,
        failedDates: ms.failedDates,
      },
    });
    return { success: true, done: true };
  }

  stepBusy = true;
  try {
    const cfg = loadPalaceConfig();
    const targetDate = ms.dates[ms.dayIndex];
    const dayEntries = loadSourceTimeline(characterId, { date: targetDate, full: true });
    const winSize = Math.max(12, cfg.eventWindowMaxEntries);

    if (dayEntries.length > 0 && ms.timelineCursor < dayEntries.length) {
      const batch = dayEntries.slice(ms.timelineCursor, ms.timelineCursor + winSize);
      const anchorTs = batch[batch.length - 1].timestamp;

      let ok = false;
      let lastErr = "";
      const maxTry = Math.max(1, cfg.retryCount + 1);
      for (let attempt = 0; attempt < maxTry; attempt++) {
        const res = await extractPalaceWindow(characterId, characterName, batch, {
          replayAnchor: anchorTs,
          migrated: true,
          auditKind: "migration",
        });
        if (res.success) {
          ok = true;
          break;
        }
        lastErr = res.error || "未知错误";
        if (attempt < maxTry - 1) await sleep(1500 * 2 ** attempt);
      }

      if (!ok) {
        // 记录失败日但不卡死整晚 180 天长跑，推进到下一天
        const failed = ms.failedDates.includes(targetDate) ? ms.failedDates : [...ms.failedDates, targetDate];
        const nextIdx = ms.dayIndex + 1;
        saveMigrationState(characterId, {
          ...ms,
          dayIndex: nextIdx,
          doneDays: nextIdx,
          timelineCursor: 0,
          currentDate: ms.dates[nextIdx] ?? null,
          failedDates: failed,
          error: `${targetDate}: ${lastErr}`,
          updatedAt: new Date().toISOString(),
        });
        return { success: true, done: false };
      }

      const nextCursor = ms.timelineCursor + batch.length;
      if (nextCursor < dayEntries.length) {
        saveMigrationState(characterId, {
          ...ms,
          timelineCursor: nextCursor,
          currentDate: targetDate,
          updatedAt: new Date().toISOString(),
        });
        return { success: true, done: false };
      }
    }

    // 该日所有窗口已抽取完毕 → 执行当日日记与认知消化（沉淀门牌 / 清理过期状态 / 阁楼窗台流转）
    const today = dateString(0);
    if (targetDate < today) {
      const digRes = await runPalaceDailyAndDigestion(characterId, characterName, targetDate, {
        migrated: true,
        skipLock: true,
      });
      if (!digRes.success && !ms.failedDates.includes(targetDate)) {
        ms.failedDates = [...ms.failedDates, targetDate];
      }
    }

    const nextIdx = ms.dayIndex + 1;
    // 每推进 7 天顺便做一次轻量沉思串联近一周脉络
    if (nextIdx % 7 === 0) {
      await runPalaceDeepReflection(characterId, characterName, { recentLimit: 8 }).catch(() => {});
    }
    saveMigrationState(characterId, {
      ...ms,
      dayIndex: nextIdx,
      doneDays: nextIdx,
      timelineCursor: 0,
      currentDate: ms.dates[nextIdx] ?? null,
      updatedAt: new Date().toISOString(),
    });
    return { success: true, done: false };
  } finally {
    stepBusy = false;
  }
}

export async function drivePalaceMigration(characterId: string, characterName: string): Promise<void> {
  if (drivers.get(characterId)) return;
  drivers.set(characterId, true);
  try {
    for (let guard = 0; guard < 100_000; guard++) {
      const ms = getPalaceMigrationState(characterId);
      if (!ms || ms.status !== "running") break;
      const res = await runPalaceMigrationStep(characterId, characterName);
      if (!res.success) {
        if (res.error === "迁移步骤执行中") {
          await sleep(500);
          continue;
        }
        break;
      }
      if (res.done) break;
      await sleep(250);
    }
  } finally {
    drivers.set(characterId, false);
  }
}
