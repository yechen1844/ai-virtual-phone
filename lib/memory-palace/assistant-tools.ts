// lib/memory-palace/assistant-tools.ts
// 记忆助手 · 只读检索工具集（记忆宫殿全库 + 原始聊天记录）与受控落库执行器。
// 严格遵循：检索只读，任何写入仅在用户点击「确认应用」后执行，不物理删除历史记录。

import { loadSourceTimeline } from "../complex-memory/source";
import {
  cosineSimilarity,
  generateEmbedding,
  keywordOverlapRatio,
  resolveEmbeddingModel,
} from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { formatTimelineEntryForSummarization } from "../short-term-assembler";
import { loadPalaceConfig } from "./config";
import {
  ALL_PLATE_ROOMS,
  archiveDemotedPlateEntry,
  createPalaceCoreSnapshot,
  normalizeMonthDay,
  upsertPalaceCalendarAnchor,
} from "./core-evolution";
import {
  loadPalaceBoxes,
  loadPalaceCalendarAnchors,
  loadPalaceDailies,
  loadPalaceImpressions,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceStates,
  loadPalaceTensions,
  palacePlateId,
  savePalaceBox,
  savePalaceCalendarAnchor,
  savePalaceDaily,
  savePalaceImpression,
  savePalaceNode,
  savePalacePlate,
  savePalaceState,
  savePalaceTension,
} from "./db";
import { mirrorPalaceCoreToFloat, mirrorPalaceNodeToFloat } from "./mirror";
import { loadPalaceRecallReceipts } from "./receipts";
import type {
  PalaceAssistantItemKind,
  PalaceAssistantProposal,
  PalaceAssistantRef,
  PalaceEventBox,
  PalaceNode,
  PalacePlateRoom,
  PalaceTensionStatus,
} from "./types";
import { dateFromTimestamp, dateString, normalizeEntityKey } from "./utils";

export const MEMORY_PALACE_UPDATED_EVENT = "float:memory-palace-updated";

export function emitMemoryPalaceUpdated(characterId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(MEMORY_PALACE_UPDATED_EVENT, { detail: { characterId } }));
}

export type ResolvedAssistantItem = {
  kind: PalaceAssistantItemKind;
  id: string;
  room?: PalacePlateRoom;
  title: string;
  subtitle: string;
  text: string;
  date?: string;
  status?: string;
  entity?: string;
  monthDay?: string;
};

const ROOM_LABELS: Record<PalacePlateRoom, string> = {
  self_notes: "我亲手记下的事",
  user: "关于你",
  self: "关于我",
  bond: "我们之间",
  shared_jokes: "共同梗与约定",
};

const TENSION_STATUS_LABELS: Record<PalaceTensionStatus, string> = {
  active: "活跃",
  resolved: "已释怀",
  fulfilled: "已实现",
  disappointed: "已落空",
  faded: "已淡化",
};

