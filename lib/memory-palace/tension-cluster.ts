// lib/memory-palace/tension-cluster.ts
// 记忆宫殿 · 阁楼牵挂与窗台期盼的相似归拢聚类与后续上下文检索。
// 核心目标：
//   1) 先按同 kind（阁楼/窗台）做向量 + 实体/关键词相似度聚类，把跨月重复项提前聚到同一批；
//   2) 为每批条目检索它们记下时间（createdAt）之后的相关事件盒与记忆片段作为判断依据；
//   3) 零硬编码例子、零天数硬过期，只为大模型提供准确的归拢组号与后续事实线索。

import { cosineSimilarity, generateEmbedding, keywordOverlapRatio, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadPalaceConfig } from "./config";
import { savePalaceTensions } from "./db";
import type { PalaceDaily, PalaceEventBox, PalaceNode, PalaceTensionItem } from "./types";
import { dateFromTimestamp, normalizeEntityKey } from "./utils";

export type PalaceTensionCluster = {
  clusterKey: string;
  clusterLabel?: string; // 仅 >=2 条的相似组带标签（如 "组1"）
  kind: PalaceTensionItem["kind"];
  items: PalaceTensionItem[];
};

export type PalaceTensionBatchItem = {
  item: PalaceTensionItem;
  clusterLabel?: string;
};

const VEC_CLUSTER_THRESHOLD = 0.72;
const KW_CLUSTER_THRESHOLD = 0.58;
const ENTITY_KW_THRESHOLD = 0.35;

/** 为缺少向量的牵挂/期盼补齐 Embedding 并回写 DB（仅调用向量模型，0 LLM 消耗）。 */
export async function ensureTensionEmbeddings(
  items: PalaceTensionItem[],
): Promise<{ items: PalaceTensionItem[]; generated: number }> {
  const cfg = loadPalaceConfig();
  if (!cfg.vectorRecallEnabled) return { items, generated: 0 };
  const embCfg = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  if (!embCfg || !resolveEmbeddingModel(embCfg)) return { items, generated: 0 };

  const missing = items.filter((t) => (!t.embedding || t.embedding.length === 0) && t.content.trim().length > 0);
  if (missing.length === 0) return { items, generated: 0 };

  const updatedMap = new Map<string, PalaceTensionItem>();
  let generated = 0;

  // 小并发 4 批补齐，避免打爆接口
  for (let i = 0; i < missing.length; i += 4) {
    const chunk = missing.slice(i, i + 4);
    const results = await Promise.all(
      chunk.map(async (item) => {
        try {
          const text = [item.content, ...item.relatedEntities].filter(Boolean).join(" ");
          const emb = await generateEmbedding(text, embCfg);
          return { item, emb };
        } catch {
          return { item, emb: null };
        }
      }),
    );
    for (const { item, emb } of results) {
      if (emb && emb.length > 0) {
        updatedMap.set(item.id, { ...item, embedding: emb });
        generated += 1;
      }
    }
  }

  if (updatedMap.size > 0) {
    await savePalaceTensions([...updatedMap.values()]);
  }
  return {
    items: items.map((it) => updatedMap.get(it.id) ?? it),
    generated,
  };
}

function areTensionsSimilar(a: PalaceTensionItem, b: PalaceTensionItem): boolean {
  if (a.kind !== b.kind) return false;

  const normA = normalizeEntityKey(a.content);
  const normB = normalizeEntityKey(b.content);
  if (normA.length >= 4 && normB.length >= 4 && (normA.includes(normB) || normB.includes(normA))) {
    return true;
  }

  if (a.embedding?.length && b.embedding?.length && a.embedding.length === b.embedding.length) {
    if (cosineSimilarity(a.embedding, b.embedding) >= VEC_CLUSTER_THRESHOLD) {
      return true;
    }
  }

  const kw = keywordOverlapRatio(a.content, b.content);
  if (kw >= KW_CLUSTER_THRESHOLD) return true;

  if (a.relatedEntities.length > 0 && b.relatedEntities.length > 0) {
    const setA = new Set(a.relatedEntities.map(normalizeEntityKey).filter((k) => k.length >= 2));
    const sharedEntity = b.relatedEntities.some((e) => setA.has(normalizeEntityKey(e)));
    if (sharedEntity && kw >= ENTITY_KW_THRESHOLD) return true;
  }

  return false;
}

