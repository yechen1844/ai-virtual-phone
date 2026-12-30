/**
 * 记忆总结专用多模态媒体组装器（服务普通长期记忆与复杂记忆事件/日记）：
 *  1. 优先收集真实照片 / 聊天截图 / 工具生成图 / 朋友圈配图（同图去重，不重复传）
 *  2. 剩余配额里为每个不同的表情包「只传一次图片」，同一表情包在对话里出现再多次都共享同一个附图编号
 *  3. 自动压缩过大图片、容错跳过已过期清理的 media-store:// 引用，绝不拖垮记忆总结链路
 */

import type { SimpleLLMImageAttachment } from "./api-helpers";
import { getChatImageFromIndexedDB } from "./chat-asset-storage";
import {
    findCustomStickerByName,
    loadCustomStickers,
    loadStickerPacks,
    resolveCustomStickerUrl,
    type StickerItem,
} from "./custom-sticker-storage";
import {
    buildGifStoryboardFromBlob,
    buildGifStoryboardFromRef,
    dataUrlToImageBlob,
    fetchImageBlobWithProxyFallback,
    getCachedStickerVisionFromRef,
    isGifImageRef,
    resolveStickerVisionMode,
    type StickerVisionMode,
} from "./gif-storyboard";
import { isMediaStoreRef, loadMediaBlob } from "./media-cache-storage";
import { loadCharacters } from "./character-storage";
import type { NativeTimelineEntry, NativeTimelineMediaItem } from "./short-term-assembler";
import { findStickerByName } from "./sticker-data";

const MAX_TOTAL_IMAGES_PER_CALL = 18;
const MAX_REAL_PHOTOS_PER_CALL = 12;
const MAX_DIMENSION = 1280;
const MAX_RAW_DATAURL_LENGTH = 900_000;

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(blob);
    });
}

type ResolvedMediaPayload = {
    dataUrl: string;
    storyboardFrames?: number;
};

async function compressRasterDataUrlIfNeeded(dataUrl: string): Promise<ResolvedMediaPayload> {
    if (!dataUrl) return { dataUrl: "" };
    if (/^data:image\/gif/i.test(dataUrl)) {
        const blob = dataUrlToImageBlob(dataUrl);
        if (blob) {
            const sb = await buildGifStoryboardFromBlob(blob, {
                keyHint: dataUrl,
                maxCanvasSide: 768,
            });
            if (sb?.dataUrl) {
                return {
                    dataUrl: sb.dataUrl,
                    storyboardFrames: sb.isStoryboard ? sb.sampledCount : undefined,
                };
            }
        }
        return { dataUrl: "" };
    }
    if (dataUrl.length <= MAX_RAW_DATAURL_LENGTH) return { dataUrl };
    if (typeof document === "undefined") return { dataUrl };
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("decode_failed"));
            el.src = dataUrl;
        });
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) return { dataUrl };
        const scale = Math.min(1, MAX_DIMENSION / Math.max(w, h));
        const nw = Math.max(1, Math.round(w * scale));
        const nh = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = nw;
        canvas.height = nh;
        const ctx = canvas.getContext("2d");
        if (!ctx) return { dataUrl };
        ctx.drawImage(img, 0, 0, nw, nh);
        return { dataUrl: canvas.toDataURL("image/jpeg", 0.82) };
    } catch {
        return { dataUrl: dataUrl.length <= 2 * 1024 * 1024 ? dataUrl : "" };
    }
}

async function resolveCachedStickerVision(
    ref: string,
    preferredMode?: StickerVisionMode,
): Promise<ResolvedMediaPayload | null> {
    const cleanRef = (ref || "").trim();
    if (!cleanRef) return null;
    const primaryMode = resolveStickerVisionMode(preferredMode, cleanRef);
    const fallbackMode: StickerVisionMode = primaryMode === "static" ? "storyboard" : "static";
    for (const mode of [primaryMode, fallbackMode]) {
        const hit = await getCachedStickerVisionFromRef(cleanRef, mode);
        if (hit?.dataUrl) {
            return {
                dataUrl: hit.dataUrl,
                storyboardFrames: hit.isStoryboard ? hit.sampledCount : undefined,
            };
        }
    }
    return null;
}