/** 实时从数据库拉取单条记忆详情，供悬浮窗卡片显示与原地编辑。 */
export async function resolveAssistantItems(
  characterId: string,
  refs: PalaceAssistantRef[],
): Promise<ResolvedAssistantItem[]> {
  if (!characterId || refs.length === 0) return [];
  const needKinds = new Set(refs.map((r) => r.kind));
  const [plates, states, boxes, nodes, tensions, dailies, anchors, impressions] = await Promise.all([
    needKinds.has("plate") ? loadPalacePlates(characterId) : Promise.resolve([]),
    needKinds.has("state") ? loadPalaceStates(characterId) : Promise.resolve([]),
    needKinds.has("box") ? loadPalaceBoxes(characterId) : Promise.resolve([]),
    needKinds.has("node") ? loadPalaceNodes(characterId) : Promise.resolve([]),
    needKinds.has("tension") ? loadPalaceTensions(characterId) : Promise.resolve([]),
    needKinds.has("daily") ? loadPalaceDailies(characterId) : Promise.resolve([]),
    needKinds.has("anchor") ? loadPalaceCalendarAnchors(characterId) : Promise.resolve([]),
    needKinds.has("impression") ? loadPalaceImpressions(characterId) : Promise.resolve([]),
  ]);

  const results: ResolvedAssistantItem[] = [];
  const seen = new Set<string>();

  for (const ref of refs) {
    const key = `${ref.kind}:${ref.room || ""}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (ref.kind === "plate") {
      for (const p of plates) {
        if (ref.room && p.room !== ref.room) continue;
        const entry = p.entries.find((e) => e.id === ref.id);
        if (entry) {
          results.push({
            kind: "plate",
            id: entry.id,
            room: p.room,
            title: `门牌 · ${ROOM_LABELS[p.room]}`,
            subtitle: `印证 ${entry.sourceCount} 次 · 始见 ${entry.firstLearnedAt.slice(0, 10)}`,
            text: entry.text,
            date: entry.firstLearnedAt.slice(0, 10),
            status: entry.locked ? "locked" : entry.pinned ? "pinned" : "active",
          });
          break;
        }
      }
    } else if (ref.kind === "state") {
      const s = states.find((x) => x.id === ref.id);
      if (s) {
        results.push({
          kind: "state",
          id: s.id,
          title: `状态 · ${s.entity}`,
          subtitle: `${s.status} · 记录 ${dateFromTimestamp(s.validFrom)}${s.validUntil ? ` · 至 ${s.validUntil.slice(0, 10)}` : ""}`,
          text: s.state,
          date: dateFromTimestamp(s.validFrom),
          status: s.status,
          entity: s.entity,
        });
      }
    } else if (ref.kind === "box") {
      const b = boxes.find((x) => x.id === ref.id);
      if (b) {
        results.push({
          kind: "box",
          id: b.id,
          title: `事件盒 · ${b.title}`,
          subtitle: `${b.status === "active" ? "活跃" : "休眠"} · ${b.nodeIds.length} 片段 · 更新 ${b.lastActiveAt.slice(0, 10)}`,
          text: b.summary,
          date: b.lastActiveAt.slice(0, 10),
          status: b.status,
        });
      }
    } else if (ref.kind === "node") {
      const n = nodes.find((x) => x.id === ref.id);
      if (n) {
        const isArch = n.tags.includes("核心归档");
        results.push({
          kind: "node",
          id: n.id,
          title: `${isArch ? "核心归档" : "记忆片段"} · ${n.date}`,
          subtitle: `${n.entities.slice(0, 4).join("、") || "无标签"}`,
          text: n.content,
          date: n.date,
          status: isArch ? "archived" : "active",
        });
      }
    } else if (ref.kind === "tension") {
      const t = tensions.find((x) => x.id === ref.id);
      if (t) {
        results.push({
          kind: "tension",
          id: t.id,
          title: `${t.kind === "attic" ? "阁楼牵挂" : "窗台期盼"}`,
          subtitle: `${TENSION_STATUS_LABELS[t.status] || t.status} · 记录 ${dateFromTimestamp(t.createdAt)}`,
          text: t.content,
          date: dateFromTimestamp(t.createdAt),
          status: t.status,
        });
      }
    } else if (ref.kind === "daily") {
      const d = dailies.find((x) => x.id === ref.id);
      if (d) {
        results.push({
          kind: "daily",
          id: d.id,
          title: `日记 · ${d.date}`,
          subtitle: d.moodSummary ? `心境：${d.moodSummary}` : "每日第一人称日记",
          text: d.content,
          date: d.date,
        });
      }
    } else if (ref.kind === "anchor") {
      const a = anchors.find((x) => x.id === ref.id);
      if (a) {
        results.push({
          kind: "anchor",
          id: a.id,
          title: `纪念日 · ${a.monthDay} ${a.title}`,
          subtitle: "日历循环锚点",
          text: a.summary,
          monthDay: a.monthDay,
        });
      }
    } else if (ref.kind === "impression") {
      const imp = impressions.find((x) => x.id === ref.id);
      if (imp) {
        results.push({
          kind: "impression",
          id: imp.id,
          title: `岁月印象 · ${imp.periodStart} ~ ${imp.periodEnd}`,
          subtitle: `${imp.granularity} · ${imp.emotionalTone || "温柔念想"}`,
          text: imp.summary,
          date: imp.periodEnd,
        });
      }
    }
  }

  return results;
}

/** 只读工具 1：关键词 + 向量检索记忆宫殿全库（默认含已归档状态方便核查）。 */
export async function toolSearchMemory(
  characterId: string,
  args: { query?: string; kinds?: string[]; includeArchived?: boolean; limit?: number },
): Promise<Array<ResolvedAssistantItem & { score: number }>> {
  const query = (args.query || "").trim();
  if (!query) return [];
  const limit = Math.max(1, Math.min(25, Number(args.limit) || 15));
  const includeArchived = args.includeArchived !== false;
  const kindFilter =
    Array.isArray(args.kinds) && args.kinds.length > 0
      ? new Set(args.kinds.map((k) => String(k).trim()))
      : null;
  const allow = (k: PalaceAssistantItemKind) => !kindFilter || kindFilter.has(k);

  const [plates, states, boxes, nodes, tensions, dailies, anchors, impressions] = await Promise.all([
    allow("plate") ? loadPalacePlates(characterId) : Promise.resolve([]),
    allow("state") ? loadPalaceStates(characterId) : Promise.resolve([]),
    allow("box") ? loadPalaceBoxes(characterId) : Promise.resolve([]),
    allow("node") ? loadPalaceNodes(characterId) : Promise.resolve([]),
    allow("tension") ? loadPalaceTensions(characterId) : Promise.resolve([]),
    allow("daily") ? loadPalaceDailies(characterId) : Promise.resolve([]),
    allow("anchor") ? loadPalaceCalendarAnchors(characterId) : Promise.resolve([]),
    allow("impression") ? loadPalaceImpressions(characterId) : Promise.resolve([]),
  ]);

  const cfg = loadPalaceConfig();
  const embCfg = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
  const qEmb =
    embCfg && resolveEmbeddingModel(embCfg)
      ? await generateEmbedding(query, embCfg).catch(() => null)
      : null;

  const compactQ = normalizeEntityKey(query);
  const terms = query
    .split(/[\s,，、。；;！？!?]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1);

  const textScore = (text: string, embA?: number[], embB?: number[]): number => {
    const kw = keywordOverlapRatio(query, text);
    const lower = text.toLowerCase();
    let hitBonus = 0;
    if (compactQ.length >= 2 && normalizeEntityKey(text).includes(compactQ)) hitBonus += 0.45;
    for (const term of terms) {
      if (term.length >= 2 && lower.includes(term.toLowerCase())) hitBonus += 0.18;
    }
    let vec = 0;
    if (qEmb) {
      if (embA?.length === qEmb.length) vec = Math.max(vec, cosineSimilarity(qEmb, embA));
      if (embB?.length === qEmb.length) vec = Math.max(vec, cosineSimilarity(qEmb, embB));
    }
    return Math.max(vec, kw * 0.75) + Math.min(0.6, hitBonus);
  };

  const candidates: Array<ResolvedAssistantItem & { score: number }> = [];

  for (const p of plates) {
    for (const e of p.entries) {
      const score = textScore(e.text);
      if (score >= 0.18) {
        candidates.push({
          kind: "plate",
          id: e.id,
          room: p.room,
          title: `门牌 · ${ROOM_LABELS[p.room]}`,
          subtitle: `印证 ${e.sourceCount} 次`,
          text: e.text,
          date: e.firstLearnedAt.slice(0, 10),
          status: e.locked ? "locked" : "active",
          score: score + 0.08,
        });
      }
    }
  }

  for (const s of states) {
    if (!includeArchived && s.status !== "active") continue;
    const score = textScore(`${s.entity} ${s.state} ${s.affects.join(" ")} ${s.triggerKeywords.join(" ")}`);
    if (score >= 0.18) {
      candidates.push({
        kind: "state",
        id: s.id,
        title: `状态 · ${s.entity}`,
        subtitle: `${s.status} · 记录 ${dateFromTimestamp(s.validFrom)}`,
        text: s.state,
        date: dateFromTimestamp(s.validFrom),
        status: s.status,
        entity: s.entity,
        score: score + (s.status === "active" ? 0.05 : 0),
      });
    }
  }

  for (const b of boxes) {
    const score = textScore(`${b.title} ${b.summary} ${b.entities.join(" ")} ${b.tags.join(" ")}`, b.summaryEmbedding, b.indexEmbedding);
    if (score >= 0.2) {
      candidates.push({
        kind: "box",
        id: b.id,
        title: `事件盒 · ${b.title}`,
        subtitle: `${b.status} · ${b.nodeIds.length} 片段 · ${b.lastActiveAt.slice(0, 10)}`,
        text: b.summary,
        date: b.lastActiveAt.slice(0, 10),
        status: b.status,
        score,
      });
    }
  }

  for (const n of nodes) {
    const isArch = n.tags.includes("核心归档");
    if (!includeArchived && isArch) continue;
    const score = textScore(`${n.indexText} ${n.content} ${n.entities.join(" ")} ${n.keywords.join(" ")}`, n.contentEmbedding, n.indexEmbedding);
    if (score >= 0.2) {
      candidates.push({
        kind: "node",
        id: n.id,
        title: `${isArch ? "核心归档" : "记忆片段"} · ${n.date}`,
        subtitle: n.entities.slice(0, 4).join("、") || "无标签",
        text: n.content,
        date: n.date,
        status: isArch ? "archived" : "active",
        score,
      });
    }
  }

  for (const t of tensions) {
    if (!includeArchived && t.status !== "active") continue;
    const score = textScore(`${t.content} ${t.relatedEntities.join(" ")}`, t.embedding);
    if (score >= 0.18) {
      candidates.push({
        kind: "tension",
        id: t.id,
        title: t.kind === "attic" ? "阁楼牵挂" : "窗台期盼",
        subtitle: `${TENSION_STATUS_LABELS[t.status] || t.status} · ${dateFromTimestamp(t.createdAt)}`,
        text: t.content,
        date: dateFromTimestamp(t.createdAt),
        status: t.status,
        score,
      });
    }
  }

  for (const d of dailies) {
    const score = textScore(`${d.date} ${d.indexText} ${d.content}`, d.contentEmbedding, d.indexEmbedding);
    if (score >= 0.24) {
      candidates.push({
        kind: "daily",
        id: d.id,
        title: `日记 · ${d.date}`,
        subtitle: d.moodSummary || "每日日记",
        text: d.content,
        date: d.date,
        score,
      });
    }
  }

  for (const a of anchors) {
    const score = textScore(`${a.monthDay} ${a.title} ${a.summary}`);
    if (score >= 0.18) {
      candidates.push({
        kind: "anchor",
        id: a.id,
        title: `纪念日 · ${a.monthDay} ${a.title}`,
        subtitle: "日历循环锚点",
        text: a.summary,
        monthDay: a.monthDay,
        score,
      });
    }
  }

  for (const imp of impressions) {
    if (!imp.summary.trim()) continue;
    const score = textScore(`${imp.emotionalTone} ${imp.summary}`);
    if (score >= 0.2) {
      candidates.push({
        kind: "impression",
        id: imp.id,
        title: `岁月印象 · ${imp.periodStart} ~ ${imp.periodEnd}`,
        subtitle: imp.granularity,
        text: imp.summary,
        date: imp.periodEnd,
        score,
      });
    }
  }

  return candidates.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** 只读工具 2：在全部历史聊天记录中按关键词检索，带前后各 3 条上下文。 */
export function toolSearchChatLog(
  characterId: string,
  args: { query?: string; limit?: number },
): Array<{ date: string; matchText: string; context: string }> {
  const query = (args.query || "").trim();
  if (!query) return [];
  const limit = Math.max(1, Math.min(20, Number(args.limit) || 12));
  const timeline = loadSourceTimeline(characterId, { full: true });
  const terms = query
    .split(/[\s,，、；;]+/u)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 1);
  if (terms.length === 0) return [];

  const hits: Array<{ date: string; matchText: string; context: string }> = [];
  let lastPickedIdx = -10;

  for (let i = 0; i < timeline.length; i++) {
    const entry = timeline[i];
    const lower = entry.content.toLowerCase();
    const matched = terms.every((t) => lower.includes(t)) || (terms.length > 1 && terms.some((t) => t.length >= 2 && lower.includes(t)));
    if (!matched) continue;
    if (i - lastPickedIdx < 3) continue; // 合并过近的命中上下文
    lastPickedIdx = i;

    const start = Math.max(0, i - 3);
    const end = Math.min(timeline.length, i + 4);
    const contextLines = timeline
      .slice(start, end)
      .map((e) => formatTimelineEntryForSummarization(e))
      .join("\n");
    hits.push({
      date: dateFromTimestamp(entry.timestamp),
      matchText: entry.content,
      context: contextLines,
    });
    if (hits.length >= limit) break;
  }

  return hits;
}

/** 只读工具 3：读取指定日期范围（最多连续 3 天）的真实聊天记录纯文本。 */
export function toolGetChatByDate(
  characterId: string,
  args: { startDate?: string; endDate?: string; keyword?: string },
): { startDate: string; endDate: string; totalCount: number; shownCount: number; content: string } {
  const startDate = (args.startDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    return { startDate: "", endDate: "", totalCount: 0, shownCount: 0, content: "日期格式需为 YYYY-MM-DD" };
  }
  let endDate = (args.endDate || startDate).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) endDate = startDate;

  // 限制最多拉连续 3 天，防止单次工具结果撑爆上下文
  const startMs = new Date(`${startDate}T00:00:00`).getTime();
  const endMs = new Date(`${endDate}T00:00:00`).getTime();
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs > 3 * 86_400_000) {
    endDate = dateFromTimestamp(new Date(startMs + 2 * 86_400_000).toISOString());
  }

  const timeline = loadSourceTimeline(characterId, { full: true }).filter((e) => {
    const d = dateFromTimestamp(e.timestamp);
    return d >= startDate && d <= endDate;
  });

  if (timeline.length === 0) {
    return { startDate, endDate, totalCount: 0, shownCount: 0, content: "该日期范围内无聊天记录" };
  }

  let picked = timeline;
  const kw = (args.keyword || "").trim().toLowerCase();
  if (kw) {
    const idxSet = new Set<number>();
    timeline.forEach((e, i) => {
      if (e.content.toLowerCase().includes(kw)) {
        for (let j = Math.max(0, i - 4); j <= Math.min(timeline.length - 1, i + 4); j++) {
          idxSet.add(j);
        }
      }
    });
    if (idxSet.size > 0) {
      picked = [...idxSet].sort((a, b) => a - b).map((i) => timeline[i]);
    }
  }

  return {
    startDate,
    endDate,
    totalCount: timeline.length,
    shownCount: picked.length,
    content: picked.map((e) => formatTimelineEntryForSummarization(e)).join("\n"),
  };
}

/**
 * 组装上一轮主聊天实际注入记忆的完整文本（排除已在 coreMemory 中的门牌与岁月印象，避免重复）。
 * 全部返回原文，不做字数截断。
 */
export async function buildLastInjectionContextText(characterId: string): Promise<string> {
  const latest = loadPalaceRecallReceipts(characterId)[0];
  if (!latest) return "";

  const sections: string[] = [];
  sections.push(
    `回执时间：${latest.timestamp}${latest.userQuery ? `\n当时触发消息：${latest.userQuery}` : ""}\n估算 Token：${latest.tokenEstimate}`,
  );

  if (latest.injectedIds) {
    const ids = latest.injectedIds;
    const [stateItems, tensionItems, anchorItems, recentItems, dailyItems] = await Promise.all([
      resolveAssistantItems(
        characterId,
        ids.stateIds.map((id) => ({ kind: "state" as const, id })),
      ),
      resolveAssistantItems(
        characterId,
        ids.tensionIds.map((id) => ({ kind: "tension" as const, id })),
      ),
      resolveAssistantItems(
        characterId,
        ids.anchorIds.map((id) => ({ kind: "anchor" as const, id })),
      ),
      resolveAssistantItems(
        characterId,
        ids.recentNodeIds.map((id) => ({ kind: "node" as const, id })),
      ),
      ids.yesterdayDailyId
        ? resolveAssistantItems(characterId, [{ kind: "daily" as const, id: ids.yesterdayDailyId }])
        : Promise.resolve([]),
    ]);

    const formatBlock = (label: string, items: ResolvedAssistantItem[]) => {
      if (items.length === 0) return;
      sections.push(
        `### ${label}（${items.length} 条）\n${items
          .map((it) => `- [${it.kind} id=${it.id}] ${it.title}${it.subtitle ? `（${it.subtitle}）` : ""}\n  ${it.text}`)
          .join("\n")}`,
      );
    };

    formatBlock("活跃时效状态板", stateItems);
    formatBlock("阁楼牵挂与窗台期盼", tensionItems);
    formatBlock("本轮触发的纪念日详情", anchorItems);
    formatBlock("最近记忆片段", recentItems);
    formatBlock("昨日日记", dailyItems);
  } else if (latest.activeStates.length > 0) {
    sections.push(`### 活跃状态摘要\n${latest.activeStates.map((s) => `- ${s}`).join("\n")}`);
  }

  if (latest.moodNote) {
    sections.push(`### 当时心境独白\n${latest.moodNote}`);
  }

  if (latest.recalledItems.length > 0) {
    sections.push(
      `### 按需召回与已归档旧状态命中（${latest.recalledItems.length} 条）\n${latest.recalledItems
        .map(
          (it) =>
            `- [${it.kind} id=${it.id}] ${it.title || "未命名"}${it.matchedBy ? `（命中：${it.matchedBy}）` : ""}\n  ${it.content}`,
        )
        .join("\n")}`,
    );
  }

  return sections.join("\n\n");
}

