// lib/memory-palace/db.ts
// 新「记忆宫殿」系统 · 专属 IndexedDB 存储层（ai_phone_memory_palace_db_v1）。
// 完全独立于 complex-memory 与原生记忆库。

import { openIndexedDbAtLeast } from "../idb-open";
import type {
  PalaceCalendarAnchor,
  PalaceCommunity,
  PalaceCoreSnapshot,
  PalaceDaily,
  PalaceDigestReport,
  PalaceEmotionState,
  PalaceEventBox,
  PalaceImpression,
  PalaceNode,
  PalacePlate,
  PalaceStateItem,
  PalaceTensionItem,
} from "./types";

export const MEMORY_PALACE_DB_NAME = "ai_phone_memory_palace_db_v1";
const DB_VERSION = 3;

export const STORE_NODES = "nodes";
export const STORE_BOXES = "boxes";
export const STORE_STATES = "states";
export const STORE_PLATES = "plates";
export const STORE_DAILIES = "dailies";
export const STORE_TENSIONS = "tensions";
export const STORE_EMOTIONS = "emotions";
export const STORE_DIGEST_REPORTS = "digest_reports";
export const STORE_COMMUNITIES = "communities";
export const STORE_IMPRESSIONS = "impressions";
export const STORE_CORE_SNAPSHOTS = "core_snapshots";
export const STORE_CALENDAR_ANCHORS = "calendar_anchors";

const ALL_STORES = [
  STORE_NODES,
  STORE_BOXES,
  STORE_STATES,
  STORE_PLATES,
  STORE_DAILIES,
  STORE_TENSIONS,
  STORE_EMOTIONS,
  STORE_DIGEST_REPORTS,
  STORE_COMMUNITIES,
  STORE_IMPRESSIONS,
  STORE_CORE_SNAPSHOTS,
  STORE_CALENDAR_ANCHORS,
] as const;

function hasBrowserApi(): boolean {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasBrowserApi()) return Promise.resolve(null);
  return openIndexedDbAtLeast(MEMORY_PALACE_DB_NAME, DB_VERSION, (db, _oldVersion, tx) => {
    for (const name of ALL_STORES) {
      const store = db.objectStoreNames.contains(name)
        ? tx?.objectStore(name)
        : db.createObjectStore(name, { keyPath: name === STORE_EMOTIONS ? "characterId" : "id" });
      if (store && name !== STORE_EMOTIONS && !store.indexNames.contains("by_character")) {
        store.createIndex("by_character", "characterId", { unique: false });
      }
    }
  }).catch(() => null);
}

function runReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// ── 按 (store, characterId) 维度轻量内存缓存，消除每轮聊天和刷新的全表 IndexedDB 重复搬运 ──
const _storeCharCache = new Map<string, Map<string, unknown[]>>();
const _storeCharInFlight = new Map<string, Promise<unknown[]>>();
const _emotionCache = new Map<string, PalaceEmotionState | null>();
const _storeEpoch = new Map<string, number>();

function getStoreEpoch(storeName: string): number {
  return _storeEpoch.get(storeName) ?? 0;
}

function bumpStoreEpoch(storeName: string): void {
  _storeEpoch.set(storeName, getStoreEpoch(storeName) + 1);
}

/** 清理缓存：传入 storeName/characterId 可精细失效，不传则全量清空（如数据导入/恢复后）。 */
export function invalidatePalaceDbCache(storeName?: string, characterId?: string): void {
  if (!storeName) {
    _storeCharCache.clear();
    _emotionCache.clear();
    _storeCharInFlight.clear();
    for (const name of ALL_STORES) bumpStoreEpoch(name);
    return;
  }
  bumpStoreEpoch(storeName);
  if (storeName === STORE_EMOTIONS) {
    if (characterId) _emotionCache.delete(characterId);
    else _emotionCache.clear();
    return;
  }
  if (characterId) {
    _storeCharCache.get(storeName)?.delete(characterId);
    _storeCharInFlight.delete(`${storeName}\u0000${characterId}`);
  } else {
    _storeCharCache.delete(storeName);
    const prefix = `${storeName}\u0000`;
    for (const k of Array.from(_storeCharInFlight.keys())) {
      if (k.startsWith(prefix)) _storeCharInFlight.delete(k);
    }
  }
}

function compareStrAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStrDesc(a: string, b: string): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

function normalizeAndSortStoreItems(storeName: string, items: unknown[]): unknown[] {
  if (storeName === STORE_NODES) {
    const dirty: PalaceNode[] = [];
    const normalized = (items as PalaceNode[]).map((n) => {
      if (!n.tags?.includes("核心归档")) return n;
      const match = ARCHIVE_REASON_SUFFIX_RE.exec(n.content || "");
      const hasPrefixIdx = ARCHIVE_INDEX_PREFIX_RE.test(n.indexText || "");
      const hasNoisyKw = Array.isArray(n.keywords) && n.keywords.includes("归档");
      if (!match && !hasPrefixIdx && !hasNoisyKw) return n;

      const cleanedContent = match ? n.content.replace(ARCHIVE_REASON_SUFFIX_RE, "").trim() : n.content;
      const cleanedReason = n.archiveReason || match?.[1]?.trim() || undefined;
      const cleanedIndex = hasPrefixIdx
        ? n.indexText.replace(ARCHIVE_INDEX_PREFIX_RE, "").trim().slice(0, 120)
        : n.indexText;
      const cleanedKeywords = hasNoisyKw
        ? n.keywords.filter(
            (k) => k !== "归档" && k !== "self_notes" && k !== "user" && k !== "self" && k !== "bond" && k !== "shared_jokes",
          )
        : n.keywords;
      const next: PalaceNode = {
        ...n,
        content: cleanedContent,
        indexText: cleanedIndex,
        keywords: cleanedKeywords,
        ...(cleanedReason ? { archiveReason: cleanedReason } : {}),
      };
      dirty.push(next);
      return next;
    });
    if (dirty.length > 0) {
      void putMany(STORE_NODES, dirty).catch(() => {});
    }
    return normalized.sort((a, b) => compareStrAsc(a.timestamp, b.timestamp));
  }
  if (storeName === STORE_BOXES) {
    return (items as PalaceEventBox[]).slice().sort((a, b) => compareStrDesc(a.lastActiveAt, b.lastActiveAt));
  }
  if (storeName === STORE_STATES || storeName === STORE_TENSIONS || storeName === STORE_COMMUNITIES) {
    return (items as Array<{ updatedAt: string }>).slice().sort((a, b) => compareStrDesc(a.updatedAt, b.updatedAt));
  }
  if (storeName === STORE_DAILIES) {
    return (items as PalaceDaily[]).slice().sort((a, b) => compareStrAsc(a.date, b.date));
  }
  if (storeName === STORE_DIGEST_REPORTS || storeName === STORE_CORE_SNAPSHOTS) {
    return (items as Array<{ createdAt: string }>).slice().sort((a, b) => compareStrDesc(a.createdAt, b.createdAt));
  }
  if (storeName === STORE_IMPRESSIONS) {
    return (items as PalaceImpression[])
      .slice()
      .sort((a, b) => compareStrAsc(a.periodStart, b.periodStart) || compareStrAsc(a.periodEnd, b.periodEnd));
  }
  if (storeName === STORE_CALENDAR_ANCHORS) {
    return (items as PalaceCalendarAnchor[]).slice().sort((a, b) => compareStrAsc(a.monthDay, b.monthDay));
  }
  return items;
}