function findMatchingCustomSticker(
    item: NativeTimelineMediaItem,
    searchCharIds: string[],
): StickerItem | undefined {
    const cleanUrl = (item.url || "").trim();
    const cleanAssetId = (item.assetId || "").trim();
    const cleanLabel = (item.label || "").trim();

    const matchInList = (stickers: StickerItem[]): StickerItem | undefined => {
        if (cleanAssetId) {
            const byAsset = stickers.find(s => s.assetId === cleanAssetId);
            if (byAsset) return byAsset;
        }
        if (cleanUrl) {
            const byUrlAndName = cleanLabel
                ? stickers.find(s => (s.externalUrl || "").trim() === cleanUrl && s.name === cleanLabel)
                : undefined;
            if (byUrlAndName) return byUrlAndName;
            const byUrl = stickers.find(s => (s.externalUrl || "").trim() === cleanUrl);
            if (byUrl) return byUrl;
        }
        if (cleanLabel) {
            return stickers.find(s => s.name === cleanLabel);
        }
        return undefined;
    };

    for (const cid of searchCharIds) {
        const found = matchInList(loadCustomStickers(cid));
        if (found) return found;
    }
    for (const pack of loadStickerPacks()) {
        const found = matchInList(pack.stickers);
        if (found) return found;
    }
    return undefined;
}

async function resolveRawUrlToDataUrl(
    rawUrl: string,
    preferredStickerMode?: StickerVisionMode,
): Promise<ResolvedMediaPayload> {
    const u = (rawUrl || "").trim();
    if (!u) return { dataUrl: "" };

    if (u.startsWith("data:image/")) {
        const cached = await resolveCachedStickerVision(u, preferredStickerMode);
        if (cached) return cached;
        return compressRasterDataUrlIfNeeded(u);
    }

    if (u.startsWith("asset://")) {
        try {
            const assetId = u.slice(8).trim();
            if (!assetId) return { dataUrl: "" };
            const dataUrl = await getChatImageFromIndexedDB(assetId);
            if (!dataUrl) return { dataUrl: "" };
            return compressRasterDataUrlIfNeeded(dataUrl);
        } catch {
            return { dataUrl: "" };
        }
    }

    if (isMediaStoreRef(u)) {
        try {
            const entry = await loadMediaBlob(u);
            if (!entry?.blob) return { dataUrl: "" };
            if ((entry.mimeType || entry.blob.type || "").toLowerCase().includes("image/gif")) {
                const sb = await buildGifStoryboardFromBlob(entry.blob, { keyHint: u, maxCanvasSide: 768 });
                return sb?.dataUrl
                    ? { dataUrl: sb.dataUrl, storyboardFrames: sb.isStoryboard ? sb.sampledCount : undefined }
                    : { dataUrl: "" };
            }
            const dUrl = await blobToDataUrl(entry.blob);
            return compressRasterDataUrlIfNeeded(dUrl);
        } catch {
            return { dataUrl: "" };
        }
    }

    const cachedRaw = await resolveCachedStickerVision(u, preferredStickerMode);
    if (cachedRaw) return cachedRaw;

    const fetchUrl = u.startsWith("/") && typeof window !== "undefined"
        ? `${window.location.origin}${u}`
        : u;

    if (fetchUrl !== u) {
        const cachedAbs = await resolveCachedStickerVision(fetchUrl, preferredStickerMode);
        if (cachedAbs) return cachedAbs;
    }

    if (/^https?:\/\//i.test(fetchUrl)) {
        if (isGifImageRef(fetchUrl)) {
            const sb = await buildGifStoryboardFromRef(fetchUrl, { maxCanvasSide: 768 });
            if (sb?.dataUrl) {
                return {
                    dataUrl: sb.dataUrl,
                    storyboardFrames: sb.isStoryboard ? sb.sampledCount : undefined,
                };
            }
        }
        const blob = await fetchImageBlobWithProxyFallback(fetchUrl);
        if (blob) {
            if ((blob.type || "").toLowerCase().includes("image/gif")) {
                const sb = await buildGifStoryboardFromBlob(blob, { keyHint: fetchUrl, maxCanvasSide: 768 });
                if (sb?.dataUrl) {
                    return {
                        dataUrl: sb.dataUrl,
                        storyboardFrames: sb.isStoryboard ? sb.sampledCount : undefined,
                    };
                }
            } else if (!blob.type || blob.type.startsWith("image/")) {
                const dUrl = await blobToDataUrl(blob);
                return compressRasterDataUrlIfNeeded(dUrl);
            }
        }
        // 代理也拉取失败时，退回原 URL 给支持外链的 OpenAI 兼容模型尝试
        return { dataUrl: fetchUrl };
    }
    return { dataUrl: "" };
}

