// lib/memory-palace/core-evolution.ts
// 记忆宫殿 · 非破坏式核心演进、版本快照回滚、降级归档与日历锚点（纪念日黏性展开）。

import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadPalaceConfig } from "./config";
import {
  deletePalaceCalendarAnchor,
  deletePalaceCoreSnapshot,
  loadPalaceCalendarAnchors,
  loadPalaceCoreSnapshots,
  loadPalacePlates,
  palacePlateId,
  savePalaceCalendarAnchor,
  savePalaceCalendarAnchors,
  savePalaceCoreSnapshot,
  savePalaceNode,
  savePalacePlate,
  savePalacePlates,
} from "./db";
import { mirrorPalaceCoreToFloat, mirrorPalaceNodeToFloat } from "./mirror";
import type {
  PalaceCalendarAnchor,
  PalaceCoreSnapshot,
  PalaceNode,
  PalacePlate,
  PalacePlateEntry,
  PalacePlateRoom,
  PalaceRecallItem,
} from "./types";
import { dateFromTimestamp, dateString, normalizeEntityKey } from "./utils";

/** 后台自动消化 / 精简审视 / 容量上限管理的四块系统门牌（不含爱人自留地 self_notes） */
export const PLATE_ROOMS: PalacePlateRoom[] = ["user", "self", "bond", "shared_jokes"];

/** 全部门牌房间（含爱人自留地 self_notes），用于注入、快照回滚与 UI 展示 */
export const ALL_PLATE_ROOMS: PalacePlateRoom[] = ["self_notes", "user", "self", "bond", "shared_jokes"];

/** 注入给爱人与 UI 展示共用的稳定短编号前缀 */
export const PLATE_CODE_PREFIX: Record<PalacePlateRoom, string> = {
  self_notes: "P",
  user: "U",
  self: "S",
  bond: "B",
  shared_jokes: "J",
};

const CODE_PREFIX_TO_ROOM: Record<string, PalacePlateRoom> = {
  P: "self_notes",
  U: "user",
  S: "self",
  B: "bond",
  J: "shared_jokes",
};

/** 解析如 P1 / [P1] / u3 / B2 / S1 / J4 为房间与 0-based 索引。 */
export function parsePlateCode(raw: string): {
  room: PalacePlateRoom;
  index: number;
  normalizedCode: string;
} | null {
  const cleaned = (raw || "").trim().replace(/^[\[\(（【]+|[\]\)）】]+$/g, "").trim().toUpperCase();
  const m = /^([PUSBJ])(\d+)$/.exec(cleaned);
  if (!m) return null;
  const room = CODE_PREFIX_TO_ROOM[m[1]];
  const num = Number(m[2]);
  if (!room || !Number.isInteger(num) || num < 1) return null;
  return {
    room,
    index: num - 1,
    normalizedCode: `${m[1]}${num}`,
  };
}

export const PLATE_CAPS: Partial<Record<PalacePlateRoom, number>> = {
  user: 12,
  self: 10,
  bond: 10,
  shared_jokes: 10,
};

const MAX_SNAPSHOTS_PER_CHAR = 40;

export type PlateIncrementalOp = {
  action?: "add" | "update" | "demote";
  room?: PalacePlateRoom;
  targetId?: string;
  text?: string;
  reason?: string;
};

export type CalendarAnchorInput = {
  monthDay?: string;
  title?: string;
  summary?: string;
};

function clonePlates(plates: PalacePlate[]): PalacePlate[] {
  return plates.map((p) => ({
    ...p,
    entries: p.entries.map((e) => ({ ...e })),
  }));
}

function cloneAnchors(anchors: PalaceCalendarAnchor[]): PalaceCalendarAnchor[] {
  return anchors.map((a) => ({
    ...a,
    relatedNodeIds: [...a.relatedNodeIds],
  }));
}

