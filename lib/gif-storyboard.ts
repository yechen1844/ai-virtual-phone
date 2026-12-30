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
const MAX_CACHE_ENTRIES = 256;
const MAX_PERSISTENT_CACHE_ENTRIES = 2000;

/** 表情包进入 AI 视觉上下文的模式：static=单张静图，storyboard=动图多帧拼图 */
export type StickerVisionMode = "static" | "storyboard";

export const NON_ANIMATED_STORYBOARD_ERROR = "非动图，无法拆帧";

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

/** 构造带视觉模式的缓存键：storyboard 沿用旧键保持既有缓存命中，static 加 static: 前缀互不冲突。 */
function getVisionCacheKey(keyHint: string, mode: StickerVisionMode, maxCanvasSide: number): string {
    const baseKey = getCacheKey(keyHint, maxCanvasSide);
    return mode === "static" ? `static:${baseKey}` : baseKey;
}

export function getStickerVisionCheckKey(ref: string, mode: StickerVisionMode): string {
    return `${mode}:${ref}`;
}

export function resolveStickerVisionMode(
    explicitMode: StickerVisionMode | undefined,
    imageRef: string,
): StickerVisionMode {
    if (explicitMode === "static" || explicitMode === "storyboard") return explicitMode;
    return isGifImageRef(imageRef) ? "storyboard" : "static";
}

function isVisionEntryValidForMode(
    entry: GifStoryboardResult | null | undefined,
    mode: StickerVisionMode,
): entry is GifStoryboardResult {
    if (!entry?.dataUrl) return false;
    // 手动选「动态逐帧」时严格要求多帧拼图，防止旧的单帧降级缓存冒充动图拆帧
    if (mode === "storyboard" && !entry.isStoryboard) return false;
    return true;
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
        const row = await raceTimeout(db.entries.get(key), 2_500, "idb_get_timeout");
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

export async function isMultiFrameGifBlob(blob: Blob): Promise<boolean> {
    if (!(await hasGifHeader(blob))) return false;
    try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const decoded = decodeGifFramesPureJs(bytes, 2);
        return Boolean(decoded && decoded.frames.length > 1);
    } catch {
        return false;
    }
}

const DIRECT_FETCH_TIMEOUT_MS = 25_000;
const PROXY_FETCH_TIMEOUT_MS = 25_000;
const PROXY_UPSTREAM_TIMEOUT_MS = 22_000;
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

export interface GifFetchResult {
    blob: Blob | null;
    reason?: string;
}

function formatFetchError(err: unknown, timeoutLabel: string): string {
    if (err instanceof DOMException && err.name === "AbortError") return timeoutLabel;
    const msg = err instanceof Error ? err.message : String(err);
    if (/abort|timeout/i.test(msg)) return timeoutLabel;
    return msg || "网络或跨域被拦截";
}

/**
 * 拉取远程图片 Blob 并返回详细失败诊断原因；直连失败时自动回退 /api/tool-proxy。
 */