async function resolveTimelineMediaDataUrl(
    item: NativeTimelineMediaItem,
    defaultCharId: string,
    allCharIds: string[],
): Promise<ResolvedMediaPayload> {
    const searchCharIds = Array.from(new Set([
        ...(item.stickerCharId ? [item.stickerCharId] : []),
        defaultCharId,
        ...allCharIds,
    ].filter(Boolean)));

    const matchedSticker = item.kind === "sticker"
        ? findMatchingCustomSticker(item, searchCharIds)
        : undefined;
    const preferredMode = matchedSticker?.visionMode;

    // 1. 优先命中本地视觉缓存（AiPhoneGifStoryboardDB，静态/逐帧均支持，零网络请求）
    if (item.url) {
        const cached = await resolveCachedStickerVision(item.url, preferredMode);
        if (cached) return cached;
    }

    // 2. 优先读取本地 IndexedDB 素材（item.assetId 或匹配到的表情包 assetId）
    const candidateAssetId = item.assetId || matchedSticker?.assetId;
    if (candidateAssetId) {
        const assetData = await resolveCustomStickerUrl(candidateAssetId).catch(() => null);
        if (assetData) {
            const cached = await resolveCachedStickerVision(assetData, preferredMode);
            if (cached) return cached;
            return compressRasterDataUrlIfNeeded(assetData);
        }
    }

    // 3. 若匹配到的表情包有 externalUrl，先查它的本地视觉缓存
    if (matchedSticker?.externalUrl) {
        const cachedExt = await resolveCachedStickerVision(matchedSticker.externalUrl, preferredMode);
        if (cachedExt) return cachedExt;
    }

    // 4. 按常规 URL 解析（含 data: / asset:// / media-store:// / 未缓存外链）
    if (item.url) {
        const direct = await resolveRawUrlToDataUrl(item.url, preferredMode);
        if (direct.dataUrl) return direct;
    }

    if (item.kind !== "sticker") return { dataUrl: "" };

    if (matchedSticker?.externalUrl && matchedSticker.externalUrl !== item.url) {
        const ext = await resolveRawUrlToDataUrl(matchedSticker.externalUrl, preferredMode);
        if (ext.dataUrl) return ext;
    }

    if (item.label) {
        for (const cid of searchCharIds) {
            const custom = findCustomStickerByName(cid, item.label);
            if (custom?.externalUrl) {
                const ext = await resolveRawUrlToDataUrl(custom.externalUrl, custom.visionMode);
                if (ext.dataUrl) return ext;
            } else if (custom?.assetId) {
                const assetData = await resolveCustomStickerUrl(custom.assetId).catch(() => null);
                if (assetData) {
                    const cached = await resolveCachedStickerVision(assetData, custom.visionMode);
                    if (cached) return cached;
                    return compressRasterDataUrlIfNeeded(assetData);
                }
            }
        }

        const builtin = findStickerByName(item.label);
        if (builtin?.stickerUrl) {
            return resolveRawUrlToDataUrl(builtin.stickerUrl);
        }
    }
    return { dataUrl: "" };
}

export type MultimodalTimelineResult = {
    /** 送给大模型看的事件文本（在对应行附带 [附图 #N] 编号 + 末尾附图说明） */
    eventsText: string;
    /** 纯净文本备份（不含附图索引尾注，供审阅与源素材记录留存） */
    plainEventsText: string;
    /** 去重后的图片附件列表，顺序与正文中的 #1, #2... 严格一致 */
    attachments: SimpleLLMImageAttachment[];
};

/**
 * 为记忆整理批次打包带图编号的时间线文本与去重图片列表：
 *  - 真实图片优先占用前 MAX_REAL_PHOTOS_PER_CALL 个名额（同图去重）
 *  - 自定义/图片表情包按表情名去重：同一表情包哪怕出现 30 次也仅附带 1 次图片
 */