/** 只读工具 4：读取最新一轮召回回执（完整原文，不截断）。 */
export function toolGetLastInjection(characterId: string) {
  const latest = loadPalaceRecallReceipts(characterId)[0];
  if (!latest) return { found: false, message: "暂无主聊天召回回执记录" };
  return {
    found: true,
    timestamp: latest.timestamp,
    userQuery: latest.userQuery,
    tokenEstimate: latest.tokenEstimate,
    budgetExemptTokens: latest.budgetExemptTokens ?? 0,
    sectionStats: latest.sectionStats ?? [],
    activeStates: latest.activeStates,
    moodNote: latest.moodNote,
    injectedIds: latest.injectedIds,
    recalledItems: latest.recalledItems.map((it) => ({
      kind: it.kind,
      id: it.id,
      title: it.title,
      content: it.content,
      matchedBy: it.matchedBy,
    })),
  };
}

/** 轻量向量重算辅助（若未启用或无模型则静默跳过）。 */
async function tryEmbed(text: string): Promise<number[] | undefined> {
  const cfg = loadPalaceConfig();
  if (!cfg.vectorRecallEnabled) return undefined;
  const embCfg = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  if (!embCfg || !resolveEmbeddingModel(embCfg)) return undefined;
  return (await generateEmbedding(text, embCfg).catch(() => null)) ?? undefined;
}

