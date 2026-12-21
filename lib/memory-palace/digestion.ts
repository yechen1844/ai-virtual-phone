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
import { buildPalaceCharacterContext } from "./context-builder";
import {
  getPalaceDaily,
  loadPalaceCalendarAnchors,
  loadPalaceEmotion,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceTensions,
  savePalaceDaily,
  savePalaceDigestReport,
  savePalaceEmotion,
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
  moodNote?: string;
};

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
  const [plates, anchors, tensions, emotion] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceCalendarAnchors(characterId),
    loadPalaceTensions(characterId),
    loadPalaceEmotion(characterId),
  ]);

  const activeTensions = tensions.filter((t) => t.status === "active");
  let platesUpdated = 0;
  let tensionUpdatesCount = 0;
  let latestMoodNote = emotion?.moodNote || "";

  if (recentNodes.length > 0 || activeTensions.length > 0) {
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

    const digestPrompt = renderPalacePrompt(
      cfg.prompts.digestion || DEFAULT_PALACE_PROMPTS.digestion,
      characterName,
      userName,
      {
        persona: charCtx.persona,
        universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
        platesJson: JSON.stringify(platesObj, null, 2),
        anchorsJson:
          anchors.length > 0
            ? anchors.map((a) => `- ${a.monthDay} ${a.title}: ${a.summary.slice(0, 80)}`).join("\n")
            : "（暂无已登记的重要日历锚点）",
        tensionsJson: JSON.stringify(
          activeTensions.map((t) => ({ id: t.id, kind: t.kind, content: t.content })),
          null,
          2,
        ),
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
      date: targetDate,
      prompt: digestPrompt,
      response: digRes.content || digRes.error || "",
      model: apiConfig.defaultModel,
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
        if (!dec.id || !dec.status) continue;
        const target = activeTensions.find((t) => t.id === dec.id);
        if (target && target.status !== dec.status) {
          updatedTensions.push({ ...target, status: dec.status, updatedAt: anchorIso });
        }
      }
      if (updatedTensions.length > 0) {
        await savePalaceTensions(updatedTensions);
        tensionUpdatesCount = updatedTensions.length;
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
  }

  await savePalaceDigestReport({
    id: `pdig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    characterId,
    date: targetDate,
    platesUpdated,
    expiredStatesCount,
    dormantBoxesCount,
    tensionUpdatesCount,
    moodNote: latestMoodNote,
    summary: `${summaryPrefix}整理门牌 ${platesUpdated} 条 · 状态过期 ${expiredStatesCount} 条 · 休眠盒 ${dormantBoxesCount} 个 · 牵挂/期盼流转 ${tensionUpdatesCount} 条`,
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

      const dailyPrompt = renderPalacePrompt(
        cfg.prompts.daily || DEFAULT_PALACE_PROMPTS.daily,
        characterName,
        userName,
        {
          date: targetDate,
          persona: charCtx.persona,
          universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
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
        date: targetDate,
        prompt: dailyPrompt,
        response: dRes.content || dRes.error || "",
        model: apiConfig.defaultModel,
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
