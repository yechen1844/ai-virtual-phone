// lib/memory-palace/receipts.ts
// Phase 3 · 本轮召回回执（Recall Receipts）：
// 记录每轮主聊天到底往爱人的脑海里塞入了哪些门牌、时效状态、情绪线和召回记忆，方便随时对照排查。

import { kvGet, kvRemove, kvSet, registerDynamicPrefix } from "../kv-db";
import type { PalaceRecallReceipt } from "./types";

const RECEIPT_PREFIX = "ai_phone_memory_palace_receipts_v1_";
registerDynamicPrefix(RECEIPT_PREFIX);

const MAX_RECEIPTS_PER_CHAR = 20;

export function loadPalaceRecallReceipts(characterId: string): PalaceRecallReceipt[] {
  if (typeof window === "undefined" || !characterId) return [];
  try {
    const raw = kvGet(`${RECEIPT_PREFIX}${characterId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PalaceRecallReceipt[]) : [];
  } catch {
    return [];
  }
}

export function pushPalaceRecallReceipt(
  receipt: Omit<PalaceRecallReceipt, "id" | "timestamp">,
): void {
  if (typeof window === "undefined" || !receipt.characterId) return;
  const list = loadPalaceRecallReceipts(receipt.characterId);
  list.unshift({
    ...receipt,
    id: `prcpt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
  });
  try {
    kvSet(
      `${RECEIPT_PREFIX}${receipt.characterId}`,
      JSON.stringify(list.slice(0, MAX_RECEIPTS_PER_CHAR)),
    );
  } catch {
    // 回执写入失败不阻断主聊天
  }
}

export function clearPalaceRecallReceipts(characterId: string): void {
  try {
    kvRemove(`${RECEIPT_PREFIX}${characterId}`);
  } catch {
    // ignore
  }
}
