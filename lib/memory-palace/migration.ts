// lib/memory-palace/migration.ts
// 记忆宫殿 · 180+ 天历史一键迁移（时间正序逐日回放 · 失败即暂停 · 断点续跑 & 回溯重跑）。
// 关键保证：
//   1) 不要求角色提前启用「记忆宫殿」，未启用时后台照样可跑；
//   2) 未启用时绝不干扰前台正在使用的「复杂记忆」聊天，也不覆写原生镜像；
//   3) 严禁任何静默跳过：提取/日记/消化任一步失败即立刻置 paused 停在当前断点，绝不跳日白烧额度。

import { loadSourceTimeline } from "../complex-memory/source";
import {
  getPalaceRingBuffer,
  loadPalaceCharacterState,
  loadPalaceConfig,
  savePalaceCharacterState,
  updatePalaceRingBuffer,
} from "./config";
import {
  countPalaceByCharacter,
  deletePalaceCharacterAll,
  loadPalaceDailies,
  loadPalaceNodes,
} from "./db";
import { runPalaceDailyAndDigestion } from "./digestion";
import { extractPalaceWindow } from "./extraction";
import { ensurePalaceImpressionsUpToDate } from "./impressions";
import { runPalaceDeepReflection } from "./reflection";
import type { PalaceMigrationState } from "./types";
import { dateFromTimestamp, dateString } from "./utils";

const drivers = new Map<string, boolean>();
let stepBusy = false;

function isFatalApiError(err: string): boolean {
  const s = err.toLowerCase();
  return (
    s.includes("401") ||
    s.includes("402") ||
    s.includes("403") ||
    s.includes("429") ||
    s.includes("insufficient") ||
    s.includes("quota") ||
    s.includes("额度") ||
    s.includes("余额") ||
    s.includes("api 地址或密钥无效") ||
    s.includes("未配置记忆生成")
  );
}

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

function setMigrationPhase(
  characterId: string,
  runStartedAt: string | null,
  phase: string,
  llmCalls?: number,
): void {
  const latest = getPalaceMigrationState(characterId);
  if (!latest || latest.status !== "running" || latest.startedAt !== runStartedAt) return;
  saveMigrationState(characterId, {
    ...latest,
    currentPhase: phase,
    ...(typeof llmCalls === "number" ? { llmCalls } : {}),
    updatedAt: new Date().toISOString(),
  });
}

function pauseMigrationWithUnexpectedError(
  characterId: string,
  runStartedAt: string | null,
  err: unknown,
): string {
  const msg = err instanceof Error ? err.message : String(err || "未知运行异常");
  const latest = getPalaceMigrationState(characterId);
  if (latest && latest.status === "running" && (!runStartedAt || latest.startedAt === runStartedAt)) {
    saveMigrationState(characterId, {
      ...latest,
      status: "paused",
      currentPhase: undefined,
      error: `执行过程中发生异常：${msg}`,
      updatedAt: new Date().toISOString(),
    });
  }
  return msg;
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
    llmCalls: 0,
    failedDates: [],
    skippedDates: [],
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
    failedStep: undefined,
    updatedAt: new Date().toISOString(),
  });
  void drivePalaceMigration(characterId, characterName);
}

/** 回溯到指定日期重跑（清掉该日及之后的失败标记，保留此前进度，断点直接定位至该日第 0 条）。 */
export function rewindPalaceMigrationToDate(
  characterId: string,
  characterName: string,
  targetDate: string,
  autoResume = true,
): { success: boolean; error?: string; state?: PalaceMigrationState } {
  let ms = getPalaceMigrationState(characterId);
  const dates = ms?.dates?.length ? ms.dates : computePalaceMigrationDates(characterId, 0);
  const idx = dates.indexOf(targetDate);
  if (idx < 0) {
    return { success: false, error: `日期 ${targetDate} 不在可回溯范围内` };
  }
  const nowIso = new Date().toISOString();
  const nextState: PalaceMigrationState = {
    status: autoResume ? "running" : "paused",
    dates,
    totalDays: dates.length,
    doneDays: idx,
    dayIndex: idx,
    timelineCursor: 0,
    currentDate: targetDate,
    startedAt: ms?.startedAt ?? nowIso,
    updatedAt: nowIso,
    llmCalls: ms?.llmCalls ?? 0,
    failedDates: (ms?.failedDates ?? []).filter((d) => d < targetDate),
    skippedDates: (ms?.skippedDates ?? []).filter((d) => d < targetDate),
    error: undefined,
    failedStep: undefined,
  };
  saveMigrationState(characterId, nextState);
  if (autoResume) void drivePalaceMigration(characterId, characterName);
  return { success: true, state: nextState };
}

