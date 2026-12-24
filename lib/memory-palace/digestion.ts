// lib/memory-palace/digestion.ts
// 记忆宫殿 · 每日日记与睡前认知消化（Cognitive Digestion）。
// 完成四件事：
//   1) 清理过期的时效状态板 & 把长期安静的事件盒转入休眠
//   2) 生成当日第一人称日记（双向量化）
//   3) 更新四块常驻门牌（合并演化，保留首次得知时间与印证次数）
//   4) 推动阁楼（心结）与窗台（期盼）状态机 + 刷新心境独白

import { simpleLLMCall, simpleLLMCallWithMediaFallback } from "../api-helpers";
import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { buildMultimodalTimelineForMemory } from "../memory-multimodal";
import { formatTimelineEntryForSummarization } from "../short-term-assembler";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadSourceTimeline } from "../complex-memory/source";
import {
  acquirePalaceLock,
  loadPalaceCharacterState,
  loadPalaceConfig,
  releasePalaceLock,
  savePalaceCharacterState,
} from "./config";
import {
  buildPalaceCharacterContext,
  buildPalaceCoreMemoryContext,
  selectActiveImpressionsList,
} from "./context-builder";
import {
  getPalaceDaily,
  loadPalaceBoxes,
  loadPalaceCalendarAnchors,
  loadPalaceEmotion,
  loadPalaceImpressions,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceStates,
  loadPalaceTensions,
  savePalaceDaily,
  savePalaceDigestReport,
  savePalaceEmotion,
  savePalaceStates,
  savePalaceTensions,
} from "./db";
import {
  applyIncrementalPlateEvolution,
  PLATE_ROOMS,
  upsertPalaceCalendarAnchor,
  type CalendarAnchorInput,
  type PlateIncrementalOp,
} from "./core-evolution";
import { markDormantBoxes } from "./event-box";
import { pushPalaceFeedAudit } from "./feed-audit";
import { ensurePalaceImpressionsUpToDate } from "./impressions";
import { mirrorPalaceCoreToFloat } from "./mirror";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import { runPalaceDeepReflection } from "./reflection";
import { expireOutdatedStates } from "./state-ledger";
import {
  buildRelatedContextForTensionBatch,
  clusterPalaceTensions,
  ensureTensionEmbeddings,
  packClustersIntoBatches,
} from "./tension-cluster";
import type {
  PalaceDaily,
  PalacePlateRoom,
  PalaceTensionItem,
  PalaceTensionStatus,
} from "./types";
import { clampNum, dateFromTimestamp, dateString, getUserName, localEndOfDayIso, parseJsonSafe } from "./utils";

type DailyJson = {
  content?: string;
  indexText?: string;
  emotion?: { valence?: number; arousal?: number };
  moodSummary?: string;
};

type DigestionJson = {
  plateOps?: PlateIncrementalOp[];
  plates?: Partial<Record<PalacePlateRoom, string[]>>;
  calendarAnchors?: CalendarAnchorInput[];
  tensionDecisions?: Array<{ id?: string; status?: PalaceTensionStatus }>;
  stateDecisions?: Array<{ id?: string; status?: "expired" | "suspended" }>;
  moodNote?: string;
};

const TENSION_REVIEW_BATCH_SIZE = 30;
const ARCHIVABLE_TENSION_STATUSES = new Set<PalaceTensionStatus>([
  "resolved",
  "fulfilled",
  "disappointed",
  "faded",
]);

type TensionBatchReviewJson = {
  tensionDecisions?: Array<{ id?: string; status?: PalaceTensionStatus }>;
  duplicateMerges?: Array<{ keepId?: string; archiveIds?: string[]; mergedText?: string }>;
};

function formatTensionForPrompt(t: PalaceTensionItem, clusterLabel?: string) {
  return {
    id: t.id,
    kind: t.kind,
    ...(clusterLabel ? { cluster: clusterLabel } : {}),
    createdDate: dateFromTimestamp(t.createdAt),
    content: t.content,
  };
}

