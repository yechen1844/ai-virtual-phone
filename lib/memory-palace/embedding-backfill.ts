// lib/memory-palace/embedding-backfill.ts
// 记忆宫殿 · 缺失向量扫描、单条补齐与批量补齐引擎（节点 / 事件盒 / 日记 / 主题社区）。
// 仅调用 Embedding 向量模型，0 LLM 消耗。

import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import {
  loadPalaceBoxes,
  loadPalaceCommunities,
  loadPalaceDailies,
  loadPalaceNodes,
  savePalaceBox,
  savePalaceCommunities,
  savePalaceDaily,
  savePalaceNode,
} from "./db";
import { mirrorPalaceNodeToFloat } from "./mirror";
import type { PalaceCommunity, PalaceDaily, PalaceEventBox, PalaceNode } from "./types";

export type PalaceMissingEmbeddingStats = {
  nodes: number;
  boxes: number;
  dailies: number;
  communities: number;
  total: number;
};

export type PalaceEmbeddingBackfillProgress = {
  done: number;
  total: number;
  succeeded: number;
  failed: number;
  currentLabel: string;
};

function hasEmb(emb?: number[]): boolean {
  return Array.isArray(emb) && emb.length > 0;
}

function getReadyEmbeddingConfig() {
  const embCfg = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  if (!embCfg || !resolveEmbeddingModel(embCfg)) return null;
  return embCfg;
}

/** 纯本地统计角色当前缺失向量的记忆宫殿条目数量（0 额度消耗）。 */
export async function scanPalaceMissingEmbeddings(
  characterId: string,
): Promise<PalaceMissingEmbeddingStats> {
  if (!characterId) {
    return { nodes: 0, boxes: 0, dailies: 0, communities: 0, total: 0 };
  }
  const [nodes, boxes, dailies, communities] = await Promise.all([
    loadPalaceNodes(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceDailies(characterId),
    loadPalaceCommunities(characterId),
  ]);

  const missingNodes = nodes.filter(
    (n) => n.content.trim().length > 0 && (!hasEmb(n.contentEmbedding) || !hasEmb(n.indexEmbedding)),
  ).length;
  const missingBoxes = boxes.filter(
    (b) => b.summary.trim().length > 0 && (!hasEmb(b.summaryEmbedding) || !hasEmb(b.indexEmbedding)),
  ).length;
  const missingDailies = dailies.filter(
    (d) => d.content.trim().length > 0 && (!hasEmb(d.contentEmbedding) || !hasEmb(d.indexEmbedding)),
  ).length;
  const missingCommunities = communities.filter(
    (c) => `${c.title}${c.summary}`.trim().length > 0 && !hasEmb(c.embedding),
  ).length;

  return {
    nodes: missingNodes,
    boxes: missingBoxes,
    dailies: missingDailies,
    communities: missingCommunities,
    total: missingNodes + missingBoxes + missingDailies + missingCommunities,
  };
}

/** 补齐单条记忆片段缺失的双向量（已有则不重复请求）。 */
export async function backfillSinglePalaceNodeEmbedding(
  node: PalaceNode,
): Promise<{ ok: boolean; error?: string; node?: PalaceNode }> {
  const embCfg = getReadyEmbeddingConfig();
  if (!embCfg) return { ok: false, error: "未配置向量 Embedding 模型" };

  try {
    const idxText = (node.indexText || "").trim() || node.content.slice(0, 80);
    const needContent = !hasEmb(node.contentEmbedding) && node.content.trim().length > 0;
    const needIndex = !hasEmb(node.indexEmbedding);

    const [cEmb, iEmb] = await Promise.all([
      needContent ? generateEmbedding(node.content, embCfg) : Promise.resolve(null),
      needIndex
        ? generateEmbedding(`${idxText} ${node.entities.join(" ")} ${node.keywords.join(" ")}`, embCfg)
        : Promise.resolve(null),
    ]);

    if ((needContent && !hasEmb(cEmb ?? undefined)) || (needIndex && !hasEmb(iEmb ?? undefined))) {
      return { ok: false, error: "Embedding 接口返回为空，请检查模型配置" };
    }

    const updated: PalaceNode = {
      ...node,
      contentEmbedding: hasEmb(cEmb ?? undefined) ? (cEmb as number[]) : node.contentEmbedding,
      indexEmbedding: hasEmb(iEmb ?? undefined) ? (iEmb as number[]) : node.indexEmbedding,
    };
    await savePalaceNode(updated);
    await mirrorPalaceNodeToFloat(updated).catch(() => {});
    return { ok: true, node: updated };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "片段补向量失败" };
  }
}

