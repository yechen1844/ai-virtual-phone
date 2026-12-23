// lib/memory-palace/feed-audit.ts
// 记忆宫殿 · 投喂审计：完整记录发送给模型的提示词与返回，便于排查问题。

import { kvGet, kvRemove, kvSet, registerDynamicPrefix } from "../kv-db";
import type { PalaceFeedAuditEntry } from "./types";

const AUDIT_KEY = "ai_phone_memory_palace_feed_audit_v1";
registerDynamicPrefix(AUDIT_KEY);

const MAX_ENTRIES = 60;
const MAX_SERIALIZED_CHARS = 2 * 1024 * 1024;
const MAX_RESPONSE_CHARS = 8000;

let memoryCache: PalaceFeedAuditEntry[] | null = null;
const entryLengthCache = new WeakMap<PalaceFeedAuditEntry, number>();

function getEntryLength(entry: PalaceFeedAuditEntry): number {
  const cached = entryLengthCache.get(entry);
  if (cached !== undefined) return cached;
  const len = JSON.stringify(entry).length;
  entryLengthCache.set(entry, len);
  return len;
}

function load(): PalaceFeedAuditEntry[] {
  if (memoryCache !== null) return memoryCache;
  try {
    const raw = typeof window !== "undefined" ? kvGet(AUDIT_KEY) : null;
    if (!raw) {
      memoryCache = [];
      return memoryCache;
    }
    const parsed: unknown = JSON.parse(raw);
    memoryCache = Array.isArray(parsed) ? (parsed as PalaceFeedAuditEntry[]) : [];
    return memoryCache;
  } catch {
    memoryCache = [];
    return memoryCache;
  }
}

function save(entries: PalaceFeedAuditEntry[]): void {
  const picked: PalaceFeedAuditEntry[] = [];
  let chars = 2;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    const len = getEntryLength(e);
    if (picked.length >= MAX_ENTRIES || chars + len > MAX_SERIALIZED_CHARS) break;
    picked.push(e);
    chars += len;
  }
  picked.reverse();
  memoryCache = picked;
  try {
    kvSet(AUDIT_KEY, JSON.stringify(picked));
  } catch {
    // 审计失败不阻断主流程
  }
}

export function pushPalaceFeedAudit(
  entry: Omit<PalaceFeedAuditEntry, "id" | "timestamp">,
): void {
  const entries = load();
  const trimmedResponse =
    entry.response.length <= MAX_RESPONSE_CHARS
      ? entry.response
      : `${entry.response.slice(0, MAX_RESPONSE_CHARS)}\n…[截断：原文共 ${entry.response.length} 字符]`;
  entries.push({
    ...entry,
    response: trimmedResponse,
    id: `paudit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
  });
  save(entries);
}

export function getPalaceFeedAudit(): PalaceFeedAuditEntry[] {
  return load().slice().reverse();
}

export function clearPalaceFeedAudit(): void {
  memoryCache = [];
  try {
    kvRemove(AUDIT_KEY);
  } catch {
    // ignore
  }
}