async function getAllByChar<T>(storeName: string, characterId: string): Promise<T[]> {
  if (!characterId) return [];
  const cachedMap = _storeCharCache.get(storeName);
  const cached = cachedMap?.get(characterId);
  if (cached) return cached.slice() as T[];

  const flightKey = `${storeName}\u0000${characterId}`;
  const inFlight = _storeCharInFlight.get(flightKey);
  if (inFlight) {
    const res = await inFlight;
    return res.slice() as T[];
  }

  const startEpoch = getStoreEpoch(storeName);
  let promise: Promise<unknown[]> | null = null;
  promise = (async (): Promise<unknown[]> => {
    const db = await openDb();
    if (!db) return [];
    try {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const idx = store.index("by_character");
      const items = await runReq(idx.getAll(characterId));
      const arr = Array.isArray(items) ? normalizeAndSortStoreItems(storeName, items) : [];
      if (getStoreEpoch(storeName) === startEpoch) {
        let map = _storeCharCache.get(storeName);
        if (!map) {
          map = new Map();
          _storeCharCache.set(storeName, map);
        }
        map.set(characterId, arr);
      }
      return arr;
    } catch {
      return [];
    } finally {
      if (promise && _storeCharInFlight.get(flightKey) === promise) {
        _storeCharInFlight.delete(flightKey);
      }
    }
  })();

  _storeCharInFlight.set(flightKey, promise);
  const arr = await promise;
  return arr.slice() as T[];
}

async function getOne<T>(storeName: string, key: string): Promise<T | null> {
  if (storeName === STORE_EMOTIONS && _emotionCache.has(key)) {
    return (_emotionCache.get(key) ?? null) as T | null;
  }
  const db = await openDb();
  if (!db) return null;
  try {
    const startEpoch = getStoreEpoch(storeName);
    const tx = db.transaction(storeName, "readonly");
    const res = await runReq(tx.objectStore(storeName).get(key));
    const val = (res as T | undefined) ?? null;
    if (storeName === STORE_EMOTIONS && getStoreEpoch(storeName) === startEpoch) {
      _emotionCache.set(key, (val as PalaceEmotionState | null) ?? null);
    }
    return val;
  } catch {
    return null;
  }
}

async function putMany<T>(storeName: string, items: T[]): Promise<void> {
  if (items.length === 0) return;
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(storeName, "readwrite");
  const store = tx.objectStore(storeName);
  const touchedChars = new Set<string>();
  for (const item of items) {
    store.put(item);
    const cid = (item as { characterId?: unknown })?.characterId;
    if (typeof cid === "string" && cid) touchedChars.add(cid);
  }
  await txDone(tx);
  if (touchedChars.size > 0) {
    for (const cid of touchedChars) invalidatePalaceDbCache(storeName, cid);
  } else {
    invalidatePalaceDbCache(storeName);
  }
}

async function deleteOne(storeName: string, id: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).delete(id);
  await txDone(tx);
  invalidatePalaceDbCache(storeName);
}

// ── Nodes ──
const ARCHIVE_REASON_SUFFIX_RE = /（归档原因：([^）]+)）\s*$/;
const ARCHIVE_INDEX_PREFIX_RE = /^核心归档\s+(?:self_notes|user|self|bond|shared_jokes)\s+/;

export async function loadPalaceNodes(characterId: string): Promise<PalaceNode[]> {
  return getAllByChar<PalaceNode>(STORE_NODES, characterId);
}
export const savePalaceNode = (node: PalaceNode) => putMany(STORE_NODES, [node]);
export const savePalaceNodes = (nodes: PalaceNode[]) => putMany(STORE_NODES, nodes);
export const deletePalaceNode = (id: string) => deleteOne(STORE_NODES, id);

// ── EventBoxes ──
export async function loadPalaceBoxes(characterId: string): Promise<PalaceEventBox[]> {
  return getAllByChar<PalaceEventBox>(STORE_BOXES, characterId);
}
export const savePalaceBox = (box: PalaceEventBox) => putMany(STORE_BOXES, [box]);
export const savePalaceBoxes = (boxes: PalaceEventBox[]) => putMany(STORE_BOXES, boxes);
export const deletePalaceBox = (id: string) => deleteOne(STORE_BOXES, id);