export async function fetchImageBlobWithDiagnostics(rawUrl: string): Promise<GifFetchResult> {
    if (typeof fetch === "undefined") return { blob: null, reason: "当前环境不支持 fetch" };
    const url = (rawUrl || "").trim();
    if (!url) return { blob: null, reason: "图片链接为空" };

    const absUrl = url.startsWith("/") && typeof window !== "undefined"
        ? `${window.location.origin}${url}`
        : url;

    let directReason = "";
    try {
        const directRes = await fetchWithTimeout(absUrl, undefined, DIRECT_FETCH_TIMEOUT_MS);
        if (directRes.ok) {
            const blob = await raceTimeout(directRes.blob(), DIRECT_FETCH_TIMEOUT_MS, "直连读取响应体超时");
            if (blob.size > 0) return { blob };
            directReason = "直连返回空文件(0B)";
        } else {
            directReason = `直连 HTTP ${directRes.status}`;
        }
    } catch (err) {
        directReason = `直连${formatFetchError(err, `超时(>${Math.round(DIRECT_FETCH_TIMEOUT_MS / 1000)}s)`)}`;
    }

    if (!/^https?:\/\//i.test(absUrl) || typeof window === "undefined") {
        return { blob: null, reason: directReason || "不支持的链接协议" };
    }

    let proxyReason = "";
    try {
        const proxyRes = await fetchWithTimeout("/api/tool-proxy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: absUrl,
                method: "GET",
                timeoutMs: PROXY_UPSTREAM_TIMEOUT_MS,
            }),
        }, PROXY_FETCH_TIMEOUT_MS);
        const ct = (proxyRes.headers.get("Content-Type") || "").toLowerCase();
        if (!proxyRes.ok) {
            let errDetail = "";
            if (ct.includes("application/json")) {
                const errJson = (await proxyRes.json().catch(() => null)) as { error?: string } | null;
                if (errJson?.error) errDetail = errJson.error;
            }
            proxyReason = `代理 HTTP ${proxyRes.status}${errDetail ? `: ${errDetail}` : ""}`;
        } else if (ct.includes("application/json")) {
            const data = (await proxyRes.json()) as {
                _binary?: boolean;
                contentType?: string;
                data?: string;
                error?: string;
            };
            if (data?._binary && typeof data.data === "string" && data.data.length > 0) {
                const mime = data.contentType?.startsWith("image/") ? data.contentType : "image/gif";
                return { blob: base64ToBlob(data.data, mime) };
            }
            proxyReason = data?.error
                ? `代理返回异常: ${data.error}`
                : `代理返回非图片类型(${data?.contentType || ct || "未知"})`;
        } else {
            proxyReason = `代理响应格式非 JSON(${ct || "未知"})`;
        }
    } catch (err) {
        proxyReason = `代理${formatFetchError(err, `超时(>${Math.round(PROXY_FETCH_TIMEOUT_MS / 1000)}s)`)}`;
    }

    return {
        blob: null,
        reason: [directReason, proxyReason].filter(Boolean).join("；") || "下载失败",
    };
}

/**
 * 拉取远程图片 Blob；若前端直连被图床 CORS 拦截，自动回退 /api/tool-proxy 服务端代理获取（均带超时保护）。
 */