/** 仅由用户明确点击确认后才跳过当前卡住的这一天并继续后续日期。 */
export function skipCurrentFailedDayAndContinue(
  characterId: string,
  characterName: string,
): { success: boolean; error?: string } {
  const ms = getPalaceMigrationState(characterId);
  if (!ms) return { success: false, error: "无迁移记录" };
  const curDate = ms.dates[ms.dayIndex];
  const nextIdx = ms.dayIndex + 1;
  const skipped = curDate
    ? Array.from(new Set([...(ms.skippedDates ?? []), curDate]))
    : (ms.skippedDates ?? []);
  const remainingFailed = curDate ? ms.failedDates.filter((d) => d !== curDate) : ms.failedDates;
  saveMigrationState(characterId, {
    ...ms,
    status: "running",
    dayIndex: nextIdx,
    doneDays: nextIdx,
    timelineCursor: 0,
    currentDate: ms.dates[nextIdx] ?? null,
    failedDates: remainingFailed,
    skippedDates: skipped,
    error: undefined,
    failedStep: undefined,
    updatedAt: new Date().toISOString(),
  });
  void drivePalaceMigration(characterId, characterName);
  return { success: true };
}

export function clearMigrationFailedDates(characterId: string): void {
  const ms = getPalaceMigrationState(characterId);
  if (!ms) return;
  saveMigrationState(characterId, {
    ...ms,
    failedDates: [],
    ...(ms.report ? { report: { ...ms.report, failedDates: [] } } : {}),
    updatedAt: new Date().toISOString(),
  });
}

export function clearPalaceMigrationState(characterId: string): void {
  saveMigrationState(characterId, undefined);
}

export interface PalaceMissingDatesScan {
  totalSourceDays: number;
  missingExtractDates: string[];
  missingDailyDates: string[];
  allMissingDates: string[];
}

/** 扫描原始时间线中哪些日期在记忆宫殿里漏掉了「事件提取」或「当日日记」（纯本地比对，0 模型消耗）。 */
export async function scanPalaceMissingDates(
  characterId: string,
  options: { days?: number; range?: { start?: string; end?: string } } = {},
): Promise<PalaceMissingDatesScan> {
  const allDates = computePalaceMigrationDates(characterId, options.days ?? 0, options.range);
  const today = dateString(0);
  const [nodes, dailies] = await Promise.all([
    loadPalaceNodes(characterId),
    loadPalaceDailies(characterId),
  ]);
  const nodeDateSet = new Set(nodes.map((n) => n.date));
  const dailyDateSet = new Set(dailies.map((d) => d.date));

  const missingExtractDates: string[] = [];
  const missingDailyDates: string[] = [];
  const allMissingSet = new Set<string>();

  for (const d of allDates) {
    if (!nodeDateSet.has(d)) {
      missingExtractDates.push(d);
      allMissingSet.add(d);
    }
    if (d < today && !dailyDateSet.has(d)) {
      missingDailyDates.push(d);
      allMissingSet.add(d);
    }
  }

  return {
    totalSourceDays: allDates.length,
    missingExtractDates,
    missingDailyDates,
    allMissingDates: [...allMissingSet].sort(),
  };
}

/** 仅补跑扫描出来的缺失日期（已有节点的日期跳过提取只补日记/消化，缺提取的日期完整走事件盒与关联连线）。 */
export async function startPalaceBackfillMissingDates(
  characterId: string,
  characterName: string,
  missingDates: string[],
): Promise<{ success: boolean; error?: string; state?: PalaceMigrationState }> {
  const uniqueSorted = Array.from(
    new Set(missingDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))),
  ).sort();
  if (uniqueSorted.length === 0) {
    return { success: false, error: "没有需要补跑的缺失日期" };
  }

  const nowIso = new Date().toISOString();
  const state: PalaceMigrationState = {
    status: "running",
    dates: uniqueSorted,
    totalDays: uniqueSorted.length,
    doneDays: 0,
    dayIndex: 0,
    timelineCursor: 0,
    currentDate: uniqueSorted[0],
    startedAt: nowIso,
    updatedAt: nowIso,
    llmCalls: 0,
    failedDates: [],
    skippedDates: [],
    backfillOnlyMissing: true,
  };
  saveMigrationState(characterId, state);
  void drivePalaceMigration(characterId, characterName);
  return { success: true, state };
}

