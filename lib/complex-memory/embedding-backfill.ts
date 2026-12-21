// lib/complex-memory/embedding-backfill.ts
// 复杂记忆系统 · 缺失向量扫描、单条补向量与批量补向量引擎（覆盖事件 / 日记 / 周期）。

import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { loadMemoryEntriesByType, saveMemoryEntry } from "../memory-storage";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadDailies, loadEvents, loadPeriods, saveDaily, saveEvent, savePeriod } from "./storage";
import type { ComplexDaily, ComplexEvent, ComplexPeriod } from "./types";

export type ComplexVectorScope = "event" | "daily" | "period";

export interface MissingComplexEmbeddingsCount {
  events: number;
  dailies: number;
  periods: number;
  total: number;
}

export interface BackfillComplexProgress {
  done: number;
  total: number;
  succeeded: number;
  failed: number;
  currentLabel: string;
}

export interface BackfillComplexResult {
  success: boolean;
  error?: string;
  total: number;
  succeeded: number;
  failed: number;
  skippedEmpty: number;
  byKind: Record<ComplexVectorScope, number>;
}

function hasEmbedding(emb?: number[]): boolean {
  return Array.isArray(emb) && emb.length > 0;
}

/** 为周期构造可向量化文本：优先用 summary，活跃期无 summary 时退回标题 + 滚动进展 / 时间轴要点。 */
export function buildPeriodEmbeddingText(period: ComplexPeriod): string {
  const summary = (period.summary || "").trim();
  if (summary) return `${period.title}\n${summary}`;

  const parts: string[] = [];
  if (period.title?.trim()) parts.push(period.title.trim());
  if (period.rollingSummary?.trim()) parts.push(period.rollingSummary.trim());
  const tlEntries = Object.entries(period.timelineIndex || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([d, note]) => `${d}: ${note}`)
    .join("\n");
  if (tlEntries) parts.push(tlEntries);
  return parts.join("\n").trim();
}

/** 同步补齐原生 float 长期记忆库中对应复杂事件镜像的向量（若存在该镜像且缺向量）。 */
async function syncEventEmbeddingToFloatMirror(event: ComplexEvent, embedding: number[]): Promise<void> {
  try {
    const ltEntries = await loadMemoryEntriesByType(event.characterId, "long_term");
    const matched = ltEntries.find((e) => e.metadata?.complexEventId === event.id);
    if (matched) {
      await saveMemoryEntry({
        ...matched,
        content: event.content,
        embedding,
        updatedAt: new Date().toISOString(),
      });
    }
  } catch {
    // 镜像同步失败不影响复杂记忆主库落盘
  }
}

/** 统计角色当前三类复杂记忆中缺少向量的数量（纯本地查询，0 额度）。 */
export async function countMissingComplexEmbeddings(
  characterId: string,
): Promise<MissingComplexEmbeddingsCount> {
  const [events, dailies, periods] = await Promise.all([
    loadEvents(characterId),
    loadDailies(characterId),
    loadPeriods(characterId),
  ]);
  const evMissing = events.filter((e) => !hasEmbedding(e.embedding) && e.content.trim().length > 0).length;
  const dyMissing = dailies.filter((d) => !hasEmbedding(d.embedding) && d.content.trim().length > 0).length;
  const prMissing = periods.filter((p) => !hasEmbedding(p.embedding) && buildPeriodEmbeddingText(p).length > 0).length;
  return {
    events: evMissing,
    dailies: dyMissing,
    periods: prMissing,
    total: evMissing + dyMissing + prMissing,
  };
}

/** 对单条复杂记忆（事件 / 日记 / 周期）立即生成或刷新向量并写回存储。 */
export async function embedSingleComplexItem(
  kind: "event",
  item: ComplexEvent,
): Promise<{ success: boolean; error?: string; embedding?: number[] }>;
export async function embedSingleComplexItem(
  kind: "daily",
  item: ComplexDaily,
): Promise<{ success: boolean; error?: string; embedding?: number[] }>;
export async function embedSingleComplexItem(
  kind: "period",
  item: ComplexPeriod,
): Promise<{ success: boolean; error?: string; embedding?: number[] }>;
export async function embedSingleComplexItem(
  kind: ComplexVectorScope,
  item: ComplexEvent | ComplexDaily | ComplexPeriod,
): Promise<{ success: boolean; error?: string; embedding?: number[] }> {
  const embApi = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  if (!embApi || !resolveEmbeddingModel(embApi)) {
    return { success: false, error: "未配置向量模型（Embedding API），请先在设置 → 辅助 API 中配置" };
  }

  const text =
    kind === "period"
      ? buildPeriodEmbeddingText(item as ComplexPeriod)
      : ((item as ComplexEvent | ComplexDaily).content || "").trim();
  if (!text) {
    return { success: false, error: "该条记忆正文为空，无法向量化" };
  }

  try {
    const emb = await generateEmbedding(text, embApi);
    if (!emb || emb.length === 0) {
      return { success: false, error: "向量接口返回为空，请检查 Embedding 模型配置" };
    }
    if (kind === "event") {
      const updated: ComplexEvent = { ...(item as ComplexEvent), embedding: emb };
      await saveEvent(updated);
      await syncEventEmbeddingToFloatMirror(updated, emb);
    } else if (kind === "daily") {
      await saveDaily({ ...(item as ComplexDaily), embedding: emb });
    } else {
      await savePeriod({ ...(item as ComplexPeriod), embedding: emb, updatedAt: new Date().toISOString() });
    }
    return { success: true, embedding: emb };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "向量化请求失败",
    };
  }
}