/** 修改核心门牌或日历锚点前留一份版本快照（最多保留 40 份）。 */
export async function createPalaceCoreSnapshot(
  characterId: string,
  date: string,
  reason: PalaceCoreSnapshot["reason"],
): Promise<PalaceCoreSnapshot> {
  const [plates, anchors, existing] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceCalendarAnchors(characterId),
    loadPalaceCoreSnapshots(characterId),
  ]);

  const snap: PalaceCoreSnapshot = {
    id: `psnap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    characterId,
    date,
    reason,
    plates: clonePlates(plates),
    anchors: cloneAnchors(anchors),
    createdAt: new Date().toISOString(),
  };

  await savePalaceCoreSnapshot(snap);

  if (existing.length >= MAX_SNAPSHOTS_PER_CHAR) {
    const stale = existing.slice(MAX_SNAPSHOTS_PER_CHAR - 1);
    await Promise.all(stale.map((s) => deletePalaceCoreSnapshot(s.id)));
  }

  return snap;
}

/** 一键回滚到指定的核心记忆快照（回滚前先为当前状态兜底留档）。 */
export async function rollbackPalaceCoreSnapshot(
  characterId: string,
  snapshotId: string,
): Promise<boolean> {
  const [snapshots, currentAnchors] = await Promise.all([
    loadPalaceCoreSnapshots(characterId),
    loadPalaceCalendarAnchors(characterId),
  ]);
  const target = snapshots.find((s) => s.id === snapshotId);
  if (!target) return false;

  const today = dateString(0);
  await createPalaceCoreSnapshot(characterId, today, "rollback");

  const nowIso = new Date().toISOString();
  const nextPlates: PalacePlate[] = ALL_PLATE_ROOMS.map((room) => {
    const found = target.plates.find((p) => p.room === room);
    return {
      id: palacePlateId(characterId, room),
      characterId,
      room,
      entries: found ? found.entries.map((e) => ({ ...e })) : [],
      updatedAt: nowIso,
    };
  });
  await savePalacePlates(nextPlates);

  const targetAnchorIds = new Set(target.anchors.map((a) => a.id));
  await Promise.all(
    currentAnchors.filter((a) => !targetAnchorIds.has(a.id)).map((a) => deletePalaceCalendarAnchor(a.id)),
  );
  if (target.anchors.length > 0) {
    await savePalaceCalendarAnchors(cloneAnchors(target.anchors));
  }

  await mirrorPalaceCoreToFloat(characterId).catch(() => {});
  return true;
}

/** 把从门牌淘汰/降级的条目无损转存到可检索长期节点库，绝不静默丢弃。 */
export async function archiveDemotedPlateEntry(
  characterId: string,
  room: PalacePlateRoom,
  entry: PalacePlateEntry,
  reason: string,
  nowIso: string,
): Promise<PalaceNode> {
  const learnedIso = entry.firstLearnedAt || nowIso;
  const content = entry.text.trim();
  const indexText = content.slice(0, 120);
  const embConfig = loadPalaceConfig().vectorRecallEnabled
    ? resolveAuxiliaryApiConfig("embeddingApiConfigId")
    : null;
  const canEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));

  let contentEmbedding: number[] | undefined;
  let indexEmbedding: number[] | undefined;
  if (canEmb && embConfig) {
    const [cEmb, iEmb] = await Promise.all([
      generateEmbedding(content, embConfig),
      generateEmbedding(indexText, embConfig),
    ]);
    if (cEmb) contentEmbedding = cEmb;
    if (iEmb) indexEmbedding = iEmb;
  }

  const node: PalaceNode = {
    id: `pnode_arch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    characterId,
    timestamp: learnedIso,
    date: dateFromTimestamp(learnedIso),
    boxId: null,
    content,
    indexText,
    entities: [],
    tags: ["核心归档", room],
    keywords: [],
    emotion: { valence: 0, arousal: 0.2 },
    importanceScore: 0.72,
    contentEmbedding,
    indexEmbedding,
    links: [],
    archiveReason: reason?.trim() || undefined,
    accessCount: Math.max(1, entry.sourceCount),
    lastAccessedAt: nowIso,
    createdAt: learnedIso,
  };
  await savePalaceNode(node);
  await mirrorPalaceNodeToFloat(node).catch(() => {});
  return node;
}

