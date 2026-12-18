// lib/memory-palace/ring-buffer.ts
// 记忆宫殿 · 活动计数与异步提取触发器。

import { getPalaceRingBuffer, loadPalaceConfig, updatePalaceRingBuffer } from "./config";
import { runPalaceExtraction } from "./extraction";

const generatingSet = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function recordPalaceEvents(
  characterId: string,
  characterName: string,
  count: number,
  checkTrigger = true,
): void {
  const cfg = loadPalaceConfig();
  const ring = getPalaceRingBuffer(characterId);
  const pendingCount = ring.pendingCount + count;
  updatePalaceRingBuffer(characterId, { pendingCount });

  if (checkTrigger && pendingCount >= cfg.eventTriggerCount && !generatingSet.has(characterId)) {
    generatingSet.add(characterId);
    runWithRetry(characterId, characterName).finally(() => generatingSet.delete(characterId));
  }
}

async function runWithRetry(characterId: string, characterName: string): Promise<void> {
  const cfg = loadPalaceConfig();
  const maxRetries = Math.max(0, cfg.retryCount);
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await runPalaceExtraction(characterId, characterName);
      if (res.success || (res.error && res.error.includes("不足 4 条"))) return;
    } catch {
      // ignore and retry
    }
    if (attempt < maxRetries) {
      await sleep(1000 * 2 ** attempt);
    }
  }
}