/** 分批审视一组活跃阁楼牵挂/窗台期盼（附带记录日期、相似组标签与相关后续经历，支持归并重复与合并表述，严禁静默吞错）。 */
async function reviewPalaceTensionBatch(params: {
  characterId: string;
  characterName: string;
  userName: string;
  targetDate: string;
  anchorIso: string;
  apiConfig: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>>;
  charCtx: ReturnType<typeof buildPalaceCharacterContext>;
  coreMemory: string;
  batch: PalaceTensionItem[];
  clusterLabels?: Map<string, string>;
  relatedContextText: string;
  allowDuplicateMerge?: boolean;
}): Promise<{
  ok: boolean;
  error?: string;
  archivedCount: number;
  mergedCount: number;
}> {
  const {
    characterId,
    characterName,
    userName,
    targetDate,
    anchorIso,
    apiConfig,
    charCtx,
    coreMemory,
    batch,
    clusterLabels,
    relatedContextText,
    allowDuplicateMerge = false,
  } = params;
  if (batch.length === 0) return { ok: true, archivedCount: 0, mergedCount: 0 };

  const mergeInstruction = allowDuplicateMerge
    ? `\n2. 若本批中有多条表达同一件事的重复活跃条目（尤其是同一个 cluster 内的条目），请在 duplicateMerges 中保留一条作为 keepId（若需把多条里的细节融合成一句更完整的 {{char}} 第一人称表述，可填 mergedText，否则留空沿用原句），其余重复项填入 archiveIds 归并收起（系统会自动保留最早记录日期与合并后的关联实体）。`
    : "";
  const mergeSchema = allowDuplicateMerge
    ? `,\n  "duplicateMerges": [\n    { "keepId": "保留的条目id", "archiveIds": ["重复条目id"], "mergedText": "可选，合并后的第一人称表述" }\n  ]`
    : "";

  const prompt = renderPalacePrompt(
    `你是 {{char}}。今天是 {{date}}（{{weekday}}）。请结合你的人设、核心记忆、每条记录的日期（createdDate）以及下方检索到的相关后续经历，审视这批当前处于活跃状态的阁楼牵挂与窗台期盼。

【我是谁】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【相关后续记忆与事件盒（按时间与关联线索检索）】
{{relatedContext}}

【待审视活跃条目（每条均附带 createdDate；标注了相同 cluster 的条目已被算法初步归拢为相似组）】
{{tensionsJson}}

审视准则：
1. 结合当前日期、记录日期与相关后续经历审视活跃条目，只把切实已释怀（resolved）、已实现（fulfilled）、已落空（disappointed）或已经淡化（faded）的条目输出状态标记；仍在牵挂或期盼的保持活跃，无需输出。${mergeInstruction}

请严格只输出 JSON（不要额外解释）：
{
  "tensionDecisions": [
    { "id": "原条目id", "status": "resolved | fulfilled | disappointed | faded" }
  ]${mergeSchema}
}`,
    characterName,
    userName,
    {
      date: targetDate,
      persona: charCtx.persona,
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      relatedContext: relatedContextText || "（暂无相关后续片段）",
      tensionsJson: JSON.stringify(
        batch.map((t) => formatTensionForPrompt(t, clusterLabels?.get(t.id))),
        null,
        2,
      ),
    },
    anchorIso,
  );

  const res = await simpleLLMCall(
    apiConfig,
    [{ role: "user", content: prompt }],
    { temperature: 0.25, label: "记忆宫殿·分批审视牵挂期盼" },
  );

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: "digestion",
    sourceLabel: "分批审视牵挂期盼",
    date: targetDate,
    prompt,
    response: res.content || res.error || "",
    model: apiConfig.defaultModel,
    usage: res.usage,
    ok: Boolean(res.content) && !res.wasTruncated,
    error: res.error,
  });

  if (!res.content) {
    return { ok: false, error: res.error || "审视牵挂期盼 API 调用失败", archivedCount: 0, mergedCount: 0 };
  }
  if (res.wasTruncated) {
    return { ok: false, error: "审视牵挂期盼输出疑似截断", archivedCount: 0, mergedCount: 0 };
  }
  const parsed = parseJsonSafe<TensionBatchReviewJson>(res.content);
  if (!parsed) {
    return { ok: false, error: "审视牵挂期盼输出非合法 JSON", archivedCount: 0, mergedCount: 0 };
  }

  const batchMap = new Map(batch.map((t) => [t.id, { ...t }]));
  const toSave = new Map<string, PalaceTensionItem>();
  let archivedCount = 0;
  let mergedCount = 0;

  for (const dec of parsed.tensionDecisions ?? []) {
    if (!dec.id || !dec.status || !ARCHIVABLE_TENSION_STATUSES.has(dec.status)) continue;
    const target = batchMap.get(dec.id);
    if (target && target.status === "active") {
      target.status = dec.status;
      target.updatedAt = anchorIso;
      toSave.set(target.id, target);
      archivedCount += 1;
    }
  }

  if (allowDuplicateMerge && Array.isArray(parsed.duplicateMerges)) {
    const cfg = loadPalaceConfig();
    const embCfg = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    const canEmb = Boolean(embCfg && resolveEmbeddingModel(embCfg));

    for (const grp of parsed.duplicateMerges) {
      if (!grp.keepId || !Array.isArray(grp.archiveIds) || grp.archiveIds.length === 0) continue;
      const keeper = batchMap.get(grp.keepId);
      if (!keeper) continue;
      let earliestCreated = keeper.createdAt;
      const mergedEntities = new Set(keeper.relatedEntities);
      let anyArchivedInGroup = false;

      for (const dupId of grp.archiveIds) {
        if (!dupId || dupId === keeper.id) continue;
        const dup = batchMap.get(dupId);
        if (!dup || dup.kind !== keeper.kind) continue;
        if (dup.createdAt < earliestCreated) earliestCreated = dup.createdAt;
        for (const ent of dup.relatedEntities) mergedEntities.add(ent);
        if (dup.status === "active") {
          dup.status = "faded";
          dup.updatedAt = anchorIso;
          toSave.set(dup.id, dup);
          mergedCount += 1;
          anyArchivedInGroup = true;
        }
      }

      if (anyArchivedInGroup) {
        keeper.createdAt = earliestCreated;
        keeper.relatedEntities = [...mergedEntities].slice(0, 8);
        const mergedText = typeof grp.mergedText === "string" ? grp.mergedText.trim() : "";
        if (mergedText && mergedText !== keeper.content) {
          keeper.content = mergedText;
          if (canEmb && embCfg) {
            const refreshedEmb = await generateEmbedding(
              [mergedText, ...keeper.relatedEntities].join(" "),
              embCfg,
            ).catch(() => null);
            if (refreshedEmb && refreshedEmb.length > 0) keeper.embedding = refreshedEmb;
          }
        }
        keeper.updatedAt = anchorIso;
        toSave.set(keeper.id, keeper);
      }
    }
  }

  if (toSave.size > 0) {
    await savePalaceTensions([...toSave.values()]);
  }
  return { ok: true, archivedCount, mergedCount };
}
/** 内部共用：执行一次爱人视角的认知消化（更新门牌/日历锚点/阁楼窗台/睡前心境 + 落日志）。 */
async function executeCognitiveDigestionPass(params: {
  characterId: string;
  characterName: string;
  targetDate: string;
  anchorIso: string;
  apiConfig: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>>;
  userName: string;
  charCtx: ReturnType<typeof buildPalaceCharacterContext>;
  recentNodes: string[];
  expiredStatesCount: number;
  dormantBoxesCount: number;
  summaryPrefix?: string;
}): Promise<{
  success: boolean;
  error?: string;
  platesUpdated: number;
  tensionUpdatesCount: number;
  latestMoodNote: string;
}> {
  const {
    characterId,
    characterName,
    targetDate,
    anchorIso,
    apiConfig,
    userName,
    charCtx,
    recentNodes,
    expiredStatesCount,
    dormantBoxesCount,
    summaryPrefix = "",
  } = params;
  const cfg = loadPalaceConfig();
  const [plates, anchors, tensions, emotion, states, impressions, coreMemory] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceCalendarAnchors(characterId),
    loadPalaceTensions(characterId),
    loadPalaceEmotion(characterId),
    loadPalaceStates(characterId),
    loadPalaceImpressions(characterId),
    buildPalaceCoreMemoryContext(characterId),
  ]);

  const activeTensions = tensions.filter((t) => t.status === "active");
  const activeStates = states.filter(
    (s) => s.status === "active" && (!s.validUntil || s.validUntil >= anchorIso),
  );
  const activeImpressions = selectActiveImpressionsList(impressions);
  const impressionsSummary =
    activeImpressions.length > 0
      ? `【共同走过的岁月印象】\n${activeImpressions
          .map((imp) => `- [${imp.periodStart}~${imp.periodEnd}] ${imp.summary}`)
          .join("\n")}`
      : "";
  let totalExpiredStatesCount = expiredStatesCount;
  let platesUpdated = 0;
  let tensionUpdatesCount = 0;
  let latestMoodNote = emotion?.moodNote || "";

  if (recentNodes.length > 0 || activeTensions.length > 0 || activeStates.length > 0) {
    const platesObj: Record<
      PalacePlateRoom,
      Array<{ id: string; text: string; locked?: boolean; pinned?: boolean }>
    > = {
      user: [],
      self: [],
      bond: [],
      shared_jokes: [],
    };
    for (const r of PLATE_ROOMS) {
      const found = plates.find((p) => p.room === r);
      if (found) {
        platesObj[r] = found.entries.map((e) => ({
          id: e.id,
          text: e.text,
          ...(e.locked ? { locked: true } : {}),
          ...(e.pinned ? { pinned: true } : {}),
        }));
      }
    }

    const firstTensionChunk = activeTensions.slice(0, TENSION_REVIEW_BATCH_SIZE);
    const digestStateChunk = activeStates.slice(0, 30);
    const digestPrompt = renderPalacePrompt(
      cfg.prompts.digestion || DEFAULT_PALACE_PROMPTS.digestion,
      characterName,
      userName,
      {
        date: targetDate,
        persona: charCtx.persona,
        universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
        customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
        userPersona: charCtx.userPersona,
        impressionsSummary,
        platesJson: JSON.stringify(platesObj, null, 2),
        anchorsJson:
          anchors.length > 0
            ? anchors.map((a) => `- ${a.monthDay} ${a.title}: ${a.summary.slice(0, 80)}`).join("\n")
            : "（暂无已登记的重要日历锚点）",
        activeStatesJson:
          digestStateChunk.length > 0
            ? JSON.stringify(
                digestStateChunk.map((s) => ({
                  id: s.id,
                  entity: s.entity,
                  state: s.state,
                  validFrom: dateFromTimestamp(s.validFrom),
                  validUntil: s.validUntil ? dateFromTimestamp(s.validUntil) : null,
                })),
                null,
                2,
              )
            : "（暂无活跃时效状态）",
        tensionsJson: JSON.stringify(firstTensionChunk.map((t) => formatTensionForPrompt(t)), null, 2),
        recentNodes: recentNodes.join("\n"),
      },
      anchorIso,
    );

    const digRes = await simpleLLMCall(
      apiConfig,
      [{ role: "user", content: digestPrompt }],
      { temperature: 0.3, label: "记忆宫殿·增量认知消化" },
    );

    pushPalaceFeedAudit({
      characterId,
      characterName,
      kind: "digestion",
      sourceLabel: summaryPrefix.includes("阶段") ? "阶段消化" : "睡前认知消化",
      date: targetDate,
      prompt: digestPrompt,
      response: digRes.content || digRes.error || "",
      model: apiConfig.defaultModel,
      usage: digRes.usage,
      ok: Boolean(digRes.content) && !digRes.wasTruncated,
      error: digRes.error,
    });

    if (!digRes.content) {
      return {
        success: false,
        error: digRes.error || "睡前认知消化 API 调用失败",
        platesUpdated: 0,
        tensionUpdatesCount: 0,
        latestMoodNote,
      };
    }
    if (digRes.wasTruncated) {
      return {
        success: false,
        error: "睡前认知消化输出疑似截断",
        platesUpdated: 0,
        tensionUpdatesCount: 0,
        latestMoodNote,
      };
    }
    const parsed = parseJsonSafe<DigestionJson>(digRes.content);
    if (!parsed) {
      return {
        success: false,
        error: "睡前认知消化输出非合法 JSON",
        platesUpdated: 0,
        tensionUpdatesCount: 0,
        latestMoodNote,
      };
    }

    if (parsed.plateOps || parsed.plates) {
      const evoRes = await applyIncrementalPlateEvolution({
        characterId,
        date: targetDate,
        nowIso: anchorIso,
        reason: "digestion",
        plateOps: parsed.plateOps,
        legacyPlates: parsed.plates,
      });
      platesUpdated = evoRes.added + evoRes.updated + evoRes.demoted;
    }

    if (Array.isArray(parsed.calendarAnchors)) {
      for (const anch of parsed.calendarAnchors) {
        await upsertPalaceCalendarAnchor(characterId, anch, anchorIso).catch(() => null);
      }
    }

    if (Array.isArray(parsed.tensionDecisions)) {
      const updatedTensions: PalaceTensionItem[] = [];
      for (const dec of parsed.tensionDecisions) {
        if (!dec.id || !dec.status || !ARCHIVABLE_TENSION_STATUSES.has(dec.status)) continue;
        const target = firstTensionChunk.find((t) => t.id === dec.id);
        if (target && target.status !== dec.status) {
          updatedTensions.push({ ...target, status: dec.status, updatedAt: anchorIso });
        }
      }
      if (updatedTensions.length > 0) {
        await savePalaceTensions(updatedTensions);
        tensionUpdatesCount += updatedTensions.length;
      }
    }

    if (Array.isArray(parsed.stateDecisions)) {
      const updatedStates = [];
      for (const dec of parsed.stateDecisions) {
        if (!dec.id || (dec.status !== "expired" && dec.status !== "suspended")) continue;
        const target = digestStateChunk.find((s) => s.id === dec.id);
        if (target && target.status !== dec.status) {
          updatedStates.push({ ...target, status: dec.status, updatedAt: anchorIso });
        }
      }
      if (updatedStates.length > 0) {
        await savePalaceStates(updatedStates);
        totalExpiredStatesCount += updatedStates.length;
      }
    }

    if (parsed.moodNote?.trim()) {
      latestMoodNote = parsed.moodNote.trim();
      await savePalaceEmotion({
        characterId,
        valence: emotion?.valence ?? 0,
        arousal: emotion?.arousal ?? 0.3,
        closeness: emotion?.closeness ?? 0.65,
        moodNote: latestMoodNote,
        updatedAt: anchorIso,
      });
    }

    // 若活跃牵挂/期盼超过单批 30 条，先按相似簇归拢，再附带相关后续经历逐批审视完
    if (activeTensions.length > TENSION_REVIEW_BATCH_SIZE) {
      const [allNodesForCtx, allBoxesForCtx] = await Promise.all([
        loadPalaceNodes(characterId),
        loadPalaceBoxes(characterId),
      ]);
      const extraCandidates = activeTensions.slice(TENSION_REVIEW_BATCH_SIZE);
      const { items: embeddedExtras } = await ensureTensionEmbeddings(extraCandidates);
      const extraClusters = clusterPalaceTensions(embeddedExtras);
      const extraBatches = packClustersIntoBatches(extraClusters, TENSION_REVIEW_BATCH_SIZE);

      for (const packed of extraBatches) {
        const extraBatch = packed.map((x) => x.item);
        const clusterLabels = new Map<string, string>();
        for (const p of packed) {
          if (p.clusterLabel) clusterLabels.set(p.item.id, p.clusterLabel);
        }
        const relatedContextText = buildRelatedContextForTensionBatch(
          extraBatch,
          allNodesForCtx,
          allBoxesForCtx,
        );
        const batchOut = await reviewPalaceTensionBatch({
          characterId,
          characterName,
          userName,
          targetDate,
          anchorIso,
          apiConfig,
          charCtx,
          coreMemory,
          batch: extraBatch,
          clusterLabels,
          relatedContextText,
          allowDuplicateMerge: true,
        });
        if (!batchOut.ok) {
          return {
            success: false,
            error: batchOut.error || "分批审视活跃牵挂失败",
            platesUpdated,
            tensionUpdatesCount,
            latestMoodNote,
          };
        }
        tensionUpdatesCount += batchOut.archivedCount + batchOut.mergedCount;
      }
    }
  }

  await savePalaceDigestReport({
    id: `pdig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    characterId,
    date: targetDate,
    platesUpdated,
    expiredStatesCount: totalExpiredStatesCount,
    dormantBoxesCount,
    tensionUpdatesCount,
    moodNote: latestMoodNote,
    summary: `${summaryPrefix}整理门牌 ${platesUpdated} 条 · 状态过期 ${totalExpiredStatesCount} 条 · 休眠盒 ${dormantBoxesCount} 个 · 牵挂/期盼流转 ${tensionUpdatesCount} 条`,
    createdAt: new Date().toISOString(),
  });

  await mirrorPalaceCoreToFloat(characterId).catch(() => {});
  return { success: true, platesUpdated, tensionUpdatesCount, latestMoodNote };
}

export async function runPalaceDailyAndDigestion(
  characterId: string,
  characterName: string,
  targetDate: string,
  opts?: { migrated?: boolean; skipLock?: boolean },
): Promise<{ success: boolean; error?: string; platesUpdated: number }> {
  if (!opts?.skipLock && !acquirePalaceLock(characterId, "digestion")) {
    return { success: false, error: "已有消化任务进行中", platesUpdated: 0 };
  }

  try {
    const cfg = loadPalaceConfig();
    const anchorIso = localEndOfDayIso(targetDate);
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return { success: false, error: "未配置记忆生成 API", platesUpdated: 0 };
    }

    // 1. 清理过期状态 + 休眠静默事件盒
    const expiredStatesCount = await expireOutdatedStates(characterId, anchorIso);
    const dormantBoxesCount = await markDormantBoxes(characterId, cfg.dormantDays, anchorIso);

    const charCtx = buildPalaceCharacterContext(characterId);
    const userName = getUserName(characterId);
    const embConfig = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    const hasEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));

    // 2. 当日第一人称日记（若不存在则生成）
    const existingDaily = await getPalaceDaily(characterId, targetDate);
    const allNodes = await loadPalaceNodes(characterId);
    const dayNodes = allNodes.filter((n) => n.date === targetDate);
    const dayTimeline = loadSourceTimeline(characterId, { date: targetDate, full: true });

    if (!existingDaily && (dayNodes.length > 0 || dayTimeline.length > 0)) {
      const mm = await buildMultimodalTimelineForMemory(
        dayTimeline.slice(-120),
        characterId,
        (entry) => formatTimelineEntryForSummarization(entry),
      );
      const nodesText = dayNodes.map((n) => `- ${n.content}`).join("\n");
      const todayMaterials = [
        nodesText ? `【今日已整理记忆片段】\n${nodesText}` : "",
        mm.eventsText ? `【今日对话记录】\n${mm.eventsText}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const coreMemory = await buildPalaceCoreMemoryContext(characterId);
      const dailyPrompt = renderPalacePrompt(
        cfg.prompts.daily || DEFAULT_PALACE_PROMPTS.daily,
        characterName,
        userName,
        {
          date: targetDate,
          persona: charCtx.persona,
          universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
          customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
          userPersona: charCtx.userPersona,
          coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
          todayMaterials,
        },
        anchorIso,
      );

      const dRes = await simpleLLMCallWithMediaFallback(apiConfig, dailyPrompt, mm.attachments, {
        temperature: 0.4,
        label: "记忆宫殿·每日日记",
      });

      pushPalaceFeedAudit({
        characterId,
        characterName,
        kind: "daily",
        sourceLabel: "每日日记",
        date: targetDate,
        prompt: dailyPrompt,
        response: dRes.content || dRes.error || "",
        model: apiConfig.defaultModel,
        usage: dRes.usage,
        ok: Boolean(dRes.content) && !dRes.wasTruncated,
        error: dRes.error,
      });

      if (!dRes.content) {
        return { success: false, error: dRes.error || "每日日记 API 调用失败", platesUpdated: 0 };
      }
      if (dRes.wasTruncated) {
        return { success: false, error: "每日日记输出疑似截断", platesUpdated: 0 };
      }
      const parsed = parseJsonSafe<DailyJson>(dRes.content);
      const content = parsed?.content?.trim();
      if (!content) {
        return { success: false, error: "每日日记输出非合法 JSON 或正文为空", platesUpdated: 0 };
      }
      const indexText = (parsed?.indexText || content.slice(0, 70)).trim();
      let contentEmbedding: number[] | undefined;
      let indexEmbedding: number[] | undefined;
      if (hasEmb && embConfig) {
        const [cEmb, iEmb] = await Promise.all([
          generateEmbedding(content, embConfig),
          generateEmbedding(indexText, embConfig),
        ]);
        if (cEmb) contentEmbedding = cEmb;
        if (iEmb) indexEmbedding = iEmb;
      }
      const daily: PalaceDaily = {
        id: `pday_${characterId}_${targetDate.replace(/-/g, "")}`,
        characterId,
        date: targetDate,
        content,
        indexText,
        emotion: {
          valence: clampNum(parsed?.emotion?.valence, -1, 1, 0),
          arousal: clampNum(parsed?.emotion?.arousal, 0, 1, 0.3),
        },
        moodSummary: parsed?.moodSummary?.trim(),
        contentEmbedding,
        indexEmbedding,
        migrated: opts?.migrated,
        createdAt: anchorIso,
        updatedAt: anchorIso,
      };
      await savePalaceDaily(daily);
    }

    // 3. 睡前认知消化：增量更新常驻门牌 + 日历锚点 + 阁楼/窗台状态机 + 报告
    const recentNodes = (dayNodes.length > 0 ? dayNodes : allNodes.slice(-8)).map(
      (n) => `[${n.date}] ${n.content}`,
    );
    const digestOut = await executeCognitiveDigestionPass({
      characterId,
      characterName,
      targetDate,
      anchorIso,
      apiConfig,
      userName,
      charCtx,
      recentNodes,
      expiredStatesCount,
      dormantBoxesCount,
    });
    if (!digestOut.success) {
      return { success: false, error: digestOut.error || "睡前认知消化失败", platesUpdated: 0 };
    }
    const { platesUpdated } = digestOut;

    // 日常跨天消化时顺便跑一次关联沉思 + 检查是否到达新月份/季/半年/年印象节点
    if (!opts?.migrated && recentNodes.length > 0) {
      await runPalaceDeepReflection(characterId, characterName, { recentLimit: 6 }).catch(() => {});
      await ensurePalaceImpressionsUpToDate(characterId, characterName).catch(() => {});
    }

    const st = loadPalaceCharacterState(characterId);
    st.lastDailyDate = targetDate;
    savePalaceCharacterState(st);

    return { success: true, platesUpdated };
  } finally {
    if (!opts?.skipLock) releasePalaceLock(characterId);
  }
}

