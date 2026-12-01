/**
 * GIF 多帧拼图（Storyboard Sprite Sheet）与持久化缓存工具：
 *  - 主路径使用纯 TypeScript GIF87a/89a 多帧解码（避免安卓 WebView ImageDecoder 挂起死锁）
 *  - 若直连外链图床遇到 CORS 拦截，自动通过 /api/tool-proxy 服务端代理抓取（均带超时保护）
 *  - 均匀抽取最多 9 帧关键画面拼成带序号的静态 JPEG 网格图，并做体积兜底压缩
 *  - 持久化缓存于 IndexedDB（AiPhoneGifStoryboardDB），导入时后台预转、平时秒读免重复下载
 */

import Dexie from "dexie";
import { decodeGifFramesPureJs } from "./gif-decoder";

const MAX_STORYBOARD_FRAMES = 9;
const DEFAULT_MAX_CANVAS_SIDE = 768;
const MAX_CELL_SIDE = 360;
const GRID_GAP_PX = 3;
const GRID_PADDING_PX = 4;
const TARGET_MAX_DATAURL_LENGTH = 260_000; // ~195KB 二进制上限，避免超限拒读
const MAX_CACHE_ENTRIES = 64;
const MAX_PERSISTENT_CACHE_ENTRIES = 500;

export interface GifStoryboardResult {
    dataUrl: string;
    isStoryboard: boolean;
    frameCount: number;
    sampledCount: number;
}

interface PersistentStoryboardEntry {
    key: string;
    dataUrl: string;
    isStoryboard: boolean;
    frameCount: number;
    sampledCount: number;
    updatedAt: number;
}

class GifStoryboardDatabase extends Dexie {
    entries!: Dexie.Table<PersistentStoryboardEntry, string>;

    constructor() {
        super("AiPhoneGifStoryboardDB");
        this.version(1).stores({
            entries: "key, updatedAt",
        });
    }
}

let storyboardDb: GifStoryboardDatabase | null = null;

function getPersistentDb(): GifStoryboardDatabase | null {
    if (typeof indexedDB === "undefined") return null;
    if (!storyboardDb) storyboardDb = new GifStoryboardDatabase();
    return storyboardDb;
}

interface ImageDecoderLike {
    tracks: {
        ready: Promise<void>;
        selectedTrack?: { frameCount?: number } | null;
    };
    decode(options?: { frameIndex?: number }): Promise<{
        image: {
            displayWidth?: number;
            displayHeight?: number;
            codedWidth?: number;
            codedHeight?: number;
            close(): void;
        };
    }>;
    close(): void;
}

type ImageDecoderCtor = new (init: {
    data: ArrayBuffer | Uint8Array;
    type: string;
}) => ImageDecoderLike;

const storyboardCache = new Map<string, GifStoryboardResult>();
const inFlightCache = new Map<string, Promise<GifStoryboardResult | null>>();

function fnv1a64Hex(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0xcbf29ce4;
    for (let i = 0; i < input.length; i += 1) {
        const code = input.charCodeAt(i);
        h1 ^= code & 0xff;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (code >>> 8) ^ (i & 0xff);
        h2 = Math.imul(h2, 0x01000193);
    }
    return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function getCacheKey(keyHint: string, maxCanvasSide: number): string {
    const prefix = keyHint.length > 220
        ? `h:${keyHint.length}:${fnv1a64Hex(keyHint)}`
        : keyHint;
    return `${maxCanvasSide}:${prefix}`;
}

function setBoundedCache(key: string, value: GifStoryboardResult): void {
    if (storyboardCache.has(key)) {
        storyboardCache.delete(key);
    } else if (storyboardCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = storyboardCache.keys().next().value;
        if (oldestKey) storyboardCache.delete(oldestKey);
    }
    storyboardCache.set(key, value);
}

async function readPersistentCache(key: string): Promise<GifStoryboardResult | null> {
    if (!key) return null;
    const db = getPersistentDb();
    if (!db) return null;
    try {
        const row = await db.entries.get(key);
        if (!row?.dataUrl) return null;
        return {
            dataUrl: row.dataUrl,
            isStoryboard: Boolean(row.isStoryboard),
            frameCount: Number(row.frameCount) || 1,
            sampledCount: Number(row.sampledCount) || 1,
        };
    } catch {
        return null;
    }
}

async function writePersistentCache(key: string, value: GifStoryboardResult): Promise<void> {
    if (!key || !value.dataUrl) return;
    const db = getPersistentDb();
    if (!db) return;
    try {
        await db.entries.put({
            key,
            dataUrl: value.dataUrl,
            isStoryboard: value.isStoryboard,
            frameCount: value.frameCount,
            sampledCount: value.sampledCount,
            updatedAt: Date.now(),
        });
        const total = await db.entries.count();
        if (total > MAX_PERSISTENT_CACHE_ENTRIES) {
            const overflow = total - MAX_PERSISTENT_CACHE_ENTRIES;
            const oldestKeys = await db.entries.orderBy("updatedAt").limit(overflow).primaryKeys();
            if (oldestKeys.length > 0) await db.entries.bulkDelete(oldestKeys);
        }
    } catch {
        // Ignore IndexedDB quota/private-mode errors
    }
}

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error || new Error("图片读取失败"));
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(blob);
    });
}