/** 非破坏式门牌演进：支持增量 plateOps，并兼容旧式全量返回但绝不静默删掉旧条文。 */
export async function applyIncrementalPlateEvolution(params: {
  characterId: string;
  date: string;
  nowIso: string;
  reason: PalaceCoreSnapshot["reason"];
  plateOps?: PlateIncrementalOp[];
  legacyPlates?: Partial<Record<PalacePlateRoom, string[]>>;
}): Promise<{ nextPlates: PalacePlate[]; added: number; updated: number; demoted: number }> {
  const { characterId, date, nowIso, reason, plateOps, legacyPlates } = params;
  const existingPlates = await loadPalacePlates(characterId);
  const hasOps = Array.isArray(plateOps) && plateOps.length > 0;
  const hasLegacy = Boolean(legacyPlates && Object.keys(legacyPlates).length > 0);
  if (!hasOps && !hasLegacy) {
    return { nextPlates: existingPlates, added: 0, updated: 0, demoted: 0 };
  }

  await createPalaceCoreSnapshot(characterId, date, reason);

  const roomMap = new Map<PalacePlateRoom, PalacePlateEntry[]>();
  for (const room of PLATE_ROOMS) {
    const found = existingPlates.find((p) => p.room === room);
    roomMap.set(room, found ? found.entries.map((e) => ({ ...e })) : []);
  }

  let added = 0;
  let updated = 0;
  let demoted = 0;
  const newlyAddedIds = new Set<string>();
  const toArchive: Array<{ room: PalacePlateRoom; entry: PalacePlateEntry; reason: string }> = [];

  if (hasOps && plateOps) {
    for (const op of plateOps) {
      const room = op.room;
      if (!room || !PLATE_ROOMS.includes(room)) continue;
      const list = roomMap.get(room) ?? [];
      const text = op.text?.trim() || "";

      if (op.action === "demote" && op.targetId) {
        const idx = list.findIndex((e) => e.id === op.targetId);
        if (idx >= 0 && !list[idx].locked) {
          const [removed] = list.splice(idx, 1);
          toArchive.push({ room, entry: removed, reason: op.reason || "睡前认知消化降级归档" });
          demoted += 1;
        }
      } else if (op.action === "update" && op.targetId && text) {
        const target = list.find((e) => e.id === op.targetId);
        if (target && !target.locked) {
          target.text = text;
          target.sourceCount += 1;
          target.updatedAt = nowIso;
          updated += 1;
        }
      } else if (op.action === "add" && text) {
        const dup = list.find(
          (e) => e.text === text || normalizeEntityKey(e.text) === normalizeEntityKey(text),
        );
        if (dup) {
          dup.sourceCount += 1;
          dup.updatedAt = nowIso;
        } else {
          const newId = `pplate_${room}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          list.push({
            id: newId,
            text,
            firstLearnedAt: nowIso,
            sourceCount: 1,
            updatedAt: nowIso,
          });
          newlyAddedIds.add(newId);
          added += 1;
        }
      }
      roomMap.set(room, list);
    }
  } else if (hasLegacy && legacyPlates) {
    // 兼容自定义提示词返回的整表格式：锁定/置顶必留，遗漏条目进档案而非蒸发
    for (const room of PLATE_ROOMS) {
      const incoming = legacyPlates[room];
      if (!Array.isArray(incoming)) continue;
      const prevList = roomMap.get(room) ?? [];
      const keptIds = new Set<string>();
      const merged: PalacePlateEntry[] = [];

      for (const rawText of Array.from(new Set(incoming.map((t) => t.trim()).filter(Boolean)))) {
        const prev = prevList.find(
          (e) =>
            e.text === rawText ||
            e.text.includes(rawText) ||
            rawText.includes(e.text),
        );
        if (prev) {
          keptIds.add(prev.id);
          merged.push({
            ...prev,
            text: prev.locked ? prev.text : rawText,
            sourceCount: prev.sourceCount + 1,
            updatedAt: nowIso,
          });
        } else {
          const newId = `pplate_${room}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          merged.push({
            id: newId,
            text: rawText,
            firstLearnedAt: nowIso,
            sourceCount: 1,
            updatedAt: nowIso,
          });
          newlyAddedIds.add(newId);
          added += 1;
        }
      }

      for (const old of prevList) {
        if (keptIds.has(old.id)) continue;
        if (old.locked || old.pinned) {
          merged.push(old);
        } else {
          toArchive.push({ room, entry: old, reason: "门牌轮替降级归档" });
          demoted += 1;
        }
      }
      roomMap.set(room, merged);
    }
  }

  // 容量溢出时优先把非置顶/非锁定/非本轮刚新增且印证最少的旧条目降级归档
  for (const room of PLATE_ROOMS) {
    const list = roomMap.get(room) ?? [];
    const cap = PLATE_CAPS[room];
    if (typeof cap !== "number") continue;
    while (list.length > cap) {
      let evictIdx = -1;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (e.locked || e.pinned || newlyAddedIds.has(e.id)) continue;
        if (
          evictIdx < 0 ||
          e.sourceCount < list[evictIdx].sourceCount ||
          (e.sourceCount === list[evictIdx].sourceCount && e.updatedAt < list[evictIdx].updatedAt)
        ) {
          evictIdx = i;
        }
      }
      if (evictIdx < 0) break; // 全员锁定/置顶或皆为本轮新写入时保护性放行
      const [evicted] = list.splice(evictIdx, 1);
      toArchive.push({ room, entry: evicted, reason: "超出核心门牌容量自动归档" });
      demoted += 1;
    }
    roomMap.set(room, list);
  }

  const nextSystemPlates: PalacePlate[] = PLATE_ROOMS.map((room) => ({
    id: palacePlateId(characterId, room),
    characterId,
    room,
    entries: roomMap.get(room) ?? [],
    updatedAt: nowIso,
  }));

  await savePalacePlates(nextSystemPlates);
  await Promise.all(
    toArchive.map((item) =>
      archiveDemotedPlateEntry(characterId, item.room, item.entry, item.reason, nowIso).catch(() => null),
    ),
  );

  const existingSelfNotes = existingPlates.find((p) => p.room === "self_notes");
  const nextPlates = existingSelfNotes ? [existingSelfNotes, ...nextSystemPlates] : nextSystemPlates;

  return { nextPlates, added, updated, demoted };
}