/**
 * SullyOS 对齐：按轮数或手动触发「角色视角阶段消化 + 爱人第一人称挨个关联沉思」。
 * 不重生成当日日记、不覆盖跨日记录；适合每聊 N 轮（默认 50 轮）或手动点按梳理近期经历与连线。
 */
export async function runPalaceStageDigestionAndReflection(
  characterId: string,
  characterName: string,
): Promise<{
  success: boolean;
  error?: string;
  platesUpdated: number;
  linksAdded: number;
  communitiesCount: number;
}> {
  if (!acquirePalaceLock(characterId, "digestion")) {
    return { success: false, error: "已有消化或沉思任务进行中", platesUpdated: 0, linksAdded: 0, communitiesCount: 0 };
  }
  try {
    const cfg = loadPalaceConfig();
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return { success: false, error: "未配置记忆生成 API", platesUpdated: 0, linksAdded: 0, communitiesCount: 0 };
    }

    const targetDate = dateString(0);
    const anchorIso = new Date().toISOString();
    const expiredStatesCount = await expireOutdatedStates(characterId, anchorIso);
    const dormantBoxesCount = await markDormantBoxes(characterId, cfg.dormantDays, anchorIso);

    const allNodes = await loadPalaceNodes(characterId);
    const recentNodes = allNodes.slice(-30).map((n) => `[${n.date}] ${n.content}`);
    const charCtx = buildPalaceCharacterContext(characterId);
    const userName = getUserName(characterId);

    const digestOut = await executeCognitiveDigestionPass({
      characterId,
      characterName,
      targetDate,
      anchorIso,
      apiConfig,
      userName,
      charCtx,
      recentNodes,
      expiredStatesCount,
      dormantBoxesCount,
      summaryPrefix: "[阶段反刍与沉思] ",
    });
    if (!digestOut.success) {
      return {
        success: false,
        error: digestOut.error || "阶段消化失败",
        platesUpdated: 0,
        linksAdded: 0,
        communitiesCount: 0,
      };
    }

    const refRes = await runPalaceDeepReflection(characterId, characterName, { recentLimit: 10 });
    if (refRes.success) {
      const st = loadPalaceCharacterState(characterId);
      st.digestRoundCount = 0;
      savePalaceCharacterState(st);
    }

    return {
      success: refRes.success,
      error: refRes.error,
      platesUpdated: digestOut.platesUpdated,
      linksAdded: refRes.linksAdded,
      communitiesCount: refRes.communitiesCount,
    };
  } finally {
    releasePalaceLock(characterId);
  }
}