function base64ToBlob(base64: string, mimeType: string): Blob {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType || "image/gif" });
}

export function dataUrlToImageBlob(dataUrl: string): Blob | null {
    const match = dataUrl.match(/^data:([^;,]+)(;base64)?,(.*)$/);
    if (!match) return null;
    const mimeType = match[1] || "application/octet-stream";
    const isBase64 = Boolean(match[2]);
    try {
        const raw = isBase64 ? atob(match[3]) : decodeURIComponent(match[3]);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
        return new Blob([bytes], { type: mimeType });
    } catch {
        return null;
    }
}

export function isGifImageRef(imageRef: string): boolean {
    if (/^data:image\/gif[;,]/i.test(imageRef)) return true;
    try {
        const parsed = new URL(imageRef);
        return parsed.pathname.toLowerCase().endsWith(".gif");
    } catch {
        return /\.gif(?:$|[?#])/i.test(imageRef);
    }
}

async function hasGifHeader(blob: Blob): Promise<boolean> {
    if ((blob.type || "").toLowerCase().includes("image/gif")) return true;
    try {
        const head = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
        const magic = String.fromCharCode(...head);
        return magic === "GIF87a" || magic === "GIF89a";
    } catch {
        return false;
    }
}

const DIRECT_FETCH_TIMEOUT_MS = 6_000;
const PROXY_FETCH_TIMEOUT_MS = 10_000;
const IMAGE_DECODER_READY_TIMEOUT_MS = 3_500;
const IMAGE_DECODER_FRAME_TIMEOUT_MS = 2_500;
const HTML_IMAGE_LOAD_TIMEOUT_MS = 4_000;

function raceTimeout<T>(promise: Promise<T>, ms: number, label = "timeout"): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
        promise.finally(() => {
            if (timer !== null) clearTimeout(timer);
        }),
        new Promise<T>((_, reject) => {
            timer = setTimeout(() => reject(new Error(label)), ms);
        }),
    ]);
}

async function fetchWithTimeout(input: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        return await fetch(input, {
            ...(init || {}),
            ...(controller ? { signal: controller.signal } : {}),
        });
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

/**
 * 拉取远程图片 Blob；若前端直连被图床 CORS 拦截，自动回退 /api/tool-proxy 服务端代理获取（均带超时保护）。
 */
export async function fetchImageBlobWithProxyFallback(rawUrl: string): Promise<Blob | null> {
    if (typeof fetch === "undefined") return null;
    const url = (rawUrl || "").trim();
    if (!url) return null;

    const absUrl = url.startsWith("/") && typeof window !== "undefined"
        ? `${window.location.origin}${url}`
        : url;

    try {
        const directRes = await fetchWithTimeout(absUrl, undefined, DIRECT_FETCH_TIMEOUT_MS);
        if (directRes.ok) {
            const blob = await raceTimeout(directRes.blob(), DIRECT_FETCH_TIMEOUT_MS, "blob_timeout");
            if (blob.size > 0) return blob;
        }
    } catch {
        // Ignore and try proxy below
    }

    if (!/^https?:\/\//i.test(absUrl) || typeof window === "undefined") {
        return null;
    }

    try {
        const proxyRes = await fetchWithTimeout("/api/tool-proxy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: absUrl,
                method: "GET",
                timeoutMs: 9_000,
            }),
        }, PROXY_FETCH_TIMEOUT_MS);
        if (!proxyRes.ok) return null;
        const ct = (proxyRes.headers.get("Content-Type") || "").toLowerCase();
        if (ct.includes("application/json")) {
            const data = (await proxyRes.json()) as {
                _binary?: boolean;
                contentType?: string;
                data?: string;
            };
            if (data?._binary && typeof data.data === "string" && data.data.length > 0) {
                const mime = data.contentType?.startsWith("image/") ? data.contentType : "image/gif";
                return base64ToBlob(data.data, mime);
            }
        }
    } catch {
        return null;
    }

    return null;
}

function loadHtmlImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            URL.revokeObjectURL(url);
            reject(new Error("图片解码超时"));
        }, HTML_IMAGE_LOAD_TIMEOUT_MS);
        img.onload = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            URL.revokeObjectURL(url);
            resolve(img);
        };
        img.onerror = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            URL.revokeObjectURL(url);
            reject(new Error("图片解码失败"));
        };
        img.src = url;
    });
}

function sampleFrameIndices(totalFrames: number, maxFrames = MAX_STORYBOARD_FRAMES): number[] {
    if (totalFrames <= 1) return [0];
    if (totalFrames <= maxFrames) {
        return Array.from({ length: totalFrames }, (_, i) => i);
    }
    const indices: number[] = [];
    for (let i = 0; i < maxFrames; i += 1) {
        const idx = Math.round((i * (totalFrames - 1)) / (maxFrames - 1));
        if (indices[indices.length - 1] !== idx) indices.push(idx);
    }
    return indices;
}

function resolveGridShape(count: number): { cols: number; rows: number } {
    if (count <= 1) return { cols: 1, rows: 1 };
    if (count <= 3) return { cols: count, rows: 1 };
    if (count === 4) return { cols: 2, rows: 2 };
    if (count <= 6) return { cols: 3, rows: 2 };
    return { cols: 3, rows: 3 };
}

function exportCanvasCappedJpeg(
    canvas: HTMLCanvasElement,
    maxDataUrlLength = TARGET_MAX_DATAURL_LENGTH,
): string {
    let dataUrl = canvas.toDataURL("image/jpeg", 0.74);
    if (dataUrl.length <= maxDataUrlLength) return dataUrl;

    dataUrl = canvas.toDataURL("image/jpeg", 0.56);
    if (dataUrl.length <= maxDataUrlLength) return dataUrl;

    // 极端高像素细节时再缩一档尺寸重绘，确保绝不超出大模型读图限制
    const scale = 0.72;
    const slimCanvas = document.createElement("canvas");
    slimCanvas.width = Math.max(1, Math.round(canvas.width * scale));
    slimCanvas.height = Math.max(1, Math.round(canvas.height * scale));
    const slimCtx = slimCanvas.getContext("2d");
    if (!slimCtx) return dataUrl;
    slimCtx.fillStyle = "#ffffff";
    slimCtx.fillRect(0, 0, slimCanvas.width, slimCanvas.height);
    slimCtx.drawImage(canvas, 0, 0, slimCanvas.width, slimCanvas.height);
    return slimCanvas.toDataURL("image/jpeg", 0.6);
}

function drawContainedFrame(
    ctx: CanvasRenderingContext2D,
    source: CanvasImageSource,
    srcW: number,
    srcH: number,
    cellX: number,
    cellY: number,
    cellW: number,
    cellH: number,
    frameBadge?: number,
): void {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(cellX, cellY, cellW, cellH);

    const scale = Math.min(cellW / Math.max(1, srcW), cellH / Math.max(1, srcH));
    const drawW = Math.max(1, Math.round(srcW * scale));
    const drawH = Math.max(1, Math.round(srcH * scale));
    const dx = cellX + Math.floor((cellW - drawW) / 2);
    const dy = cellY + Math.floor((cellH - drawH) / 2);
    ctx.drawImage(source, dx, dy, drawW, drawH);

    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    ctx.strokeRect(cellX + 0.5, cellY + 0.5, cellW - 1, cellH - 1);

    if (typeof frameBadge === "number") {
        const fontSize = Math.max(11, Math.min(16, Math.round(Math.min(cellW, cellH) * 0.11)));
        const label = String(frameBadge);
        ctx.font = `600 ${fontSize}px sans-serif`;
        const boxW = Math.max(fontSize + 6, Math.ceil(ctx.measureText(label).width) + 8);
        const boxH = fontSize + 5;
        ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
        ctx.fillRect(cellX + 3, cellY + 3, boxW, boxH);
        ctx.fillStyle = "#ffffff";
        ctx.textBaseline = "middle";
        ctx.textAlign = "center";
        ctx.fillText(label, cellX + 3 + boxW / 2, cellY + 3 + boxH / 2 + 0.5);
    }
}

