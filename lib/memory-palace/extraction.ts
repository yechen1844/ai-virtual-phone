// lib/memory-palace/extraction.ts
// 记忆宫殿 · 结构化记忆提取管线：
// 一次 LLM 提取同时产出：
//   1) 第一人称叙事节点 + 干货检索索引句（双向量）
//   2) 事件盒归属与滚雪球整合
//   3) 时效状态板更新（带有效期/冲突失效）
//   4) 阁楼/窗台情绪张力与心境余温更新
//   5) 投喂审计留档 + 原生镜像（仅活跃态写镜像）

import { simpleLLMCallWithMediaFallback } from "../api-helpers";
import { cosineSimilarity, generateEmbedding, keywordOverlapRatio, resolveEmbeddingModel } from "../memory-embedding";
import { buildMultimodalTimelineForMemory } from "../memory-multimodal";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { formatTimelineEntryForSummarization, type NativeTimelineEntry } from "../short-term-assembler";
import { loadCharacters } from "../character-storage";
import { loadSourceTimeline } from "../complex-memory/source";
import {
  acquirePalaceLockToken,
  getPalaceRingBuffer,
  loadPalaceConfig,
  releasePalaceLock,
  updatePalaceRingBuffer,
} from "./config";
import { buildPalaceCharacterContext, buildPalaceCoreMemoryContext } from "./context-builder";
import {
  loadPalaceBoxes,
  loadPalaceEmotion,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceStates,
  loadPalaceTensions,
  savePalaceEmotion,
  savePalaceNode,
  savePalaceTensions,
} from "./db";
import { assignNodeToBoxAndMaybeCompress, buildNodeLinks, type BoxActionInput } from "./event-box";
import { pushPalaceFeedAudit } from "./feed-audit";
import { mirrorPalaceCoreToFloat, mirrorPalaceNodeToFloat } from "./mirror";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import {
  applyPalaceStateUpdates,
  formatActiveStatesText,
  selectActiveStatesForContext,
  type StateUpdateInput,
} from "./state-ledger";
import type {
  PalaceEmotionState,
  PalaceNode,
  PalaceTensionItem,
  PalaceTensionStatus,
} from "./types";
import {
  capSourceMaterials,
  clampNum,
  dateFromTimestamp,
  formatLocalDateTime,
  getUserName,
  normalizeEntityKey,
  parseJsonSafe,
} from "./utils";

type TensionUpdateInput = {
  action: "add_worry" | "resolve_worry" | "add_hope" | "fulfill_hope" | "disappoint_hope" | "fade";
  targetId?: string;
  content?: string;
  relatedEntities?: string[];
  intensity?: number;
};

type ExtractJsonPayload = {
  nodes?: Array<{
    content?: string;
    indexText?: string;
    entities?: string[];
    tags?: string[];
    keywords?: string[];
    boxAction?: BoxActionInput;
    emotion?: { valence?: number; arousal?: number };
    importanceScore?: number;
  }>;
  stateUpdates?: StateUpdateInput[];
  tensionUpdates?: TensionUpdateInput[];
  moodDelta?: {
    valence?: number;
    arousal?: number;
    closeness?: number;
    moodNote?: string;
  };
};

function formatPlatesBrief(plates: Awaited<ReturnType<typeof loadPalacePlates>>): string {
  const lines: string[] = [];
  for (const p of plates) {
    if (p.entries.length === 0) continue;
    lines.push(`[${p.room}] ${p.entries.map((e) => e.text).join("；")}`);
  }
  return lines.length > 0 ? `【已有门牌认知】\n${lines.join("\n")}` : "";
}