/** 补齐单个事件盒缺失的双向量。 */
export async function backfillSinglePalaceBoxEmbedding(
  box: PalaceEventBox,
): Promise<{ ok: boolean; error?: string; box?: PalaceEventBox }> {
  const embCfg = getReadyEmbeddingConfig();
  if (!embCfg) return { ok: false, error: "未配置向量 Embedding 模型" };

  try {
    const needSummary = !hasEmb(box.summaryEmbedding) && box.summary.trim().length > 0;
    const needIndex = !hasEmb(box.indexEmbedding);

    const [sEmb, iEmb] = await Promise.all([
      needSummary ? generateEmbedding(box.summary, embCfg) : Promise.resolve(null),
      needIndex
        ? generateEmbedding(`${box.title} ${box.entities.join(" ")} ${box.tags.join(" ")}`, embCfg)
        : Promise.resolve(null),
    ]);

    if ((needSummary && !hasEmb(sEmb ?? undefined)) || (needIndex && !hasEmb(iEmb ?? undefined))) {
      return { ok: false, error: "Embedding 接口返回为空，请检查模型配置" };
    }

    const updated: PalaceEventBox = {
      ...box,
      summaryEmbedding: hasEmb(sEmb ?? undefined) ? (sEmb as number[]) : box.summaryEmbedding,
      indexEmbedding: hasEmb(iEmb ?? undefined) ? (iEmb as number[]) : box.indexEmbedding,
    };
    await savePalaceBox(updated);
    return { ok: true, box: updated };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "事件盒补向量失败" };
  }
}

/** 补齐单篇日记缺失的双向量。 */
export async function backfillSinglePalaceDailyEmbedding(
  daily: PalaceDaily,
): Promise<{ ok: boolean; error?: string; daily?: PalaceDaily }> {
  const embCfg = getReadyEmbeddingConfig();
  if (!embCfg) return { ok: false, error: "未配置向量 Embedding 模型" };

  try {
    const idxText = (daily.indexText || "").trim() || daily.content.slice(0, 70);
    const needContent = !hasEmb(daily.contentEmbedding) && daily.content.trim().length > 0;
    const needIndex = !hasEmb(daily.indexEmbedding);

    const [cEmb, iEmb] = await Promise.all([
      needContent ? generateEmbedding(daily.content, embCfg) : Promise.resolve(null),
      needIndex ? generateEmbedding(idxText, embCfg) : Promise.resolve(null),
    ]);

    if ((needContent && !hasEmb(cEmb ?? undefined)) || (needIndex && !hasEmb(iEmb ?? undefined))) {
      return { ok: false, error: "Embedding 接口返回为空，请检查模型配置" };
    }

    const updated: PalaceDaily = {
      ...daily,
      contentEmbedding: hasEmb(cEmb ?? undefined) ? (cEmb as number[]) : daily.contentEmbedding,
      indexEmbedding: hasEmb(iEmb ?? undefined) ? (iEmb as number[]) : daily.indexEmbedding,
    };
    await savePalaceDaily(updated);
    return { ok: true, daily: updated };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "日记补向量失败" };
  }
}

