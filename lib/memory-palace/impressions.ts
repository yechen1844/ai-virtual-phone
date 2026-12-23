// lib/memory-palace/impressions.ts
// 记忆宫殿 · 岁月金字塔印象引擎（月度 -> 季度 3m -> 半年度 6m -> 年度 12m 封顶）。
// 锚定每月 15 日（可配置），按温柔、柔软、可爱的回忆滤镜高度概括主观体感与大情绪起伏。

import { simpleLLMCall } from "../api-helpers";
import { loadSourceTimeline } from "../complex-memory/source";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadPalaceConfig } from "./config";
import { buildPalaceCharacterContext, buildPalaceCoreMemoryContext } from "./context-builder";
import {
  deletePalaceImpression,
  loadPalaceCalendarAnchors,
  loadPalaceDailies,
  loadPalaceImpressions,
  loadPalaceNodes,
  savePalaceImpression,
  savePalaceImpressions,
} from "./db";
import { pushPalaceFeedAudit } from "./feed-audit";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import type {
  PalaceDaily,
  PalaceImpression,
  PalaceImpressionGranularity,
  PalaceNode,
} from "./types";
import { dateFromTimestamp, dateString, getUserName, localEndOfDayIso, parseJsonSafe } from "./utils";

type ImpressionJson = {
  summary?: string;
  emotionalTone?: string;
  majorSwings?: string[];
};

const GRANULARITY_LABELS: Record<PalaceImpressionGranularity, string> = {
  month: "月度印象",
  quarter: "季度印象（三个月）",
  half_year: "半年度印象（六个月）",
  year: "年度印象（一整年）",
};

const inFlightImpressions = new Set<string>();