function notifyPalacePlatesChanged(characterId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("float:memory-palace-updated", { detail: { characterId } }));
}

/**
 * 爱人通过「写入记忆」工具直接管理核心门牌：
 * - add：默认写入爱人自留地 self_notes（不受后台消化与容量上限影响），也可指定写入其它门牌
 * - update：按短编号（如 P1 / U2 / S1 / B3 / J1）原地改写未锁定条文
 * - archive：按短编号将未锁定条文移入归档节点库（绝不物理删除）
 * 每次改动前均留一份 tool_write 快照，支持随时一键回滚。
 */
export async function applyPartnerMemoryPlateAction(params: {
  characterId: string;
  action: "add" | "update" | "archive";
  code?: string;
  room?: PalacePlateRoom;
  content?: string;
  reason?: string;
  nowIso?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  room?: PalacePlateRoom;
  code?: string;
  entryText?: string;
  previousText?: string;
  duplicate?: boolean;
}> {
  const { characterId, action, reason } = params;
  const nowIso = params.nowIso || new Date().toISOString();
  const today = dateFromTimestamp(nowIso);
  const existingPlates = await loadPalacePlates(characterId);

  if (action === "add") {
    const text = (params.content || "").trim();
    if (!text) return { ok: false, error: "写入内容不能为空" };
    const targetRoom: PalacePlateRoom =
      params.room && ALL_PLATE_ROOMS.includes(params.room) ? params.room : "self_notes";
    const found = existingPlates.find((p) => p.room === targetRoom);
    const list: PalacePlateEntry[] = found ? found.entries.map((e) => ({ ...e })) : [];

    const dupIdx = list.findIndex(
      (e) => e.text === text || normalizeEntityKey(e.text) === normalizeEntityKey(text),
    );
    if (dupIdx >= 0) {
      list[dupIdx] = {
        ...list[dupIdx],
        sourceCount: list[dupIdx].sourceCount + 1,
        updatedAt: nowIso,
      };
      await savePalacePlate({
        id: palacePlateId(characterId, targetRoom),
        characterId,
        room: targetRoom,
        entries: list,
        updatedAt: nowIso,
      });
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      notifyPalacePlatesChanged(characterId);
      return {
        ok: true,
        room: targetRoom,
        code: `${PLATE_CODE_PREFIX[targetRoom]}${dupIdx + 1}`,
        entryText: list[dupIdx].text,
        duplicate: true,
      };
    }

    await createPalaceCoreSnapshot(characterId, today, "tool_write");

    const newEntry: PalacePlateEntry = {
      id: `pplate_${targetRoom}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      firstLearnedAt: nowIso,
      sourceCount: 1,
      updatedAt: nowIso,
    };
    list.push(newEntry);

    // self_notes 永不触发容量上限淘汰；系统门牌若超上限则只淘汰其它旧条目，保护本条新写入
    const cap = PLATE_CAPS[targetRoom];
    const archivedEntries: PalacePlateEntry[] = [];
    if (typeof cap === "number") {
      while (list.length > cap) {
        let evictIdx = -1;
        for (let i = 0; i < list.length; i++) {
          const e = list[i];
          if (e.locked || e.pinned || e.id === newEntry.id) continue;
          if (
            evictIdx < 0 ||
            e.sourceCount < list[evictIdx].sourceCount ||
            (e.sourceCount === list[evictIdx].sourceCount && e.updatedAt < list[evictIdx].updatedAt)
          ) {
            evictIdx = i;
          }
        }
        if (evictIdx < 0) break;
        const [evicted] = list.splice(evictIdx, 1);
        archivedEntries.push(evicted);
      }
    }

    await savePalacePlate({
      id: palacePlateId(characterId, targetRoom),
      characterId,
      room: targetRoom,
      entries: list,
      updatedAt: nowIso,
    });
    if (archivedEntries.length > 0) {
      await Promise.all(
        archivedEntries.map((entry) =>
          archiveDemotedPlateEntry(characterId, targetRoom, entry, "超出核心门牌容量自动归档", nowIso).catch(
            () => null,
          ),
        ),
      );
    }
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    notifyPalacePlatesChanged(characterId);
    const finalIdx = list.findIndex((e) => e.id === newEntry.id);
    return {
      ok: true,
      room: targetRoom,
      code: `${PLATE_CODE_PREFIX[targetRoom]}${(finalIdx >= 0 ? finalIdx : list.length - 1) + 1}`,
      entryText: text,
    };
  }

  const parsed = parsePlateCode(params.code || "");
  if (!parsed) {
    return { ok: false, error: "未提供有效的门牌编号（请使用如 P1 / U2 / S1 / B3 / J1）" };
  }
  const found = existingPlates.find((p) => p.room === parsed.room);
  const list: PalacePlateEntry[] = found ? found.entries.map((e) => ({ ...e })) : [];
  const target = list[parsed.index];
  if (!target) {
    return { ok: false, error: `未找到编号 ${parsed.normalizedCode} 对应的条文` };
  }
  if (target.locked) {
    return { ok: false, error: `条文 ${parsed.normalizedCode} 已被用户锁定，无法改动` };
  }

  if (action === "update") {
    const text = (params.content || "").trim();
    if (!text) return { ok: false, error: "修改后的条文内容不能为空" };
    const previousText = target.text;
    await createPalaceCoreSnapshot(characterId, today, "tool_write");
    list[parsed.index] = {
      ...target,
      text,
      updatedAt: nowIso,
    };
    await savePalacePlate({
      id: palacePlateId(characterId, parsed.room),
      characterId,
      room: parsed.room,
      entries: list,
      updatedAt: nowIso,
    });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    notifyPalacePlatesChanged(characterId);
    return {
      ok: true,
      room: parsed.room,
      code: parsed.normalizedCode,
      entryText: text,
      previousText,
    };
  }

  // archive（软移入归档库，绝不物理删除）
  await createPalaceCoreSnapshot(characterId, today, "tool_write");
  const [removed] = list.splice(parsed.index, 1);
  await savePalacePlate({
    id: palacePlateId(characterId, parsed.room),
    characterId,
    room: parsed.room,
    entries: list,
    updatedAt: nowIso,
  });
  await archiveDemotedPlateEntry(
    characterId,
    parsed.room,
    removed,
    reason?.trim() || "爱人主动移入归档",
    nowIso,
  ).catch(() => null);
  await mirrorPalaceCoreToFloat(characterId).catch(() => {});
  notifyPalacePlatesChanged(characterId);
  return {
    ok: true,
    room: parsed.room,
    code: parsed.normalizedCode,
    entryText: removed.text,
  };
}

/** 把 "6月15", "6.15", "2027-06-15", "06-15" 规范化成 "MM-DD"。 */
export function normalizeMonthDay(raw: string): string | null {
  const s = (raw || "").trim();
  const full = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(s);
  if (full) {
    const m = Number(full[2]);
    const d = Number(full[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }
  const md = /^(\d{1,2})[-/.月](\d{1,2})日?$/.exec(s);
  if (md) {
    const m = Number(md[1]);
    const d = Number(md[2]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }
  return null;
}

/** 写入或增量合并一条月日历循环锚点（生日、相识日、表白日等）。 */
export async function upsertPalaceCalendarAnchor(
  characterId: string,
  input: CalendarAnchorInput,
  nowIso = new Date().toISOString(),
): Promise<PalaceCalendarAnchor | null> {
  const monthDay = normalizeMonthDay(input.monthDay || "");
  const title = (input.title || "").trim();
  if (!monthDay || !title) return null;

  const summary = (input.summary || title).trim();
  const existing = await loadPalaceCalendarAnchors(characterId);
  const titleKey = normalizeEntityKey(title);
  const found = existing.find(
    (a) =>
      a.monthDay === monthDay &&
      (normalizeEntityKey(a.title) === titleKey ||
        normalizeEntityKey(a.title).includes(titleKey) ||
        titleKey.includes(normalizeEntityKey(a.title))),
  );

  if (found) {
    const nextTitle = found.title.length >= title.length ? found.title : title;
    const nextSummary = summary || found.summary;
    if (nextTitle === found.title && nextSummary === found.summary) {
      return found;
    }
    await createPalaceCoreSnapshot(characterId, dateFromTimestamp(nowIso), "digestion").catch(() => null);
    const updated: PalaceCalendarAnchor = {
      ...found,
      title: nextTitle,
      summary: nextSummary,
      updatedAt: nowIso,
    };
    await savePalaceCalendarAnchor(updated);
    return updated;
  }

  const created: PalaceCalendarAnchor = {
    id: `panch_${monthDay.replace("-", "")}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    characterId,
    monthDay,
    title,
    summary,
    relatedNodeIds: [],
    stickyTurnsLeft: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await savePalaceCalendarAnchor(created);
  return created;
}

const CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseChineseInt(token: string): number | null {
  if (/^\d+$/.test(token)) return Number(token);
  if (token === "十") return 10;
  if (token.startsWith("十")) {
    const ones = CN_DIGIT[token.slice(1)];
    return typeof ones === "number" ? 10 + ones : null;
  }
  if (token.includes("十")) {
    const [tensCh, onesCh] = token.split("十");
    const tens = CN_DIGIT[tensCh];
    const ones = onesCh ? CN_DIGIT[onesCh] : 0;
    if (typeof tens === "number" && typeof ones === "number") return tens * 10 + ones;
  }
  if (token.length === 2) {
    const a = CN_DIGIT[token[0]];
    const b = CN_DIGIT[token[1]];
    if (typeof a === "number" && typeof b === "number") return a * 10 + b;
  }
  return typeof CN_DIGIT[token] === "number" ? CN_DIGIT[token] : null;
}

function extractMentionedMonthDays(text: string): Set<string> {
  const out = new Set<string>();
  const numMatches = text.matchAll(/(?<!\d)(\d{1,2})[-/.月](\d{1,2})日?(?!\d)/g);
  for (const m of numMatches) {
    const norm = normalizeMonthDay(`${m[1]}-${m[2]}`);
    if (norm) out.add(norm);
  }
  const cnMatches = text.matchAll(/([一二三四五六七八九十]{1,2})月([一二三四五六七八九十]{1,3})[日号]?/g);
  for (const m of cnMatches) {
    const mo = parseChineseInt(m[1]);
    const dy = parseChineseInt(m[2]);
    if (mo && dy && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      out.add(`${String(mo).padStart(2, "0")}-${String(dy).padStart(2, "0")}`);
    }
  }
  return out;
}

function dayOfYearApprox(mmdd: string): number {
  const [m, d] = mmdd.split("-").map(Number);
  const dt = new Date(Date.UTC(2025, (m || 1) - 1, d || 1));
  const start = Date.UTC(2025, 0, 1);
  return Math.round((dt.getTime() - start) / 86_400_000);
}

function daysBetweenCalendarMonthDays(a: string, b: string): number {
  const diff = Math.abs(dayOfYearApprox(a) - dayOfYearApprox(b));
  return Math.min(diff, 365 - diff);
}

/** 生成紧凑的一行日历索引（进 coreMemory）以及按 ±7天/对话多轮黏性触发的详情文本。 */
export async function resolveTriggeredCalendarAnchors(
  characterId: string,
  queryText: string,
  nowMs: number,
  options?: { skipBoost?: boolean; userOnlyQuery?: string },
): Promise<{
  indexLine: string;
  expandedText: string;
  triggeredItems: PalaceRecallItem[];
}> {
  const anchors = await loadPalaceCalendarAnchors(characterId);
  if (anchors.length === 0) {
    return { indexLine: "", expandedText: "", triggeredItems: [] };
  }

  const cfg = loadPalaceConfig();
  const nowDate = new Date(nowMs);
  const todayMmDd = `${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
  const nowIso = nowDate.toISOString();

  const indexLine = `【重要日历索引】${anchors.map((a) => `${a.monthDay} ${a.title}`).join(" | ")}`;

  // 纪念日提及判定优先仅检测用户本轮发言，避免爱人上一轮自己提过“纪念日”造成无限自续杯循环
  const query = options?.userOnlyQuery !== undefined ? options.userOnlyQuery : (queryText || "");
  const compactQuery = normalizeEntityKey(query);
  const mentionedDays = extractMentionedMonthDays(query);
  const asksGeneralAnniversary = /纪念日|周年|在一起多久|什么时候认识|表白日|几号认识|生日/.test(query);

  const dirtyAnchors: PalaceCalendarAnchor[] = [];
  const expandedLines: string[] = [];
  const triggeredItems: PalaceRecallItem[] = [];

  for (const anchor of anchors) {
    const windowDays = anchor.windowDays ?? cfg.calendarWindowDays;
    const dist = daysBetweenCalendarMonthDays(todayMmDd, anchor.monthDay);
    const inCalendarWindow = dist <= windowDays;

    const titleKey = normalizeEntityKey(anchor.title).replace(/纪念日|日/g, "");
    const mentionedNow =
      mentionedDays.has(anchor.monthDay) ||
      (titleKey.length >= 2 && compactQuery.includes(titleKey)) ||
      (asksGeneralAnniversary && anchors.length <= 8);

    let triggerReason = "";
    let nextSticky = anchor.stickyTurnsLeft || 0;

    if (mentionedNow) {
      nextSticky = cfg.stickyMentionTurns;
      triggerReason = "对话提及（多轮展开保持）";
      if (!options?.skipBoost) {
        dirtyAnchors.push({ ...anchor, stickyTurnsLeft: nextSticky, lastTriggeredAt: nowIso });
      }
    } else if (nextSticky > 0) {
      triggerReason = `延续记忆中（余 ${nextSticky} 轮）`;
      if (!options?.skipBoost) {
        dirtyAnchors.push({ ...anchor, stickyTurnsLeft: nextSticky - 1 });
      }
    } else if (inCalendarWindow) {
      triggerReason = dist === 0 ? "就是今天" : `临近（距今 ${dist} 天）`;
    }

    if (triggerReason) {
      expandedLines.push(`- [${anchor.monthDay} · ${anchor.title} · ${triggerReason}] ${anchor.summary}`);
      triggeredItems.push({
        kind: "anchor",
        id: anchor.id,
        timestamp: anchor.monthDay,
        title: `${anchor.monthDay} ${anchor.title}`,
        content: anchor.summary,
        score: mentionedNow ? 1 : 0.92,
        matchedBy: triggerReason,
      });
    }
  }

  if (dirtyAnchors.length > 0 && !options?.skipBoost) {
    await savePalaceCalendarAnchors(dirtyAnchors).catch(() => {});
  }

  const expandedText =
    expandedLines.length > 0 ? `【重要日历与纪念回忆展开】\n${expandedLines.join("\n")}` : "";

  return { indexLine, expandedText, triggeredItems };
}
