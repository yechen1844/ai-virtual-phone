// lib/memory-palace/digestion.ts
// 记忆宫殿 · 每日日记与睡前认知消化（Cognitive Digestion）。
// 完成四件事：
//   1) 清理过期的时效状态板 & 把长期安静的事件盒转入休眠
//   2) 生成当日第一人称日记（双向量化）
//   3) 更新四块常驻门牌（合并演化，保留首次得知时间与印证次数）
//   4) 推动阁楼（心结）与窗台（期盼）状态机 + 刷新心境独白

import { simpleLLMCall, simpleLLMCallWithMediaFallback } from "../api-helpers";
import { generateEmbedding, keywordOverlapRatio, resolveEmbeddingModel } from "../memory-embedding";
import { buildMultimodalTimelineForMemory } from "../memory-multimodal";
import { formatTimelineEntryForSummarization } from "../short-term-assembler";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadSourceTimeline } from "../complex-memory/source";
import {
  acquirePalaceLock,
  acquirePalaceLockToken,
  getPalaceRingBuffer,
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
  loadPalaceDailies,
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
  PalaceEventBox,
  PalaceNode,
  PalacePlateRoom,
  PalaceStateItem,
  PalaceTensionItem,
  PalaceTensionStatus,
} from "./types";
import {
  clampNum,
  dateFromTimestamp,
  dateString,
  getUserName,
  localEndOfDayIso,
  normalizeEntityKey,
  parseJsonSafe,
} from "./utils";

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
    ? `\n2. 若本批中有多条表达同一件事的重复活跃条目（尤其是同一个 cluster 内的条目），请在 duplicateMerges 中保留一条作为 keepId（如需融合细节可填一句简短的 {{char}} 第一人称 mergedText，不写长篇流水账，否则留空沿用原句），其余重复项填入 archiveIds 归并收起（系统会自动保留最早记录日期与合并后的关联实体）。`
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
1. 结合当前日期、记录日期、近期生活近况与相关后续经历审视活跃条目：把切实已释怀（resolved）、已实现（fulfilled）、已落空（disappointed），以及已经淡化或本质上只是早年一次性小事、早已翻篇的条目输出状态标记（如 faded）归档；真正放在心底的长期牵挂与共同期盼（哪怕一时难以实现）继续保持活跃，无需输出。${mergeInstruction}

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
      if (!keeper || keeper.status !== "active") continue;
      let earliestCreated = keeper.createdAt;
      const mergedEntities = new Set(keeper.relatedEntities);
      let anyArchivedInGroup = false;

      for (const dupId of grp.archiveIds) {
        if (!dupId || dupId === keeper.id) continue;
        const dup = batchMap.get(dupId);
        if (!dup || dup.status !== "active" || dup.kind !== keeper.kind) continue;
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
  todayChatText?: string;
  skipStatesReview?: boolean;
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
    todayChatText = "",
    skipStatesReview = false,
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
    const platesObj: Partial<
      Record<PalacePlateRoom, Array<{ id: string; text: string; locked?: boolean; pinned?: boolean }>>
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
    const digestStateChunk = skipStatesReview ? [] : activeStates.slice(0, 30);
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
            ? anchors.map((a) => `- ${a.monthDay} ${a.title}: ${a.summary}`).join("\n")
            : "（暂无已登记的重要日历锚点）",
        activeStatesJson: skipStatesReview
          ? "（今日活跃状态由独立的全量状态审视环节专门处理，此处无需输出 stateDecisions）"
          : digestStateChunk.length > 0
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
        todayChat: todayChatText ? `\n【今日完整聊天记录】\n${todayChatText}` : "",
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
      const seenTensionIds = new Set<string>();
      const updatedTensions: PalaceTensionItem[] = [];
      for (const dec of parsed.tensionDecisions) {
        if (!dec.id || seenTensionIds.has(dec.id) || !dec.status || !ARCHIVABLE_TENSION_STATUSES.has(dec.status)) continue;
        seenTensionIds.add(dec.id);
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
      const seenStateIds = new Set<string>();
      const updatedStates = [];
      for (const dec of parsed.stateDecisions) {
        if (!dec.id || seenStateIds.has(dec.id) || (dec.status !== "expired" && dec.status !== "suspended")) continue;
        seenStateIds.add(dec.id);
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

    // 若活跃牵挂/期盼超过单批 30 条，先按相似簇归拢，再附带近期日记与相关后续经历逐批审视完
    if (activeTensions.length > TENSION_REVIEW_BATCH_SIZE) {
      const [allNodesForCtx, allBoxesForCtx, allDailiesForCtx] = await Promise.all([
        loadPalaceNodes(characterId),
        loadPalaceBoxes(characterId),
        loadPalaceDailies(characterId),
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
          allDailiesForCtx,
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
  opts?: { migrated?: boolean; skipLock?: boolean; onPhase?: (phase: string) => void },
): Promise<{ success: boolean; error?: string; platesUpdated: number }> {
  const lockToken = opts?.skipLock ? null : acquirePalaceLockToken(characterId, "digestion");
  if (!opts?.skipLock && !lockToken) {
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
    let savedDailyForDigest: PalaceDaily | null = existingDaily ?? null;
    const allNodes = await loadPalaceNodes(characterId);
    const dayNodes = allNodes.filter((n) => n.date === targetDate);
    const dayTimeline = loadSourceTimeline(characterId, { date: targetDate, full: true });

    if (!existingDaily && (dayNodes.length > 0 || dayTimeline.length > 0)) {
      opts?.onPhase?.(`${targetDate} · 正在准备当日对话与附图`);
      const mm = await buildMultimodalTimelineForMemory(
        dayTimeline,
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

      opts?.onPhase?.(`${targetDate} · 正在调用模型撰写每日日记`);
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
        digested: false,
        createdAt: anchorIso,
        updatedAt: anchorIso,
      };
      await savePalaceDaily(daily);
      savedDailyForDigest = daily;
    }

    // 3. 睡前认知消化：增量更新常驻门牌 + 日历锚点 + 阁楼/窗台状态机 + 报告（附当日聊天纯文本）
    opts?.onPhase?.(`${targetDate} · 正在睡前认知消化`);
    const nonArchivedNodes = allNodes.filter((n) => !n.tags.includes("核心归档"));
    const recentNodes = (dayNodes.length > 0 ? dayNodes : nonArchivedNodes.slice(-8)).map(
      (n) => `[${n.date}] ${n.content}`,
    );
    const dayChatPlainText = dayTimeline
      .map((entry) => formatTimelineEntryForSummarization(entry))
      .join("\n");
    const digestOut = await executeCognitiveDigestionPass({
      characterId,
      characterName,
      targetDate,
      anchorIso,
      apiConfig,
      userName,
      charCtx,
      recentNodes,
      todayChatText: dayChatPlainText,
      skipStatesReview: true,
      expiredStatesCount,
      dormantBoxesCount,
    });
    if (!digestOut.success) {
      return { success: false, error: digestOut.error || "睡前认知消化失败", platesUpdated: 0 };
    }
    const { platesUpdated } = digestOut;

    // 4. 每日结束独立 1 次调用：结合今日完整聊天记录全量审视当前活跃时效状态（选项 A）
    if (dayChatPlainText.trim()) {
      opts?.onPhase?.(`${targetDate} · 正在每日终局全量状态审视`);
      const stateRevOut = await executeEndOfDayStateReviewPass({
        characterId,
        characterName,
        targetDate,
        anchorIso,
        apiConfig,
        userName,
        charCtx,
        todayChatText: dayChatPlainText,
        upToDate: opts?.migrated ? targetDate : undefined,
      });
      if (!stateRevOut.success) {
        return { success: false, error: stateRevOut.error || "每日终局全量状态审视失败", platesUpdated };
      }
    }

    // 日常跨天消化时顺便跑一次关联沉思 + 检查是否到达新月份/季/半年/年印象节点
    if (!opts?.migrated && recentNodes.length > 0) {
      await runPalaceDeepReflection(characterId, characterName, { recentLimit: 6, skipLock: true }).catch(() => {});
      await ensurePalaceImpressionsUpToDate(characterId, characterName).catch(() => {});
    }

    if (savedDailyForDigest && savedDailyForDigest.digested === false) {
      await savePalaceDaily({
        ...savedDailyForDigest,
        digested: true,
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
    }

    const st = loadPalaceCharacterState(characterId);
    st.lastDailyDate = targetDate;
    st.failedDailyDates = st.failedDailyDates.filter((x) => x.date !== targetDate);
    savePalaceCharacterState(st);

    return { success: true, platesUpdated };
  } finally {
    if (lockToken) releasePalaceLock(characterId, lockToken);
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
  const stageLockToken = acquirePalaceLockToken(characterId, "digestion");
  if (!stageLockToken) {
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
    const recentNodes = allNodes
      .filter((n) => !n.tags.includes("核心归档"))
      .slice(-30)
      .map((n) => `[${n.date}] ${n.content}`);
    const ring = getPalaceRingBuffer(characterId);
    const unextractedTimeline = loadSourceTimeline(characterId, {
      afterTimestamp: ring.watermarkTimestamp ?? undefined,
      full: true,
    }).slice(-120);
    const unextractedChatText = unextractedTimeline
      .map((entry) => formatTimelineEntryForSummarization(entry))
      .join("\n");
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
      todayChatText: unextractedChatText,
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

    const refRes = await runPalaceDeepReflection(characterId, characterName, { recentLimit: 10, skipLock: true });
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
    releasePalaceLock(characterId, stageLockToken);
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
      if (!exists || exists.digested === false) {
        let res: { success: boolean; error?: string; platesUpdated: number };
        try {
          res = await runPalaceDailyAndDigestion(characterId, characterName, d);
        } catch (err) {
          res = {
            success: false,
            error: err instanceof Error ? err.message : String(err || "自动补写日记异常"),
            platesUpdated: 0,
          };
        }
        if (!res.success) {
          allOk = false;
          const cur = loadPalaceCharacterState(characterId);
          cur.failedDailyDates = [
            ...cur.failedDailyDates.filter((x) => x.date !== d),
            { date: d, reason: res.error || "自动补写日记失败", at: new Date().toISOString() },
          ].slice(-30);
          savePalaceCharacterState(cur);
          // 某一天失败只记入失败清单，不阻断后续正常日期的日记生成
          continue;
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

    const [tensions, allNodes, allBoxes, allDailies] = await Promise.all([
      loadPalaceTensions(characterId),
      loadPalaceNodes(characterId),
      loadPalaceBoxes(characterId),
      loadPalaceDailies(characterId),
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
      const relatedContextText = buildRelatedContextForTensionBatch(
        batch,
        allNodes,
        allBoxes,
        allDailies,
      );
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

const STATE_DIVISION_NOTE = `职责分工说明：
- 时效状态板只保留**单一、简短、客观的短期现实变动**（如近期出行/放假、生病忌口、常去地点停业、阶段性在忙的事）；
- 心理与情感层面的牵挂/心结（阁楼）和两人的小约定/期盼（窗台）另有阁楼与窗台专门负责；具体事件经过由事件盒承载，长期稳定认知由门牌承载。`;

/** 为一批待审视活跃状态从已建好的事件盒、记忆片段与日记里捞出各自记录日期之后的后续证据（0 LLM 消耗）。 */
function buildRelatedEvidenceForStatesBatch(
  batch: PalaceStateItem[],
  allNodes: PalaceNode[],
  allBoxes: PalaceEventBox[],
  allDailies: PalaceDaily[],
): string {
  if (batch.length === 0) return "（暂无相关后续记录）";

  const stateMatchers = batch.map((s) => {
    const startDate = dateFromTimestamp(s.validFrom);
    const keySet = new Set<string>();
    const addKey = (raw: string) => {
      const k = normalizeEntityKey(raw);
      if (k.length >= 2) keySet.add(k);
    };
    addKey(s.entity);
    s.affects.forEach(addKey);
    s.triggerKeywords.forEach(addKey);
    return {
      startDate,
      queryText: `${s.entity} ${s.state.slice(0, 120)}`,
      keys: [...keySet],
    };
  });

  const earliestDate = stateMatchers.reduce(
    (min, m) => (m.startDate < min ? m.startDate : min),
    stateMatchers[0].startDate,
  );

  const scored: Array<{ date: string; score: number; line: string; dedupKey: string }> = [];

  for (const box of allBoxes) {
    const boxDate = dateFromTimestamp(box.lastActiveAt || box.updatedAt);
    if (boxDate < earliestDate) continue;
    const boxHay = normalizeEntityKey(`${box.title} ${box.entities.join(" ")} ${box.tags.join(" ")} ${box.summary.slice(0, 220)}`);
    let best = 0;
    for (const m of stateMatchers) {
      if (boxDate < m.startDate) continue;
      let sc = 0;
      for (const k of m.keys) {
        if (boxHay.includes(k)) sc += 0.35;
      }
      sc += keywordOverlapRatio(m.queryText, `${box.title} ${box.summary.slice(0, 180)}`) * 0.8;
      if (sc > best) best = sc;
    }
    if (best >= 0.32) {
      scored.push({
        date: boxDate,
        score: best + 0.1,
        dedupKey: `box:${box.id}`,
        line: `- [事件盒 ${boxDate}] 【${box.title}】${box.summary.slice(0, 180)}`,
      });
    }
  }

  for (const node of allNodes) {
    if (node.tags.includes("核心归档")) continue;
    if (node.date < earliestDate) continue;
    const nodeHay = normalizeEntityKey(`${node.indexText} ${node.entities.join(" ")} ${node.content.slice(0, 200)}`);
    let best = 0;
    for (const m of stateMatchers) {
      if (node.date < m.startDate) continue;
      let sc = 0;
      for (const k of m.keys) {
        if (nodeHay.includes(k)) sc += 0.32;
      }
      sc += keywordOverlapRatio(m.queryText, `${node.indexText} ${node.content.slice(0, 160)}`) * 0.75;
      if (sc > best) best = sc;
    }
    if (best >= 0.34) {
      scored.push({
        date: node.date,
        score: best,
        dedupKey: `node:${node.id}`,
        line: `- [记忆片段 ${node.date}] ${node.content.slice(0, 170)}`,
      });
    }
  }

  for (const daily of allDailies) {
    if (daily.date < earliestDate) continue;
    const dailyHay = normalizeEntityKey(`${daily.indexText} ${daily.content.slice(0, 320)}`);
    let best = 0;
    for (const m of stateMatchers) {
      if (daily.date < m.startDate) continue;
      let sc = 0;
      for (const k of m.keys) {
        if (dailyHay.includes(k)) sc += 0.3;
      }
      sc += keywordOverlapRatio(m.queryText, `${daily.indexText} ${daily.content.slice(0, 240)}`) * 0.7;
      if (sc > best) best = sc;
    }
    if (best >= 0.36) {
      scored.push({
        date: daily.date,
        score: best - 0.05,
        dedupKey: `daily:${daily.id}`,
        line: `- [日记 ${daily.date}] ${daily.content.slice(0, 200)}`,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const it of scored) {
    if (picked.length >= 26) break;
    if (seen.has(it.dedupKey)) continue;
    seen.add(it.dedupKey);
    picked.push(it.line);
  }
  return picked.length > 0 ? picked.join("\n") : "（未检索到直接匹配的后续事件盒或片段，请结合日期与近期日记判断）";
}

/** 内部共用：每日结束时独立 1 次调用，对照今日完整聊天记录全量审视当前活跃时效状态（只做归档判断，不改写正文）。 */
async function executeEndOfDayStateReviewPass(params: {
  characterId: string;
  characterName: string;
  targetDate: string;
  anchorIso: string;
  apiConfig: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>>;
  userName: string;
  charCtx: ReturnType<typeof buildPalaceCharacterContext>;
  todayChatText: string;
  upToDate?: string;
}): Promise<{
  success: boolean;
  error?: string;
  totalReviewed: number;
  archivedCount: number;
  refinedCount: number;
  note?: string;
}> {
  const {
    characterId,
    characterName,
    targetDate,
    anchorIso,
    apiConfig,
    userName,
    charCtx,
    todayChatText,
    upToDate,
  } = params;

  const [states, coreMemory] = await Promise.all([
    loadPalaceStates(characterId),
    buildPalaceCoreMemoryContext(characterId),
  ]);

  const targets = states
    .filter((s) => {
      if (s.status !== "active") return false;
      if (s.validUntil && s.validUntil < anchorIso) return false;
      if (upToDate && dateFromTimestamp(s.validFrom) > upToDate) return false;
      return true;
    })
    .slice()
    .sort((a, b) => a.validFrom.localeCompare(b.validFrom));

  if (targets.length === 0) {
    return { success: true, totalReviewed: 0, archivedCount: 0, refinedCount: 0 };
  }

  const statesList = targets
    .map((s, i) => {
      const from = dateFromTimestamp(s.validFrom);
      const until = s.validUntil ? dateFromTimestamp(s.validUntil) : "无";
      return `#${i + 1} [记录于 ${from} | 到期 ${until}] 【${s.entity}】${s.state}`;
    })
    .join("\n");

  const prompt = renderPalacePrompt(
    `从现在起，你是 {{char}}。今天是 {{date}}（{{weekday}}）。在今天结束之际，请你结合今天的完整聊天记录，把目前仍标为「生效中」的全部时效状态（共 {{totalCount}} 条）完整审视一遍。
请以 {{char}} 自己的第一人称（「我」）判断；提到 {{user}} 时，按平时习惯自然称呼。

【我是谁（人设、绑定预设与一路相伴的核心记忆）】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【当前全部活跃时效状态（按记录时间排列）】
{{statesList}}

【今日（{{date}}）完整聊天记录】
{{todayChat}}

${STATE_DIVISION_NOTE}

审视准则（本次只做归档判断，不修改条文正文，归档后仍保留在历史库中不会删除）：
1. 标入 expiredIndices（转为已到期归档）：
   - 今天聊天里已经结束、解决、恢复，或从今天的日常互动能看出早已翻篇的旧状况；
   - 表达同一件事的重复旧条目（保留最新最准的一条，其余归档）；
   - 本身属于具体事件经过（事件盒已有）、长期稳定认知（门牌已有）或心理情感牵挂与约定（阁楼/窗台专门负责），不需要占着短期客观状态板的条目。
2. 仍在自然持续的近期客观状况保持活跃即可，不用输出。

请严格只输出 JSON（不要额外解释）：
{
  "expiredIndices": [2, 5],
  "note": "一句简短记录：结合今日聊天归档了哪些已结束的状态"
}`,
    characterName,
    userName,
    {
      date: targetDate,
      totalCount: String(targets.length),
      persona: charCtx.persona,
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      statesList,
      todayChat: todayChatText,
    },
    anchorIso,
  );

  const res = await simpleLLMCall(
    apiConfig,
    [{ role: "user", content: prompt }],
    { temperature: 0.25, label: "记忆宫殿·每日终局状态审视" },
  );

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: "digestion",
    sourceLabel: "每日终局全量状态审视",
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
      error: res.error || "每日终局全量状态审视 API 调用失败",
      totalReviewed: targets.length,
      archivedCount: 0,
      refinedCount: 0,
    };
  }
  if (res.wasTruncated) {
    return {
      success: false,
      error: "每日终局全量状态审视输出疑似截断，未修改任何条目",
      totalReviewed: targets.length,
      archivedCount: 0,
      refinedCount: 0,
    };
  }

  const parsed = parseJsonSafe<FullStateReviewJson>(res.content);
  if (!parsed) {
    return {
      success: false,
      error: "每日终局全量状态审视输出非合法 JSON，未修改任何条目",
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

  const toSave = [];
  for (const i of expiredSet) {
    const item = targets[i];
    if (item && item.status === "active") {
      toSave.push({ ...item, status: "expired" as const, updatedAt: anchorIso });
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
    refinedCount: 0,
    note: parsed.note?.trim() || undefined,
  };
}

/**
 * 全量审视沉淀当前活跃时效状态（只做归档判断，不改写正文、绝不物理删除）：
 * 注入角色完整人设、核心记忆与最近 3 个聊天日的真实对话作为依据。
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

    const [states, coreMemory] = await Promise.all([
      loadPalaceStates(characterId),
      buildPalaceCoreMemoryContext(characterId),
    ]);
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
    const charCtx = buildPalaceCharacterContext(characterId);

    const allTimeline = loadSourceTimeline(characterId, { full: true });
    const recentDateSet = new Set<string>();
    for (let i = allTimeline.length - 1; i >= 0 && recentDateSet.size < 3; i--) {
      const d = dateFromTimestamp(allTimeline[i].timestamp);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) recentDateSet.add(d);
    }
    const recentChatEntries = allTimeline
      .filter((e) => recentDateSet.has(dateFromTimestamp(e.timestamp)))
      .slice(-360);
    const recentChatText = recentChatEntries
      .map((entry) => formatTimelineEntryForSummarization(entry))
      .join("\n");
    const sortedRecentDates = [...recentDateSet].sort();
    const recentChatHeader =
      sortedRecentDates.length > 0
        ? `${sortedRecentDates[0]} 至 ${sortedRecentDates[sortedRecentDates.length - 1]}`
        : targetDate;

    const statesList = targets
      .map((s, i) => {
        const from = dateFromTimestamp(s.validFrom);
        const until = s.validUntil ? dateFromTimestamp(s.validUntil) : "无";
        return `#${i + 1} [记录于 ${from} | 到期 ${until}] 【${s.entity}】${s.state}`;
      })
      .join("\n");

    const prompt = renderPalacePrompt(
      `从现在起，你是 {{char}}。今天是 {{date}}（{{weekday}}）。请你结合近期真实聊天记录，把目前仍标为「生效中」的时效状态（共 {{totalCount}} 条）完整审视一遍。
请以 {{char}} 自己的第一人称（「我」）判断；提到 {{user}} 时，按平时习惯自然称呼。

【我是谁（人设、绑定预设与一路相伴的核心记忆）】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【当前活跃时效状态（按记录时间排列）】
{{statesList}}

【近期真实聊天记录（{{chatRange}}）】
{{chatRecords}}

${STATE_DIVISION_NOTE}

审视准则（本次只做归档判断，不修改条文正文，归档后仍保留在历史库中不会删除）：
1. 标入 expiredIndices（转为已到期归档）：
   - 已经结束、解决、恢复，或从近期日常互动能看出早已翻篇的旧状况；
   - 表达同一件事的重复旧条目（保留最新最准的一条，其余归档）；
   - 本身属于具体事件经过（事件盒已有）、长期稳定认知（门牌已有）或心理情感牵挂与约定（阁楼/窗台专门负责），不需要占着短期客观状态板的条目。
2. 仍在持续且对当下相处有参考价值的近期客观状况保持活跃即可，不用输出。

请严格只输出 JSON（不要额外解释）：
{
  "expiredIndices": [1, 2, 5],
  "note": "简短说明本次归档了哪些已结束的旧状态"
}`,
      characterName,
      userName,
      {
        date: targetDate,
        totalCount: String(targets.length),
        persona: charCtx.persona,
        universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
        customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
        userPersona: charCtx.userPersona,
        coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
        chatRange: recentChatHeader,
        chatRecords: recentChatText || "（近期暂无聊天记录）",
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

    const toSave = [];
    for (const i of expiredSet) {
      const item = targets[i];
      if (item && item.status === "active") {
        toSave.push({ ...item, status: "expired" as const, updatedAt: anchorIso });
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
      refinedCount: 0,
      note: parsed.note?.trim() || undefined,
    };
  } finally {
    releasePalaceLock(characterId);
  }
}

export interface PalaceStateReplayProgress {
  doneBatches: number;
  totalBatches: number;
  nextBatchIndex: number;
  currentRange: string;
  archivedCount: number;
  refinedCount: number;
  remainingActive: number;
}

/**
 * 分批带后续记忆证据审视存量活跃状态（每批 35 条，只做归档判断，绝不改写正文）：
 * - 站在今天，为每批状态自动从已有事件盒、记忆片段和日记中检索各自记录日期之后的后续证据；
 * - 同时附上最近 7 篇每日日记作为当下生活近况；
 * - 支持断点续跑与随时暂停，任意一批失败立即暂停绝不跳过。
 */
export async function runPalaceStateReplayByChat(
  characterId: string,
  characterName: string,
  opts?: {
    batchSize?: number;
    windowDays?: number;
    maxMessagesPerBatch?: number;
    startBatchIndex?: number;
    shouldStop?: () => boolean;
    onProgress?: (progress: PalaceStateReplayProgress) => Promise<void> | void;
  },
): Promise<{
  success: boolean;
  stopped?: boolean;
  error?: string;
  doneBatches: number;
  totalBatches: number;
  nextBatchIndex: number;
  archivedCount: number;
  refinedCount: number;
}> {
  const replayLockToken = acquirePalaceLockToken(characterId, "digestion");
  if (!replayLockToken) {
    return {
      success: false,
      error: "已有消化任务进行中，请稍后再试",
      doneBatches: 0,
      totalBatches: 0,
      nextBatchIndex: opts?.startBatchIndex ?? 0,
      archivedCount: 0,
      refinedCount: 0,
    };
  }

  const reviewedKey = `ai_phone_mp_state_replay_reviewed_${characterId}`;
  const readReviewedIds = (): Set<string> => {
    try {
      if (typeof sessionStorage === "undefined") return new Set();
      const raw = sessionStorage.getItem(reviewedKey);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
    } catch {
      return new Set();
    }
  };
  const writeReviewedIds = (ids: Set<string>) => {
    try {
      if (typeof sessionStorage === "undefined") return;
      if (ids.size === 0) sessionStorage.removeItem(reviewedKey);
      else sessionStorage.setItem(reviewedKey, JSON.stringify(Array.from(ids)));
    } catch {
      // ignore storage errors
    }
  };

  try {
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return {
        success: false,
        error: "未配置记忆生成 API",
        doneBatches: 0,
        totalBatches: 0,
        nextBatchIndex: opts?.startBatchIndex ?? 0,
        archivedCount: 0,
        refinedCount: 0,
      };
    }

    const [allStates, allNodes, allBoxes, allDailies, coreMemory] = await Promise.all([
      loadPalaceStates(characterId),
      loadPalaceNodes(characterId),
      loadPalaceBoxes(characterId),
      loadPalaceDailies(characterId),
      buildPalaceCoreMemoryContext(characterId),
    ]);

    const activeList = allStates
      .filter((s) => s.status === "active")
      .sort((a, b) => a.validFrom.localeCompare(b.validFrom));

    const batchSize = Math.max(10, Math.min(50, opts?.batchSize ?? 35));
    const requestedStart = Math.max(0, opts?.startBatchIndex ?? 0);
    const reviewedIds = requestedStart === 0 ? new Set<string>() : readReviewedIds();
    if (requestedStart === 0) writeReviewedIds(reviewedIds);

    // Filter out already-reviewed active IDs so marking earlier items expired never shifts/skips unreviewed states
    const pendingList =
      reviewedIds.size > 0
        ? activeList.filter((s) => !reviewedIds.has(s.id))
        : requestedStart > 0
          ? activeList.slice(requestedStart * batchSize)
          : activeList;

    if (pendingList.length === 0) {
      writeReviewedIds(new Set());
      return {
        success: true,
        doneBatches: requestedStart,
        totalBatches: requestedStart,
        nextBatchIndex: requestedStart,
        archivedCount: 0,
        refinedCount: 0,
      };
    }

    const batches: PalaceStateItem[][] = [];
    for (let offset = 0; offset < pendingList.length; offset += batchSize) {
      batches.push(pendingList.slice(offset, offset + batchSize));
    }

    const totalBatches = requestedStart + batches.length;
    const startIdx = 0;
    const charCtx = buildPalaceCharacterContext(characterId);
    const userName = getUserName(characterId);
    const targetDate = dateString(0);
    const anchorIso = new Date().toISOString();

    const recentDailiesList = allDailies.slice(-7);
    const recentDiariesText =
      recentDailiesList.length > 0
        ? recentDailiesList
            .map((d) => `[日记 ${d.date}] ${d.content.slice(0, 420)}`)
            .join("\n\n")
        : "（暂无近期日记，请结合当前日期与后续记忆判断）";

    let doneBatches = requestedStart;
    let archivedCount = 0;
    let remainingActive = activeList.length;
    let dirtyAny = false;

    for (let i = startIdx; i < batches.length; i++) {
      const displayIdx = requestedStart + i;
      if (opts?.shouldStop?.()) {
        if (dirtyAny) await mirrorPalaceCoreToFloat(characterId).catch(() => {});
        return {
          success: true,
          stopped: true,
          doneBatches,
          totalBatches,
          nextBatchIndex: displayIdx,
          archivedCount,
          refinedCount: 0,
        };
      }

      const batch = batches[i];
      const firstDate = dateFromTimestamp(batch[0].validFrom);
      const lastDate = dateFromTimestamp(batch[batch.length - 1].validFrom);
      const rangeLabel = firstDate === lastDate ? firstDate : `${firstDate} ~ ${lastDate}`;

      const relatedEvidence = buildRelatedEvidenceForStatesBatch(
        batch,
        allNodes,
        allBoxes,
        allDailies,
      );

      const statesList = batch
        .map((s, idx) => {
          const from = dateFromTimestamp(s.validFrom);
          const until = s.validUntil ? dateFromTimestamp(s.validUntil) : "无";
          return `#${idx + 1} [记录于 ${from} | 到期 ${until}] 【${s.entity}】${s.state}`;
        })
        .join("\n");

      const prompt = renderPalacePrompt(
        `从现在起，你是 {{char}}。今天是 {{date}}（{{weekday}}）。请结合你的人设、核心记忆、近期的生活近况，以及下方为每条状态检索到的后续记忆线索，审视这批仍标为「生效中」的时效状态（共 {{totalCount}} 条）。
请以 {{char}} 自己的第一人称（「我」）判断；提到 {{user}} 时，按平时习惯自然称呼。

【我是谁（人设、绑定预设与核心记忆）】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【我们最近的生活近况（近期日记）】
{{recentDiaries}}

【这些状态记下之后的相关后续事件盒与记忆片段】
{{relatedEvidence}}

【待审视的活跃时效状态（按记录时间排列）】
{{statesList}}

${STATE_DIVISION_NOTE}

审视准则（本次只做归档判断，不修改条文正文，归档后仍保留在历史库中可检索）：
1. 标入 expiredIndices（转为已到期归档）：
   - 后续记忆或近期生活近况已经表明结束、完成、恢复或翻篇的旧状况；
   - 属于较早之前的临时琐事、当时情绪，或已有更新版本的重复旧条目；
   - 本身属于具体事件经过（事件盒已有）、长期稳定认知（门牌已有）或心理情感牵挂与约定（阁楼/窗台专门负责），不需要占着短期客观状态板的条目。
2. 目前依然在持续、对当下相处仍有参考价值的近期客观状况，保持活跃即可，不要放进 expiredIndices。

请严格只输出 JSON（不要额外解释）：
{
  "expiredIndices": [1, 4, 9],
  "note": "一句简短记录：本次归档了哪几类已结束的旧状态"
}`,
        characterName,
        userName,
        {
          date: targetDate,
          totalCount: String(batch.length),
          persona: charCtx.persona,
          universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
          customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
          userPersona: charCtx.userPersona,
          coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
          recentDiaries: recentDiariesText,
          relatedEvidence,
          statesList,
        },
        anchorIso,
      );

      const res = await simpleLLMCall(
        apiConfig,
        [{ role: "user", content: prompt }],
        { temperature: 0.25, label: `记忆宫殿·分批归档状态(${i + 1}/${totalBatches})` },
      );

      pushPalaceFeedAudit({
        characterId,
        characterName,
        kind: "digestion",
        sourceLabel: `分批带证据归档状态(${i + 1}/${totalBatches})`,
        date: targetDate,
        prompt,
        response: res.content || res.error || "",
        model: apiConfig.defaultModel,
        usage: res.usage,
        ok: Boolean(res.content) && !res.wasTruncated,
        error: res.error,
      });

      if (!res.content || res.wasTruncated) {
        if (dirtyAny) await mirrorPalaceCoreToFloat(characterId).catch(() => {});
        return {
          success: false,
          error: `第 ${displayIdx + 1}/${totalBatches} 批（${rangeLabel}）暂停（未跳过）：${res.wasTruncated ? "输出疑似截断" : res.error || "API 调用失败"}`,
          doneBatches,
          totalBatches,
          nextBatchIndex: displayIdx,
          archivedCount,
          refinedCount: 0,
        };
      }

      const parsed = parseJsonSafe<FullStateReviewJson>(res.content);
      if (!parsed) {
        if (dirtyAny) await mirrorPalaceCoreToFloat(characterId).catch(() => {});
        return {
          success: false,
          error: `第 ${displayIdx + 1}/${totalBatches} 批（${rangeLabel}）暂停（未跳过）：输出非合法 JSON`,
          doneBatches,
          totalBatches,
          nextBatchIndex: displayIdx,
          archivedCount,
          refinedCount: 0,
        };
      }

      const expiredSet = new Set<number>();
      for (const rawIdx of parsed.expiredIndices ?? []) {
        const idx = Number(rawIdx);
        if (Number.isInteger(idx) && idx >= 1 && idx <= batch.length) {
          expiredSet.add(idx - 1);
        }
      }

      const nowIso = new Date().toISOString();
      const toSave = [];
      for (const idx of expiredSet) {
        const item = batch[idx];
        if (item && item.status === "active") {
          toSave.push({ ...item, status: "expired" as const, updatedAt: nowIso });
        }
      }

      if (toSave.length > 0) {
        await savePalaceStates(toSave);
        dirtyAny = true;
      }

      for (const s of batch) {
        if (!expiredSet.has(batch.indexOf(s))) reviewedIds.add(s.id);
      }
      writeReviewedIds(reviewedIds);

      archivedCount += expiredSet.size;
      remainingActive = Math.max(0, remainingActive - expiredSet.size);
      doneBatches = displayIdx + 1;

      await opts?.onProgress?.({
        doneBatches,
        totalBatches,
        nextBatchIndex: displayIdx + 1,
        currentRange: rangeLabel,
        archivedCount,
        refinedCount: 0,
        remainingActive,
      });
    }

    writeReviewedIds(new Set());
    if (dirtyAny) {
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    }

    return {
      success: true,
      doneBatches,
      totalBatches,
      nextBatchIndex: totalBatches,
      archivedCount,
      refinedCount: 0,
    };
  } finally {
    releasePalaceLock(characterId, replayLockToken);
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
  self_notes: "我亲手记下的事（self_notes）",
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
- 常驻门牌每轮聊天都会直接注入，用来存放**长期稳定的认知结论**（性格习惯、稳定偏好、相处默契、固定共同梗），每条尽量简洁凝练（约 25~150 字）。
- 具体某天发生了什么、带日期的事件流水账，本就由事件盒和记忆节点负责按需召回；重要纪念日由日历锚点记录；短期变动由时效状态板记录。

请审视所有未锁定（未标 已锁定）的条文，只对需要整理的部分输出操作（已经简洁准确的条文无需输出，系统会原样保留）：
1. **update（提炼精简）**：如果某条门牌里夹杂了大量具体日期、事件经过或不断追加的细节，抽取出背后长期成立的核心认知，改写成简洁自然的第一人称稳定结论（约 25~150 字）；如果同房间有两条意思高度重合，可合并保留其中一条，并把另一条 demote。
2. **demote（降级归档）**：如果某条本质上只是一次性的具体事件记录、已经过时的阶段性细节，或已被合并进另一条，请将其降级移入归档（系统会转存到可检索档案库，且修改前会自动保存门牌快照，不会丢失历史）。

请严格只输出 JSON：
{
  "ops": [
    { "action": "update", "idx": 3, "text": "提炼后的简洁第一人称稳定认知（约25~150字）" },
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