/**
 * 受控落库执行器：仅由用户点击「确认应用」或原地「保存」调用。
 * 门牌/纪念日修改前自动存回滚快照；归档门牌走无损节点转存；变更后同步向量与 Float 镜像。
 */
export async function applyAssistantProposal(
  characterId: string,
  proposal: PalaceAssistantProposal,
  overrideText?: string,
): Promise<{ ok: boolean; message: string }> {
  const nowIso = new Date().toISOString();
  const today = dateString(0);
  const text = (overrideText !== undefined ? overrideText : proposal.newText).trim();

  if (proposal.op === "update_plate" && proposal.targetId) {
    if (!text) return { ok: false, message: "条文内容不能为空" };
    const plates = await loadPalacePlates(characterId);
    const targetPlate = plates.find(
      (p) => (!proposal.room || p.room === proposal.room) && p.entries.some((e) => e.id === proposal.targetId),
    );
    if (!targetPlate) return { ok: false, message: "未找到对应门牌条文" };
    const targetEntry = targetPlate.entries.find((e) => e.id === proposal.targetId);
    if (targetEntry?.locked) return { ok: false, message: "该门牌条文已锁定，请先解锁后再修改" };
    await createPalaceCoreSnapshot(characterId, today, "manual_edit").catch(() => {});
    await savePalacePlate({
      ...targetPlate,
      entries: targetPlate.entries.map((e) =>
        e.id === proposal.targetId ? { ...e, text, updatedAt: nowIso } : e,
      ),
      updatedAt: nowIso,
    });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: "已更新门牌条文（已留回滚快照）" };
  }

  if (proposal.op === "add_plate") {
    if (!text) return { ok: false, message: "条文内容不能为空" };
    const room: PalacePlateRoom =
      proposal.room && ALL_PLATE_ROOMS.includes(proposal.room) ? proposal.room : "bond";
    const plates = await loadPalacePlates(characterId);
    const plate = plates.find((p) => p.room === room);
    await createPalaceCoreSnapshot(characterId, today, "manual_edit").catch(() => {});
    const newEntry = {
      id: `pplate_${room}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      firstLearnedAt: nowIso,
      sourceCount: 1,
      updatedAt: nowIso,
    };
    await savePalacePlate({
      id: plate?.id ?? palacePlateId(characterId, room),
      characterId,
      room,
      entries: plate ? [...plate.entries, newEntry] : [newEntry],
      updatedAt: nowIso,
    });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已新增至门牌「${ROOM_LABELS[room]}」（已留回滚快照）` };
  }

  if (proposal.op === "demote_plate" && proposal.targetId) {
    const plates = await loadPalacePlates(characterId);
    const targetPlate = plates.find(
      (p) => (!proposal.room || p.room === proposal.room) && p.entries.some((e) => e.id === proposal.targetId),
    );
    if (!targetPlate) return { ok: false, message: "未找到对应门牌条文" };
    const entry = targetPlate.entries.find((e) => e.id === proposal.targetId);
    if (!entry) return { ok: false, message: "未找到对应门牌条文" };
    if (entry.locked) return { ok: false, message: "该门牌条文已锁定，请先解锁后再降级归档" };
    await createPalaceCoreSnapshot(characterId, today, "manual_edit").catch(() => {});
    await savePalacePlate({
      ...targetPlate,
      entries: targetPlate.entries.filter((e) => e.id !== proposal.targetId),
      updatedAt: nowIso,
    });
    await archiveDemotedPlateEntry(
      characterId,
      targetPlate.room,
      entry,
      proposal.reason || "记忆助手核对后降级归档",
      nowIso,
    ).catch(() => {});
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: "已将该门牌降级移入归档库（已留回滚快照）" };
  }

  if (proposal.op === "update_state" && proposal.targetId) {
    if (!text) return { ok: false, message: "状态内容不能为空" };
    const states = await loadPalaceStates(characterId);
    const st = states.find((x) => x.id === proposal.targetId);
    if (!st) return { ok: false, message: "未找到对应状态条目" };
    await savePalaceState({
      ...st,
      entity: proposal.entity?.trim() || st.entity,
      state: text,
      updatedAt: nowIso,
    });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已更新状态「${proposal.entity?.trim() || st.entity}」` };
  }

  if (proposal.op === "expire_state" && proposal.targetId) {
    const states = await loadPalaceStates(characterId);
    const st = states.find((x) => x.id === proposal.targetId);
    if (!st) return { ok: false, message: "未找到对应状态条目" };
    await savePalaceState({ ...st, status: "expired", updatedAt: nowIso });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已将状态「${st.entity}」归档为已到期` };
  }

  if (proposal.op === "add_state") {
    if (!text) return { ok: false, message: "状态内容不能为空" };
    const entity = (proposal.entity || proposal.title || "近期状况").trim();
    await savePalaceState({
      id: `pstate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      characterId,
      entity,
      state: text,
      affects: [],
      triggerKeywords: [entity],
      validFrom: nowIso,
      validUntil: null,
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已新增活跃状态「${entity}」` };
  }

  if (proposal.op === "update_box" && proposal.targetId) {
    if (!text) return { ok: false, message: "事件盒摘要不能为空" };
    const boxes = await loadPalaceBoxes(characterId);
    const box = boxes.find((x) => x.id === proposal.targetId);
    if (!box) return { ok: false, message: "未找到对应事件盒" };
    const nextTitle = proposal.title?.trim() || box.title;
    const [sEmb, iEmb] = await Promise.all([
      tryEmbed(text),
      tryEmbed(`${nextTitle} ${box.entities.join(" ")} ${box.tags.join(" ")}`),
    ]);
    const updated: PalaceEventBox = {
      ...box,
      title: nextTitle,
      summary: text,
      summaryEmbedding: sEmb ?? box.summaryEmbedding,
      indexEmbedding: iEmb ?? box.indexEmbedding,
      updatedAt: nowIso,
    };
    await savePalaceBox(updated);
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已更新事件盒「${nextTitle}」并刷新向量` };
  }

  if (proposal.op === "update_node" && proposal.targetId) {
    if (!text) return { ok: false, message: "记忆片段内容不能为空" };
    const nodes = await loadPalaceNodes(characterId);
    const node = nodes.find((x) => x.id === proposal.targetId);
    if (!node) return { ok: false, message: "未找到对应记忆片段" };
    const idxText = text.slice(0, 100);
    const [cEmb, iEmb] = await Promise.all([
      tryEmbed(text),
      tryEmbed(`${idxText} ${node.entities.join(" ")} ${node.keywords.join(" ")}`),
    ]);
    const updated: PalaceNode = {
      ...node,
      content: text,
      indexText: idxText,
      contentEmbedding: cEmb ?? node.contentEmbedding,
      indexEmbedding: iEmb ?? node.indexEmbedding,
    };
    await savePalaceNode(updated);
    await mirrorPalaceNodeToFloat(updated).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: "已更新记忆片段并刷新向量" };
  }

  if (proposal.op === "add_node") {
    if (!text) return { ok: false, message: "记忆片段内容不能为空" };
    const idxText = text.slice(0, 100);
    const [cEmb, iEmb] = await Promise.all([tryEmbed(text), tryEmbed(idxText)]);
    const node: PalaceNode = {
      id: `pnode_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      characterId,
      timestamp: nowIso,
      date: today,
      boxId: null,
      content: text,
      indexText: idxText,
      entities: proposal.entity ? [proposal.entity.trim()] : [],
      tags: ["记忆助手补充"],
      keywords: [],
      emotion: { valence: 0, arousal: 0.3 },
      importanceScore: 0.72,
      contentEmbedding: cEmb,
      indexEmbedding: iEmb,
      links: [],
      accessCount: 0,
      lastAccessedAt: nowIso,
      createdAt: nowIso,
    };
    await savePalaceNode(node);
    await mirrorPalaceNodeToFloat(node).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: "已补录一条新记忆片段" };
  }

  if (proposal.op === "update_tension" && proposal.targetId) {
    if (!text) return { ok: false, message: "内容不能为空" };
    const tensions = await loadPalaceTensions(characterId);
    const t = tensions.find((x) => x.id === proposal.targetId);
    if (!t) return { ok: false, message: "未找到对应牵挂/期盼" };
    const emb = await tryEmbed([text, ...t.relatedEntities].join(" "));
    await savePalaceTension({
      ...t,
      content: text,
      embedding: emb ?? t.embedding,
      updatedAt: nowIso,
    });
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: "已更新该条牵挂/期盼" };
  }

  if (proposal.op === "archive_tension" && proposal.targetId) {
    const tensions = await loadPalaceTensions(characterId);
    const t = tensions.find((x) => x.id === proposal.targetId);
    if (!t) return { ok: false, message: "未找到对应牵挂/期盼" };
    const nextStatus: PalaceTensionStatus =
      proposal.tensionStatus && ["resolved", "fulfilled", "disappointed", "faded"].includes(proposal.tensionStatus)
        ? proposal.tensionStatus
        : "faded";
    await savePalaceTension({ ...t, status: nextStatus, updatedAt: nowIso });
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已归档该条牵挂/期盼（${TENSION_STATUS_LABELS[nextStatus]}）` };
  }

  if (proposal.op === "update_daily" && proposal.targetId) {
    if (!text) return { ok: false, message: "日记正文不能为空" };
    const dailies = await loadPalaceDailies(characterId);
    const d = dailies.find((x) => x.id === proposal.targetId);
    if (!d) return { ok: false, message: "未找到对应日记" };
    const [cEmb, iEmb] = await Promise.all([tryEmbed(text), tryEmbed(text.slice(0, 80))]);
    await savePalaceDaily({
      ...d,
      content: text,
      contentEmbedding: cEmb ?? d.contentEmbedding,
      indexEmbedding: iEmb ?? d.indexEmbedding,
      updatedAt: nowIso,
    });
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已更新 ${d.date} 日记` };
  }

  if (proposal.op === "update_anchor") {
    if (proposal.targetId) {
      const anchors = await loadPalaceCalendarAnchors(characterId);
      const a = anchors.find((x) => x.id === proposal.targetId);
      if (!a) return { ok: false, message: "未找到对应纪念日" };
      const md = proposal.monthDay ? normalizeMonthDay(proposal.monthDay) : a.monthDay;
      if (!md) return { ok: false, message: "纪念日日期格式不正确（如 06-15）" };
      await createPalaceCoreSnapshot(characterId, today, "manual_edit").catch(() => {});
      await savePalaceCalendarAnchor({
        ...a,
        monthDay: md,
        title: proposal.title?.trim() || a.title,
        summary: text || a.summary,
        updatedAt: nowIso,
      });
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      emitMemoryPalaceUpdated(characterId);
      return { ok: true, message: `已更新纪念日「${proposal.title?.trim() || a.title}」` };
    }
    const created = await upsertPalaceCalendarAnchor(characterId, {
      monthDay: proposal.monthDay,
      title: proposal.title,
      summary: text,
    });
    if (!created) return { ok: false, message: "请提供合法的月日与名称" };
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: `已登记纪念日「${created.title}」` };
  }

  return { ok: false, message: "暂不支持该操作类型" };
}