export async function fetchImageBlobWithProxyFallback(rawUrl: string): Promise<Blob | null> {
    const res = await fetchImageBlobWithDiagnostics(rawUrl);
    return res.blob;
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

async function buildGifStoryboardFromBlobCore(
    blob: Blob,
    cacheKey: string,
    maxCanvasSide: number,
): Promise<GifStoryboardResult | null> {
    if (cacheKey) {
        const persisted = await readPersistentCache(cacheKey);
        if (persisted) {
            setBoundedCache(cacheKey, persisted);
            return persisted;
        }
    }
    const isGif = await hasGifHeader(blob);
    if (isGif) {
        const storyboard = await buildStoryboardViaPureJs(blob, maxCanvasSide);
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

    if (!cacheKey) return buildGifStoryboardFromBlobCore(blob, "", maxCanvasSide);
    const pending = inFlightCache.get(cacheKey);
    if (pending) return pending;

    const promise = buildGifStoryboardFromBlobCore(blob, cacheKey, maxCanvasSide).finally(() => {
        inFlightCache.delete(cacheKey);
    });
    inFlightCache.set(cacheKey, promise);
    return promise;
}

/**
 * 按指定视觉模式（static / storyboard）将 Blob 编码为兼容所有大模型的压缩 JPEG DataURL。
 * 选 storyboard 模式时严格要求多帧 GIF，非动图或单帧图不会静默降级为静图，而是明确返回“非动图，无法拆帧”。
 */
export async function buildStickerVisionFromBlob(
    blob: Blob,
    mode: StickerVisionMode,
    options: { keyHint?: string; maxCanvasSide?: number } = {},
): Promise<{ result: GifStoryboardResult | null; reason?: string }> {
    const maxCanvasSide = options.maxCanvasSide ?? DEFAULT_MAX_CANVAS_SIDE;
    const cacheKey = options.keyHint ? getVisionCacheKey(options.keyHint, mode, maxCanvasSide) : "";
    if (cacheKey && storyboardCache.has(cacheKey)) {
        const hit = storyboardCache.get(cacheKey)!;
        if (isVisionEntryValidForMode(hit, mode)) return { result: hit };
    }

    if (cacheKey) {
        const persisted = await readPersistentCache(cacheKey);
        if (isVisionEntryValidForMode(persisted, mode)) {
            setBoundedCache(cacheKey, persisted);
            return { result: persisted };
        }
    }

    if (mode === "static") {
        const staticResult = await rasterizeSingleStaticFrame(blob, maxCanvasSide);
        if (!staticResult?.dataUrl) {
            return { result: null, reason: "图片解码或画布导出失败" };
        }
        if (cacheKey) {
            setBoundedCache(cacheKey, staticResult);
            void writePersistentCache(cacheKey, staticResult);
        }
        return { result: staticResult };
    }

    const isGif = await hasGifHeader(blob);
    if (!isGif) {
        return { result: null, reason: NON_ANIMATED_STORYBOARD_ERROR };
    }
    const storyboard = await buildStoryboardViaPureJs(blob, maxCanvasSide);
    if (!isVisionEntryValidForMode(storyboard, "storyboard")) {
        return { result: null, reason: NON_ANIMATED_STORYBOARD_ERROR };
    }
    if (cacheKey) {
        setBoundedCache(cacheKey, storyboard);
        void writePersistentCache(cacheKey, storyboard);
    }
    return { result: storyboard };
}

/**
 * 仅查询本地内存 / IndexedDB 是否已缓存指定视觉模式的结果；绝不触发任何网络下载。
 */
export async function getCachedStickerVisionFromRef(
    imageRef: string,
    mode: StickerVisionMode,
    options: { maxCanvasSide?: number } = {},
): Promise<GifStoryboardResult | null> {
    const ref = (imageRef || "").trim();
    if (!ref) return null;
    const maxCanvasSide = options.maxCanvasSide ?? DEFAULT_MAX_CANVAS_SIDE;
    const cacheKey = getVisionCacheKey(ref, mode, maxCanvasSide);
    if (storyboardCache.has(cacheKey)) {
        const hit = storyboardCache.get(cacheKey)!;
        if (isVisionEntryValidForMode(hit, mode)) return hit;
    }
    const persisted = await readPersistentCache(cacheKey);
    if (isVisionEntryValidForMode(persisted, mode)) {
        setBoundedCache(cacheKey, persisted);
        return persisted;
    }
    return null;
}

/**
 * 仅查询本地内存 / IndexedDB 是否已缓存该 GIF 的逐帧拼图；绝不触发任何网络下载。
 */
export async function getCachedGifStoryboardFromRef(
    imageRef: string,
    options: { maxCanvasSide?: number } = {},
): Promise<GifStoryboardResult | null> {
    return getCachedStickerVisionFromRef(imageRef, "storyboard", options);
}

/**
 * 批量检查一组（ref + mode）是否已存在对应的本地视觉缓存，返回命中的 `getStickerVisionCheckKey(ref, mode)` 集合。
 */
export async function checkCachedStickerVisionRefs(
    items: Array<{ ref: string; mode: StickerVisionMode }>,
    options: { maxCanvasSide?: number } = {},
): Promise<Set<string>> {
    const maxCanvasSide = options.maxCanvasSide ?? DEFAULT_MAX_CANVAS_SIDE;
    const cachedSet = new Set<string>();
    const pendingLookup: Array<{ checkKey: string; mode: StickerVisionMode; dbKey: string }> = [];

    for (const rawItem of items) {
        const ref = (rawItem.ref || "").trim();
        if (!ref) continue;
        const mode = rawItem.mode;
        const checkKey = getStickerVisionCheckKey(ref, mode);
        const dbKey = getVisionCacheKey(ref, mode, maxCanvasSide);
        const memHit = storyboardCache.get(dbKey);
        if (isVisionEntryValidForMode(memHit, mode)) {
            cachedSet.add(checkKey);
        } else {
            pendingLookup.push({ checkKey, mode, dbKey });
        }
    }
    if (pendingLookup.length === 0) return cachedSet;

    const db = getPersistentDb();
    if (!db) return cachedSet;
    try {
        const rows = await db.entries.bulkGet(pendingLookup.map((item) => item.dbKey));
        rows.forEach((row, index) => {
            if (!row?.dataUrl) return;
            const entry: GifStoryboardResult = {
                dataUrl: row.dataUrl,
                isStoryboard: Boolean(row.isStoryboard),
                frameCount: Number(row.frameCount) || 1,
                sampledCount: Number(row.sampledCount) || 1,
            };
            const item = pendingLookup[index];
            if (!isVisionEntryValidForMode(entry, item.mode)) return;
            setBoundedCache(item.dbKey, entry);
            cachedSet.add(item.checkKey);
        });
    } catch {
        // Ignore IndexedDB lookup failure
    }
    return cachedSet;
}

/**
 * 批量检查一组表情引用中哪些已经存在逐帧缓存，返回命中的原始引用集合。
 */
export async function checkCachedGifStoryboardRefs(
    refs: string[],
    options: { maxCanvasSide?: number } = {},
): Promise<Set<string>> {
    const normalizedRefs = refs.map((r) => (r || "").trim()).filter(Boolean);
    const hitKeys = await checkCachedStickerVisionRefs(
        normalizedRefs.map((ref) => ({ ref, mode: "storyboard" })),
        options,
    );
    const cachedSet = new Set<string>();
    for (const ref of normalizedRefs) {
        if (hitKeys.has(getStickerVisionCheckKey(ref, "storyboard"))) {
            cachedSet.add(ref);
        }
    }
    return cachedSet;
}

export type StickerVisionPrebakeOutcome = {
    ok: boolean;
    status: "cached" | "converted" | "not_animated" | "failed";
    mode: StickerVisionMode;
    result?: GifStoryboardResult;
    reason?: string;
};

/**
 * 按指定视觉模式（静态图片 / 动态逐帧）下载、编码并缓存表情包。
 * 同链接+模式的并发请求会自动合并。
 */
export async function buildStickerVisionFromRefDetailed(
    imageRef: string,
    mode: StickerVisionMode,
    options: { maxCanvasSide?: number; forceRefresh?: boolean } = {},
): Promise<StickerVisionPrebakeOutcome> {
    const ref = (imageRef || "").trim();
    if (!ref) return { ok: false, status: "failed", mode, reason: "表情链接为空" };
    const maxCanvasSide = options.maxCanvasSide ?? DEFAULT_MAX_CANVAS_SIDE;

    if (!options.forceRefresh) {
        const cached = await getCachedStickerVisionFromRef(ref, mode, { maxCanvasSide });
        if (cached) return { ok: true, status: "cached", mode, result: cached };
    }

    const cacheKey = getVisionCacheKey(ref, mode, maxCanvasSide);
    const inFlightKey = `detail:${cacheKey}`;
    const existing = detailedInFlightCache.get(inFlightKey);
    if (existing && !options.forceRefresh) return existing;

    const promise = (async (): Promise<StickerVisionPrebakeOutcome> => {
        let blob: Blob | null = null;
        if (ref.startsWith("data:image/")) {
            blob = dataUrlToImageBlob(ref);
            if (!blob) return { ok: false, status: "failed", mode, reason: "本地 DataURL 解析失败" };
        } else {
            const fetched = await fetchImageBlobWithDiagnostics(ref);
            blob = fetched.blob;
            if (!blob) {
                return { ok: false, status: "failed", mode, reason: fetched.reason || "下载失败" };
            }
        }

        const built = await buildStickerVisionFromBlob(blob, mode, { keyHint: ref, maxCanvasSide });
        if (!built.result?.dataUrl) {
            if (built.reason === NON_ANIMATED_STORYBOARD_ERROR) {
                return { ok: false, status: "not_animated", mode, reason: NON_ANIMATED_STORYBOARD_ERROR };
            }
            return {
                ok: false,
                status: "failed",
                mode,
                reason: built.reason || (mode === "storyboard" ? "GIF 帧解码或画布导出失败" : "图片解码或压缩失败"),
            };
        }

        // 确保 IndexedDB 写入落盘（buildStickerVisionFromBlob 内部异步触发写入，这里 await 一次保证立即可查）
        await writePersistentCache(cacheKey, built.result);
        return { ok: true, status: "converted", mode, result: built.result };
    })().finally(() => {
        detailedInFlightCache.delete(inFlightKey);
    });

    detailedInFlightCache.set(inFlightKey, promise);
    return promise;
}

const detailedInFlightCache = new Map<string, Promise<StickerVisionPrebakeOutcome>>();

export type GifStoryboardPrebakeOutcome = {
    ok: boolean;
    status: "cached" | "converted" | "not_gif" | "failed";
    result?: GifStoryboardResult;
    reason?: string;
};

/**
 * 手动一键存储逐帧专用入口：优先读本地缓存，未命中则下载并解码保存，失败时给出明确原因。
 */
export async function buildGifStoryboardFromRefDetailed(
    imageRef: string,
    options: { maxCanvasSide?: number; forceRefresh?: boolean } = {},
): Promise<GifStoryboardPrebakeOutcome> {
    const outcome = await buildStickerVisionFromRefDetailed(imageRef, "storyboard", options);
    if (outcome.status === "not_animated") {
        return { ok: false, status: "not_gif", reason: outcome.reason || NON_ANIMATED_STORYBOARD_ERROR };
    }
    return {
        ok: outcome.ok,
        status: outcome.status,
        result: outcome.result,
        reason: outcome.reason,
    };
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
        // 直接走核心解码，避免以同一个 cacheKey 再次命中外层自己的 inFlightCache 导致 Promise 自等死锁
        return buildGifStoryboardFromBlobCore(blob, cacheKey, maxCanvasSide);
    })().finally(() => {
        inFlightCache.delete(cacheKey);
    });
    inFlightCache.set(cacheKey, promise);
    return promise;
}