async function rasterizeSingleStaticFrame(
    blob: Blob,
    maxSide: number,
): Promise<GifStoryboardResult | null> {
    if (typeof document === "undefined" || typeof Image === "undefined") {
        const raw = await blobToDataUrl(blob).catch(() => "");
        return raw ? { dataUrl: raw, isStoryboard: false, frameCount: 1, sampledCount: 1 } : null;
    }
    try {
        const img = await loadHtmlImageFromBlob(blob);
        const sw = img.naturalWidth || img.width;
        const sh = img.naturalHeight || img.height;
        if (!sw || !sh) return null;
        const scale = Math.min(1, maxSide / Math.max(sw, sh));
        const w = Math.max(1, Math.round(sw * scale));
        const h = Math.max(1, Math.round(sh * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        return {
            dataUrl: exportCanvasCappedJpeg(canvas),
            isStoryboard: false,
            frameCount: 1,
            sampledCount: 1,
        };
    } catch {
        return null;
    }
}

async function buildStoryboardViaImageDecoder(
    blob: Blob,
    maxCanvasSide: number,
): Promise<GifStoryboardResult | null> {
    const Decoder = (globalThis as unknown as { ImageDecoder?: ImageDecoderCtor }).ImageDecoder;
    if (typeof Decoder !== "function" || typeof document === "undefined") {
        return null;
    }

    let decoder: ImageDecoderLike | null = null;
    try {
        const buffer = await blob.arrayBuffer();
        decoder = new Decoder({
            data: buffer,
            type: blob.type?.includes("gif") ? blob.type : "image/gif",
        });
        await raceTimeout(decoder.tracks.ready, IMAGE_DECODER_READY_TIMEOUT_MS, "tracks_ready_timeout");
        const totalFrames = Math.max(1, decoder.tracks.selectedTrack?.frameCount ?? 1);
        if (totalFrames <= 1) {
            return null;
        }

        const indices = sampleFrameIndices(totalFrames, MAX_STORYBOARD_FRAMES);
        const { cols, rows } = resolveGridShape(indices.length);

        const firstResult = await raceTimeout(
            decoder.decode({ frameIndex: indices[0] }),
            IMAGE_DECODER_FRAME_TIMEOUT_MS,
            "first_frame_timeout",
        );
        const firstImg = firstResult.image;
        const srcW = Math.max(1, firstImg.displayWidth || firstImg.codedWidth || 200);
        const srcH = Math.max(1, firstImg.displayHeight || firstImg.codedHeight || 200);

        const availW = Math.max(120, maxCanvasSide - GRID_PADDING_PX * 2 - GRID_GAP_PX * (cols - 1));
        const availH = Math.max(120, maxCanvasSide - GRID_PADDING_PX * 2 - GRID_GAP_PX * (rows - 1));
        const maxCellW = Math.min(MAX_CELL_SIDE, Math.floor(availW / cols));
        const maxCellH = Math.min(MAX_CELL_SIDE, Math.floor(availH / rows));
        const cellScale = Math.min(maxCellW / srcW, maxCellH / srcH, 1.5);
        const cellW = Math.max(48, Math.round(srcW * cellScale));
        const cellH = Math.max(48, Math.round(srcH * cellScale));

        const canvasW = GRID_PADDING_PX * 2 + cols * cellW + (cols - 1) * GRID_GAP_PX;
        const canvasH = GRID_PADDING_PX * 2 + rows * cellH + (rows - 1) * GRID_GAP_PX;
        const canvas = document.createElement("canvas");
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
            firstImg.close();
            return null;
        }

        ctx.fillStyle = "#f8fafc";
        ctx.fillRect(0, 0, canvasW, canvasH);

        for (let i = 0; i < indices.length; i += 1) {
            const col = i % cols;
            const row = Math.floor(i / cols);
            const cellX = GRID_PADDING_PX + col * (cellW + GRID_GAP_PX);
            const cellY = GRID_PADDING_PX + row * (cellH + GRID_GAP_PX);

            if (i === 0) {
                try {
                    drawContainedFrame(
                        ctx,
                        firstImg as unknown as CanvasImageSource,
                        srcW,
                        srcH,
                        cellX,
                        cellY,
                        cellW,
                        cellH,
                        1,
                    );
                } finally {
                    firstImg.close();
                }
                continue;
            }

            try {
                const decoded = await raceTimeout(
                    decoder.decode({ frameIndex: indices[i] }),
                    IMAGE_DECODER_FRAME_TIMEOUT_MS,
                    "frame_timeout",
                );
                const frame = decoded.image;
                try {
                    const fw = frame.displayWidth || frame.codedWidth || srcW;
                    const fh = frame.displayHeight || frame.codedHeight || srcH;
                    drawContainedFrame(
                        ctx,
                        frame as unknown as CanvasImageSource,
                        fw,
                        fh,
                        cellX,
                        cellY,
                        cellW,
                        cellH,
                        i + 1,
                    );
                } finally {
                    frame.close();
                }
            } catch {
                // 个别损坏帧跳过但不影响已绘制帧
            }
        }

        return {
            dataUrl: exportCanvasCappedJpeg(canvas),
            isStoryboard: true,
            frameCount: totalFrames,
            sampledCount: indices.length,
        };
    } catch {
        return null;
    } finally {
        try {
            decoder?.close();
        } catch {
            // ignore
        }
    }
}

async function buildStoryboardViaPureJs(
    blob: Blob,
    maxCanvasSide: number,
): Promise<GifStoryboardResult | null> {
    if (typeof document === "undefined") return null;
    try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const decoded = decodeGifFramesPureJs(bytes, MAX_STORYBOARD_FRAMES);
        if (!decoded || decoded.frames.length <= 1) return null;

        const { width: srcW, height: srcH, totalFrames, frames } = decoded;
        const { cols, rows } = resolveGridShape(frames.length);

        const availW = Math.max(120, maxCanvasSide - GRID_PADDING_PX * 2 - GRID_GAP_PX * (cols - 1));
        const availH = Math.max(120, maxCanvasSide - GRID_PADDING_PX * 2 - GRID_GAP_PX * (rows - 1));
        const maxCellW = Math.min(MAX_CELL_SIDE, Math.floor(availW / cols));
        const maxCellH = Math.min(MAX_CELL_SIDE, Math.floor(availH / rows));
        const cellScale = Math.min(maxCellW / Math.max(1, srcW), maxCellH / Math.max(1, srcH), 1.5);
        const cellW = Math.max(48, Math.round(srcW * cellScale));
        const cellH = Math.max(48, Math.round(srcH * cellScale));

        const canvasW = GRID_PADDING_PX * 2 + cols * cellW + (cols - 1) * GRID_GAP_PX;
        const canvasH = GRID_PADDING_PX * 2 + rows * cellH + (rows - 1) * GRID_GAP_PX;
        const canvas = document.createElement("canvas");
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;

        const frameCanvas = document.createElement("canvas");
        frameCanvas.width = srcW;
        frameCanvas.height = srcH;
        const frameCtx = frameCanvas.getContext("2d");
        if (!frameCtx) return null;
        const frameImgData = frameCtx.createImageData(srcW, srcH);

        ctx.fillStyle = "#f8fafc";
        ctx.fillRect(0, 0, canvasW, canvasH);

        for (let i = 0; i < frames.length; i += 1) {
            const frame = frames[i];
            const col = i % cols;
            const row = Math.floor(i / cols);
            const cellX = GRID_PADDING_PX + col * (cellW + GRID_GAP_PX);
            const cellY = GRID_PADDING_PX + row * (cellH + GRID_GAP_PX);

            frameImgData.data.set(frame.rgba);
            frameCtx.putImageData(frameImgData, 0, 0);
            drawContainedFrame(ctx, frameCanvas, srcW, srcH, cellX, cellY, cellW, cellH, i + 1);
        }

        return {
            dataUrl: exportCanvasCappedJpeg(canvas),
            isStoryboard: true,
            frameCount: totalFrames,
            sampledCount: frames.length,
        };
    } catch {
        return null;
    }
}