/** 直接原地编辑某条已展示的记忆条目（跳过助手提案流程）。 */
export async function directUpdateMemoryItem(
  characterId: string,
  item: ResolvedAssistantItem,
  newText: string,
): Promise<{ ok: boolean; message: string }> {
  const opMap: Record<PalaceAssistantItemKind, PalaceAssistantProposal["op"] | null> = {
    plate: "update_plate",
    state: "update_state",
    box: "update_box",
    node: "update_node",
    tension: "update_tension",
    daily: "update_daily",
    anchor: "update_anchor",
    impression: null,
  };
  if (item.kind === "impression") {
    const imps = await loadPalaceImpressions(characterId);
    const target = imps.find((x) => x.id === item.id);
    if (!target) return { ok: false, message: "未找到对应岁月印象" };
    await savePalaceImpression({
      ...target,
      summary: newText.trim() || target.summary,
      updatedAt: new Date().toISOString(),
    });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    emitMemoryPalaceUpdated(characterId);
    return { ok: true, message: "已更新岁月印象" };
  }
  const op = opMap[item.kind];
  if (!op) return { ok: false, message: "不支持编辑此类型" };
  return applyAssistantProposal(characterId, {
    id: `direct_${Date.now()}`,
    op,
    targetId: item.id,
    room: item.room,
    entity: item.entity,
    monthDay: item.monthDay,
    newText,
    status: "pending",
  });
}

/** 直接原地归档某条记忆条目（绝不物理删除）。 */
export async function directArchiveMemoryItem(
  characterId: string,
  item: ResolvedAssistantItem,
): Promise<{ ok: boolean; message: string }> {
  if (item.kind === "plate") {
    return applyAssistantProposal(characterId, {
      id: `arch_${Date.now()}`,
      op: "demote_plate",
      targetId: item.id,
      room: item.room,
      newText: item.text,
      reason: "在记忆助手中手动降级归档",
      status: "pending",
    });
  }
  if (item.kind === "state") {
    return applyAssistantProposal(characterId, {
      id: `arch_${Date.now()}`,
      op: "expire_state",
      targetId: item.id,
      newText: item.text,
      status: "pending",
    });
  }
  if (item.kind === "tension") {
    return applyAssistantProposal(characterId, {
      id: `arch_${Date.now()}`,
      op: "archive_tension",
      targetId: item.id,
      tensionStatus: "faded",
      newText: item.text,
      status: "pending",
    });
  }
  return { ok: false, message: "该类型暂不支持快捷归档，可点击编辑修订" };
}