const prebakeQueue: Array<{ ref: string; mode: StickerVisionMode }> = [];
const prebakeEnqueuedSet = new Set<string>();
let prebakeRunning = false;

async function drainPrebakeQueue(): Promise<void> {
    if (prebakeRunning || typeof window === "undefined") return;
    prebakeRunning = true;
    try {
        while (prebakeQueue.length > 0) {
            const batch = prebakeQueue.splice(0, 2);
            await Promise.allSettled(
                batch.map(async ({ ref, mode }) => {
                    prebakeEnqueuedSet.delete(getStickerVisionCheckKey(ref, mode));
                    await buildStickerVisionFromRefDetailed(ref, mode);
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
 * 后台静默预转换队列（导入外链表情后按选定模式自动拉取并转 Base64 永久缓存，不阻塞界面操作）。
 */
export function enqueueStickerVisionPrebake(
    items: Array<{ ref: string; mode: StickerVisionMode }>,
): void {
    if (typeof window === "undefined" || items.length === 0) return;
    let added = false;
    for (const rawItem of items) {
        const ref = (rawItem.ref || "").trim();
        if (!ref) continue;
        const mode = rawItem.mode;
        const queueKey = getStickerVisionCheckKey(ref, mode);
        if (prebakeEnqueuedSet.has(queueKey)) continue;
        const cacheKey = getVisionCacheKey(ref, mode, DEFAULT_MAX_CANVAS_SIDE);
        if (isVisionEntryValidForMode(storyboardCache.get(cacheKey), mode)) continue;
        prebakeEnqueuedSet.add(queueKey);
        prebakeQueue.push({ ref, mode });
        added = true;
    }
    if (added) {
        setTimeout(() => { void drainPrebakeQueue(); }, 150);
    }
}

/**
 * 后台静默预转换队列兼容入口（仅处理 GIF）。
 */
export function enqueueGifStoryboardPrebake(refs: string[]): void {
    const items = refs
        .map((r) => (r || "").trim())
        .filter((ref) => Boolean(ref) && isGifImageRef(ref))
        .map((ref) => ({ ref, mode: "storyboard" as const }));
    enqueueStickerVisionPrebake(items);
}
