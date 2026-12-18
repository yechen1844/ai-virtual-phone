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
  loadPalaceEmotion,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceTensions,
  savePalaceDaily,
  savePalaceDigestReport,
  savePalaceEmotion,
  savePalacePlates,
  savePalaceTensions,
} from "./db";
import { markDormantBoxes } from "./event-box";
import { pushPalaceFeedAudit } from "./feed-audit";
import { mirrorPalaceCoreToFloat } from "./mirror";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import { runPalaceDeepReflection } from "./reflection";
import { expireOutdatedStates } from "./state-ledger";
import type {
  PalaceDaily,
  PalacePlate,
  PalacePlateEntry,
  PalacePlateRoom,
  PalaceTensionItem,
  PalaceTensionStatus,
} from "./types";
import { clampNum, dateFromTimestamp, dateString, getUserName, parseJsonSafe } from "./utils";

const PLATE_ROOMS: PalacePlateRoom[] = ["user", "self", "bond", "shared_jokes"];
const PLATE_CAPS: Record<PalacePlateRoom, number> = {
  user: 12,
  self: 10,
  bond: 10,
  shared_jokes: 10,
};

type DailyJson = {
  content?: string;
  indexText?: string;
  emotion?: { valence?: number; arousal?: number };
  moodSummary?: string;
};

type DigestionJson = {
  plates?: Partial<Record<PalacePlateRoom, string[]>>;
  tensionDecisions?: Array<{ id?: string; status?: PalaceTensionStatus }>;
  moodNote?: string;
};

function mergePlateList(
  room: PalacePlateRoom,
  existingEntries: PalacePlateEntry[],
  newTexts: string[],
  nowIso: string,
): PalacePlateEntry[] {
  const cap = PLATE_CAPS[room];
  const deduped = Array.from(new Set(newTexts.map((t) => t.trim()).filter(Boolean))).slice(0, cap);
  return deduped.map((text) => {
    const prev = existingEntries.find(
      (e) => e.text === text || e.text.includes(text) || text.includes(e.text),
    );
    return {
      id: prev?.id ?? `pplate_${room}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      firstLearnedAt: prev?.firstLearnedAt ?? nowIso,
      sourceCount: prev ? prev.sourceCount + 1 : 1,
      updatedAt: nowIso,
    };
  });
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
    const anchorIso = `${targetDate}T23:55:00.000Z`;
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

      if (dRes.content && !dRes.wasTruncated) {
        const parsed = parseJsonSafe<DailyJson>(dRes.content);
        const content = parsed?.content?.trim();
        if (content) {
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
      }
    }

    // 3. 睡前认知消化：更新常驻门牌 + 阁楼/窗台状态机
    const [plates, tensions, emotion] = await Promise.all([
      loadPalacePlates(characterId),
      loadPalaceTensions(characterId),
      loadPalaceEmotion(characterId),
    ]);

    const recentNodes = (dayNodes.length > 0 ? dayNodes : allNodes.slice(-8)).map(
      (n) => `[${n.date}] ${n.content}`,
    );
    const activeTensions = tensions.filter((t) => t.status === "active");

    let platesUpdated = 0;
    let tensionUpdatesCount = 0;
    let latestMoodNote = emotion?.moodNote || "";
    if (recentNodes.length > 0 || activeTensions.length > 0) {
      const platesObj: Record<PalacePlateRoom, string[]> = {
        user: [],
        self: [],
        bond: [],
        shared_jokes: [],
      };
      for (const r of PLATE_ROOMS) {
        const found = plates.find((p) => p.room === r);
        if (found) platesObj[r] = found.entries.map((e) => e.text);
      }

      const digestPrompt = renderPalacePrompt(
        cfg.prompts.digestion || DEFAULT_PALACE_PROMPTS.digestion,
        characterName,
        userName,
        {
          persona: charCtx.persona,
          universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
          platesJson: JSON.stringify(platesObj, null, 2),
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
        { temperature: 0.3, label: "记忆宫殿·认知消化" },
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

      if (digRes.content && !digRes.wasTruncated) {
        const parsed = parseJsonSafe<DigestionJson>(digRes.content);
        if (parsed?.plates) {
          const nextPlates: PalacePlate[] = [];
          for (const room of PLATE_ROOMS) {
            const incoming = parsed.plates[room];
            if (!Array.isArray(incoming)) continue;
            const prev = plates.find((p) => p.room === room);
            const mergedEntries = mergePlateList(room, prev?.entries ?? [], incoming, anchorIso);
            nextPlates.push({
              id: `${characterId}:${room}`,
              characterId,
              room,
              entries: mergedEntries,
              updatedAt: anchorIso,
            });
            platesUpdated += 1;
          }
          if (nextPlates.length > 0) {
            await savePalacePlates(nextPlates);
          }
        }

        if (Array.isArray(parsed?.tensionDecisions)) {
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

        if (parsed?.moodNote?.trim()) {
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
    }

    // 4. 落一条消化报告供后台回看
    await savePalaceDigestReport({
      id: `pdig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      characterId,
      date: targetDate,
      platesUpdated,
      expiredStatesCount,
      dormantBoxesCount,
      tensionUpdatesCount,
      moodNote: latestMoodNote,
      summary: `整理门牌 ${platesUpdated} 块 · 状态过期 ${expiredStatesCount} 条 · 休眠盒 ${dormantBoxesCount} 个 · 牵挂/期盼流转 ${tensionUpdatesCount} 条`,
      createdAt: new Date().toISOString(),
    });

    // 日常跨天消化时顺便跑一次关联沉思；迁移模式由 migration 按批次统一调度避免每天重复全图聚类
    if (!opts?.migrated && recentNodes.length > 0) {
      await runPalaceDeepReflection(characterId, characterName, { recentLimit: 6 }).catch(() => {});
    }

    const st = loadPalaceCharacterState(characterId);
    st.lastDailyDate = targetDate;
    savePalaceCharacterState(st);

    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    return { success: true, platesUpdated };
  } finally {
    if (!opts?.skipLock) releasePalaceLock(characterId);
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

    for (const d of dates) {
      const exists = await getPalaceDaily(characterId, d);
      if (!exists) {
        await runPalaceDailyAndDigestion(characterId, characterName, d);
      }
    }

    const refreshed = loadPalaceCharacterState(characterId);
    refreshed.lastDailyCheckDate = today;
    savePalaceCharacterState(refreshed);
  } finally {
    dailyInFlight.delete(characterId);
  }
}