// ── Temporal States ──
export async function loadPalaceStates(characterId: string): Promise<PalaceStateItem[]> {
  return getAllByChar<PalaceStateItem>(STORE_STATES, characterId);
}
export const savePalaceState = (item: PalaceStateItem) => putMany(STORE_STATES, [item]);
export const savePalaceStates = (items: PalaceStateItem[]) => putMany(STORE_STATES, items);
export const deletePalaceState = (id: string) => deleteOne(STORE_STATES, id);

// ── Room Plates ──
export function palacePlateId(characterId: string, room: PalacePlate["room"]): string {
  return `${characterId}:${room}`;
}

/** 读取角色门牌并自动自愈合并历史上因 `plate_${char}_${room}` 与 `${char}:${room}` 混用产生的重复房间记录。 */
export async function loadPalacePlates(characterId: string): Promise<PalacePlate[]> {
  const raw = await getAllByChar<PalacePlate>(STORE_PLATES, characterId);
  const byRoom = new Map<PalacePlate["room"], PalacePlate[]>();
  for (const p of raw) {
    const arr = byRoom.get(p.room) ?? [];
    arr.push(p);
    byRoom.set(p.room, arr);
  }

  const normalized: PalacePlate[] = [];
  const legacyIdsToDelete: string[] = [];
  const toPersist: PalacePlate[] = [];

  for (const [room, list] of byRoom.entries()) {
    const canonicalId = palacePlateId(characterId, room);
    if (list.length === 1 && list[0].id === canonicalId) {
      normalized.push(list[0]);
      continue;
    }
    // 合并同房间多条记录（按 text/id 去重，优先保留 locked / pinned 与更高 sourceCount）
    const entryMap = new Map<string, PalacePlate["entries"][number]>();
    let latestUpdatedAt = "";
    for (const plate of list) {
      if (plate.id !== canonicalId) legacyIdsToDelete.push(plate.id);
      if (plate.updatedAt > latestUpdatedAt) latestUpdatedAt = plate.updatedAt;
      for (const e of plate.entries) {
        const key = e.text.trim();
        if (!key) continue;
        const prev = entryMap.get(key);
        if (!prev) {
          entryMap.set(key, { ...e });
        } else {
          entryMap.set(key, {
            ...prev,
            pinned: Boolean(prev.pinned || e.pinned),
            locked: Boolean(prev.locked || e.locked),
            sourceCount: Math.max(prev.sourceCount, e.sourceCount),
            firstLearnedAt: prev.firstLearnedAt < e.firstLearnedAt ? prev.firstLearnedAt : e.firstLearnedAt,
            updatedAt: prev.updatedAt > e.updatedAt ? prev.updatedAt : e.updatedAt,
          });
        }
      }
    }
    const merged: PalacePlate = {
      id: canonicalId,
      characterId,
      room,
      entries: [...entryMap.values()],
      updatedAt: latestUpdatedAt || new Date().toISOString(),
    };
    normalized.push(merged);
    toPersist.push(merged);
  }

  if (toPersist.length > 0 || legacyIdsToDelete.length > 0) {
    void (async () => {
      try {
        if (toPersist.length > 0) await putMany(STORE_PLATES, toPersist);
        for (const oldId of legacyIdsToDelete) await deleteOne(STORE_PLATES, oldId);
      } catch {
        // 静默自愈不阻断读取
      }
    })();
  }

  return normalized;
}
export const savePalacePlate = (plate: PalacePlate) =>
  putMany(STORE_PLATES, [{ ...plate, id: palacePlateId(plate.characterId, plate.room) }]);
export const savePalacePlates = (plates: PalacePlate[]) =>
  putMany(
    STORE_PLATES,
    plates.map((plate) => ({ ...plate, id: palacePlateId(plate.characterId, plate.room) })),
  );
