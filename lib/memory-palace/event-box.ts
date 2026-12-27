// lib/memory-palace/event-box.ts
// 记忆宫殿 · 自适应事件盒网（EventBox Mesh）。
// 替代难以闭合的旧周期：
//   1) 同主题自然聚盒，活节点攒够 4 条自动滚雪球更新盒摘要；
//   2) 超过 N 天无新活动自动转休眠（dormant），再聊起自动唤醒；
//   3) 写入时建立跨记忆关联边（entity / causal / emotional / temporal）。

import { simpleLLMCall } from "../api-helpers";
import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadPalaceConfig } from "./config";
import { buildPalaceCharacterContext, buildPalaceCoreMemoryContext } from "./context-builder";
import { loadPalaceBoxes, savePalaceBox, savePalaceBoxes, savePalaceNodes } from "./db";
import { pushPalaceFeedAudit } from "./feed-audit";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import type { PalaceEventBox, PalaceLink, PalaceNode } from "./types";
import { getUserName, normalizeEntityKey, parseJsonSafe } from "./utils";

const BOX_COMPRESS_THRESHOLD = 4;

export type BoxActionInput = {
  mode?: "join" | "new";
  boxId?: string;
  boxTitle?: string;
};

function findMatchingBox(
  boxes: PalaceEventBox[],
  action: BoxActionInput | undefined,
  nodeEntities: string[],
): PalaceEventBox | null {
  if (action?.boxId) {
    const byId = boxes.find((b) => b.id === action.boxId);
    if (byId) return byId;
  }
  const titleKey = normalizeEntityKey(action?.boxTitle || "");
  if (titleKey.length >= 2) {
    const byTitle = boxes.find((b) => {
      const bk = normalizeEntityKey(b.title);
      return bk === titleKey || (bk.length >= 3 && (bk.includes(titleKey) || titleKey.includes(bk)));
    });
    if (byTitle) return byTitle;
  }
  // 标题未命中且未显式强制 new 时，用强实体重叠匹配最近活跃盒
  if (action?.mode !== "new" && nodeEntities.length >= 2) {
    const nodeEntityKeys = new Set(nodeEntities.map(normalizeEntityKey).filter((k) => k.length >= 2));
    let best: PalaceEventBox | null = null;
    let bestOverlap = 0;
    for (const b of boxes) {
      if (b.status !== "active") continue;
      let overlap = 0;
      for (const e of b.entities) {
        if (nodeEntityKeys.has(normalizeEntityKey(e))) overlap += 1;
      }
      if (overlap >= 2 && overlap > bestOverlap) {
        best = b;
        bestOverlap = overlap;
      }
    }
    if (best) return best;
  }
  return null;
}