export async function buildMultimodalTimelineForMemory(
    entries: NativeTimelineEntry[],
    characterId: string,
    formatLine: (entry: NativeTimelineEntry) => string,
): Promise<MultimodalTimelineResult> {
    const plainLines = entries.map(formatLine);
    const plainEventsText = plainLines.join("\n");

    const allCharIds = loadCharacters().map(c => c.id);
    const keyToRefNumber = new Map<string, number>();
    const attachments: SimpleLLMImageAttachment[] = [];
    const resolvedCache = new Map<string, ResolvedMediaPayload>();

    const getResolved = async (item: NativeTimelineMediaItem): Promise<ResolvedMediaPayload> => {
        if (resolvedCache.has(item.dedupKey)) return resolvedCache.get(item.dedupKey)!;
        const resolved = await resolveTimelineMediaDataUrl(item, characterId, allCharIds)
            .catch((): ResolvedMediaPayload => ({ dataUrl: "" }));
        resolvedCache.set(item.dedupKey, resolved);
        return resolved;
    };

    // Pass 1：优先收集真实照片/截图/朋友圈图（上限 MAX_REAL_PHOTOS_PER_CALL）
    for (const entry of entries) {
        if (!entry.media) continue;
        for (const m of entry.media) {
            if (m.kind !== "image") continue;
            if (keyToRefNumber.has(m.dedupKey)) continue;
            if (attachments.length >= MAX_REAL_PHOTOS_PER_CALL) break;
            const resolved = await getResolved(m);
            if (!resolved.dataUrl) continue;
            const num = attachments.length + 1;
            keyToRefNumber.set(m.dedupKey, num);
            const desc = m.label?.trim() ? `（描述：${m.label.trim()}）` : "";
            attachments.push({
                caption: `[附图 #${num} · 真实图片${desc}]`,
                dataUrl: resolved.dataUrl,
            });
        }
    }

    // Pass 2：剩余名额放入「已去重」的表情包图片（每种表情包整批只传一次）
    for (const entry of entries) {
        if (!entry.media) continue;
        for (const m of entry.media) {
            if (m.kind !== "sticker") continue;
            if (keyToRefNumber.has(m.dedupKey)) continue;
            if (attachments.length >= MAX_TOTAL_IMAGES_PER_CALL) break;
            const resolved = await getResolved(m);
            if (!resolved.dataUrl) continue;
            const num = attachments.length + 1;
            keyToRefNumber.set(m.dedupKey, num);
            const frameNote = resolved.storyboardFrames && resolved.storyboardFrames > 1
                ? `，动图已按时间序拼为 1~${resolved.storyboardFrames} 格`
                : "";
            attachments.push({
                caption: `[附图 #${num} · 表情包「${m.label || "贴纸"}」${frameNote}]`,
                dataUrl: resolved.dataUrl,
            });
        }
    }

    if (attachments.length === 0) {
        return { eventsText: plainEventsText, plainEventsText, attachments: [] };
    }

    // 把序号标注精准回填进对应时间线行，模型可直接把每句话和 #N 图片对应起来
    const annotatedLines = entries.map((entry, idx) => {
        let line = plainLines[idx];
        if (!entry.media || entry.media.length === 0) return line;

        const photoTags: string[] = [];
        for (const m of entry.media) {
            const num = keyToRefNumber.get(m.dedupKey);
            if (!num) continue;
            if (m.kind === "sticker" && m.label) {
                const bracketRe = new RegExp(`\\[表情包[:：]${m.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`);
                if (bracketRe.test(line)) {
                    line = line.replace(bracketRe, `[表情包:${m.label} (见附图 #${num})]`);
                } else {
                    photoTags.push(`[表情包附图 #${num}]`);
                }
            } else if (m.kind === "sticker") {
                photoTags.push(`[表情包附图 #${num}]`);
            } else {
                photoTags.push(`[图片附图 #${num}]`);
            }
        }
        return photoTags.length > 0 ? `${line} ${photoTags.join(" ")}` : line;
    });

    const legend = `\n\n【附图说明】本批共有 ${attachments.length} 张附图（#1 至 #${attachments.length}），同款表情包仅附带一次。请务必直接观察每张附图里的真实画面、文字和神态细节（若动图表情包为带 1..N 序号的多格拼图，请按从左到右、从上到下的时间顺序连贯理解），结合前后对话整理记忆，不要仅凭猜测。`;
    return {
        eventsText: annotatedLines.join("\n") + legend,
        plainEventsText,
        attachments,
    };
}