async function backfillSingleCommunityEmbedding(
  comm: PalaceCommunity,
): Promise<{ ok: boolean; error?: string }> {
  const embCfg = getReadyEmbeddingConfig();
  if (!embCfg) return { ok: false, error: "未配置向量 Embedding 模型" };

  try {
    const emb = await generateEmbedding(`${comm.title}：${comm.summary}`, embCfg);
    if (!hasEmb(emb ?? undefined)) {
      return { ok: false, error: "Embedding 接口返回为空，请检查模型配置" };
    }
    await savePalaceCommunities([{ ...comm, embedding: emb as number[] }]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "主题社区补向量失败" };
  }
}

/** 批量补齐角色当前全部缺失向量（支持暂停；连续失败 3 条提前中止并报告原因）。 */
export async function backfillPalaceMissingEmbeddings(
  characterId: string,
  opts?: {
    shouldStop?: () => boolean;
    onProgress?: (p: PalaceEmbeddingBackfillProgress) => void;
  },
): Promise<{
  success: boolean;
  stopped?: boolean;
  error?: string;
  done: number;
  total: number;
  succeeded: number;
  failed: number;
}> {
  if (!getReadyEmbeddingConfig()) {
    return {
      success: false,
      error: "未配置向量 Embedding 模型，请先在设置 → 辅助 API 中配置",
      done: 0,
      total: 0,
      succeeded: 0,
      failed: 0,
    };
  }

  const [nodes, boxes, dailies, communities] = await Promise.all([
    loadPalaceNodes(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceDailies(characterId),
    loadPalaceCommunities(characterId),
  ]);

  const tasks: Array<{ label: string; run: () => Promise<{ ok: boolean; error?: string }> }> = [];

  for (const n of nodes) {
    if (n.content.trim().length > 0 && (!hasEmb(n.contentEmbedding) || !hasEmb(n.indexEmbedding))) {
      tasks.push({ label: `片段 ${n.date}`, run: () => backfillSinglePalaceNodeEmbedding(n) });
    }
  }
  for (const b of boxes) {
    if (b.summary.trim().length > 0 && (!hasEmb(b.summaryEmbedding) || !hasEmb(b.indexEmbedding))) {
      tasks.push({ label: `事件盒「${b.title}」`, run: () => backfillSinglePalaceBoxEmbedding(b) });
    }
  }
  for (const d of dailies) {
    if (d.content.trim().length > 0 && (!hasEmb(d.contentEmbedding) || !hasEmb(d.indexEmbedding))) {
      tasks.push({ label: `日记 ${d.date}`, run: () => backfillSinglePalaceDailyEmbedding(d) });
    }
  }
  for (const c of communities) {
    if (`${c.title}${c.summary}`.trim().length > 0 && !hasEmb(c.embedding)) {
      tasks.push({ label: `主题社区「${c.title}」`, run: () => backfillSingleCommunityEmbedding(c) });
    }
  }

  const total = tasks.length;
  if (total === 0) {
    return { success: true, done: 0, total: 0, succeeded: 0, failed: 0 };
  }

  let done = 0;
  let succeeded = 0;
  let failed = 0;
  let consecutiveFailed = 0;
  let firstError = "";

  for (const task of tasks) {
    if (opts?.shouldStop?.()) {
      return { success: true, stopped: true, done, total, succeeded, failed };
    }
    const res = await task.run();
    done += 1;
    if (res.ok) {
      succeeded += 1;
      consecutiveFailed = 0;
    } else {
      failed += 1;
      consecutiveFailed += 1;
      if (!firstError && res.error) firstError = `${task.label}：${res.error}`;
    }

    opts?.onProgress?.({ done, total, succeeded, failed, currentLabel: task.label });

    if (consecutiveFailed >= 3) {
      return {
        success: false,
        error: `连续 3 条补向量失败，已提前暂停，请检查 Embedding 接口配置（首条错误：${firstError || "未知错误"}）`,
        done,
        total,
        succeeded,
        failed,
      };
    }
  }

  return {
    success: failed === 0,
    ...(firstError ? { error: `部分条目补向量失败（成功 ${succeeded} / 失败 ${failed}，首条错误：${firstError}）` } : {}),
    done,
    total,
    succeeded,
    failed,
  };
}