const dailyInFlight = new Set<string>();

/** 跨天自动为在用宫殿角色补写「昨天」的日记与消化。 */
export async function maybeTriggerPalaceDaily(
  characterId: string,
  characterName: string,
): Promise<void> {
  const today = dateString(0);
  const st = loadPalaceCharacterState(characterId);
  if (st.lastDailyCheckDate === today) return;
  if (dailyInFlight.has(characterId)) return;

  dailyInFlight.add(characterId);
  try {
    const timeline = loadSourceTimeline(characterId, { full: true });
    const recentFloor = dateString(-7);
    const dates = Array.from(
      new Set(
        timeline
          .map((e) => dateFromTimestamp(e.timestamp))
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= recentFloor && d < today),
      ),
    ).sort();

    let allOk = true;
    for (const d of dates) {
      const exists = await getPalaceDaily(characterId, d);
      if (!exists) {
        const res = await runPalaceDailyAndDigestion(characterId, characterName, d);
        if (!res.success) {
          allOk = false;
          const cur = loadPalaceCharacterState(characterId);
          cur.failedDailyDates = [
            ...cur.failedDailyDates.filter((x) => x.date !== d),
            { date: d, reason: res.error || "自动补写日记失败", at: new Date().toISOString() },
          ].slice(-30);
          savePalaceCharacterState(cur);
          break;
        }
      }
    }

    if (allOk) {
      const refreshed = loadPalaceCharacterState(characterId);
      refreshed.lastDailyCheckDate = today;
      refreshed.failedDailyDates = refreshed.failedDailyDates.filter((x) => !dates.includes(x.date));
      savePalaceCharacterState(refreshed);
    }
  } finally {
    dailyInFlight.delete(characterId);
  }
}

