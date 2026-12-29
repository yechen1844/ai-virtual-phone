// lib/sticker-migration.ts
// 历史表情包消息无损瘦身：
// 以前发送的本地表情包把整段 data:image/... base64 写进了消息记录 mediaData.stickerUrl，
// 本工具将其安全替换为短 ID mediaData.stickerAssetId：
//   - 若现有表情包库里存在同名且内容完全一致的素材，直接复用其 assetId（零重复）；
//   - 否则按内容哈希去重后转存一份进主题素材库（AiPhoneThemeDB），历史表情一张不丢。

import { chatDb } from "./chat-db";
import { patchCachedMessages, type ChatMessage } from "./chat-storage";
import { loadStickerPacks } from "./custom-sticker-storage";
import {
  readThemeAssetRecords,
  writeThemeAssetRecords,
  type ThemeAssetRecord,
} from "./theme-storage";

export type LegacyStickerScanResult = {
  count: number;
  bytes: number;
};

export type LegacyStickerSlimResult = {
  migrated: number;
  reused: number;
  created: number;
  freedBytes: number;
};

function isInlineStickerDataUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("data:image/");
}

function hashDataUrl(dataUrl: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < dataUrl.length; i += 1) {
    const code = dataUrl.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code >>> 8) ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${dataUrl.length}_${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

function extractMimeType(dataUrl: string): string {
  const match = /^data:([^;,]+)/i.exec(dataUrl);
  return match ? match[1] : "image/png";
}

export async function scanLegacyStickerMessages(): Promise<LegacyStickerScanResult> {
  if (typeof window === "undefined") return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  await chatDb.messages
    .filter((m) => m.mediaType === "sticker" && isInlineStickerDataUrl(m.mediaData?.stickerUrl))
    .each((m) => {
      count += 1;
      bytes += m.mediaData!.stickerUrl!.length;
    });
  return { count, bytes };
}

export async function slimLegacyStickerMessages(): Promise<LegacyStickerSlimResult> {
  if (typeof window === "undefined") {
    return { migrated: 0, reused: 0, created: 0, freedBytes: 0 };
  }

  const targets = await chatDb.messages
    .filter((m) => m.mediaType === "sticker" && isInlineStickerDataUrl(m.mediaData?.stickerUrl))
    .toArray();

  if (targets.length === 0) {
    return { migrated: 0, reused: 0, created: 0, freedBytes: 0 };
  }

  // 读取所有现有表情包素材的内容哈希，确保“同内容才复用”，绝不错配
  const packs = loadStickerPacks();
  const knownAssetIds = new Set<string>();
  for (const p of packs) {
    for (const s of p.stickers) {
      if (s.assetId) knownAssetIds.add(s.assetId);
    }
  }
  const existingRecords = knownAssetIds.size > 0
    ? await readThemeAssetRecords([...knownAssetIds])
    : [];
  const hashToAssetId = new Map<string, string>();
  const existingIdSet = new Set<string>();
  for (const rec of existingRecords) {
    existingIdSet.add(rec.id);
    if (rec.dataUrl) {
      hashToAssetId.set(hashDataUrl(rec.dataUrl), rec.id);
    }
  }

  const nowIso = new Date().toISOString();
  const newRecords: ThemeAssetRecord[] = [];
  const updatedMessages: ChatMessage[] = [];
  const reusedSeen = new Set<string>();
  let reused = 0;
  let created = 0;
  let freedBytes = 0;

  for (const msg of targets) {
    const dataUrl = msg.mediaData?.stickerUrl;
    if (!isInlineStickerDataUrl(dataUrl)) continue;

    // 若消息本身已带有效的 stickerAssetId 且库里存在，直接移除冗余 stickerUrl
    let assetId = msg.mediaData?.stickerAssetId?.trim() || "";
    if (!assetId || !existingIdSet.has(assetId)) {
      const hash = hashDataUrl(dataUrl);
      const matchedId = hashToAssetId.get(hash);
      if (matchedId) {
        assetId = matchedId;
        if (!reusedSeen.has(matchedId)) {
          reusedSeen.add(matchedId);
          reused += 1;
        }
      } else {
        assetId = `theme_sticker_legacy_${Date.now()}_${created}_${Math.random().toString(36).slice(2, 7)}`;
        hashToAssetId.set(hash, assetId);
        existingIdSet.add(assetId);
        newRecords.push({
          id: assetId,
          type: "sticker",
          mimeType: extractMimeType(dataUrl),
          dataUrl,
          updatedAt: nowIso,
        });
        created += 1;
      }
    }

    const nextMediaData: NonNullable<ChatMessage["mediaData"]> = { ...(msg.mediaData ?? {}) };
    delete nextMediaData.stickerUrl;
    nextMediaData.stickerAssetId = assetId;
    updatedMessages.push({ ...msg, mediaData: nextMediaData });
    freedBytes += dataUrl.length;
  }

  if (newRecords.length > 0) {
    await writeThemeAssetRecords(newRecords);
  }
  if (updatedMessages.length > 0) {
    await chatDb.messages.bulkPut(updatedMessages);
    patchCachedMessages(updatedMessages);
  }

  return {
    migrated: updatedMessages.length,
    reused,
    created,
    freedBytes,
  };
}