function addMonthsAnchor(startYmd: string, deltaMonths: number, anchorDay: number): string {
  const [y0, m0] = startYmd.split("-").map(Number);
  const totalMonths = y0 * 12 + (m0 - 1) + deltaMonths;
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(anchorDay).padStart(2, "0")}`;
}

function alignDateToAnchor(ymd: string, anchorDay: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  if (d >= anchorDay) {
    return `${y}-${String(m).padStart(2, "0")}-${String(anchorDay).padStart(2, "0")}`;
  }
  return addMonthsAnchor(`${y}-${String(m).padStart(2, "0")}-${String(anchorDay).padStart(2, "0")}`, -1, anchorDay);
}

/** 计算周期起点（默认每月 15 日）：优先用配置起始日，否则取最早日记/节点/历史对齐到的 15 日。 */
export async function resolveImpressionAnchorStart(
  characterId: string,
  dailies?: PalaceDaily[],
  nodes?: PalaceNode[],
): Promise<string | null> {
  const cfg = loadPalaceConfig();
  const anchorDay = Math.min(28, Math.max(1, cfg.anchorDay || 15));
  const explicit = cfg.anchorStartDates?.[characterId];
  if (explicit && /^\d{4}-\d{2}-\d{2}$/.test(explicit)) {
    return alignDateToAnchor(explicit, anchorDay);
  }

  const [dList, nList, anchors] = await Promise.all([
    dailies ? Promise.resolve(dailies) : loadPalaceDailies(characterId),
    nodes ? Promise.resolve(nodes) : loadPalaceNodes(characterId),
    loadPalaceCalendarAnchors(characterId),
  ]);

  const candidates: string[] = [];
  if (dList.length > 0) candidates.push(dList[0].date);
  if (nList.length > 0) candidates.push(nList[0].date);
  if (candidates.length === 0) {
    const timeline = loadSourceTimeline(characterId, { full: true });
    if (timeline.length > 0) candidates.push(dateFromTimestamp(timeline[0].timestamp));
  }
  void anchors;

  if (candidates.length === 0) return null;
  candidates.sort();
  return alignDateToAnchor(candidates[0], anchorDay);
}

async function generateImpressionText(params: {
  characterId: string;
  characterName: string;
  granularity: PalaceImpressionGranularity;
  periodStart: string;
  periodEnd: string;
  materials: string;
}): Promise<{ ok: true; data: ImpressionJson } | { ok: false; error: string }> {
  const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
  if (!apiConfig) return { ok: false, error: "未配置记忆生成 API" };

  const cfg = loadPalaceConfig();
  const charCtx = buildPalaceCharacterContext(params.characterId);
  const coreMemory = await buildPalaceCoreMemoryContext(params.characterId);
  const prompt = renderPalacePrompt(
    cfg.prompts.impression || DEFAULT_PALACE_PROMPTS.impression,
    params.characterName,
    getUserName(params.characterId),
    {
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      granularityLabel: GRANULARITY_LABELS[params.granularity],
      persona: charCtx.persona,
      universalPreset: charCtx.universalPresetText
        ? `【绑定预设通用条目】\n${charCtx.universalPresetText}`
        : "",
      customSupplement: charCtx.customSupplement
        ? `【额外补充规则】\n${charCtx.customSupplement}`
        : "",
      userPersona: charCtx.userPersona,
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      materials: params.materials,
    },
    localEndOfDayIso(params.periodEnd),
  );

  const res = await simpleLLMCall(
    apiConfig,
    [{ role: "user", content: prompt }],
    { temperature: 0.45, label: `记忆宫殿·${GRANULARITY_LABELS[params.granularity]}` },
  );

  pushPalaceFeedAudit({
    characterId: params.characterId,
    characterName: params.characterName,
    kind: "impression",
    sourceLabel: `岁月印象(${GRANULARITY_LABELS[params.granularity]})`,
    date: params.periodEnd,
    prompt,
    response: res.content || res.error || "",
    model: apiConfig.defaultModel,
    usage: res.usage,
    ok: Boolean(res.content) && !res.wasTruncated,
    error: res.error,
  });

  if (!res.content) return { ok: false, error: res.error || "岁月印象 API 调用失败" };
  if (res.wasTruncated) return { ok: false, error: "岁月印象输出疑似截断" };
  const parsed = parseJsonSafe<ImpressionJson>(res.content);
  if (!parsed?.summary?.trim()) return { ok: false, error: "岁月印象输出非合法 JSON 或正文为空" };
  return { ok: true, data: parsed };
}

function buildMonthMaterials(
  dailies: PalaceDaily[],
  nodes: PalaceNode[],
  periodStart: string,
  periodEnd: string,
): { text: string; sourceIds: string[] } {
  const periodDailies = dailies.filter((d) => d.date >= periodStart && d.date < periodEnd);
  const periodNodes = nodes
    .filter((n) => n.date >= periodStart && n.date < periodEnd)
    .sort((a, b) => {
      const scoreA = a.importanceScore * 0.6 + Math.abs(a.emotion.valence) * 0.25 + a.emotion.arousal * 0.15;
      const scoreB = b.importanceScore * 0.6 + Math.abs(b.emotion.valence) * 0.25 + b.emotion.arousal * 0.15;
      return scoreB - scoreA;
    });

  const parts: string[] = [];
  const sourceIds: string[] = [];

  for (const d of periodDailies) {
    sourceIds.push(d.id);
    const mood = d.moodSummary ? `（心境：${d.moodSummary}）` : "";
    parts.push(`[日记 ${d.date}]${mood} ${d.content.slice(0, 260)}`);
  }

  for (const n of periodNodes.slice(0, 14)) {
    sourceIds.push(n.id);
    parts.push(
      `[重要片段 ${n.date} | 情绪效价:${n.emotion.valence.toFixed(1)} 唤醒:${n.emotion.arousal.toFixed(1)}] ${n.content.slice(0, 200)}`,
    );
  }

  return { text: parts.join("\n"), sourceIds };
}

function buildFoldMaterials(children: PalaceImpression[]): { text: string; sourceIds: string[] } {
  const nonEmpty = children.filter((c) => c.summary.trim().length > 0);
  const text = nonEmpty
    .map(
      (c) =>
        `[${c.periodStart} ~ ${c.periodEnd} · ${c.emotionalTone || "温柔底色"}] ${c.summary}${
          c.majorSwings.length > 0 ? `（起伏：${c.majorSwings.join(" / ")}）` : ""
        }`,
    )
    .join("\n");
  return { text, sourceIds: children.map((c) => c.id) };
}

/**
 * 增量补齐并向上折叠所有已届满的周期印象：
 *   满 1 月 -> month；凑满 3 月 -> quarter；凑满 6 月 -> half_year；凑满 12 月 -> year（封顶）
 */
export async function ensurePalaceImpressionsUpToDate(
  characterId: string,
  characterName: string,
  opts?: { abortedByUser?: () => boolean; upToDate?: string },
): Promise<{ generated: number; folded: number; error?: string }> {
  if (inFlightImpressions.has(characterId)) return { generated: 0, folded: 0 };
  inFlightImpressions.add(characterId);

  let generated = 0;
  let folded = 0;

  try {
    const cfg = loadPalaceConfig();
    const anchorDay = Math.min(28, Math.max(1, cfg.anchorDay || 15));
    const cutoffDate = opts?.upToDate || dateString(0);

    const [dailies, nodes, existing] = await Promise.all([
      loadPalaceDailies(characterId),
      loadPalaceNodes(characterId),
      loadPalaceImpressions(characterId),
    ]);

    const anchorStart = await resolveImpressionAnchorStart(characterId, dailies, nodes);
    if (!anchorStart) return { generated: 0, folded: 0 };

    const allImpressions = [...existing];
    const byKey = new Map<string, PalaceImpression>();
    for (const imp of allImpressions) {
      byKey.set(`${imp.granularity}:${imp.periodStart}:${imp.periodEnd}`, imp);
    }

    const nowIso = new Date().toISOString();
    const makeImpId = (granularity: PalaceImpressionGranularity, periodStart: string) => {
      const code =
        granularity === "month" ? "m" : granularity === "quarter" ? "q" : granularity === "half_year" ? "h" : "y";
      return `pimp_${characterId}_${code}_${periodStart.replace(/-/g, "")}`;
    };

    // 1) 生成所有已走完的月度周期 [mStart, mEnd)
    for (let monthIdx = 0; monthIdx < 240; monthIdx++) {
      if (opts?.abortedByUser?.()) return { generated, folded };
      const periodStart = addMonthsAnchor(anchorStart, monthIdx, anchorDay);
      const periodEnd = addMonthsAnchor(anchorStart, monthIdx + 1, anchorDay);
      if (periodEnd > cutoffDate) break;

      const key = `month:${periodStart}:${periodEnd}`;
      if (byKey.has(key)) continue;

      const { text, sourceIds } = buildMonthMaterials(dailies, nodes, periodStart, periodEnd);
      const cycleYearIndex = Math.floor(monthIdx / 12);

      if (!text.trim()) {
        const emptyRecord: PalaceImpression = {
          id: makeImpId("month", periodStart),
          characterId,
          granularity: "month",
          periodStart,
          periodEnd,
          cycleYearIndex,
          summary: "",
          emotionalTone: "",
          majorSwings: [],
          sourceIds: [],
          budgetExempt: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await savePalaceImpression(emptyRecord);
        allImpressions.push(emptyRecord);
        byKey.set(key, emptyRecord);
        continue;
      }

      const genRes = await generateImpressionText({
        characterId,
        characterName,
        granularity: "month",
        periodStart,
        periodEnd,
        materials: text,
      });
      if (!genRes.ok) {
        return {
          generated,
          folded,
          error: `${periodStart} ~ ${periodEnd} 月度印象生成失败：${genRes.error}`,
        };
      }
      const parsed = genRes.data;

      const rec: PalaceImpression = {
        id: makeImpId("month", periodStart),
        characterId,
        granularity: "month",
        periodStart,
        periodEnd,
        cycleYearIndex,
        summary: parsed.summary!.trim(),
        emotionalTone: parsed.emotionalTone?.trim() || "温柔念想",
        majorSwings: (parsed.majorSwings ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 4),
        sourceIds,
        budgetExempt: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await savePalaceImpression(rec);
      allImpressions.push(rec);
      byKey.set(key, rec);
      generated += 1;
    }

    // 按年遍历折叠：3月 -> 季，2季 -> 半年，2半年 -> 年（封顶）
    const totalMonthsEnded = Math.max(
      0,
      ...allImpressions
        .filter((i) => i.granularity === "month")
        .map((m) => {
          const [ys, ms] = anchorStart.split("-").map(Number);
          const [y1, m1] = m.periodStart.split("-").map(Number);
          return (y1 - ys) * 12 + (m1 - ms);
        }),
    );
    const maxYearIdx = Math.floor(totalMonthsEnded / 12);

    let foldError: string | undefined;
    const foldPairOrGroup = async (
      granularity: PalaceImpressionGranularity,
      children: PalaceImpression[],
      cycleYearIndex: number,
    ): Promise<PalaceImpression | null> => {
      if (foldError) return null;
      const periodStart = children[0].periodStart;
      const periodEnd = children[children.length - 1].periodEnd;
      const key = `${granularity}:${periodStart}:${periodEnd}`;
      const existingParent = byKey.get(key);
      if (existingParent) return existingParent;

      if (opts?.abortedByUser?.()) return null;

      const { text, sourceIds } = buildFoldMaterials(children);
      let summary = "";
      let emotionalTone = "";
      let majorSwings: string[] = [];

      if (text.trim()) {
        const genRes = await generateImpressionText({
          characterId,
          characterName,
          granularity,
          periodStart,
          periodEnd,
          materials: text,
        });
        if (!genRes.ok) {
          foldError = `${periodStart} ~ ${periodEnd} ${GRANULARITY_LABELS[granularity]}折叠失败：${genRes.error}`;
          return null;
        }
        const parsed = genRes.data;
        summary = parsed.summary!.trim();
        emotionalTone = parsed.emotionalTone?.trim() || "柔暖回甘";
        majorSwings = (parsed.majorSwings ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 4);
        folded += 1;
      }

      const parent: PalaceImpression = {
        id: makeImpId(granularity, periodStart),
        characterId,
        granularity,
        periodStart,
        periodEnd,
        cycleYearIndex,
        summary,
        emotionalTone,
        majorSwings,
        sourceIds,
        budgetExempt: granularity === "year",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await savePalaceImpression(parent);
      const updatedChildren = children.map((c) => ({ ...c, foldedIntoId: parent.id, updatedAt: nowIso }));
      await savePalaceImpressions(updatedChildren);
      for (const uc of updatedChildren) {
        const k = `${uc.granularity}:${uc.periodStart}:${uc.periodEnd}`;
        byKey.set(k, uc);
      }
      byKey.set(key, parent);
      allImpressions.push(parent);
      return parent;
    };

    for (let yIdx = 0; yIdx <= maxYearIdx; yIdx++) {
      // 2) 季度折叠：每 3 个月一组 [0..2, 3..5, 6..8, 9..11]
      const quarters: Array<PalaceImpression | null> = [null, null, null, null];
      for (let qIdx = 0; qIdx < 4; qIdx++) {
        const baseM = yIdx * 12 + qIdx * 3;
        const mChildren: PalaceImpression[] = [];
        for (let k = 0; k < 3; k++) {
          const pStart = addMonthsAnchor(anchorStart, baseM + k, anchorDay);
          const pEnd = addMonthsAnchor(anchorStart, baseM + k + 1, anchorDay);
          const found = byKey.get(`month:${pStart}:${pEnd}`);
          if (found) mChildren.push(found);
        }
        if (mChildren.length === 3) {
          quarters[qIdx] = await foldPairOrGroup("quarter", mChildren, yIdx);
        }
      }

      // 3) 半年度折叠：每 2 个季度 [0..1, 2..3]
      const halfYears: Array<PalaceImpression | null> = [null, null];
      for (let hIdx = 0; hIdx < 2; hIdx++) {
        const qA = quarters[hIdx * 2];
        const qB = quarters[hIdx * 2 + 1];
        if (qA && qB) {
          halfYears[hIdx] = await foldPairOrGroup("half_year", [qA, qB], yIdx);
        }
      }

      // 4) 年度封顶折叠：满 2 个半年度 -> 年度印象（不计入 token 限制）
      if (halfYears[0] && halfYears[1]) {
        await foldPairOrGroup("year", [halfYears[0], halfYears[1]], yIdx);
      }
      if (foldError) {
        return { generated, folded, error: foldError };
      }
    }

    return { generated, folded, ...(foldError ? { error: foldError } : {}) };
  } finally {
    inFlightImpressions.delete(characterId);
  }
}

/**
 * 安全级联删除一条岁月印象（防止出现“子印象仍挂 foldedIntoId 导致空窗”或“父级陈旧导致父子重复注入”）：
 *  1) 若被删印象是父印象（季/半年/年），自动解开其直属子印象的 foldedIntoId，让子印象立即顶上不留空窗；
 *  2) 若被删印象曾被折叠进某上级印象，同时级联移除失效的上级链并解开同级兄弟印象，重跑补全即可干净重折。
 */
export async function deletePalaceImpressionSmart(
  characterId: string,
  impressionId: string,
): Promise<void> {
  const all = await loadPalaceImpressions(characterId);
  const byId = new Map(all.map((i) => [i.id, i]));
  const target = byId.get(impressionId);
  if (!target) {
    await deletePalaceImpression(impressionId);
    return;
  }

  const toDeleteIds = new Set<string>([impressionId]);
  // 向上收集所有依赖它的失效父印象链
  let curParentId = target.foldedIntoId;
  while (curParentId && byId.has(curParentId) && !toDeleteIds.has(curParentId)) {
    toDeleteIds.add(curParentId);
    curParentId = byId.get(curParentId)?.foldedIntoId;
  }

  const nowIso = new Date().toISOString();
  const toUnfold: PalaceImpression[] = [];
  for (const item of all) {
    if (toDeleteIds.has(item.id)) continue;
    if (item.foldedIntoId && toDeleteIds.has(item.foldedIntoId)) {
      toUnfold.push({ ...item, foldedIntoId: null, updatedAt: nowIso });
    }
  }

  if (toUnfold.length > 0) {
    await savePalaceImpressions(toUnfold);
  }
  await Promise.all([...toDeleteIds].map((id) => deletePalaceImpression(id)));
}

/** 零大模型确定性筛选当前应直接拼入核心记忆的岁月印象（全部年度 + 当年最小未折叠覆盖，防断链与重叠）。 */
export async function selectActiveImpressionsForCore(characterId: string): Promise<{
  annual: PalaceImpression[];
  recent: PalaceImpression[];
  annualText: string;
  recentText: string;
}> {
  const all = await loadPalaceImpressions(characterId);
  const existingIds = new Set(all.map((i) => i.id));
  const annual = all
    .filter((i) => i.granularity === "year" && i.summary.trim().length > 0)
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  // 仅当 foldedIntoId 指向的父记录真实存在时才视为已折叠；同时剔除已被某份年度/更粗周期完整覆盖的重叠项
  const isCoveredBy = (inner: PalaceImpression, outer: PalaceImpression) =>
    outer.id !== inner.id &&
    outer.summary.trim().length > 0 &&
    outer.periodStart <= inner.periodStart &&
    outer.periodEnd >= inner.periodEnd;

  const unfoldedCandidates = all
    .filter(
      (i) =>
        i.granularity !== "year" &&
        (!i.foldedIntoId || !existingIds.has(i.foldedIntoId)) &&
        i.summary.trim().length > 0,
    )
    .filter((i) => !annual.some((y) => isCoveredBy(i, y)));

  const granOrder: Record<PalaceImpressionGranularity, number> = {
    year: 4,
    half_year: 3,
    quarter: 2,
    month: 1,
  };
  const recent = unfoldedCandidates
    .filter(
      (i) =>
        !unfoldedCandidates.some(
          (other) => granOrder[other.granularity] > granOrder[i.granularity] && isCoveredBy(i, other),
        ),
    )
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  const formatLine = (item: PalaceImpression) => {
    const tag =
      item.granularity === "year"
        ? "年度印象"
        : item.granularity === "half_year"
          ? "半年度印象"
          : item.granularity === "quarter"
            ? "季度印象"
            : "月度印象";
    const tone = item.emotionalTone ? `·${item.emotionalTone}` : "";
    return `- [${tag} ${item.periodStart} ~ ${item.periodEnd}${tone}] ${item.summary}`;
  };

  const annualText =
    annual.length > 0 ? `【岁月回望 · 年度印象】\n${annual.map(formatLine).join("\n")}` : "";
  const recentText =
    recent.length > 0 ? `【岁月回望 · 近期印象】\n${recent.map(formatLine).join("\n")}` : "";

  return { annual, recent, annualText, recentText };
}