async function applyTensionUpdates(
  characterId: string,
  updates: TensionUpdateInput[] | undefined,
  anchorIso: string,
  embConfig?: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>> | null,
): Promise<number> {
  if (!updates || updates.length === 0) return 0;
  // Clone cached items before mutating statuses in-memory
  const existing = (await loadPalaceTensions(characterId)).map((item) => ({ ...item }));
  const toSave = new Map<string, PalaceTensionItem>();
  const canEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));

  for (const upd of updates) {
    const content = (upd.content || "").trim();
    const targetId = (upd.targetId || "").trim();
    if (upd.action === "add_worry" || upd.action === "add_hope") {
      if (!content) continue;
      const kind = upd.action === "add_worry" ? "attic" : "windowsill";
      const cleanedEntities = Array.isArray(upd.relatedEntities)
        ? upd.relatedEntities.map((x) => String(x).trim()).filter(Boolean).slice(0, 8)
        : [];
      let newEmb: number[] | undefined;
      if (canEmb && embConfig) {
        const emb = await generateEmbedding([content, ...cleanedEntities].join(" "), embConfig).catch(() => null);
        if (emb && emb.length > 0) newEmb = emb;
      }
      const normNew = normalizeEntityKey(content);
      const dup = existing.find((t) => {
        if (t.status !== "active") return false;
        if (targetId && t.id === targetId) return true;
        if (t.kind !== kind) return false;
        const normOld = normalizeEntityKey(t.content);
        if (normOld && normNew && (normOld.includes(normNew) || normNew.includes(normOld))) return true;
        if (newEmb && t.embedding?.length === newEmb.length && cosineSimilarity(newEmb, t.embedding) >= 0.78) {
          return true;
        }
        return keywordOverlapRatio(content, t.content) >= 0.72;
      });
      if (dup) {
        const mergedEntities = Array.from(
          new Set([...dup.relatedEntities, ...cleanedEntities]),
        ).slice(0, 8);
        const refreshed: PalaceTensionItem = {
          ...dup,
          relatedEntities: mergedEntities,
          intensity: Math.max(dup.intensity, clampNum(upd.intensity, 0.1, 1, dup.intensity)),
          embedding: dup.embedding?.length ? dup.embedding : newEmb,
          updatedAt: anchorIso,
        };
        Object.assign(dup, refreshed);
        toSave.set(refreshed.id, refreshed);
        continue;
      }
      const item: PalaceTensionItem = {
        id: `pten_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        characterId,
        kind,
        content,
        relatedEntities: cleanedEntities,
        status: "active",
        intensity: clampNum(upd.intensity, 0.1, 1, 0.65),
        embedding: newEmb,
        createdAt: anchorIso,
        updatedAt: anchorIso,
      };
      toSave.set(item.id, item);
      existing.unshift(item);
    } else {
      const targetStatus: PalaceTensionStatus =
        upd.action === "resolve_worry"
          ? "resolved"
          : upd.action === "fulfill_hope"
            ? "fulfilled"
            : upd.action === "disappoint_hope"
              ? "disappointed"
              : "faded";
      const expectedKind =
        upd.action === "fade" ? null : upd.action === "resolve_worry" ? "attic" : "windowsill";

      let matchedById = false;
      if (targetId) {
        const byId = existing.find((cur) => cur.id === targetId && cur.status === "active");
        if (byId) {
          const next: PalaceTensionItem = { ...byId, status: targetStatus, updatedAt: anchorIso };
          byId.status = targetStatus;
          toSave.set(next.id, next);
          matchedById = true;
        }
      }
      if (matchedById || !content) continue;

      const updEntityKeys = new Set(
        (Array.isArray(upd.relatedEntities) ? upd.relatedEntities : [])
          .map((e) => normalizeEntityKey(String(e)))
          .filter((k) => k.length >= 2),
      );

      for (const cur of existing) {
        if (cur.status !== "active") continue;
        if (expectedKind && cur.kind !== expectedKind) continue;
        const normCur = normalizeEntityKey(cur.content);
        const normUpd = normalizeEntityKey(content);
        const substrHit =
          (content.length >= 3 && cur.content.length >= 3 && (cur.content.includes(content) || content.includes(cur.content))) ||
          (normCur.length >= 3 && normUpd.length >= 3 && (normCur.includes(normUpd) || normUpd.includes(normCur)));
        const kwOverlap = keywordOverlapRatio(content, cur.content);
        const entityHit =
          updEntityKeys.size > 0 &&
          cur.relatedEntities.some((e) => updEntityKeys.has(normalizeEntityKey(e)));
        if (substrHit || kwOverlap >= 0.55 || (entityHit && kwOverlap >= 0.32)) {
          const next: PalaceTensionItem = { ...cur, status: targetStatus, updatedAt: anchorIso };
          cur.status = targetStatus;
          toSave.set(next.id, next);
        }
      }
    }
  }
  const list = [...toSave.values()];
  if (list.length > 0) await savePalaceTensions(list);
  return list.length;
}

/** 处理一段给定时间线窗口并入库（实时触发与 180 天历史迁移共用）。 */
export async function extractPalaceWindow(
  characterId: string,
  characterName: string,
  entries: NativeTimelineEntry[],
  opts?: { replayAnchor?: string; migrated?: boolean; auditKind?: "extract" | "migration" },
): Promise<{
  success: boolean;
  error?: string;
  nodesCount: number;
  statesCount: number;
  tensionsCount: number;
}> {
  if (entries.length === 0) {
    return { success: true, nodesCount: 0, statesCount: 0, tensionsCount: 0 };
  }

  const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
  if (!apiConfig) {
    return { success: false, error: "未配置记忆生成 API（沿用辅助 API → 复杂记忆生成模型）", nodesCount: 0, statesCount: 0, tensionsCount: 0 };
  }

  const cfg = loadPalaceConfig();
  const charCtx = buildPalaceCharacterContext(characterId);
  const [plates, states, boxes, emotion, existingNodes, tensions, coreMemory] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceStates(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceEmotion(characterId),
    loadPalaceNodes(characterId),
    loadPalaceTensions(characterId),
    buildPalaceCoreMemoryContext(characterId),
  ]);

  const earliest = formatLocalDateTime(entries[0].timestamp);
  const latest = formatLocalDateTime(entries[entries.length - 1].timestamp);
  const anchorIso = opts?.replayAnchor || entries[entries.length - 1].timestamp || new Date().toISOString();
  const anchorDate = dateFromTimestamp(anchorIso);

  const mm = await buildMultimodalTimelineForMemory(
    entries,
    characterId,
    (entry) => formatTimelineEntryForSummarization(entry),
  );

  const activeBoxesSummary = boxes
    .filter((b) => b.status === "active")
    .slice(0, 12)
    .map((b) => `- (id: ${b.id}) 【${b.title}】${b.summary.slice(0, 100)}`)
    .join("\n");

  const activeTensionsLines = tensions
    .filter((t) => t.status === "active")
    .slice(0, 30)
    .map(
      (t) =>
        `- (id: ${t.id} | ${t.kind === "attic" ? "阁楼牵挂" : "窗台期盼"} | 记录于 ${dateFromTimestamp(t.createdAt)}) ${t.content}`,
    )
    .join("\n");

  const pickedStates = selectActiveStatesForContext(states, anchorIso, mm.eventsText, 30, 20);
  const activeStatesBody = formatActiveStatesText(pickedStates.selected, anchorIso, true);
  const activeStatesText =
    activeStatesBody && pickedStates.truncated
      ? `（当前共 ${pickedStates.totalActive} 条生效，以下为与本段最相关及最近更新的 ${pickedStates.selected.length} 条）\n${activeStatesBody}`
      : activeStatesBody;
  const emotionSummary = emotion
    ? `当前心境：${emotion.moodNote}（效价 ${emotion.valence.toFixed(2)}, 唤醒 ${emotion.arousal.toFixed(2)}）`
    : "";

  const prompt = renderPalacePrompt(
    cfg.prompts.extract || DEFAULT_PALACE_PROMPTS.extract,
    characterName,
    getUserName(characterId),
    {
      earliest,
      latest,
      persona: charCtx.persona,
      personality: charCtx.personality && !charCtx.persona.includes(charCtx.personality) ? charCtx.personality : "",
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      worldContext: charCtx.worldContext,
      platesSummary: formatPlatesBrief(plates),
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      activeStatesSummary: activeStatesText
        ? opts?.migrated
          ? `【当前活跃时效状态】（注：当前正在整理已经发生过的历史记录，过去的对话当时看不到现在才整理出的状态，不要把历史记录当成「违背状态」来反复检讨或追加计数。）\n${activeStatesText}`
          : `【当前活跃时效状态】\n${activeStatesText}`
        : "",
      activeBoxesSummary: activeBoxesSummary ? `【当前活跃事件盒】\n${activeBoxesSummary}` : "",
      activeTensionsSummary: activeTensionsLines ? `【当前活跃阁楼牵挂 & 窗台期盼】\n${activeTensionsLines}` : "",
      emotionSummary,
      events: mm.eventsText,
    },
    anchorIso,
  );

  const llmRes = await simpleLLMCallWithMediaFallback(apiConfig, prompt, mm.attachments, {
    temperature: 0.35,
    label: "记忆宫殿·提取",
  });

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: opts?.auditKind || "extract",
    sourceLabel: opts?.auditKind === "migration" ? "迁移·提取" : "实时·提取",
    date: anchorDate,
    prompt,
    response: llmRes.content || llmRes.error || "",
    model: apiConfig.defaultModel,
    usage: llmRes.usage,
    imageCount: mm.attachments.length,
    ok: Boolean(llmRes.content) && !llmRes.wasTruncated,
    error: llmRes.error,
  });

  if (!llmRes.content) {
    return { success: false, error: llmRes.error || "提取调用失败", nodesCount: 0, statesCount: 0, tensionsCount: 0 };
  }
  if (llmRes.wasTruncated) {
    return { success: false, error: "提取结果疑似截断", nodesCount: 0, statesCount: 0, tensionsCount: 0 };
  }

  const parsed = parseJsonSafe<ExtractJsonPayload>(llmRes.content);
  if (!parsed) {
    return { success: false, error: "提取结果非合法 JSON", nodesCount: 0, statesCount: 0, tensionsCount: 0 };
  }

  const embConfig = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
  const hasEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));
  let nodesCreated = 0;
  let firstNodeId: string | undefined;

  let boxCompressError: string | undefined;

  for (const rawNode of parsed.nodes ?? []) {
    const content = (rawNode.content || "").trim();
    if (!content) continue;
    // 防断点重试产生重复节点
    const dupSameDay = existingNodes.find((en) => en.date === anchorDate && en.content.trim() === content);
    if (dupSameDay) continue;
    const indexText = (rawNode.indexText || content.slice(0, 80)).trim();
    const entities = Array.isArray(rawNode.entities) ? rawNode.entities.map(String).filter(Boolean) : [];
    const tags = Array.isArray(rawNode.tags) ? rawNode.tags.map(String).filter(Boolean) : [];
    const keywords = Array.isArray(rawNode.keywords) ? rawNode.keywords.map(String).filter(Boolean) : [];

    let contentEmbedding: number[] | undefined;
    let indexEmbedding: number[] | undefined;
    if (hasEmb && embConfig) {
      const [cEmb, iEmb] = await Promise.all([
        generateEmbedding(content, embConfig),
        generateEmbedding(`${indexText} ${entities.join(" ")} ${keywords.join(" ")}`, embConfig),
      ]);
      if (cEmb) contentEmbedding = cEmb;
      if (iEmb) indexEmbedding = iEmb;
    }

    const node: PalaceNode = {
      id: `pnode_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      characterId,
      timestamp: anchorIso,
      date: anchorDate,
      boxId: null,
      content,
      indexText,
      entities,
      tags,
      keywords,
      emotion: {
        valence: clampNum(rawNode.emotion?.valence, -1, 1, 0),
        arousal: clampNum(rawNode.emotion?.arousal, 0, 1, 0.3),
      },
      importanceScore: clampNum(rawNode.importanceScore, 0, 1, 0.6),
      contentEmbedding,
      indexEmbedding,
      links: [],
      sourceMaterials: capSourceMaterials(mm.plainEventsText),
      migrated: opts?.migrated,
      accessCount: 0,
      lastAccessedAt: anchorIso,
      createdAt: anchorIso,
    };

    if (!firstNodeId) firstNodeId = node.id;
    const boxRes = await assignNodeToBoxAndMaybeCompress(characterId, characterName, node, rawNode.boxAction, existingNodes);
    if (boxRes.compressError && !boxCompressError) {
      boxCompressError = `事件盒「${boxRes.box.title}」整合失败：${boxRes.compressError}`;
    }
    await buildNodeLinks(node, existingNodes);
    await savePalaceNode(node);
    existingNodes.push(node);
    nodesCreated += 1;

    await mirrorPalaceNodeToFloat(node).catch(() => {});
  }

  if (boxCompressError) {
    return {
      success: false,
      error: boxCompressError,
      nodesCount: nodesCreated,
      statesCount: 0,
      tensionsCount: 0,
    };
  }

  const savedStates = await applyPalaceStateUpdates(characterId, parsed.stateUpdates ?? [], {
    sourceEventId: firstNodeId,
    anchorIso,
  });
  if (savedStates.length > 0) {
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
  }

  const tensionsCount = await applyTensionUpdates(characterId, parsed.tensionUpdates, anchorIso, hasEmb ? embConfig : null);

  if (parsed.moodDelta) {
    const prev = emotion;
    const nextEmotion: PalaceEmotionState = {
      characterId,
      valence: prev
        ? clampNum(prev.valence * 0.45 + clampNum(parsed.moodDelta.valence, -1, 1, 0) * 0.55, -1, 1, 0)
        : clampNum(parsed.moodDelta.valence, -1, 1, 0),
      arousal: prev
        ? clampNum(prev.arousal * 0.4 + clampNum(parsed.moodDelta.arousal, 0, 1, 0.3) * 0.6, 0, 1, 0.3)
        : clampNum(parsed.moodDelta.arousal, 0, 1, 0.3),
      closeness: clampNum(parsed.moodDelta.closeness, 0, 1, prev?.closeness ?? 0.6),
      moodNote: (parsed.moodDelta.moodNote || prev?.moodNote || "").trim(),
      updatedAt: anchorIso,
    };
    await savePalaceEmotion(nextEmotion);
  }

  return {
    success: true,
    nodesCount: nodesCreated,
    statesCount: savedStates.length,
    tensionsCount,
  };
}

