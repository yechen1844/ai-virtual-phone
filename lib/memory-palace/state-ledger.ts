// lib/memory-palace/state-ledger.ts
// 记忆宫殿 · 时效状态板（Temporal State Ledger）。
// 专治「土豆粉难题」：把带时间窗的现实变化从长期偏好里分离出来，
// 写入时自动使旧冲突状态失效，到期自动退场，召回时压制过时推荐。

import { loadPalaceStates, savePalaceStates } from "./db";
import type { PalaceStateItem } from "./types";
import { normalizeEntityKey } from "./utils";

export type StateUpdateInput = {
  action: "upsert" | "resolve" | "suspend";
  targetId?: string;
  entity: string;
  state: string;
  affects?: string[];
  triggerKeywords?: string[];
  validDays?: number | null;
};

function addDaysIso(baseIso: string, days: number): string {
  const baseMs = new Date(baseIso).getTime();
  const safeMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(safeMs + days * 86_400_000).toISOString();
}

function entityMatches(a: string, b: string): boolean {
  const ka = normalizeEntityKey(a);
  const kb = normalizeEntityKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (ka.length < 2 || kb.length < 2) return false;
  return ka.includes(kb) || kb.includes(ka);
}

export async function applyPalaceStateUpdates(
  characterId: string,
  updates: StateUpdateInput[],
  opts?: { sourceEventId?: string; anchorIso?: string },
): Promise<PalaceStateItem[]> {
  if (!updates || updates.length === 0) return [];
  const anchorIso = opts?.anchorIso || new Date().toISOString();
  // Shallow-clone items so in-memory updates never mutate DB cache before save commits
  const existing = (await loadPalaceStates(characterId)).map((item) => ({ ...item }));
  const toSave = new Map<string, PalaceStateItem>();

  for (const upd of updates) {
    const entity = (upd.entity || "").trim();
    const stateText = (upd.state || "").trim();
    const targetId = (upd.targetId || "").trim();
    if (!entity && !targetId) continue;

    if (upd.action === "resolve" || upd.action === "suspend") {
      const nextStatus = upd.action === "resolve" ? "expired" : "suspended";
      let matchedById = false;
      if (targetId) {
        const byId = existing.find((cur) => cur.id === targetId && cur.status === "active");
        if (byId) {
          const next: PalaceStateItem = {
            ...byId,
            status: nextStatus,
            updatedAt: anchorIso,
          };
          toSave.set(next.id, next);
          byId.status = nextStatus;
          matchedById = true;
        }
      }
      if (!matchedById && entity) {
        for (const cur of existing) {
          if (cur.status !== "active") continue;
          if (entityMatches(cur.entity, entity)) {
            const next: PalaceStateItem = {
              ...cur,
              status: nextStatus,
              updatedAt: anchorIso,
            };
            toSave.set(next.id, next);
            cur.status = nextStatus;
          }
        }
      }
      continue;
    }

    if (!entity || !stateText) continue;
    const newId = `pstate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // 同一实体或指定 targetId 上旧的活跃状态标记为已被新状态替代（superseded）
    for (const cur of existing) {
      if (cur.status !== "active") continue;
      if ((targetId && cur.id === targetId) || entityMatches(cur.entity, entity)) {
        const next: PalaceStateItem = {
          ...cur,
          status: "superseded",
          supersededBy: newId,
          updatedAt: anchorIso,
        };
        toSave.set(next.id, next);
        cur.status = "superseded";
      }
    }

    const validUntil =
      typeof upd.validDays === "number" && Number.isFinite(upd.validDays) && upd.validDays > 0
        ? addDaysIso(anchorIso, upd.validDays)
        : null;

    const newItem: PalaceStateItem = {
      id: newId,
      characterId,
      entity,
      state: stateText,
      affects: Array.isArray(upd.affects) ? upd.affects.map((x) => String(x).trim()).filter(Boolean) : [],
      triggerKeywords: Array.isArray(upd.triggerKeywords)
        ? upd.triggerKeywords.map((x) => String(x).trim()).filter(Boolean)
        : [],
      validFrom: anchorIso,
      validUntil,
      status: "active",
      sourceEventId: opts?.sourceEventId,
      createdAt: anchorIso,
      updatedAt: anchorIso,
    };
    existing.unshift(newItem);
    toSave.set(newItem.id, newItem);
  }

  const list = [...toSave.values()];
  if (list.length > 0) await savePalaceStates(list);
  return list;
}

/** 清理已到期的临时状态。 */
export async function expireOutdatedStates(
  characterId: string,
  referenceIso: string = new Date().toISOString(),
): Promise<number> {
  const existing = await loadPalaceStates(characterId);
  const expired: PalaceStateItem[] = [];
  for (const s of existing) {
    if (s.status === "active" && s.validUntil && s.validUntil < referenceIso) {
      expired.push({ ...s, status: "expired", updatedAt: referenceIso });
    }
  }
  if (expired.length > 0) await savePalaceStates(expired);
  return expired.length;
}

/** 判断一条旧记忆/偏好是否被当前活跃状态所制约。 */
export function findAffectingActiveStates(
  activeStates: PalaceStateItem[],
  contentOrEntities: string,
): PalaceStateItem[] {
  const compact = normalizeEntityKey(contentOrEntities);
  if (!compact) return [];
  const hits: PalaceStateItem[] = [];
  for (const s of activeStates) {
    if (s.status !== "active") continue;
    const entityKey = normalizeEntityKey(s.entity);
    const affectsHit = s.affects.some((a) => {
      const k = normalizeEntityKey(a);
      return k.length >= 2 && compact.includes(k);
    });
    const kwHit = s.triggerKeywords.some((kw) => {
      const k = normalizeEntityKey(kw);
      return k.length >= 2 && compact.includes(k);
    });
    if ((entityKey.length >= 2 && compact.includes(entityKey)) || affectsHit || kwHit) {
      hits.push(s);
    }
  }
  return hits;
}

export function formatActiveStatesText(
  states: PalaceStateItem[],
  referenceIso: string = new Date().toISOString(),
  includeMeta = false,
): string {
  const active = states.filter(
    (s) => s.status === "active" && (!s.validUntil || s.validUntil >= referenceIso),
  );
  if (active.length === 0) return "";
  return active
    .map((s) => {
      const until = s.validUntil ? `（约至 ${s.validUntil.slice(0, 10)}）` : "";
      const aff = s.affects.length > 0 ? `｜注意影响：${s.affects.join("、")}` : "";
      const meta = includeMeta ? `(id: ${s.id} | 记录于 ${s.validFrom.slice(0, 10)}) ` : "";
      return `- ${meta}【${s.entity}】${s.state}${until}${aff}`;
    })
    .join("\n");
}

/**
 * 筛选当前上下文要注入的活跃时效状态：
 * - 总数 <= maxTotal 时原样全给；
 * - 超过时优先取与 queryText 的实体/影响/触发词命中的条目（最多 maxMatched），
 *   再用最近更新的活跃条目补足至 maxTotal（保留完整正文，不做单条截断）。
 */
export function selectActiveStatesForContext(
  states: PalaceStateItem[],
  referenceIso: string,
  queryText: string,
  maxTotal = 30,
  maxMatched = 20,
): { selected: PalaceStateItem[]; totalActive: number; truncated: boolean } {
  const active = states.filter(
    (s) => s.status === "active" && (!s.validUntil || s.validUntil >= referenceIso),
  );
  if (active.length <= maxTotal) {
    return { selected: active, totalActive: active.length, truncated: false };
  }

  const sorted = active.slice().sort((a, b) => (b.updatedAt || b.validFrom).localeCompare(a.updatedAt || a.validFrom));
  const compactQuery = normalizeEntityKey(queryText);
  const picked: PalaceStateItem[] = [];
  const pickedIds = new Set<string>();

  if (compactQuery.length >= 2) {
    for (const s of sorted) {
      if (picked.length >= maxMatched) break;
      const entityKey = normalizeEntityKey(s.entity);
      const entHit = entityKey.length >= 2 && compactQuery.includes(entityKey);
      const affectsHit = s.affects.some((a) => {
        const k = normalizeEntityKey(a);
        return k.length >= 2 && compactQuery.includes(k);
      });
      const kwHit = s.triggerKeywords.some((kw) => {
        const k = normalizeEntityKey(kw);
        return k.length >= 2 && compactQuery.includes(k);
      });
      if (entHit || affectsHit || kwHit) {
        picked.push(s);
        pickedIds.add(s.id);
      }
    }
  }

  for (const s of sorted) {
    if (picked.length >= maxTotal) break;
    if (pickedIds.has(s.id)) continue;
    picked.push(s);
    pickedIds.add(s.id);
  }

  return { selected: picked, totalActive: active.length, truncated: true };
}