export const deletePalacePlate = (id: string) => deleteOne(STORE_PLATES, id);

// ── Dailies ──
export async function loadPalaceDailies(characterId: string): Promise<PalaceDaily[]> {
  return getAllByChar<PalaceDaily>(STORE_DAILIES, characterId);
}
export const getPalaceDaily = (characterId: string, date: string) =>
  getOne<PalaceDaily>(STORE_DAILIES, `pday_${characterId}_${date.replace(/-/g, "")}`);
export const savePalaceDaily = (daily: PalaceDaily) => putMany(STORE_DAILIES, [daily]);
export const deletePalaceDaily = (id: string) => deleteOne(STORE_DAILIES, id);

// ── Tensions (Attic & Windowsill) ──
export async function loadPalaceTensions(characterId: string): Promise<PalaceTensionItem[]> {
  return getAllByChar<PalaceTensionItem>(STORE_TENSIONS, characterId);
}
export const savePalaceTension = (item: PalaceTensionItem) => putMany(STORE_TENSIONS, [item]);
export const savePalaceTensions = (items: PalaceTensionItem[]) => putMany(STORE_TENSIONS, items);
export const deletePalaceTension = (id: string) => deleteOne(STORE_TENSIONS, id);

// ── Emotion State ──
export const loadPalaceEmotion = (characterId: string) =>
  getOne<PalaceEmotionState>(STORE_EMOTIONS, characterId);
export const savePalaceEmotion = (emotion: PalaceEmotionState) => putMany(STORE_EMOTIONS, [emotion]);

// ── Digest Reports (Phase 2) ──
export async function loadPalaceDigestReports(characterId: string): Promise<PalaceDigestReport[]> {
  return getAllByChar<PalaceDigestReport>(STORE_DIGEST_REPORTS, characterId);
}
export const savePalaceDigestReport = (report: PalaceDigestReport) =>
  putMany(STORE_DIGEST_REPORTS, [report]);

// ── Communities (Phase 2) ──
export async function loadPalaceCommunities(characterId: string): Promise<PalaceCommunity[]> {
  return getAllByChar<PalaceCommunity>(STORE_COMMUNITIES, characterId);
}
export const savePalaceCommunities = (communities: PalaceCommunity[]) =>
  putMany(STORE_COMMUNITIES, communities);
export async function replacePalaceCommunities(
  characterId: string,
  communities: PalaceCommunity[],
): Promise<void> {
  const old = await loadPalaceCommunities(characterId);
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction(STORE_COMMUNITIES, "readwrite");
  const store = tx.objectStore(STORE_COMMUNITIES);
  for (const item of old) store.delete(item.id);
  for (const item of communities) store.put(item);
  await txDone(tx);
  invalidatePalaceDbCache(STORE_COMMUNITIES, characterId);
}

// ── Impressions (V3 时间金字塔印象) ──
export async function loadPalaceImpressions(characterId: string): Promise<PalaceImpression[]> {
  return getAllByChar<PalaceImpression>(STORE_IMPRESSIONS, characterId);
}
export const savePalaceImpression = (item: PalaceImpression) => putMany(STORE_IMPRESSIONS, [item]);
export const savePalaceImpressions = (items: PalaceImpression[]) => putMany(STORE_IMPRESSIONS, items);
export const deletePalaceImpression = (id: string) => deleteOne(STORE_IMPRESSIONS, id);

// ── Core Snapshots (V3 核心版本快照与回滚) ──
export async function loadPalaceCoreSnapshots(characterId: string): Promise<PalaceCoreSnapshot[]> {
  return getAllByChar<PalaceCoreSnapshot>(STORE_CORE_SNAPSHOTS, characterId);
}
export const savePalaceCoreSnapshot = (snap: PalaceCoreSnapshot) => putMany(STORE_CORE_SNAPSHOTS, [snap]);
export const deletePalaceCoreSnapshot = (id: string) => deleteOne(STORE_CORE_SNAPSHOTS, id);