/**
 * 将同 kind 的牵挂/期盼做连通分量聚簇：
 * - 多条相似组（size >= 2）排在前面（按条数降序），并分配「组1 / 组2 / ...」标签；
 * - 孤立单条排在后面（按创建时间正序）。
 */
export function clusterPalaceTensions(items: PalaceTensionItem[]): PalaceTensionCluster[] {
  const byKind: Record<PalaceTensionItem["kind"], PalaceTensionItem[]> = {
    attic: [],
    windowsill: [],
  };
  for (const item of items) {
    byKind[item.kind].push(item);
  }

  const multiClusters: PalaceTensionCluster[] = [];
  const singleClusters: PalaceTensionCluster[] = [];

  for (const kind of ["attic", "windowsill"] as const) {
    const list = byKind[kind].slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const n = list.length;
    if (n === 0) continue;

    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (x: number, y: number) => {
      const rx = find(x);
      const ry = find(y);
      if (rx !== ry) parent[ry] = rx;
    };

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (areTensionsSimilar(list[i], list[j])) {
          union(i, j);
        }
      }
    }

    const groups = new Map<number, PalaceTensionItem[]>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      const arr = groups.get(r) ?? [];
      arr.push(list[i]);
      groups.set(r, arr);
    }

    for (const groupItems of groups.values()) {
      const cluster: PalaceTensionCluster = {
        clusterKey: `${kind}:${groupItems[0].id}`,
        kind,
        items: groupItems,
      };
      if (groupItems.length >= 2) {
        multiClusters.push(cluster);
      } else {
        singleClusters.push(cluster);
      }
    }
  }

  multiClusters.sort(
    (a, b) =>
      b.items.length - a.items.length
      || a.items[0].createdAt.localeCompare(b.items[0].createdAt),
  );
  singleClusters.sort((a, b) => a.items[0].createdAt.localeCompare(b.items[0].createdAt));

  multiClusters.forEach((c, idx) => {
    c.clusterLabel = `组${idx + 1}`;
  });

  return [...multiClusters, ...singleClusters];
}