/**
 * 将 GIF Blob 转为兼容所有大模型的静态拼图 JPEG（优先纯 JS 拆帧 + 持久化缓存，零挂起卡死）。
 */
export async function buildGifStoryboardFromBlob(
    blob: Blob,
    options: { keyHint?: string; maxCanvasSide?: number } = {},
): Promise<GifStoryboardResult | null> {
    const maxCanvasSide = options.maxCanvasSide ?? DEFAULT_MAX_CANVAS_SIDE;
    const cacheKey = options.keyHint ? getCacheKey(options.keyHint, maxCanvasSide) : "";
    if (cacheKey && storyboardCache.has(cacheKey)) {
        return storyboardCache.get(cacheKey)!;
    }

    const run = async (): Promise<GifStoryboardResult | null> => {
        if (cacheKey) {
            const persisted = await readPersistentCache(cacheKey);
            if (persisted) {
                setBoundedCache(cacheKey, persisted);
                return persisted;
            }
        }
        const isGif = await hasGifHeader(blob);
        if (isGif) {
            const storyboard = (await buildStoryboardViaPureJs(blob, maxCanvasSide))
                ?? (await buildStoryboardViaImageDecoder(blob, maxCanvasSide));
            if (storyboard) {
                if (cacheKey) {
                    setBoundedCache(cacheKey, storyboard);
                    void writePersistentCache(cacheKey, storyboard);
                }
                return storyboard;
            }
        }
        const fallback = await rasterizeSingleStaticFrame(blob, maxCanvasSide);
        if (fallback && cacheKey) {
            setBoundedCache(cacheKey, fallback);
            void writePersistentCache(cacheKey, fallback);
        }
        return fallback;
    };

    if (!cacheKey) return run();
    const pending = inFlightCache.get(cacheKey);
    if (pending) return pending;

    const promise = run().finally(() => {
        inFlightCache.delete(cacheKey);
    });
    inFlightCache.set(cacheKey, promise);
    return promise;
}