export interface PalaceTensionBatchProgress {
  doneBatches: number;
  totalBatches: number;
  archivedCount: number;
  mergedCount: number;
  clustersCount: number;
}

/**
 * 手动分批梳理当前角色的所有活跃（或用户勾选的 targetIds）阁楼牵挂与窗台期盼：
 * 1) 先补齐缺失的轻量向量（0 LLM 消耗）；
 * 2) 按同类别做向量 + 实体/关键词聚类，把跨月重复项尽量装进同一批；
 * 3) 为每批检索各自记下时间之后的相关事件盒与记忆片段；
 * 4) 支持暂停，任意一批报错立即停止绝不跳过。
 */
export async function runPalaceBatchTensionReview(
  characterId: string,
  characterName: string,
  opts?: {
    batchSize?: number;
    targetIds?: string[];
    shouldStop?: () => boolean;
    onProgress?: (progress: PalaceTensionBatchProgress) => Promise<void> | void;
  },
): Promise<{
  success: boolean;
  stopped?: boolean;
  error?: string;
  doneBatches: number;
  totalBatches: number;
  archivedCount: number;
  mergedCount: number;
  clustersCount: number;
}> {
  if (!acquirePalaceLock(characterId, "digestion")) {
    return {
      success: false,
      error: "已有消化任务进行中，请稍后再试",
      doneBatches: 0,
      totalBatches: 0,
      archivedCount: 0,
      mergedCount: 0,
      clustersCount: 0,
    };
  }

  try {
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return {
        success: false,
        error: "未配置记忆生成 API",
        doneBatches: 0,
        totalBatches: 0,
        archivedCount: 0,
        mergedCount: 0,
        clustersCount: 0,
      };
    }

    const [tensions, allNodes, allBoxes] = await Promise.all([
      loadPalaceTensions(characterId),
      loadPalaceNodes(characterId),
      loadPalaceBoxes(characterId),
    ]);

    const targetIdSet = opts?.targetIds?.length ? new Set(opts.targetIds) : null;
    const rawActiveList = tensions
      .filter((t) => t.status === "active" && (!targetIdSet || targetIdSet.has(t.id)))
      .slice()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    if (rawActiveList.length === 0) {
      return {
        success: true,
        doneBatches: 0,
        totalBatches: 0,
        archivedCount: 0,
        mergedCount: 0,
        clustersCount: 0,
      };
    }

    // 先补齐缺失向量（仅走向量模型，0 LLM 消耗），再按相似组归拢装批
    const { items: embeddedList } = await ensureTensionEmbeddings(rawActiveList);
    const clusters = clusterPalaceTensions(embeddedList);
    const clustersCount = clusters.filter((c) => c.items.length >= 2).length;

    const batchSize = Math.max(10, Math.min(40, opts?.batchSize ?? TENSION_REVIEW_BATCH_SIZE));
    const packedBatches = packClustersIntoBatches(clusters, batchSize);
    const totalBatches = packedBatches.length;
    const targetDate = dateString(0);
    const anchorIso = new Date().toISOString();
    const charCtx = buildPalaceCharacterContext(characterId);
    const coreMemory = await buildPalaceCoreMemoryContext(characterId);
    const userName = getUserName(characterId);

    let doneBatches = 0;
    let archivedCount = 0;
    let mergedCount = 0;

    for (let i = 0; i < totalBatches; i++) {
      if (opts?.shouldStop?.()) {
        return {
          success: true,
          stopped: true,
          doneBatches,
          totalBatches,
          archivedCount,
          mergedCount,
          clustersCount,
        };
      }
      const packed = packedBatches[i];
      const batch = packed.map((x) => x.item);
      const clusterLabels = new Map<string, string>();
      for (const p of packed) {
        if (p.clusterLabel) clusterLabels.set(p.item.id, p.clusterLabel);
      }
      const relatedContextText = buildRelatedContextForTensionBatch(batch, allNodes, allBoxes);
      const out = await reviewPalaceTensionBatch({
        characterId,
        characterName,
        userName,
        targetDate,
        anchorIso,
        apiConfig,
        charCtx,
        coreMemory,
        batch,
        clusterLabels,
        relatedContextText,
        allowDuplicateMerge: true,
      });

      if (!out.ok) {
        return {
          success: false,
          error: `第 ${i + 1}/${totalBatches} 批梳理暂停（未跳过）：${out.error || "未知错误"}`,
          doneBatches,
          totalBatches,
          archivedCount,
          mergedCount,
          clustersCount,
        };
      }

      doneBatches += 1;
      archivedCount += out.archivedCount;
      mergedCount += out.mergedCount;
      await opts?.onProgress?.({ doneBatches, totalBatches, archivedCount, mergedCount, clustersCount });
    }

    return {
      success: true,
      doneBatches,
      totalBatches,
      archivedCount,
      mergedCount,
      clustersCount,
    };
  } finally {
    releasePalaceLock(characterId);
  }
}