/** 批量补齐角色缺失的复杂记忆向量（支持按事件/日记/周期单独补，或三类一键全补）。 */
export async function backfillComplexEmbeddings(
  characterId: string,
  options?: {
    scopes?: ComplexVectorScope[];
    onProgress?: (progress: BackfillComplexProgress) => void;
    shouldCancel?: () => boolean;
  },
): Promise<BackfillComplexResult> {
  const embApi = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  if (!embApi || !resolveEmbeddingModel(embApi)) {
    return {
      success: false,
      error: "未配置向量模型（Embedding API），请先在设置 → 辅助 API 中配置",
      total: 0,
      succeeded: 0,
      failed: 0,
      skippedEmpty: 0,
      byKind: { event: 0, daily: 0, period: 0 },
    };
  }

  const scopeSet = new Set<ComplexVectorScope>(
    options?.scopes && options.scopes.length > 0 ? options.scopes : ["event", "daily", "period"],
  );

  const [events, dailies, periods] = await Promise.all([
    scopeSet.has("event") ? loadEvents(characterId) : Promise.resolve<ComplexEvent[]>([]),
    scopeSet.has("daily") ? loadDailies(characterId) : Promise.resolve<ComplexDaily[]>([]),
    scopeSet.has("period") ? loadPeriods(characterId) : Promise.resolve<ComplexPeriod[]>([]),
  ]);

  type Task =
    | { kind: "event"; item: ComplexEvent; text: string; label: string }
    | { kind: "daily"; item: ComplexDaily; text: string; label: string }
    | { kind: "period"; item: ComplexPeriod; text: string; label: string };

  const tasks: Task[] = [];
  let skippedEmpty = 0;

  for (const e of events) {
    if (hasEmbedding(e.embedding)) continue;
    const text = (e.content || "").trim();
    if (!text) {
      skippedEmpty += 1;
      continue;
    }
    tasks.push({ kind: "event", item: e, text, label: `事件 ${e.timestamp.slice(0, 10)}` });
  }
  for (const d of dailies) {
    if (hasEmbedding(d.embedding)) continue;
    const text = (d.content || "").trim();
    if (!text) {
      skippedEmpty += 1;
      continue;
    }
    tasks.push({ kind: "daily", item: d, text, label: `日记 ${d.date}` });
  }
  for (const p of periods) {
    if (hasEmbedding(p.embedding)) continue;
    const text = buildPeriodEmbeddingText(p);
    if (!text) {
      skippedEmpty += 1;
      continue;
    }
    tasks.push({ kind: "period", item: p, text, label: `周期 ${p.title}` });
  }

  const byKind: Record<ComplexVectorScope, number> = { event: 0, daily: 0, period: 0 };
  if (tasks.length === 0) {
    return {
      success: true,
      total: 0,
      succeeded: 0,
      failed: 0,
      skippedEmpty,
      byKind,
    };
  }

  let done = 0;
  let succeeded = 0;
  let failed = 0;
  let lastError: string | undefined;

  for (const task of tasks) {
    if (options?.shouldCancel?.()) break;
    options?.onProgress?.({
      done,
      total: tasks.length,
      succeeded,
      failed,
      currentLabel: task.label,
    });

    try {
      const emb = await generateEmbedding(task.text, embApi);
      if (emb && emb.length > 0) {
        if (task.kind === "event") {
          const updated: ComplexEvent = { ...task.item, embedding: emb };
          await saveEvent(updated);
          await syncEventEmbeddingToFloatMirror(updated, emb);
        } else if (task.kind === "daily") {
          await saveDaily({ ...task.item, embedding: emb });
        } else {
          await savePeriod({ ...task.item, embedding: emb, updatedAt: new Date().toISOString() });
        }
        succeeded += 1;
        byKind[task.kind] += 1;
      } else {
        failed += 1;
        lastError = `${task.label} 向量接口返回为空`;
      }
    } catch (err) {
      failed += 1;
      lastError = `${task.label}：${err instanceof Error ? err.message : "请求失败"}`;
    }

    done += 1;
    options?.onProgress?.({
      done,
      total: tasks.length,
      succeeded,
      failed,
      currentLabel: task.label,
    });
  }

  return {
    success: failed === 0,
    error: failed > 0 ? lastError || `${failed} 条补向量失败` : undefined,
    total: tasks.length,
    succeeded,
    failed,
    skippedEmpty,
    byKind,
  };
}