/** 实时聊天水位线触发的后台提取任务。 */
export async function runPalaceExtraction(
  characterId: string,
  characterName: string,
): Promise<{ success: boolean; error?: string }> {
  const lockToken = acquirePalaceLockToken(characterId, "extract");
  if (!lockToken) {
    return { success: false, error: "已有宫殿提取任务进行中" };
  }
  try {
    const cfg = loadPalaceConfig();
    const ring = getPalaceRingBuffer(characterId);
    const char = loadCharacters().find((c) => c.id === characterId);
    const name = characterName || char?.name || "角色";

    // 若尚未有水位线，锚定至最近保留窗口之前，避免把历史一股脑全吞掉（历史交给一键迁移）
    let timeline = loadSourceTimeline(characterId, {
      afterTimestamp: ring.watermarkTimestamp ?? undefined,
      full: true,
    });
    if (!ring.watermarkTimestamp && timeline.length > cfg.fixedShortTermEntries) {
      const anchorIdx = timeline.length - cfg.fixedShortTermEntries - 1;
      const anchorEntry = timeline[anchorIdx];
      updatePalaceRingBuffer(characterId, {
        watermarkEventId: anchorEntry.id,
        watermarkTimestamp: anchorEntry.timestamp,
      });
      timeline = timeline.slice(anchorIdx + 1);
    }

    // 留出尾部热区供短期直接对话；若积压超过单窗上限，分批连续切窗直到消化完当前积压（绝不丢弃）
    const keepTail = Math.min(8, Math.floor(cfg.fixedShortTermEntries / 4));
    const processable = timeline.slice(0, Math.max(0, timeline.length - keepTail));
    if (processable.length < 4) {
      return { success: false, error: "新事件不足 4 条，等待更多对话" };
    }

    const winSize = Math.max(12, cfg.eventWindowMaxEntries);
    const maxBatches = 10;
    let cursor = 0;

    for (let b = 0; b < maxBatches && cursor < processable.length; b++) {
      const remainingSlice = processable.slice(cursor);
      if (remainingSlice.length < 4) break;
      const batch = remainingSlice.slice(0, winSize);
      const res = await extractPalaceWindow(characterId, name, batch);
      if (!res.success) {
        return { success: false, error: res.error };
      }
      cursor += batch.length;
      const lastProcessed = batch[batch.length - 1];
      const latestRing = getPalaceRingBuffer(characterId);
      updatePalaceRingBuffer(characterId, {
        watermarkEventId: lastProcessed.id,
        watermarkTimestamp: lastProcessed.timestamp,
        pendingCount: Math.max(0, latestRing.pendingCount - batch.length),
      });
    }
    return { success: true };
  } finally {
    releasePalaceLock(characterId, lockToken);
  }
}