type FullStateReviewJson = {
  expiredIndices?: number[];
  refined?: Array<{ idx?: number; state?: string }>;
  note?: string;
};

/**
 * 全量审视沉淀当前活跃时效状态（只归档为 expired 或温和精简，绝不物理删除）：
 * 把全部活跃（或用户勾选的 targetIds）条目一次性编号呈现给模型，
 * 以便看清跨多天迁移回放中反复自我强化的规律与过时/重复状态。
 */
export async function runPalaceFullStateReview(
  characterId: string,
  characterName: string,
  opts?: { targetIds?: string[] },
): Promise<{
  success: boolean;
  error?: string;
  totalReviewed: number;
  archivedCount: number;
  refinedCount: number;
  note?: string;
}> {
  if (!acquirePalaceLock(characterId, "digestion")) {
    return {
      success: false,
      error: "已有消化任务进行中，请稍后再试",
      totalReviewed: 0,
      archivedCount: 0,
      refinedCount: 0,
    };
  }

  try {
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return {
        success: false,
        error: "未配置记忆生成 API",
        totalReviewed: 0,
        archivedCount: 0,
        refinedCount: 0,
      };
    }

    const states = await loadPalaceStates(characterId);
    const targetIdSet = opts?.targetIds?.length ? new Set(opts.targetIds) : null;
    const targets = states
      .filter((s) => s.status === "active" && (!targetIdSet || targetIdSet.has(s.id)))
      .slice()
      .sort((a, b) => a.validFrom.localeCompare(b.validFrom));

    if (targets.length === 0) {
      return {
        success: true,
        totalReviewed: 0,
        archivedCount: 0,
        refinedCount: 0,
        note: "当前没有需要审视沉淀的活跃时效状态。",
      };
    }

    const targetDate = dateString(0);
    const anchorIso = new Date().toISOString();
    const userName = getUserName(characterId);
    const statesList = targets
      .map((s, i) => {
        const from = dateFromTimestamp(s.validFrom);
        const until = s.validUntil ? dateFromTimestamp(s.validUntil) : "无";
        return `#${i + 1} [记录于 ${from} | 到期 ${until}] 【${s.entity}】${s.state}`;
      })
      .join("\n");

    const prompt = renderPalacePrompt(
      `你是 {{char}}。今天是 {{date}}（{{weekday}}）。下面是目前仍标为「生效中」的全部时效状态（共 {{totalCount}} 条）。

背景说明：其中不少记录是在回放历史对话迁移时产生的——过去的对话发生当时并不存在这些状态，因此把历史里的正常互动或小失误当成「反复违背状态」来不断叠加计数和自我批判，是迁移回放造成的自我强化，并没有实际意义。

【当前全部活跃状态（按时间排列）】
{{statesList}}

请从全局审视整份列表，区分哪些该归档、哪些仍值得留在「生效中」：
1. 标入 expiredIndices（转为已到期归档，不会删除）：
   - 已经结束、恢复或过时的旧状况；
   - 彼此重复的旧版本（只保留最准确的一条，其余归档）；
   - 把普通打趣、小口误或历史回放当成严肃禁令、自我批判反复强化的条目（尤其是 {{user}} 未提出异议、后续也没有再提起的）。
2. 若某条确实还在持续，但之前被写得过于臃肿或自责，可在 refined 里把它改回一句简短平实的第一人称近况（不需要改的不用输出）。
3. 仍在自然持续的近期状况保持活跃即可，不要放进 expiredIndices。

请严格只输出 JSON：
{
  "expiredIndices": [1, 2, 5],
  "refined": [
    { "idx": 12, "state": "简短平实的第一人称近况" }
  ],
  "note": "简短说明本次识别出哪些反复自我强化或过时的情况并已归档"
}`,
      characterName,
      userName,
      {
        date: targetDate,
        totalCount: String(targets.length),
        statesList,
      },
      anchorIso,
    );

    const res = await simpleLLMCall(
      apiConfig,
      [{ role: "user", content: prompt }],
      { temperature: 0.25, label: "记忆宫殿·全量审视沉淀活跃状态" },
    );

    pushPalaceFeedAudit({
      characterId,
      characterName,
      kind: "digestion",
      sourceLabel: targetIdSet ? "审视沉淀选中活跃状态" : "全量审视沉淀活跃状态",
      date: targetDate,
      prompt,
      response: res.content || res.error || "",
      model: apiConfig.defaultModel,
      usage: res.usage,
      ok: Boolean(res.content) && !res.wasTruncated,
      error: res.error,
    });

    if (!res.content) {
      return {
        success: false,
        error: res.error || "全量审视沉淀 API 调用失败",
        totalReviewed: targets.length,
        archivedCount: 0,
        refinedCount: 0,
      };
    }
    if (res.wasTruncated) {
      return {
        success: false,
        error: "全量审视沉淀输出疑似截断，未修改任何条目",
        totalReviewed: targets.length,
        archivedCount: 0,
        refinedCount: 0,
      };
    }

    const parsed = parseJsonSafe<FullStateReviewJson>(res.content);
    if (!parsed) {
      return {
        success: false,
        error: "全量审视沉淀输出非合法 JSON，未修改任何条目",
        totalReviewed: targets.length,
        archivedCount: 0,
        refinedCount: 0,
      };
    }

    const expiredSet = new Set<number>();
    for (const rawIdx of parsed.expiredIndices ?? []) {
      const idx = Number(rawIdx);
      if (Number.isInteger(idx) && idx >= 1 && idx <= targets.length) {
        expiredSet.add(idx - 1);
      }
    }

    const refinedMap = new Map<number, string>();
    for (const r of parsed.refined ?? []) {
      const idx = Number(r?.idx);
      const nextText = typeof r?.state === "string" ? r.state.trim() : "";
      if (Number.isInteger(idx) && idx >= 1 && idx <= targets.length && nextText && !expiredSet.has(idx - 1)) {
        refinedMap.set(idx - 1, nextText);
      }
    }

    const toSave = [];
    for (const i of expiredSet) {
      const item = targets[i];
      if (item && item.status === "active") {
        toSave.push({ ...item, status: "expired" as const, updatedAt: anchorIso });
      }
    }
    let refinedCount = 0;
    for (const [i, nextText] of refinedMap.entries()) {
      const item = targets[i];
      if (item && item.state.trim() !== nextText) {
        toSave.push({ ...item, state: nextText, updatedAt: anchorIso });
        refinedCount += 1;
      }
    }

    if (toSave.length > 0) {
      await savePalaceStates(toSave);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    }

    return {
      success: true,
      totalReviewed: targets.length,
      archivedCount: expiredSet.size,
      refinedCount,
      note: parsed.note?.trim() || undefined,
    };
  } finally {
    releasePalaceLock(characterId);
  }
}

