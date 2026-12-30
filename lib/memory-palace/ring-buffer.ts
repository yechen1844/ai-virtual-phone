// lib/memory-palace/ring-buffer.ts
// 记忆宫殿 · 活动计数与异步提取触发器。

import {
  getPalaceRingBuffer,
  loadPalaceCharacterState,
  loadPalaceConfig,
  savePalaceCharacterState,
  updatePalaceRingBuffer,
} from "./config";
import { runPalaceStageDigestionAndReflection } from "./digestion";
import { runPalaceExtraction } from "./extraction";

const generatingSet = new Set<string>();
const stageDigestSet = new Set<string>();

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

  // SullyOS 对齐：只有主聊天真实对话轮次（checkTrigger=true）计入消化轮数；
  // 开启「按轮数自动阶段消化与第一人称沉思」且攒满指定轮数时，在后台悄悄执行一次。
  if (checkTrigger) {
    const st = loadPalaceCharacterState(characterId);
    const nextRounds = (st.digestRoundCount ?? 0) + 1;
    st.digestRoundCount = nextRounds;
    savePalaceCharacterState(st);

    const interval = Math.max(5, cfg.roundDigestInterval || 50);
    if (cfg.autoRoundDigestEnabled && nextRounds >= interval && !stageDigestSet.has(characterId)) {
      stageDigestSet.add(characterId);
      runPalaceStageDigestionAndReflection(characterId, characterName)
        .catch(() => {})
        .finally(() => stageDigestSet.delete(characterId));
    }
  }
}

async function runWithRetry(characterId: string, characterName: string): Promise<void> {
  const cfg = loadPalaceConfig();
  const maxRetries = Math.max(0, cfg.retryCount);
  let lastError = "";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await runPalaceExtraction(characterId, characterName);
      if (res.success || (res.error && res.error.includes("不足 4 条"))) {
        const st = loadPalaceCharacterState(characterId);
        if (st.lastExtractError) {
          delete st.lastExtractError;
          savePalaceCharacterState(st);
        }
        return;
      }
      lastError = res.error || "后台提取失败";
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err || "后台提取异常");
    }
    if (attempt < maxRetries) {
      await sleep(1000 * 2 ** attempt);
    }
  }
  if (lastError) {
    const st = loadPalaceCharacterState(characterId);
    st.lastExtractError = { reason: lastError, at: new Date().toISOString() };
    savePalaceCharacterState(st);
  }
}