// ── Calendar Anchors (V3 日历循环锚点/纪念日) ──
export async function loadPalaceCalendarAnchors(characterId: string): Promise<PalaceCalendarAnchor[]> {
  return getAllByChar<PalaceCalendarAnchor>(STORE_CALENDAR_ANCHORS, characterId);
}
export const savePalaceCalendarAnchor = (anchor: PalaceCalendarAnchor) => putMany(STORE_CALENDAR_ANCHORS, [anchor]);
export const savePalaceCalendarAnchors = (anchors: PalaceCalendarAnchor[]) => putMany(STORE_CALENDAR_ANCHORS, anchors);
export const deletePalaceCalendarAnchor = (id: string) => deleteOne(STORE_CALENDAR_ANCHORS, id);

// ── Aggregate Counts & Wipe ──
export async function countPalaceByCharacter(characterId: string): Promise<{
  nodes: number;
  boxes: number;
  activeStates: number;
  plates: number;
  dailies: number;
  activeTensions: number;
  impressions: number;
  anchors: number;
}> {
  const [nodes, boxes, states, plates, dailies, tensions, impressions, anchors] = await Promise.all([
    loadPalaceNodes(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceStates(characterId),
    loadPalacePlates(characterId),
    loadPalaceDailies(characterId),
    loadPalaceTensions(characterId),
    loadPalaceImpressions(characterId),
    loadPalaceCalendarAnchors(characterId),
  ]);
  return {
    nodes: nodes.length,
    boxes: boxes.length,
    activeStates: states.filter((s) => s.status === "active").length,
    plates: plates.reduce((acc, p) => acc + p.entries.length, 0),
    dailies: dailies.length,
    activeTensions: tensions.filter((t) => t.status === "active").length,
    impressions: impressions.filter((i) => !i.foldedIntoId).length,
    anchors: anchors.length,
  };
}

export async function deletePalaceCharacterAll(characterId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const [nodes, boxes, states, plates, dailies, tensions, reports, communities, impressions, snapshots, anchors] = await Promise.all([
    loadPalaceNodes(characterId),
    loadPalaceBoxes(characterId),
    loadPalaceStates(characterId),
    loadPalacePlates(characterId),
    loadPalaceDailies(characterId),
    loadPalaceTensions(characterId),
    loadPalaceDigestReports(characterId),
    loadPalaceCommunities(characterId),
    loadPalaceImpressions(characterId),
    loadPalaceCoreSnapshots(characterId),
    loadPalaceCalendarAnchors(characterId),
  ]);
  const tx = db.transaction([...ALL_STORES], "readwrite");
  for (const n of nodes) tx.objectStore(STORE_NODES).delete(n.id);
  for (const b of boxes) tx.objectStore(STORE_BOXES).delete(b.id);
  for (const s of states) tx.objectStore(STORE_STATES).delete(s.id);
  for (const p of plates) tx.objectStore(STORE_PLATES).delete(p.id);
  for (const d of dailies) tx.objectStore(STORE_DAILIES).delete(d.id);
  for (const t of tensions) tx.objectStore(STORE_TENSIONS).delete(t.id);
  for (const r of reports) tx.objectStore(STORE_DIGEST_REPORTS).delete(r.id);
  for (const c of communities) tx.objectStore(STORE_COMMUNITIES).delete(c.id);
  for (const i of impressions) tx.objectStore(STORE_IMPRESSIONS).delete(i.id);
  for (const s of snapshots) tx.objectStore(STORE_CORE_SNAPSHOTS).delete(s.id);
  for (const a of anchors) tx.objectStore(STORE_CALENDAR_ANCHORS).delete(a.id);
  tx.objectStore(STORE_EMOTIONS).delete(characterId);
  await txDone(tx);
  for (const name of ALL_STORES) invalidatePalaceDbCache(name, characterId);
}