/**
 * 传入 GIF 的外链 URL 或 DataURL，优先秒读本地持久缓存，未命中时拉图并多帧拼图后写入持久缓存。
 */
export async function buildGifStoryboardFromRef(
    imageRef: string,
    options: { maxCanvasSide?: number } = {},
): Promise<GifStoryboardResult | null> {
    const ref = (imageRef || "").trim();
    if (!ref) return null;
    const maxCanvasSide = options.maxCanvasSide ?? DEFAULT_MAX_CANVAS_SIDE;
    const cacheKey = getCacheKey(ref, maxCanvasSide);
    if (storyboardCache.has(cacheKey)) {
        return storyboardCache.get(cacheKey)!;
    }

    const pending = inFlightCache.get(cacheKey);
    if (pending) return pending;

    const promise = (async (): Promise<GifStoryboardResult | null> => {
        const persisted = await readPersistentCache(cacheKey);
        if (persisted) {
            setBoundedCache(cacheKey, persisted);
            return persisted;
        }
        const blob = ref.startsWith("data:image/")
            ? dataUrlToImageBlob(ref)
            : await fetchImageBlobWithProxyFallback(ref);
        if (!blob) return null;
        return buildGifStoryboardFromBlob(blob, { keyHint: ref, maxCanvasSide });
    })().finally(() => {
        inFlightCache.delete(cacheKey);
    });
    inFlightCache.set(cacheKey, promise);
    return promise;
}

const prebakeQueue: string[] = [];
const prebakeEnqueuedSet = new Set<string>();
let prebakeRunning = false;

async function drainPrebakeQueue(): Promise<void> {
    if (prebakeRunning || typeof window === "undefined") return;
    prebakeRunning = true;
    try {
        while (prebakeQueue.length > 0) {
            const batch = prebakeQueue.splice(0, 2);
            await Promise.allSettled(
                batch.map(async (ref) => {
                    prebakeEnqueuedSet.delete(ref);
                    if (isGifImageRef(ref)) {
                        await buildGifStoryboardFromRef(ref);
                    }
                }),
            );
            if (prebakeQueue.length > 0) {
                await new Promise((r) => setTimeout(r, 40));
            }
        }
    } finally {
        prebakeRunning = false;
    }
}

/**
 * 后台静默预转换队列（导入 GIF 表情包后自动拉取、拆帧并永久缓存，不阻塞界面操作）。
 */
export function enqueueGifStoryboardPrebake(refs: string[]): void {
    if (typeof window === "undefined" || refs.length === 0) return;
    let added = false;
    for (const raw of refs) {
        const ref = (raw || "").trim();
        if (!ref || !isGifImageRef(ref) || prebakeEnqueuedSet.has(ref)) continue;
        const cacheKey = getCacheKey(ref, DEFAULT_MAX_CANVAS_SIDE);
        if (storyboardCache.has(cacheKey)) continue;
        prebakeEnqueuedSet.add(ref);
        prebakeQueue.push(ref);
        added = true;
    }
    if (added) {
        setTimeout(() => { void drainPrebakeQueue(); }, 150);
    }
}
