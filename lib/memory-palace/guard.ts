// lib/memory-palace/guard.ts
// 记忆宫殿 · 统一活动记录入口（供 chat-engine 等调用）。

import { loadPalaceConfig } from "./config";
import { maybeTriggerPalaceDaily } from "./digestion";
import { recordPalaceEvents } from "./ring-buffer";

export function recordPalaceCharacterActivity(
  characterId: string,
  characterName: string,
  count = 1,
  opts?: { trigger?: boolean },
): void {
  if (!loadPalaceConfig().autoSummarizeEnabled) return;
  recordPalaceEvents(characterId, characterName, count, opts?.trigger === true);
  void maybeTriggerPalaceDaily(characterId, characterName).catch(() => {});
}