/** 按「整簇不拆散」原则把聚簇装进每批 <= batchSize 的批次中。 */
export function packClustersIntoBatches(
  clusters: PalaceTensionCluster[],
  batchSize = 30,
): PalaceTensionBatchItem[][] {
  const safeSize = Math.max(10, Math.min(40, batchSize));
  const batches: PalaceTensionBatchItem[][] = [];
  let current: PalaceTensionBatchItem[] = [];

  for (const cluster of clusters) {
    const wrapped: PalaceTensionBatchItem[] = cluster.items.map((item) => ({
      item,
      clusterLabel: cluster.clusterLabel,
    }));

    if (wrapped.length > safeSize) {
      if (current.length > 0) {
        batches.push(current);
        current = [];
      }
      for (let i = 0; i < wrapped.length; i += safeSize) {
        batches.push(wrapped.slice(i, i + safeSize));
      }
      continue;
    }

    if (current.length > 0 && current.length + wrapped.length > safeSize) {
      batches.push(current);
      current = [];
    }
    current.push(...wrapped);
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * 为当前批次的活跃牵挂/期盼检索记下时间（createdAt）之后的相关后续记忆、事件盒与日记，
 * 并附带最近 7 篇每日日记作为当下生活近况语境（自动排除核心归档节点）。
 */
export function buildRelatedContextForTensionBatch(
  batch: PalaceTensionItem[],
  nodes: PalaceNode[],
  boxes: PalaceEventBox[],
  dailies: PalaceDaily[] = [],
): string {
  if (batch.length === 0) return "";
  const realNodes = nodes.filter((n) => !n.tags.includes("核心归档"));
  if (realNodes.length === 0 && boxes.length === 0 && dailies.length === 0) {
    return "（暂无相关记忆片段、事件盒与日记）";
  }

  const scoredNodes = new Map<string, { node: PalaceNode; score: number }>();
  const scoredBoxes = new Map<string, { box: PalaceEventBox; score: number }>();
  const scoredDailies = new Map<string, { daily: PalaceDaily; score: number }>();

  for (const t of batch) {
    const tCreatedMs = Date.parse(t.createdAt) || 0;
    const tDate = dateFromTimestamp(t.createdAt);
    const tEntityKeys = new Set(t.relatedEntities.map(normalizeEntityKey).filter((k) => k.length >= 2));

    for (const node of realNodes) {
      const nodeMs = Date.parse(node.timestamp) || 0;
      if (nodeMs > 0 && tCreatedMs > 0 && nodeMs < tCreatedMs && node.date < tDate) continue;

      let entHit = 0;
      for (const e of node.entities) {
        if (tEntityKeys.has(normalizeEntityKey(e))) entHit += 1;
      }
      const kw = keywordOverlapRatio(t.content, `${node.indexText} ${node.content}`);
      const score = entHit * 0.4 + kw;
      if (score >= 0.25) {
        const prev = scoredNodes.get(node.id);
        if (!prev || score > prev.score) {
          scoredNodes.set(node.id, { node, score });
        }
      }
    }

    for (const box of boxes) {
      const boxMs = Date.parse(box.lastActiveAt) || 0;
      if (boxMs > 0 && tCreatedMs > 0 && boxMs < tCreatedMs) continue;

      let entHit = 0;
      for (const e of box.entities) {
        if (tEntityKeys.has(normalizeEntityKey(e))) entHit += 1;
      }
      const kw = keywordOverlapRatio(t.content, `${box.title} ${box.summary}`);
      const score = entHit * 0.4 + kw;
      if (score >= 0.25) {
        const prev = scoredBoxes.get(box.id);
        if (!prev || score > prev.score) {
          scoredBoxes.set(box.id, { box, score });
        }
      }
    }

    for (const daily of dailies) {
      if (daily.date < tDate) continue;
      const dailyNorm = normalizeEntityKey(`${daily.indexText} ${daily.content.slice(0, 320)}`);
      let entHit = 0;
      for (const k of tEntityKeys) {
        if (dailyNorm.includes(k)) entHit += 1;
      }
      const kw = keywordOverlapRatio(t.content, `${daily.indexText} ${daily.content.slice(0, 260)}`);
      const score = entHit * 0.35 + kw;
      if (score >= 0.32) {
        const prev = scoredDailies.get(daily.id);
        if (!prev || score > prev.score) {
          scoredDailies.set(daily.id, { daily, score });
        }
      }
    }
  }

  const lines: string[] = [];

  const recentDailies = dailies.slice(-7);
  if (recentDailies.length > 0) {
    lines.push("【我们最近的生活近况（近期日记）】");
    for (const d of recentDailies) {
      lines.push(`- [日记 ${d.date}] ${d.content.slice(0, 360)}`);
    }
  }

  const topBoxes = [...scoredBoxes.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  if (topBoxes.length > 0) {
    lines.push("【相关事件盒】");
    for (const { box } of topBoxes) {
      lines.push(
        `- [事件盒·${box.title} | 最近活跃 ${dateFromTimestamp(box.lastActiveAt)} | ${box.status === "active" ? "活跃" : "休眠"}] ${box.summary.slice(0, 160)}`,
      );
    }
  }

  const topNodes = [...scoredNodes.values()]
    .sort((a, b) => b.score - a.score || b.node.date.localeCompare(a.node.date))
    .slice(0, 16)
    .sort((a, b) => a.node.date.localeCompare(b.node.date));

  const recentDailyIds = new Set(recentDailies.map((d) => d.id));
  const topDailies = [...scoredDailies.values()]
    .filter((x) => !recentDailyIds.has(x.daily.id))
    .sort((a, b) => b.score - a.score || b.daily.date.localeCompare(a.daily.date))
    .slice(0, 6)
    .sort((a, b) => a.daily.date.localeCompare(b.daily.date));

  if (topNodes.length > 0) {
    lines.push("【记下之后的关联片段】");
    for (const { node } of topNodes) {
      lines.push(`- [${node.date}] ${node.content.slice(0, 160)}`);
    }
  }

  if (topDailies.length > 0) {
    lines.push("【记下之后的关联日记】");
    for (const { daily } of topDailies) {
      lines.push(`- [日记 ${daily.date}] ${daily.content.slice(0, 220)}`);
    }
  }

  const pickedNodeIds = new Set(topNodes.map((x) => x.node.id));
  const recentTail = realNodes
    .slice(-6)
    .filter((n) => !pickedNodeIds.has(n.id));
  if (recentTail.length > 0) {
    lines.push("【近期片段参考】");
    for (const node of recentTail) {
      lines.push(`- [${node.date}] ${node.content.slice(0, 140)}`);
    }
  }

  return lines.length > 0 ? lines.join("\n") : "（未检索到明显后续关联，以下仅供参考）";
}