export async function assignNodeToBoxAndMaybeCompress(
  characterId: string,
  characterName: string,
  node: PalaceNode,
  boxAction: BoxActionInput | undefined,
  allNodesInChar: PalaceNode[],
): Promise<{ box: PalaceEventBox; compressError?: string }> {
  const boxes = await loadPalaceBoxes(characterId);
  let target = findMatchingBox(boxes, boxAction, node.entities);
  const nowIso = node.timestamp || new Date().toISOString();

  if (!target) {
    target = {
      id: `pbox_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      characterId,
      title: (boxAction?.boxTitle || node.entities[0] || node.tags[0] || "日常片段").slice(0, 40),
      summary: node.content,
      tags: [...node.tags].slice(0, 12),
      entities: [...node.entities].slice(0, 15),
      status: "active",
      nodeIds: [node.id],
      compressedNodeCount: 1,
      summaryEmbedding: node.contentEmbedding,
      indexEmbedding: node.indexEmbedding,
      lastActiveAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    node.boxId = target.id;
    await savePalaceBox(target);
    return { box: target };
  }

  // 并入已有盒（若是休眠盒则自动唤醒！）
  node.boxId = target.id;
  if (!target.nodeIds.includes(node.id)) {
    target.nodeIds.push(node.id);
  }
  target.status = "active";
  target.lastActiveAt = nowIso;
  target.updatedAt = nowIso;
  target.tags = Array.from(new Set([...target.tags, ...node.tags])).slice(0, 20);
  target.entities = Array.from(new Set([...target.entities, ...node.entities])).slice(0, 25);

  const pendingInBox = target.nodeIds.length - target.compressedNodeCount;
  if (pendingInBox >= BOX_COMPRESS_THRESHOLD) {
    const comp = await compressEventBox(characterId, characterName, target, [...allNodesInChar, node]);
    if (comp.box) return { box: comp.box };
    // 保存最新 nodeIds，但把整合失败原样上报给调用方，绝不静默跳过
    await savePalaceBox(target);
    return { box: target, compressError: comp.error };
  }

  await savePalaceBox(target);
  return { box: target };
}

async function compressEventBox(
  characterId: string,
  characterName: string,
  box: PalaceEventBox,
  allNodes: PalaceNode[],
): Promise<{ box: PalaceEventBox | null; error?: string }> {
  const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
  if (!apiConfig) return { box: null, error: "未配置记忆生成 API" };

  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
  const tailIds = box.nodeIds.slice(Math.max(0, box.compressedNodeCount));
  const newNodesText = tailIds
    .map((id) => nodeMap.get(id))
    .filter((n): n is PalaceNode => Boolean(n))
    .map((n) => `[${n.date}] ${n.content}`)
    .join("\n");
  if (!newNodesText) return { box: null };

  const cfg = loadPalaceConfig();
  const charCtx = buildPalaceCharacterContext(characterId);
  const coreMemory = await buildPalaceCoreMemoryContext(characterId);
  const prompt = renderPalacePrompt(
    cfg.prompts.boxCompress || DEFAULT_PALACE_PROMPTS.boxCompress,
    characterName,
    getUserName(characterId),
    {
      persona: charCtx.persona,
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      boxTitle: box.title,
      oldSummary: box.summary || "（暂无旧摘要）",
      newNodes: newNodesText,
    },
  );

  const res = await simpleLLMCall(
    apiConfig,
    [{ role: "user", content: prompt }],
    { temperature: 0.3, label: "记忆宫殿·事件盒整合" },
  );

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: "box",
    sourceLabel: "事件盒整合",
    prompt,
    response: res.content || res.error || "",
    model: apiConfig.defaultModel,
    usage: res.usage,
    ok: Boolean(res.content) && !res.wasTruncated,
    error: res.error,
  });

  if (!res.content) return { box: null, error: res.error || "事件盒整合 API 调用失败" };
  if (res.wasTruncated) return { box: null, error: "事件盒整合输出疑似截断" };
  const parsed = parseJsonSafe<{ title?: string; summary?: string; tags?: string[]; entities?: string[] }>(res.content);
  const summary = parsed?.summary?.trim();
  if (!summary) return { box: null, error: "事件盒整合输出非合法 JSON 或摘要为空" };

  if (parsed?.title?.trim()) {
    box.title = parsed.title.trim().slice(0, 40);
  }
  box.summary = summary;
  box.compressedNodeCount = box.nodeIds.length;
  if (Array.isArray(parsed?.tags)) {
    box.tags = Array.from(new Set([...box.tags, ...parsed.tags])).slice(0, 20);
  }
  if (Array.isArray(parsed?.entities)) {
    box.entities = Array.from(new Set([...box.entities, ...parsed.entities])).slice(0, 25);
  }

  const embConfig = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
  if (embConfig && resolveEmbeddingModel(embConfig)) {
    const [sEmb, iEmb] = await Promise.all([
      generateEmbedding(summary, embConfig),
      generateEmbedding(`${box.title} ${box.entities.join(" ")} ${box.tags.join(" ")}`, embConfig),
    ]);
    if (sEmb) box.summaryEmbedding = sEmb;
    if (iEmb) box.indexEmbedding = iEmb;
  }

  box.updatedAt = new Date().toISOString();
  await savePalaceBox(box);
  return { box };
}

/** 写入时快速建立双向关联边（同实体 / 因果近邻 / 同情绪 / 同日时间链）。 */
export async function buildNodeLinks(
  newNode: PalaceNode,
  existingNodes: PalaceNode[],
): Promise<void> {
  if (existingNodes.length === 0) return;

  const newEntities = new Set(newNode.entities.map(normalizeEntityKey).filter((k) => k.length >= 2));
  const newTime = new Date(newNode.timestamp).getTime();
  const scoredNeighbors: Array<{ node: PalaceNode; type: PalaceLink["type"]; strength: number }> = [];

  for (const old of existingNodes) {
    if (old.id === newNode.id) continue;
    let entityOverlap = 0;
    for (const e of old.entities) {
      if (newEntities.has(normalizeEntityKey(e))) entityOverlap += 1;
    }

    const oldTime = new Date(old.timestamp).getTime();
    const hoursDiff = Math.abs(newTime - oldTime) / 3_600_000;
    const sameBox = Boolean(newNode.boxId && old.boxId && newNode.boxId === old.boxId);

    if (entityOverlap > 0) {
      scoredNeighbors.push({
        node: old,
        type: sameBox ? "causal" : "entity",
        strength: Math.min(0.95, 0.45 + entityOverlap * 0.2 + (sameBox ? 0.15 : 0)),
      });
    } else if (hoursDiff <= 24) {
      scoredNeighbors.push({
        node: old,
        type: "temporal",
        strength: 0.4,
      });
    }
  }

  scoredNeighbors.sort((a, b) => b.strength - a.strength);
  const top = scoredNeighbors.slice(0, 4);
  if (top.length === 0) return;

  const modifiedOld: PalaceNode[] = [];
  for (const item of top) {
    if (!newNode.links.some((l) => l.targetId === item.node.id)) {
      newNode.links.push({ targetId: item.node.id, type: item.type, strength: item.strength });
    }
    if (!item.node.links.some((l) => l.targetId === newNode.id)) {
      const updatedOld: PalaceNode = {
        ...item.node,
        links: [...item.node.links, { targetId: newNode.id, type: item.type, strength: item.strength }].slice(-16),
      };
      modifiedOld.push(updatedOld);
      // 同步回填内存数组，避免同窗后续节点再次链接该旧节点时覆盖前一条反向边
      const idx = existingNodes.findIndex((n) => n.id === updatedOld.id);
      if (idx >= 0) existingNodes[idx] = updatedOld;
    }
  }
  if (modifiedOld.length > 0) {
    await savePalaceNodes(modifiedOld);
  }
}

/** 超过 dormantDays 天无新活动的事件盒自动转为休眠档案（仍可被搜醒）。 */
export async function markDormantBoxes(
  characterId: string,
  dormantDays: number,
  referenceIso: string = new Date().toISOString(),
): Promise<number> {
  const boxes = await loadPalaceBoxes(characterId);
  const refMs = new Date(referenceIso).getTime();
  const thresholdMs = dormantDays * 86_400_000;
  const changed: PalaceEventBox[] = [];

  for (const box of boxes) {
    if (box.status !== "active") continue;
    const lastMs = new Date(box.lastActiveAt).getTime();
    if (Number.isFinite(lastMs) && refMs - lastMs >= thresholdMs) {
      changed.push({ ...box, status: "dormant", updatedAt: referenceIso });
    }
  }
  if (changed.length > 0) await savePalaceBoxes(changed);
  return changed.length;
}
