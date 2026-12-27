// lib/memory-palace/reflection.ts
// Phase 2 · 关联沉思引擎（Deep Reflection）：
//   1) 思考近期新节点与相似旧节点之间的深层因果 / 隐喻 / 情感 / 冲突连线（双向写入）；
//   2) 将散落的事件盒归类成生活主题社区（PalaceCommunity）。
// 只在后台异步运行或迁移/消化后触发，绝不阻塞聊天回复！

import { simpleLLMCall } from "../api-helpers";
import { cosineSimilarity, generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { acquirePalaceLockToken, loadPalaceConfig, releasePalaceLock } from "./config";
import { buildPalaceCharacterContext, buildPalaceCoreMemoryContext } from "./context-builder";
import {
  loadPalaceBoxes,
  loadPalaceCommunities,
  loadPalaceNodes,
  replacePalaceCommunities,
  savePalaceNodes,
} from "./db";
import { pushPalaceFeedAudit } from "./feed-audit";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import type { PalaceCommunity, PalaceLinkType, PalaceNode } from "./types";
import { clampNum, getUserName, parseJsonSafe } from "./utils";

type ReflectionJson = {
  deepLinks?: Array<{
    sourceId?: string;
    targetId?: string;
    type?: PalaceLinkType;
    strength?: number;
    note?: string;
  }>;
  communities?: Array<{
    title?: string;
    summary?: string;
    boxIds?: string[];
  }>;
};

const VALID_LINK_TYPES = new Set<PalaceLinkType>([
  "causal",
  "entity",
  "emotional",
  "temporal",
  "conflict",
  "metaphor",
]);

export async function runPalaceDeepReflection(
  characterId: string,
  characterName: string,
  opts?: { recentLimit?: number; skipLock?: boolean },
): Promise<{ success: boolean; error?: string; linksAdded: number; communitiesCount: number }> {
  const lockToken = opts?.skipLock ? null : acquirePalaceLockToken(characterId, "digestion");
  if (!opts?.skipLock && !lockToken) {
    return { success: false, error: "已有消化或沉思任务进行中", linksAdded: 0, communitiesCount: 0 };
  }
  try {
  const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
  if (!apiConfig) {
    return { success: false, error: "未配置记忆生成 API", linksAdded: 0, communitiesCount: 0 };
  }

  const [nodes, boxes, existingCommunities, coreMemory] = await Promise.all([
    loadPalaceNodes(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceCommunities(characterId),
    buildPalaceCoreMemoryContext(characterId),
  ]);

  if (nodes.length < 2 && boxes.length < 2) {
    return { success: true, linksAdded: 0, communitiesCount: 0 };
  }

  const recentCount = Math.min(opts?.recentLimit ?? 8, nodes.length);
  const newNodes = nodes.slice(-recentCount);
  const newIds = new Set(newNodes.map((n) => n.id));
  const olderNodes = nodes.filter((n) => !newIds.has(n.id));

  // 为每个新节点找向量最相似的旧节点入池
  const candMap = new Map<string, PalaceNode>();
  for (const nn of newNodes) {
    const qEmb = nn.indexEmbedding ?? nn.contentEmbedding;
    if (!qEmb || olderNodes.length === 0) continue;
    const scored = olderNodes
      .map((on) => {
        const oEmb = on.indexEmbedding ?? on.contentEmbedding;
        const sim = oEmb ? cosineSimilarity(qEmb, oEmb) : 0;
        return { node: on, sim };
      })
      .filter((x) => x.sim >= 0.3)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 4);
    for (const s of scored) candMap.set(s.node.id, s.node);
  }
  // 兜底：若没有向量，取最近的一些旧节点
  if (candMap.size === 0 && olderNodes.length > 0) {
    for (const on of olderNodes.slice(-10)) candMap.set(on.id, on);
  }

  const candidates = [...candMap.values()].slice(0, 16);
  const cfg = loadPalaceConfig();
  const charCtx = buildPalaceCharacterContext(characterId);
  const prompt = renderPalacePrompt(
    cfg.prompts.reflection || DEFAULT_PALACE_PROMPTS.reflection,
    characterName,
    getUserName(characterId),
    {
      persona: charCtx.persona,
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      newNodes: newNodes
        .map((n) => `- (id: ${n.id}) [${n.date}] ${n.content.slice(0, 180)}`)
        .join("\n"),
      candidates:
        candidates.length > 0
          ? candidates.map((n) => `- (id: ${n.id}) [${n.date}] ${n.content.slice(0, 150)}`).join("\n")
          : "（暂无历史候选节点）",
      existingCommunities:
        existingCommunities.length > 0
          ? existingCommunities
              .map((c) => `- 【${c.title}】${c.summary.slice(0, 80)}（boxIds: ${c.boxIds.join(", ")}）`)
              .join("\n")
          : "（暂无现有生活主题社区）",
      boxesList:
        boxes.length > 0
          ? boxes
              .slice(0, 80)
              .map((b) => `- (id: ${b.id}) 【${b.title}】(${b.status}) ${b.summary.slice(0, 60)}`)
              .join("\n")
          : "（暂无事件盒）",
    },
  );

  const res = await simpleLLMCall(
    apiConfig,
    [{ role: "user", content: prompt }],
    { temperature: 0.25, label: "记忆宫殿·关联沉思" },
  );

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: "reflection",
    sourceLabel: "关联沉思",
    prompt,
    response: res.content || res.error || "",
    model: apiConfig.defaultModel,
    usage: res.usage,
    ok: Boolean(res.content) && !res.wasTruncated,
    error: res.error,
  });

  if (!res.content || res.wasTruncated) {
    return { success: false, error: res.error || "沉思输出异常", linksAdded: 0, communitiesCount: 0 };
  }

  const parsed = parseJsonSafe<ReflectionJson>(res.content);
  if (!parsed) {
    return { success: false, error: "沉思结果非合法 JSON", linksAdded: 0, communitiesCount: 0 };
  }

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const modifiedNodes = new Map<string, PalaceNode>();
  let linksAdded = 0;

  for (const dl of parsed.deepLinks ?? []) {
    if (!dl.sourceId || !dl.targetId || dl.sourceId === dl.targetId) continue;
    const src = modifiedNodes.get(dl.sourceId) ?? nodeMap.get(dl.sourceId);
    const dst = modifiedNodes.get(dl.targetId) ?? nodeMap.get(dl.targetId);
    if (!src || !dst) continue;
    const type: PalaceLinkType = dl.type && VALID_LINK_TYPES.has(dl.type) ? dl.type : "causal";
    const strength = clampNum(dl.strength, 0.3, 1, 0.75);
    const note = dl.note?.trim();

    if (!src.links.some((l) => l.targetId === dst.id && l.type === type)) {
      modifiedNodes.set(src.id, {
        ...src,
        links: [...src.links, { targetId: dst.id, type, strength, note }].slice(-20),
      });
      linksAdded += 1;
    }
    if (!dst.links.some((l) => l.targetId === src.id && l.type === type)) {
      modifiedNodes.set(dst.id, {
        ...dst,
        links: [...dst.links, { targetId: src.id, type, strength, note }].slice(-20),
      });
    }
  }

  if (modifiedNodes.size > 0) {
    await savePalaceNodes([...modifiedNodes.values()]);
  }

  let communitiesCount = 0;
  if (Array.isArray(parsed.communities) && parsed.communities.length > 0) {
    const validBoxMap = new Map(boxes.map((b) => [b.id, b]));
    const nowIso = new Date().toISOString();
    const embConfig = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    const canEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));
    const communities: PalaceCommunity[] = [];
    for (const c of parsed.communities) {
      const title = c.title?.trim();
      const summary = c.summary?.trim();
      if (!title || !summary) continue;
      const boxIds = (c.boxIds ?? []).filter((id) => validBoxMap.has(id));
      if (boxIds.length === 0) continue;
      const ents = Array.from(
        new Set(boxIds.flatMap((id) => validBoxMap.get(id)?.entities ?? [])),
      ).slice(0, 15);
      const embedding =
        canEmb && embConfig
          ? (await generateEmbedding(`${title}：${summary}`, embConfig).catch(() => undefined)) ?? undefined
          : undefined;
      communities.push({
        id: `pcomm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        characterId,
        title,
        summary,
        boxIds,
        entities: ents,
        embedding,
        updatedAt: nowIso,
      });
    }
    if (communities.length > 0) {
      // 增量保留未被本次输出覆盖到的旧盒主题归属，防止超过 80 个盒后丢失旧主题
      const coveredBoxIds = new Set(communities.flatMap((c) => c.boxIds));
      for (const oldComm of existingCommunities) {
        const remainingBoxIds = oldComm.boxIds.filter(
          (id) => validBoxMap.has(id) && !coveredBoxIds.has(id),
        );
        if (remainingBoxIds.length === 0) continue;
        communities.push({
          ...oldComm,
          boxIds: remainingBoxIds,
          entities: Array.from(
            new Set(remainingBoxIds.flatMap((id) => validBoxMap.get(id)?.entities ?? [])),
          ).slice(0, 15),
        });
        for (const id of remainingBoxIds) coveredBoxIds.add(id);
      }
      await replacePalaceCommunities(characterId, communities);
      communitiesCount = communities.length;
    }
  }

  return { success: true, linksAdded, communitiesCount };
  } finally {
    if (lockToken) releasePalaceLock(characterId, lockToken);
  }
}