type PlateReviewJson = {
  ops?: Array<{
    action?: "update" | "demote";
    idx?: number;
    text?: string;
    reason?: string;
  }>;
  note?: string;
};

const PLATE_REVIEW_ROOM_LABELS: Record<PalacePlateRoom, string> = {
  user: "关于你（user）",
  self: "关于我（self）",
  bond: "我们之间（bond）",
  shared_jokes: "共同梗与约定（shared_jokes）",
};

/**
 * 审视精简当前四块常驻门牌：
 * - 把混入大量具体日期与事件流水账的条文提炼回长期稳定结论；
 * - 把纯一次性事件记录或重复条文降级移入可检索归档节点（不物理删除）；
 * - 改动前自动生成核心门牌快照，随时可一键回滚，并严格跳过已锁定条文。
 */
export async function runPalacePlateReview(
  characterId: string,
  characterName: string,
): Promise<{
  success: boolean;
  error?: string;
  totalReviewed: number;
  updatedCount: number;
  demotedCount: number;
  note?: string;
}> {
  if (!acquirePalaceLock(characterId, "digestion")) {
    return {
      success: false,
      error: "已有消化任务进行中，请稍后再试",
      totalReviewed: 0,
      updatedCount: 0,
      demotedCount: 0,
    };
  }

  try {
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return {
        success: false,
        error: "未配置记忆生成 API",
        totalReviewed: 0,
        updatedCount: 0,
        demotedCount: 0,
      };
    }

    const plates = await loadPalacePlates(characterId);
    const indexedEntries: Array<{
      idx: number;
      room: PalacePlateRoom;
      id: string;
      text: string;
      locked: boolean;
      pinned: boolean;
    }> = [];
    const sections: string[] = [];

    for (const room of PLATE_ROOMS) {
      const found = plates.find((p) => p.room === room);
      const entries = found?.entries ?? [];
      if (entries.length === 0) continue;
      const lines: string[] = [];
      for (const entry of entries) {
        const idx = indexedEntries.length + 1;
        indexedEntries.push({
          idx,
          room,
          id: entry.id,
          text: entry.text,
          locked: Boolean(entry.locked),
          pinned: Boolean(entry.pinned),
        });
        const flags: string[] = [];
        if (entry.locked) flags.push("已锁定");
        if (entry.pinned) flags.push("置顶");
        flags.push(`${entry.text.length}字`);
        lines.push(`#${idx} [${flags.join(" / ")}] ${entry.text}`);
      }
      sections.push(`### ${PLATE_REVIEW_ROOM_LABELS[room]}\n${lines.join("\n")}`);
    }

    if (indexedEntries.length === 0) {
      return {
        success: true,
        totalReviewed: 0,
        updatedCount: 0,
        demotedCount: 0,
        note: "当前暂无常驻门牌条目。",
      };
    }

    const targetDate = dateString(0);
    const anchorIso = new Date().toISOString();
    const userName = getUserName(characterId);
    const charCtx = buildPalaceCharacterContext(characterId);

    const prompt = renderPalacePrompt(
      `你是 {{char}}。今天是 {{date}}（{{weekday}}）。现在请你把四块常驻门牌从头审视一遍，做一次精简梳理。
请以 {{char}} 自己的第一人称（「我」）来写；提到 {{user}} 时，按平时习惯自然称呼（直呼 {{user}} 的名字、称「你」或「TA」都可以）。

【我是谁】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}

【当前四块常驻门牌（按房间列出，每条前有编号）】
{{platesList}}

分工说明：
- 常驻门牌每轮聊天都会直接注入，用来存放**长期稳定的认知结论**（性格习惯、稳定偏好、相处默契、固定共同梗），每条尽量简洁凝练（约 75~200 字）。
- 具体某天发生了什么、带日期的事件流水账，本就由事件盒和记忆节点负责按需召回；重要纪念日由日历锚点记录；短期变动由时效状态板记录。

请审视所有未锁定（未标 已锁定）的条文，只对需要整理的部分输出操作（已经简洁准确的条文无需输出，系统会原样保留）：
1. **update（提炼精简）**：如果某条门牌里夹杂了大量具体日期、事件经过或不断追加的细节，抽取出背后长期成立的核心认知，改写成简洁自然的第一人称稳定结论（约 75~200 字）；如果同房间有两条意思高度重合，可合并保留其中一条，并把另一条 demote。
2. **demote（降级归档）**：如果某条本质上只是一次性的具体事件记录、已经过时的阶段性细节，或已被合并进另一条，请将其降级移入归档（系统会转存到可检索档案库，且修改前会自动保存门牌快照，不会丢失历史）。

请严格只输出 JSON：
{
  "ops": [
    { "action": "update", "idx": 3, "text": "提炼后的简洁第一人称稳定认知（约75~200字）" },
    { "action": "demote", "idx": 7, "reason": "简短说明归档原因（如：属具体事件记录，应由事件盒承载 / 与 #3 重复）" }
  ],
  "note": "简短说明本次精简了哪些事件堆砌或重复条文"
}`,
      characterName,
      userName,
      {
        date: targetDate,
        persona: charCtx.persona,
        universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
        customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
        userPersona: charCtx.userPersona,
        platesList: sections.join("\n\n"),
      },
      anchorIso,
    );

    const res = await simpleLLMCall(
      apiConfig,
      [{ role: "user", content: prompt }],
      { temperature: 0.25, label: "记忆宫殿·审视精简门牌" },
    );

    pushPalaceFeedAudit({
      characterId,
      characterName,
      kind: "digestion",
      sourceLabel: "审视精简常驻门牌",
      date: targetDate,
      prompt,
      response: res.content || res.error || "",
      model: apiConfig.defaultModel,
      usage: res.usage,
      ok: Boolean(res.content) && !res.wasTruncated,
      error: res.error,
    });

    if (!res.content) {
      return {
        success: false,
        error: res.error || "门牌审视精简 API 调用失败",
        totalReviewed: indexedEntries.length,
        updatedCount: 0,
        demotedCount: 0,
      };
    }
    if (res.wasTruncated) {
      return {
        success: false,
        error: "门牌审视精简输出疑似截断，未修改任何条文",
        totalReviewed: indexedEntries.length,
        updatedCount: 0,
        demotedCount: 0,
      };
    }

    const parsed = parseJsonSafe<PlateReviewJson>(res.content);
    if (!parsed) {
      return {
        success: false,
        error: "门牌审视精简输出非合法 JSON，未修改任何条文",
        totalReviewed: indexedEntries.length,
        updatedCount: 0,
        demotedCount: 0,
      };
    }

    const plateOps: PlateIncrementalOp[] = [];
    const seenIdx = new Set<number>();
    for (const op of parsed.ops ?? []) {
      const idx = Number(op?.idx);
      if (!Number.isInteger(idx) || idx < 1 || idx > indexedEntries.length || seenIdx.has(idx)) continue;
      const item = indexedEntries[idx - 1];
      if (!item || item.locked) continue;

      if (op.action === "demote") {
        seenIdx.add(idx);
        plateOps.push({
          action: "demote",
          room: item.room,
          targetId: item.id,
          reason: typeof op.reason === "string" && op.reason.trim() ? op.reason.trim() : "门牌审视精简归档",
        });
      } else if (op.action === "update") {
        const nextText = typeof op.text === "string" ? op.text.trim() : "";
        if (nextText && nextText !== item.text.trim()) {
          seenIdx.add(idx);
          plateOps.push({
            action: "update",
            room: item.room,
            targetId: item.id,
            text: nextText,
          });
        }
      }
    }

    if (plateOps.length === 0) {
      return {
        success: true,
        totalReviewed: indexedEntries.length,
        updatedCount: 0,
        demotedCount: 0,
        note: parsed.note?.trim() || "当前门牌条目均已较简洁，无需调整。",
      };
    }

    const evo = await applyIncrementalPlateEvolution({
      characterId,
      date: targetDate,
      nowIso: anchorIso,
      reason: "plate_review",
      plateOps,
    });

    return {
      success: true,
      totalReviewed: indexedEntries.length,
      updatedCount: evo.updated,
      demotedCount: evo.demoted,
      note: parsed.note?.trim() || undefined,
    };
  } finally {
    releasePalaceLock(characterId);
  }
}
