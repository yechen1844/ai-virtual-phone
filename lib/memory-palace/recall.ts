// lib/memory-palace/recall.ts
// 记忆宫殿 · 零阻塞检索管线（<10ms 本地 + 单批 Sub-Spike 向量检索，回复前不调大模型）。
// 流程：
//   1. 常驻直注（免搜）：4 块门牌 + 极简日历索引 + 岁月印象（当年最小覆盖 + 年度印象豁免预算）
//      + 有效时效状态板 + 连续心境余温/阁楼/窗台 + 最近 N 条节点 + 触发中的纪念日详情
//   2. 4因子混合打分（相关性 × 重要度 × 时间新鲜度 × 熟悉度）+ 社区话题兜底 + Sub-Spike + 专名硬命中
//   3. 整盒展开 + 1 跳关联扩散
//   4. 冲突状态压制标注（把“现状变更”直接挂到对应旧回忆上）

import { cosineSimilarity, generateEmbedding, keywordOverlapRatio, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { estimateTokens } from "../token-counter";
import { loadPalaceConfig } from "./config";
import {
  ALL_PLATE_ROOMS,
  PLATE_CODE_PREFIX,
  resolveTriggeredCalendarAnchors,
} from "./core-evolution";
import {
  loadPalaceBoxes,
  loadPalaceCommunities,
  loadPalaceDailies,
  loadPalaceEmotion,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceStates,
  loadPalaceTensions,
  savePalaceNodes,
} from "./db";
import { selectActiveImpressionsForCore } from "./impressions";
import { mirrorPalaceCoreToFloat } from "./mirror";
import { pushPalaceRecallReceipt } from "./receipts";
import {
  expireOutdatedStates,
  findAffectingActiveStates,
  formatActiveStatesText,
  selectActiveStatesForContext,
} from "./state-ledger";
import type {
  PalaceCommunity,
  PalaceContextBundle,
  PalaceEmotionState,
  PalaceEventBox,
  PalaceNode,
  PalacePlate,
  PalacePlateRoom,
  PalaceRecallItem,
  PalaceRecallSectionStat,
  PalaceTensionItem,
} from "./types";
import { clampNum, dateString, formatLocalDateTime, normalizeEntityKey } from "./utils";

const PLATE_TITLES: Record<PalacePlateRoom, string> = {
  self_notes: "我亲手记下的事",
  user: "关于 TA 的稳定认知",
  self: "关于我自己的认知",
  bond: "我们之间的相处与默契",
  shared_jokes: "共同梗与小约定",
};

const SPLIT_RE = /[\n\r，。！？、；;!?…]+/u;
const URL_RE = /https?:\/\/\S+|data:[^\s]+/gi;

// 短句查询 Embedding 轻量内存 LRU 缓存（避免同轮多模板/预览/追问重复请求 Embedding）
const MAX_EMB_CACHE = 64;
const queryEmbCache = new Map<string, number[]>();

async function getCachedQueryEmbedding(
  text: string,
  embConfig: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>>,
): Promise<number[] | null> {
  const model = resolveEmbeddingModel(embConfig) || "default";
  const key = `${model}\u0000${text}`;
  const hit = queryEmbCache.get(key);
  if (hit) {
    // 刷新 LRU 顺序
    queryEmbCache.delete(key);
    queryEmbCache.set(key, hit);
    return hit;
  }
  const emb = await generateEmbedding(text, embConfig);
  if (emb && emb.length > 0) {
    queryEmbCache.set(key, emb);
    if (queryEmbCache.size > MAX_EMB_CACHE) {
      const oldest = queryEmbCache.keys().next().value;
      if (oldest !== undefined) queryEmbCache.delete(oldest);
    }
  }
  return emb;
}

// 到期状态自动同步原生镜像节流锁（防止并发重复触发）
const expiringStatesInFlight = new Set<string>();

/** 把当前对话拆成专注的 Sub-Spike 子弹，避免长句互相稀释。 */
function buildSubSpikes(
  userQuery: string,
  currentContext: string,
): { spikes: string[]; contextFallback: string } {
  const raw = (userQuery || currentContext || "").replace(URL_RE, " ").trim();
  if (!raw) return { spikes: [], contextFallback: "" };

  const lines = raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  // 取最后 4 行里最聚焦的句子拆成子句
  const recentLines = lines.slice(-4);
  const seen = new Set<string>();
  const spikes: string[] = [];

  for (const line of recentLines) {
    // 去掉说话人前缀再拆
    const cleanLine = line.replace(/^[^:：\n]{1,16}[:：]\s*/, "").trim();
    if (cleanLine.length >= 2 && !seen.has(cleanLine)) {
      seen.add(cleanLine);
      spikes.push(cleanLine.slice(0, 300));
    }
    const parts = cleanLine.split(SPLIT_RE).map((p) => p.trim()).filter((p) => p.length >= 2);
    for (const part of parts) {
      if (!seen.has(part) && spikes.length < 8) {
        seen.add(part);
        spikes.push(part.slice(0, 180));
      }
    }
    if (spikes.length >= 8) break;
  }

  const contextFallback = lines.slice(-6, -1).join(" ").slice(0, 400);
  return { spikes, contextFallback };
}

function formatPlatesText(plates: PalacePlate[]): string {
  const sections: string[] = [];
  for (const room of ALL_PLATE_ROOMS) {
    const p = plates.find((x) => x.room === room);
    if (!p || p.entries.length === 0) continue;
    const prefix = PLATE_CODE_PREFIX[room];
    sections.push(
      `【${PLATE_TITLES[room]}】\n${p.entries.map((e, i) => `- [${prefix}${i + 1}] ${e.text}`).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

function selectInjectedTensions(
  list: PalaceTensionItem[],
  spikes: string[],
): PalaceTensionItem[] {
  if (list.length <= 5 || spikes.length === 0) {
    return list.slice(0, 5);
  }

  const pickedIds = new Set<string>();
  const result: PalaceTensionItem[] = [];

  // 1) 常驻保留槽：最新 2 条 + 强度最高的 1 条（保证近期与最深挂念始终在场）
  for (const item of list.slice(0, 2)) {
    pickedIds.add(item.id);
    result.push(item);
  }
  const restByIntensity = list
    .filter((t) => !pickedIds.has(t.id))
    .sort((a, b) => b.intensity - a.intensity || b.updatedAt.localeCompare(a.updatedAt));
  if (restByIntensity.length > 0) {
    pickedIds.add(restByIntensity[0].id);
    result.push(restByIntensity[0]);
  }

  // 2) 本轮话题动态唤醒：扫描其余全部活跃条目，命中实体或关键词的旧牵挂/期盼一并带入
  const compactQuery = normalizeEntityKey(spikes.join(" "));
  const topicScored: Array<{ item: PalaceTensionItem; score: number }> = [];
  for (const item of list) {
    if (pickedIds.has(item.id)) continue;
    let entBonus = 0;
    for (const ent of item.relatedEntities) {
      const ek = normalizeEntityKey(ent);
      if (ek.length >= 2 && compactQuery.includes(ek)) {
        entBonus += 0.35;
      }
    }
    const kw = Math.max(...spikes.map((s) => keywordOverlapRatio(s, item.content)), 0);
    const score = entBonus + kw;
    if (score >= 0.22) {
      topicScored.push({ item, score });
    }
  }
  topicScored.sort((a, b) => b.score - a.score || b.item.intensity - a.item.intensity);
  for (const hit of topicScored.slice(0, 3)) {
    pickedIds.add(hit.item.id);
    result.push(hit.item);
  }

  // 3) 若无话题命中或总槽位未满 5 条，用最新活跃条目补足至 5 条（有话题命中时最多 6 条）
  for (const item of list) {
    if (result.length >= 5) break;
    if (pickedIds.has(item.id)) continue;
    pickedIds.add(item.id);
    result.push(item);
  }

  return result;
}

function formatEmotionAndTensions(
  emotion: PalaceEmotionState | null,
  tensions: PalaceTensionItem[],
  nowMs: number,
  spikes: string[],
): { text: string; injectedTensionIds: string[] } {
  const parts: string[] = [];
  const injectedTensionIds: string[] = [];
  if (emotion) {
    // 心境惯性随时间（半衰期 36h）缓慢回到平稳基线，不突然归零
    const hours = Math.max(0, (nowMs - new Date(emotion.updatedAt).getTime()) / 3_600_000);
    const decay = Math.pow(0.5, hours / 36);
    const v = emotion.valence * decay;
    const a = emotion.arousal * decay;
    if (emotion.moodNote || Math.abs(v) > 0.08) {
      parts.push(
        `【延续至今的心境余温】${emotion.moodNote || "平稳温和"}（情绪余温效价 ${v >= 0 ? "+" : ""}${v.toFixed(2)}，唤醒 ${a.toFixed(2)}，留存 ${Math.round(decay * 100)}%）`,
      );
    }
  }
  const activeAttic = selectInjectedTensions(
    tensions.filter((t) => t.kind === "attic" && t.status === "active"),
    spikes,
  );
  if (activeAttic.length > 0) {
    injectedTensionIds.push(...activeAttic.map((t) => t.id));
    parts.push(`【阁楼 · 心里还在牵挂的事】\n${activeAttic.map((t) => `- ${t.content}`).join("\n")}`);
  }
  const activeWin = selectInjectedTensions(
    tensions.filter((t) => t.kind === "windowsill" && t.status === "active"),
    spikes,
  );
  if (activeWin.length > 0) {
    injectedTensionIds.push(...activeWin.map((t) => t.id));
    parts.push(`【窗台 · 小约定与期盼】\n${activeWin.map((t) => `- ${t.content}`).join("\n")}`);
  }
  return { text: parts.join("\n\n"), injectedTensionIds };
}

/** 计算一条候选记忆在所有 Sub-Spike 里的最高语义分 + 实体硬匹配加分。 */
function scoreTextAgainstSpikes(
  spikes: string[],
  compactQuery: string,
  spikeEmbeddings: Array<number[] | null>,
  contextEmbedding: number[] | null,
  itemText: string,
  itemEntities: string[],
  embA?: number[],
  embB?: number[],
): { score: number; matchedBy: string } {
  let maxVec = 0;
  let matchedBy = "关键词";

  for (let i = 0; i < spikeEmbeddings.length; i++) {
    const qEmb = spikeEmbeddings[i];
    if (!qEmb) continue;
    const simA = embA && embA.length > 0 ? cosineSimilarity(qEmb, embA) : 0;
    const simB = embB && embB.length > 0 ? cosineSimilarity(qEmb, embB) : 0;
    const sim = Math.max(simA, simB);
    if (sim > maxVec) {
      maxVec = sim;
      matchedBy = simB > simA ? "干货线索向量" : "正文向量";
    }
  }

  if (contextEmbedding) {
    const simA = embA && embA.length > 0 ? cosineSimilarity(contextEmbedding, embA) : 0;
    const simB = embB && embB.length > 0 ? cosineSimilarity(contextEmbedding, embB) : 0;
    const ctxSim = Math.max(simA, simB) * 0.5;
    if (ctxSim > maxVec) {
      maxVec = ctxSim;
      matchedBy = "上轮语境";
    }
  }

  // 精确实体硬匹配保底（compactQuery 由调用方在循环外预计算一次）
  let entityHits = 0;
  for (const ent of itemEntities) {
    const ek = normalizeEntityKey(ent);
    if (ek.length >= 2 && compactQuery.includes(ek)) entityHits += 1;
  }
  if (entityHits > 0) matchedBy = "专名硬命中";

  let kw = 0;
  for (let i = 0; i < spikes.length; i++) {
    const ov = keywordOverlapRatio(spikes[i], itemText);
    if (ov > kw) kw = ov;
  }
  const entityBonus = entityHits > 0 ? Math.min(0.45, 0.25 + entityHits * 0.1) : 0;
  const baseScore =
    maxVec > 0
      ? Math.max(maxVec, maxVec * 0.75 + kw * 0.25)
      : kw * 0.72;
  const score = baseScore + entityBonus;

  return { score, matchedBy };
}

/** 4 因子加权评分：相关性 × 重要度 × 时间新鲜度 × 熟悉度（复用 accessCount & importanceScore）。 */
function applyFourFactorWeights(params: {
  relevance: number;
  timestampIso: string;
  nowMs: number;
  importance?: number;
  accessCount?: number;
  statusPenalty?: number;
}): number {
  const { relevance, timestampIso, nowMs, importance = 0.6, accessCount = 0, statusPenalty = 1 } = params;
  const ts = new Date(timestampIso).getTime();
  const daysAgo = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 86_400_000) : 30;
  const imp = clampNum(importance, 0, 1, 0.6);

  // 高重要度（>= 0.85）里程碑几乎不衰减，普通日常平缓衰减
  const freshness =
    imp >= 0.85
      ? 0.95 + 0.05 * Math.exp(-daysAgo / 365)
      : 0.78 + 0.22 * Math.exp(-daysAgo / 90);
  const importanceWeight = 0.85 + 0.35 * imp;
  const familiarity = 1 + Math.min(0.18, Math.log1p(Math.max(0, accessCount)) * 0.06);

  return relevance * importanceWeight * freshness * familiarity * statusPenalty;
}

export async function buildPalaceContextBundle(
  characterId: string,
  currentContext: string,
  options?: {
    userQuery?: string;
    userOnlyQuery?: string;
    skipVectorRecall?: boolean;
    skipBoost?: boolean;
    maxRecallEntries?: number;
    shortTermCount?: number;
  },
): Promise<PalaceContextBundle> {
  const cfg = loadPalaceConfig();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const queryText = options?.userQuery || currentContext || "";

  const [plates, states, boxes, nodes, dailies, tensions, emotion, communities, anchorRes, impRes] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceStates(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceNodes(characterId),
    loadPalaceDailies(characterId),
    loadPalaceTensions(characterId),
    loadPalaceEmotion(characterId),
    loadPalaceCommunities(characterId),
    resolveTriggeredCalendarAnchors(characterId, queryText, nowMs, {
      skipBoost: options?.skipBoost,
      userOnlyQuery: options?.userOnlyQuery,
    }),
    selectActiveImpressionsForCore(characterId),
  ]);

  const newlyExpired = states.some(
    (s) => s.status === "active" && Boolean(s.validUntil && s.validUntil < nowIso),
  );
  if (newlyExpired && !expiringStatesInFlight.has(characterId)) {
    expiringStatesInFlight.add(characterId);
    void expireOutdatedStates(characterId, nowIso)
      .then((count) => {
        if (count > 0) return mirrorPalaceCoreToFloat(characterId);
      })
      .catch(() => {})
      .finally(() => expiringStatesInFlight.delete(characterId));
  }

  const activeStates = states.filter(
    (s) => s.status === "active" && (!s.validUntil || s.validUntil >= nowIso),
  );
  const archivedStates = states.filter(
    (s) => s.status !== "active" || Boolean(s.validUntil && s.validUntil < nowIso),
  );

  const { spikes, contextFallback } = buildSubSpikes(options?.userQuery || "", currentContext);

  // ① 常驻免搜区：门牌 + 极简日历索引 + 拼入核心的岁月印象（年度印象不占 24000 预算）
  const platesText = formatPlatesText(plates);
  const coreMemory = [platesText, anchorRes.indexLine, impRes.recentText, impRes.annualText]
    .filter(Boolean)
    .join("\n\n");
  const pickedStates = selectActiveStatesForContext(activeStates, nowIso, spikes.join(" "), 30, 20);
  const activeStatesBody = formatActiveStatesText(pickedStates.selected, nowIso);
  const activeStatesText =
    activeStatesBody && pickedStates.truncated
      ? `（当前共 ${pickedStates.totalActive} 条生效，以下为与本轮最相关及最近更新的 ${pickedStates.selected.length} 条）\n${activeStatesBody}`
      : activeStatesBody;
  const emotionPack = formatEmotionAndTensions(emotion, tensions, nowMs, spikes);
  const emotionText = emotionPack.text;

  const recentNodes = nodes
    .filter((n) => !n.tags.includes("核心归档"))
    .slice(-Math.max(0, cfg.fixedRecentNodeCount));
  const recentNodeIds = new Set(recentNodes.map((n) => n.id));
  const recentNodesText = recentNodes
    .map((n) => `[${formatLocalDateTime(n.timestamp)}] ${n.content}`)
    .join("\n");

  const yesterday = dailies.find((d) => d.date === dateString(-1));
  const yesterdayDailyText = yesterday ? `[昨日日记 ${yesterday.date}] ${yesterday.content}` : "";

  // ② 零大模型快查：4 因子混合得分 + Sub-Spike 拆句向量 + 双向量取 max + 专名硬命中 + 社区兜底
  let recalledItems: PalaceRecallItem[] = [];
  if (
    !options?.skipVectorRecall &&
    (nodes.length > 0 || boxes.length > 0 || dailies.length > 0 || communities.length > 0)
  ) {
    if (spikes.length > 0) {
      const embConfig = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
      const canEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));

      const spikeEmbeddings: Array<number[] | null> = canEmb && embConfig
        ? await Promise.all(spikes.map((s) => getCachedQueryEmbedding(s, embConfig)))
        : spikes.map(() => null);
      const contextEmbedding =
        canEmb && embConfig && contextFallback
          ? await getCachedQueryEmbedding(contextFallback, embConfig)
          : null;

      const nodeMap = new Map(nodes.map((n) => [n.id, n]));
      const boxMap = new Map<string, PalaceEventBox>(boxes.map((b) => [b.id, b]));
      const commMap = new Map<string, PalaceCommunity>(communities.map((c) => [c.id, c]));
      const rawScored: Array<{
        kind: "node" | "box" | "daily" | "community";
        id: string;
        score: number;
        matchedBy: string;
      }> = [];

      const compactQuery = normalizeEntityKey(spikes.join(" "));
      for (const n of nodes) {
        if (recentNodeIds.has(n.id)) continue;
        const { score: rel, matchedBy } = scoreTextAgainstSpikes(
          spikes,
          compactQuery,
          spikeEmbeddings,
          contextEmbedding,
          `${n.indexText} ${n.content}`,
          [...n.entities, ...n.keywords],
          n.contentEmbedding,
          n.indexEmbedding,
        );
        if (rel >= 0.25) {
          const finalScore = applyFourFactorWeights({
            relevance: rel,
            timestampIso: n.timestamp,
            nowMs,
            importance: n.importanceScore,
            accessCount: n.accessCount,
          });
          rawScored.push({ kind: "node", id: n.id, score: finalScore, matchedBy });
        }
      }

      for (const b of boxes) {
        const { score: rel, matchedBy } = scoreTextAgainstSpikes(
          spikes,
          compactQuery,
          spikeEmbeddings,
          contextEmbedding,
          `${b.title} ${b.summary}`,
          [...b.entities, ...b.tags],
          b.summaryEmbedding,
          b.indexEmbedding,
        );
        if (rel >= 0.25) {
          const finalScore = applyFourFactorWeights({
            relevance: rel * 1.05,
            timestampIso: b.lastActiveAt,
            nowMs,
            importance: 0.72,
            accessCount: b.nodeIds.length,
            statusPenalty: b.status === "dormant" ? 0.92 : 1,
          });
          rawScored.push({ kind: "box", id: b.id, score: finalScore, matchedBy });
        }
      }

      for (const d of dailies) {
        if (yesterday && d.id === yesterday.id) continue;
        const { score: rel, matchedBy } = scoreTextAgainstSpikes(
          spikes,
          compactQuery,
          spikeEmbeddings,
          contextEmbedding,
          `${d.indexText} ${d.content}`,
          [],
          d.contentEmbedding,
          d.indexEmbedding,
        );
        if (rel >= 0.28) {
          const finalScore = applyFourFactorWeights({
            relevance: rel * 0.95,
            timestampIso: d.date,
            nowMs,
            importance: 0.65,
          });
          rawScored.push({ kind: "daily", id: d.id, score: finalScore, matchedBy });
        }
      }

      for (const c of communities) {
        const { score: rel, matchedBy } = scoreTextAgainstSpikes(
          spikes,
          compactQuery,
          spikeEmbeddings,
          contextEmbedding,
          `${c.title} ${c.summary}`,
          c.entities,
          c.embedding,
          undefined,
        );
        if (rel >= 0.3) {
          const finalScore = applyFourFactorWeights({
            relevance: rel * 0.9,
            timestampIso: c.updatedAt,
            nowMs,
            importance: 0.7,
            accessCount: c.boxIds.length,
          });
          rawScored.push({ kind: "community", id: c.id, score: finalScore, matchedBy: `生活主题·${matchedBy}` });
        }
      }

      rawScored.sort((a, b) => b.score - a.score);

      const pickedIds = new Set<string>();
      const maxEntries = options?.maxRecallEntries ?? 10;
      const expanded: PalaceRecallItem[] = [];

      const pushNodeWithConflict = (
        n: PalaceNode,
        score: number,
        matchedBy: string,
        linkNote?: string,
      ) => {
        if (pickedIds.has(n.id) || recentNodeIds.has(n.id)) return;
        pickedIds.add(n.id);
        const hits = findAffectingActiveStates(activeStates, `${n.content} ${n.entities.join(" ")}`);
        expanded.push({
          kind: "node",
          id: n.id,
          timestamp: n.timestamp,
          content: n.content,
          score,
          matchedBy,
          boxId: n.boxId,
          entities: n.entities,
          linkNote: linkNote?.trim() || undefined,
          suppressedNote: hits.length > 0
            ? `现状已变化：${hits.map((h) => `${h.entity}（${h.state}）`).join("；")}`
            : undefined,
        });
      };

      for (const cand of rawScored) {
        if (expanded.length >= maxEntries) break;
        if (cand.kind === "box") {
          const box = boxMap.get(cand.id);
          if (!box || pickedIds.has(box.id)) continue;
          pickedIds.add(box.id);
          const hits = findAffectingActiveStates(activeStates, `${box.title} ${box.summary} ${box.entities.join(" ")}`);
          expanded.push({
            kind: "box",
            id: box.id,
            timestamp: box.lastActiveAt,
            title: box.title,
            content: box.summary,
            score: cand.score,
            matchedBy: cand.matchedBy,
            entities: box.entities,
            suppressedNote: hits.length > 0
              ? `现状已变化：${hits.map((h) => `${h.entity}（${h.state}）`).join("；")}`
              : undefined,
          });
          // 顺带拉出该盒最新 1 条原始节点保留鲜活细节
          const tailNodeId = box.nodeIds[box.nodeIds.length - 1];
          const tailNode = tailNodeId ? nodeMap.get(tailNodeId) : undefined;
          if (tailNode && expanded.length < maxEntries) {
            pushNodeWithConflict(tailNode, cand.score * 0.9, "同事件盒展开");
          }
        } else if (cand.kind === "node") {
          const node = nodeMap.get(cand.id);
          if (!node) continue;
          pushNodeWithConflict(node, cand.score, cand.matchedBy);
          // 命中节点顺带唤醒所属事件盒 + 1跳强关联边
          if (node.boxId && !pickedIds.has(node.boxId) && expanded.length < maxEntries) {
            const box = boxMap.get(node.boxId);
            if (box) {
              pickedIds.add(box.id);
              const boxHits = findAffectingActiveStates(
                activeStates,
                `${box.title} ${box.summary} ${box.entities.join(" ")}`,
              );
              expanded.push({
                kind: "box",
                id: box.id,
                timestamp: box.lastActiveAt,
                title: box.title,
                content: box.summary,
                score: cand.score * 0.92,
                matchedBy: "所属事件盒",
                entities: box.entities,
                suppressedNote: boxHits.length > 0
                  ? `现状已变化：${boxHits.map((h) => `${h.entity}（${h.state}）`).join("；")}`
                  : undefined,
              });
            }
          }
          for (const link of node.links.slice(0, 2)) {
            if (expanded.length >= maxEntries) break;
            if (link.strength < 0.5) continue;
            const neighbor = nodeMap.get(link.targetId);
            if (neighbor) {
              pushNodeWithConflict(
                neighbor,
                cand.score * link.strength * 0.8,
                `关联扩散(${link.type})`,
                link.note,
              );
            }
          }
        } else if (cand.kind === "daily") {
          const daily = dailies.find((x) => x.id === cand.id);
          if (!daily || pickedIds.has(daily.id)) continue;
          pickedIds.add(daily.id);
          expanded.push({
            kind: "daily",
            id: daily.id,
            timestamp: daily.date,
            content: daily.content,
            score: cand.score,
            matchedBy: cand.matchedBy,
          });
        } else if (cand.kind === "community") {
          const comm = commMap.get(cand.id);
          if (!comm || pickedIds.has(comm.id)) continue;
          pickedIds.add(comm.id);
          expanded.push({
            kind: "community",
            id: comm.id,
            timestamp: comm.updatedAt,
            title: comm.title,
            content: comm.summary,
            score: cand.score,
            matchedBy: cand.matchedBy,
            entities: comm.entities,
          });
        }
      }

      recalledItems = expanded;
    }
  }

  // ③ 预算裁剪：年度印象豁免 token 预算，既不自裁，也不挤占记忆宫殿召回槽位
  const budgetExemptTokens = estimateTokens(impRes.annualText);
  const fixedText = [
    platesText,
    anchorRes.indexLine,
    impRes.recentText,
    activeStatesText,
    emotionText,
    recentNodesText,
    yesterdayDailyText,
    anchorRes.expandedText,
  ]
    .filter(Boolean)
    .join("\n\n");
  let usedTokens = estimateTokens(fixedText);
  const kept: PalaceRecallItem[] = [];
  for (const item of recalledItems) {
    const cost = estimateTokens(item.content) + 16;
    if (usedTokens + cost > cfg.totalInjectTokenBudget) break;
    kept.push(item);
    usedTokens += cost;
  }

  // 轻量关键词/实体精确命中已归档旧状态（仅看用户本轮发言，不走向量、不占常驻，最多 2 条）
  const archivedHits: PalaceRecallItem[] = [];
  const userCompact = normalizeEntityKey((options?.userOnlyQuery || "").replace(URL_RE, " "));
  if (userCompact.length >= 2 && archivedStates.length > 0) {
    const seenArchivedEntities = new Set<string>();
    const sortedArchived = archivedStates
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const s of sortedArchived) {
      if (archivedHits.length >= 2) break;
      const entKey = normalizeEntityKey(s.entity);
      const entMatch = entKey.length >= 2 && userCompact.includes(entKey);
      const kwMatch = s.triggerKeywords.some((kw) => {
        const k = normalizeEntityKey(kw);
        return k.length >= 2 && userCompact.includes(k);
      });
      if (!entMatch && !kwMatch) continue;
      const dedupKey = entKey || s.id;
      if (seenArchivedEntities.has(dedupKey)) continue;
      seenArchivedEntities.add(dedupKey);
      archivedHits.push({
        kind: "archived_state",
        id: s.id,
        timestamp: s.updatedAt || s.validFrom,
        title: s.entity,
        content: s.state,
        score: entMatch ? 0.65 : 0.45,
        matchedBy: entMatch ? "归档状态实体命中" : "归档状态关键词命中",
        entities: [s.entity],
      });
    }
  }

  const recalledMainText = kept
    .map((item) => {
      const head =
        item.kind === "box"
          ? `[事件盒·${item.title || "主题"} · ${item.timestamp.slice(0, 10)}]`
          : item.kind === "daily"
            ? `[日记·${item.timestamp.slice(0, 10)}]`
            : item.kind === "community"
              ? `[生活主题·${item.title || "阶段"}]`
              : `[回忆·${formatLocalDateTime(item.timestamp)}]`;
      const linkLine = item.linkNote ? `\n  ↳ 内心联想：${item.linkNote}` : "";
      const warn = item.suppressedNote ? `\n  ⚠️ ${item.suppressedNote}` : "";
      return `${head} ${item.content}${linkLine}${warn}`;
    })
    .join("\n\n");
  const archivedHitsText = archivedHits
    .map(
      (item) => `[已归档旧状态 · ${item.timestamp.slice(0, 10)}] 【${item.title || "旧状态"}】${item.content}`,
    )
    .join("\n\n");
  const recalledText = [recalledMainText, archivedHitsText].filter(Boolean).join("\n\n");

  const receiptItems = [...anchorRes.triggeredItems, ...kept, ...archivedHits];

  const makeStat = (
    key: string,
    label: string,
    text: string,
    count?: number,
    exempt?: boolean,
  ): PalaceRecallSectionStat | null => {
    if (!text) return null;
    return {
      key,
      label,
      ...(typeof count === "number" ? { count } : {}),
      chars: text.length,
      tokens: estimateTokens(text),
      ...(exempt ? { exempt: true } : {}),
    };
  };

  const sectionStats: PalaceRecallSectionStat[] = [
    makeStat(
      "plates",
      "常驻门牌",
      platesText,
      plates.reduce((s, p) => s + p.entries.length, 0),
    ),
    makeStat("anchor_index", "日历索引", anchorRes.indexLine),
    makeStat("imp_recent", "近期印象", impRes.recentText, impRes.recent.length),
    makeStat("imp_annual", "年度印象", impRes.annualText, impRes.annual.length, true),
    makeStat("active_states", "活跃状态板", activeStatesText, pickedStates.selected.length),
    makeStat(
      "emotion_tensions",
      "心境/牵挂/期盼",
      emotionText,
      emotionPack.injectedTensionIds.length,
    ),
    makeStat(
      "anchors_expanded",
      "纪念日展开",
      anchorRes.expandedText,
      anchorRes.triggeredItems.length,
    ),
    makeStat("recent_nodes", "最近节点", recentNodesText, recentNodes.length),
    makeStat("yesterday_daily", "昨日日记", yesterdayDailyText, yesterday ? 1 : 0),
    makeStat("recalled", "按需召回", recalledMainText, kept.length),
    makeStat("archived_states", "已归档旧状态", archivedHitsText, archivedHits.length),
  ].filter((x): x is PalaceRecallSectionStat => x !== null);

  const plateEntryIds: Array<{ room: PalacePlateRoom; id: string }> = [];
  for (const p of plates) {
    for (const e of p.entries) {
      plateEntryIds.push({ room: p.room, id: e.id });
    }
  }

  if (!options?.skipBoost) {
    if (kept.length > 0) {
      const hitNodeIds = new Set(kept.filter((x) => x.kind === "node").map((x) => x.id));
      const toBoost = nodes
        .filter((n) => hitNodeIds.has(n.id))
        .map((n) => ({ ...n, accessCount: (n.accessCount || 0) + 1, lastAccessedAt: nowIso }));
      if (toBoost.length > 0) void savePalaceNodes(toBoost).catch(() => {});
    }
    pushPalaceRecallReceipt({
      characterId,
      userQuery: queryText.slice(0, 160),
      shortTermCount: options?.shortTermCount,
      platesCount: plateEntryIds.length,
      impressionsCount: impRes.annual.length + impRes.recent.length,
      anchorsTriggeredCount: anchorRes.triggeredItems.length,
      activeStates: pickedStates.selected.map((s) => `${s.entity}：${s.state}`),
      moodNote: emotion?.moodNote || "",
      activeTensionsCount: tensions.filter((t) => t.status === "active").length,
      recentNodesCount: recentNodes.length,
      recalledItems: receiptItems,
      tokenEstimate: usedTokens,
      budgetExemptTokens,
      sectionStats,
      injectedIds: {
        plateEntryIds,
        stateIds: pickedStates.selected.map((s) => s.id),
        tensionIds: emotionPack.injectedTensionIds,
        recentNodeIds: recentNodes.map((n) => n.id),
        anchorIds: anchorRes.triggeredItems.map((a) => a.id),
        impressionIds: [...impRes.annual, ...impRes.recent].map((i) => i.id),
        ...(yesterday ? { yesterdayDailyId: yesterday.id } : {}),
      },
    });
  }

  return {
    coreMemory,
    annualImpressionsText: impRes.annualText,
    recentImpressionsText: impRes.recentText,
    triggeredAnchorsText: anchorRes.expandedText,
    activeStatesText,
    emotionText,
    recentNodesText,
    yesterdayDailyText,
    recalledText,
    recalledItems: receiptItems,
    tokenEstimate: usedTokens,
    budgetExemptTokens,
    shortTermCount: options?.shortTermCount,
  };
}
