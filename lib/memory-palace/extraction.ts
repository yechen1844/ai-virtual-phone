// lib/memory-palace/extraction.ts
// 记忆宫殿 · 结构化记忆提取管线：
// 一次 LLM 提取同时产出：
//   1) 第一人称叙事节点 + 干货检索索引句（双向量）
//   2) 事件盒归属与滚雪球整合
//   3) 时效状态板更新（带有效期/冲突失效）
//   4) 阁楼/窗台情绪张力与心境余温更新
//   5) 投喂审计留档 + 原生镜像（仅活跃态写镜像）

import { simpleLLMCallWithMediaFallback } from "../api-helpers";
import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { buildMultimodalTimelineForMemory } from "../memory-multimodal";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { formatTimelineEntryForSummarization, type NativeTimelineEntry } from "../short-term-assembler";
import { loadCharacters } from "../character-storage";
import { loadSourceTimeline } from "../complex-memory/source";
import {
  acquirePalaceLock,
  getPalaceRingBuffer,
  loadPalaceConfig,
  releasePalaceLock,
  updatePalaceRingBuffer,
} from "./config";
import { buildPalaceCharacterContext } from "./context-builder";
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
import { mirrorPalaceNodeToFloat } from "./mirror";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import { applyPalaceStateUpdates, formatActiveStatesText, type StateUpdateInput } from "./state-ledger";
import type {
  PalaceEmotionState,
  PalaceNode,
  PalaceTensionItem,
} from "./types";
import {
  capSourceMaterials,
  clampNum,
  dateFromTimestamp,
  formatLocalDateTime,
  getUserName,
  parseJsonSafe,
} from "./utils";

type TensionUpdateInput = {
  action: "add_worry" | "resolve_worry" | "add_hope" | "fulfill_hope" | "disappoint_hope";
  content: string;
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
): Promise<number> {
  if (!updates || updates.length === 0) return 0;
  const existing = await loadPalaceTensions(characterId);
  const toSave: PalaceTensionItem[] = [];

  for (const upd of updates) {
    const content = (upd.content || "").trim();
    if (!content) continue;
    if (upd.action === "add_worry" || upd.action === "add_hope") {
      const kind = upd.action === "add_worry" ? "attic" : "windowsill";
      // 避免近似重复写入
      const dup = existing.find(
        (t) => t.kind === kind && t.status === "active" && (t.content.includes(content) || content.includes(t.content)),
      );
      if (dup) continue;
      const item: PalaceTensionItem = {
        id: `pten_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        characterId,
        kind,
        content,
        relatedEntities: Array.isArray(upd.relatedEntities) ? upd.relatedEntities.slice(0, 8) : [],
        status: "active",
        intensity: clampNum(upd.intensity, 0.1, 1, 0.65),
        createdAt: anchorIso,
        updatedAt: anchorIso,
      };
      toSave.push(item);
      existing.unshift(item);
    } else {
      const targetKind = upd.action === "resolve_worry" ? "attic" : "windowsill";
      const targetStatus =
        upd.action === "resolve_worry"
          ? "resolved"
          : upd.action === "fulfill_hope"
            ? "fulfilled"
            : "disappointed";
      for (const cur of existing) {
        if (cur.kind === targetKind && cur.status === "active") {
          if (cur.content.includes(content) || content.includes(cur.content)) {
            toSave.push({ ...cur, status: targetStatus, updatedAt: anchorIso });
            cur.status = targetStatus;
          }
        }
      }
    }
  }
  if (toSave.length > 0) await savePalaceTensions(toSave);
  return toSave.length;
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
  const [plates, states, boxes, emotion, existingNodes] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceStates(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceEmotion(characterId),
    loadPalaceNodes(characterId),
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

  const activeStatesText = formatActiveStatesText(states, anchorIso);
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
      personality: charCtx.personality,
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      worldContext: charCtx.worldContext,
      platesSummary: formatPlatesBrief(plates),
      activeStatesSummary: activeStatesText ? `【当前活跃时效状态】\n${activeStatesText}` : "",
      activeBoxesSummary: activeBoxesSummary ? `【当前活跃事件盒】\n${activeBoxesSummary}` : "",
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
    date: anchorDate,
    prompt,
    response: llmRes.content || llmRes.error || "",
    model: apiConfig.defaultModel,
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

  const savedStates = await applyPalaceStateUpdates(characterId, parsed.stateUpdates ?? [], {
    sourceEventId: firstNodeId,
    anchorIso,
  });

  const tensionsCount = await applyTensionUpdates(characterId, parsed.tensionUpdates, anchorIso);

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

  if (boxCompressError) {
    return {
      success: false,
      error: boxCompressError,
      nodesCount: nodesCreated,
      statesCount: savedStates.length,
      tensionsCount,
    };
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
  if (!acquirePalaceLock(characterId, "extract")) {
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
    let pendingLeft = ring.pendingCount;

    for (let b = 0; b < maxBatches && cursor < processable.length; b++) {
      const remainingSlice = processable.slice(cursor);
      if (remainingSlice.length < 4) break;
      const batch = remainingSlice.slice(0, winSize);
      const res = await extractPalaceWindow(characterId, name, batch);
      if (!res.success) {
        return { success: false, error: res.error };
      }
      cursor += batch.length;
      pendingLeft = Math.max(0, pendingLeft - batch.length);
      const lastProcessed = batch[batch.length - 1];
      updatePalaceRingBuffer(characterId, {
        watermarkEventId: lastProcessed.id,
        watermarkTimestamp: lastProcessed.timestamp,
        pendingCount: pendingLeft,
      });
    }
    return { success: true };
  } finally {
    releasePalaceLock(characterId);
  }
}