export async function runPalaceMigrationStep(
  characterId: string,
  characterName: string,
): Promise<{ success: boolean; done?: boolean; error?: string }> {
  if (stepBusy) return { success: false, error: "迁移步骤执行中" };
  const ms = getPalaceMigrationState(characterId);
  if (!ms || ms.status !== "running") return { success: true, done: true };

  const runStartedAt = ms.startedAt;
  const abortedByUser = (): boolean => {
    const newest = getPalaceMigrationState(characterId);
    return !newest || newest.status !== "running" || newest.startedAt !== runStartedAt;
  };

  if (ms.dayIndex >= ms.dates.length) {
    stepBusy = true;
    try {
      // 迁移/补跑收尾：全局关联沉思 + 周期岁月印象折叠（严禁静默吞错，失败立刻暂停）
      setMigrationPhase(characterId, runStartedAt, "收尾 · 正在执行全局关联沉思");
      const refRes = await runPalaceDeepReflection(characterId, characterName, { recentLimit: 14, skipLock: true });
      if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
      if (!refRes.success) {
        const errMsg = `收尾关联沉思失败：${refRes.error || "未知错误"}`;
        saveMigrationState(characterId, {
          ...ms,
          status: "paused",
          currentPhase: undefined,
          failedStep: "reflection",
          error: errMsg,
          updatedAt: new Date().toISOString(),
        });
        return { success: false, error: errMsg };
      }

      setMigrationPhase(characterId, runStartedAt, "收尾 · 正在检查与补齐岁月印象");
      const impRes = await ensurePalaceImpressionsUpToDate(characterId, characterName, { abortedByUser });
      if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
      if (impRes.error) {
        const errMsg = `收尾岁月印象生成失败：${impRes.error}`;
        saveMigrationState(characterId, {
          ...ms,
          status: "paused",
          currentPhase: undefined,
          failedStep: "impression",
          error: errMsg,
          updatedAt: new Date().toISOString(),
        });
        return { success: false, error: errMsg };
      }

      const counts = await countPalaceByCharacter(characterId);
      const timeline = loadSourceTimeline(characterId, { full: true });
      if (!ms.backfillOnlyMissing) {
        const last = timeline[timeline.length - 1];
        if (last) {
          updatePalaceRingBuffer(characterId, {
            watermarkEventId: last.id,
            watermarkTimestamp: last.timestamp,
            pendingCount: 0,
          });
        }
      } else if (ms.dates.length > 0) {
        // 补跑缺失日期完成后，若补跑最新一天的消息比当前水位线更新，顺手把日常水位线接上
        const lastBackfillDate = ms.dates[ms.dates.length - 1];
        const ring = getPalaceRingBuffer(characterId);
        const lastInBackfill = [...timeline]
          .reverse()
          .find((e) => dateFromTimestamp(e.timestamp) <= lastBackfillDate);
        if (
          lastInBackfill &&
          (!ring.watermarkTimestamp || lastInBackfill.timestamp > ring.watermarkTimestamp)
        ) {
          const remainingAfter = timeline.filter((e) => e.timestamp > lastInBackfill.timestamp).length;
          updatePalaceRingBuffer(characterId, {
            watermarkEventId: lastInBackfill.id,
            watermarkTimestamp: lastInBackfill.timestamp,
            pendingCount: remainingAfter,
          });
        }
      }

      // 清理已补跑成功日期的日常失败标记和提取错误标记
      const charSt = loadPalaceCharacterState(characterId);
      const doneDateSet = new Set(ms.dates.filter((d) => !(ms.skippedDates ?? []).includes(d)));
      charSt.failedDailyDates = charSt.failedDailyDates.filter((x) => !doneDateSet.has(x.date));
      delete charSt.lastExtractError;
      savePalaceCharacterState(charSt);

      saveMigrationState(characterId, {
        ...ms,
        status: "done",
        doneDays: ms.dates.length,
        currentDate: null,
        currentPhase: undefined,
        failedStep: undefined,
        error: undefined,
        updatedAt: new Date().toISOString(),
        report: {
          nodes: counts.nodes,
          boxes: counts.boxes,
          states: counts.activeStates,
          dailies: counts.dailies,
          tensions: counts.activeTensions,
          platesUpdated: counts.plates,
          failedDates: ms.failedDates,
          skippedDates: ms.skippedDates ?? [],
        },
      });
      return { success: true, done: true };
    } catch (err) {
      const msg = pauseMigrationWithUnexpectedError(characterId, runStartedAt, err);
      return { success: false, error: msg };
    } finally {
      stepBusy = false;
    }
  }

  stepBusy = true;
  try {
    const cfg = loadPalaceConfig();
    const targetDate = ms.dates[ms.dayIndex];
    setMigrationPhase(characterId, runStartedAt, `${targetDate} · 正在读取当日消息记录`, ms.llmCalls ?? 0);
    const dayEntries = loadSourceTimeline(characterId, { date: targetDate, full: true });
    const winSize = Math.max(12, cfg.eventWindowMaxEntries);
    let callCount = ms.llmCalls ?? 0;

    // 补跑缺失日期模式：若该日已有提取节点，直接跳过提取，只补日记与睡前消化
    let skipExtractForExisting = false;
    if (ms.backfillOnlyMissing && ms.timelineCursor === 0 && dayEntries.length > 0) {
      const existingNodes = await loadPalaceNodes(characterId);
      if (existingNodes.some((n) => n.date === targetDate)) {
        skipExtractForExisting = true;
      }
    }

    if (!skipExtractForExisting && dayEntries.length > 0 && ms.timelineCursor < dayEntries.length) {
      const batch = dayEntries.slice(ms.timelineCursor, ms.timelineCursor + winSize);
      const anchorTs = batch[batch.length - 1].timestamp;

      let ok = false;
      let lastErr = "";
      const maxTry = Math.max(1, cfg.retryCount + 1);
      for (let attempt = 0; attempt < maxTry; attempt++) {
        // 竞态检查：等待期间若用户点了暂停或重置，立即终止不发出新请求
        if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
        callCount += 1;
        setMigrationPhase(
          characterId,
          runStartedAt,
          `${targetDate} · 正在提取第 ${ms.timelineCursor + 1}~${ms.timelineCursor + batch.length}/${dayEntries.length} 条${attempt > 0 ? `（第 ${attempt + 1} 次尝试）` : ""}`,
          callCount,
        );
        const res = await extractPalaceWindow(characterId, characterName, batch, {
          replayAnchor: anchorTs,
          migrated: true,
          auditKind: "migration",
        });
        if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
        if (res.success) {
          ok = true;
          break;
        }
        lastErr = res.error || "未知错误";
        if (isFatalApiError(lastErr)) break;
        if (attempt < maxTry - 1) await sleep(1500 * 2 ** attempt);
      }

      if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };

      if (!ok) {
        // 严禁静默跳过：立即置为 paused 并保留精准断点（dayIndex + timelineCursor）等待用户处理或重跑
        const failed = ms.failedDates.includes(targetDate) ? ms.failedDates : [...ms.failedDates, targetDate];
        const errMsg = `${targetDate} 提取失败（第 ${ms.timelineCursor + 1}~${ms.timelineCursor + batch.length} 条）：${lastErr}`;
        saveMigrationState(characterId, {
          ...ms,
          status: "paused",
          currentDate: targetDate,
          currentPhase: undefined,
          failedDates: failed,
          failedStep: "extract",
          llmCalls: callCount,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        });
        return { success: false, error: errMsg };
      }

      const nextCursor = ms.timelineCursor + batch.length;
      if (nextCursor < dayEntries.length) {
        const latest = getPalaceMigrationState(characterId);
        if (!latest || latest.status !== "running" || latest.startedAt !== runStartedAt) {
          return { success: false, error: "已手动暂停或重置" };
        }
        saveMigrationState(characterId, {
          ...latest,
          timelineCursor: nextCursor,
          currentDate: targetDate,
          currentPhase: `${targetDate} · 已完成前 ${nextCursor}/${dayEntries.length} 条，准备下一批`,
          llmCalls: callCount,
          failedStep: undefined,
          error: undefined,
          updatedAt: new Date().toISOString(),
        });
        return { success: true, done: false };
      }
    }

    // 该日所有窗口已抽取完毕 → 执行当日日记与认知消化（带重试，失败立刻暂停，绝不跳日）
    const today = dateString(0);
    if (targetDate < today) {
      let digOk = false;
      let digErr = "";
      const maxTry = Math.max(1, cfg.retryCount + 1);
      for (let attempt = 0; attempt < maxTry; attempt++) {
        if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
        callCount += 2; // daily + digestion
        setMigrationPhase(
          characterId,
          runStartedAt,
          `${targetDate} · 正在撰写日记与睡前消化${attempt > 0 ? `（第 ${attempt + 1} 次尝试）` : ""}`,
          callCount,
        );
        const digRes = await runPalaceDailyAndDigestion(characterId, characterName, targetDate, {
          migrated: true,
          skipLock: true,
          onPhase: (phase) => setMigrationPhase(characterId, runStartedAt, phase, callCount),
        });
        if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
        if (digRes.success) {
          digOk = true;
          break;
        }
        digErr = digRes.error || "未知错误";
        if (isFatalApiError(digErr)) break;
        if (attempt < maxTry - 1) await sleep(1500 * 2 ** attempt);
      }
      if (!digOk) {
        const failed = ms.failedDates.includes(targetDate) ? ms.failedDates : [...ms.failedDates, targetDate];
        const errMsg = `${targetDate} 日记与睡前消化失败：${digErr}`;
        saveMigrationState(characterId, {
          ...ms,
          status: "paused",
          timelineCursor: dayEntries.length,
          currentDate: targetDate,
          currentPhase: undefined,
          failedDates: failed,
          failedStep: "daily",
          llmCalls: callCount,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        });
        return { success: false, error: errMsg };
      }
    }

    const nextIdx = ms.dayIndex + 1;
    // 每推进 7 天顺便做一次轻量沉思串联近一周脉络（同样禁止静默吞错）
    if (nextIdx % 7 === 0) {
      if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
      callCount += 1;
      setMigrationPhase(characterId, runStartedAt, `${targetDate} · 正在执行周期关联沉思`, callCount);
      const refRes = await runPalaceDeepReflection(characterId, characterName, { recentLimit: 8, skipLock: true });
      if (abortedByUser()) return { success: false, error: "已手动暂停或重置" };
      if (!refRes.success) {
        const failed = ms.failedDates.includes(targetDate) ? ms.failedDates : [...ms.failedDates, targetDate];
        const errMsg = `${targetDate} 周期关联沉思失败：${refRes.error || "未知错误"}`;
        saveMigrationState(characterId, {
          ...ms,
          status: "paused",
          timelineCursor: dayEntries.length,
          currentDate: targetDate,
          currentPhase: undefined,
          failedDates: failed,
          failedStep: "reflection",
          llmCalls: callCount,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        });
        return { success: false, error: errMsg };
      }
    }
    const latest = getPalaceMigrationState(characterId);
    if (!latest || latest.status !== "running" || latest.startedAt !== runStartedAt) {
      return { success: false, error: "已手动暂停或重置" };
    }
    saveMigrationState(characterId, {
      ...latest,
      dayIndex: nextIdx,
      doneDays: nextIdx,
      timelineCursor: 0,
      currentDate: latest.dates[nextIdx] ?? null,
      currentPhase: latest.dates[nextIdx] ? `准备进入 ${latest.dates[nextIdx]}` : "准备收尾",
      // 本日已完整跑通（含补跑成功），自动消掉该日曾失败/跳过标记
      failedDates: latest.failedDates.filter((d) => d !== targetDate),
      skippedDates: (latest.skippedDates ?? []).filter((d) => d !== targetDate),
      llmCalls: callCount,
      failedStep: undefined,
      error: undefined,
      updatedAt: new Date().toISOString(),
    });
    return { success: true, done: false };
  } catch (err) {
    const msg = pauseMigrationWithUnexpectedError(characterId, runStartedAt, err);
    return { success: false, error: msg };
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
  } catch (err) {
    pauseMigrationWithUnexpectedError(characterId, null, err);
  } finally {
    drivers.set(characterId, false);
  }
}
