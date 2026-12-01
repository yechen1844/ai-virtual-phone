/**
 * GIF 多帧拼图（Storyboard Sprite Sheet）与安全拉图工具：
 *  - 为多模态大模型提供兼顾“动作完整性”和“小体积高兼容性”的 GIF 看图方案
 *  - 若直连外链图床遇到 CORS 拦截，自动通过 /api/tool-proxy 服务端代理抓取
 *  - 利用原生 ImageDecoder 均匀抽取最多 9 帧关键画面（<= 9 帧全保留），
 *    按时间顺序从左到右、从上到下拼成带序号的静态 JPEG 网格图，并做体积兜底压缩
 */

const MAX_STORYBOARD_FRAMES = 9;
const DEFAULT_MAX_CANVAS_SIDE = 768;
const MAX_CELL_SIDE = 360;
const GRID_GAP_PX = 3;
const GRID_PADDING_PX = 4;
const TARGET_MAX_DATAURL_LENGTH = 260_000; // ~195KB 二进制上限，避免超限拒读
const MAX_CACHE_ENTRIES = 64;

export interface GifStoryboardResult {
    dataUrl: string;
    isStoryboard: boolean;
    frameCount: number;
    sampledCount: number;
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

function getCacheKey(keyHint: string, maxCanvasSide: number): string {
    const prefix = keyHint.length > 220
        ? `${keyHint.slice(0, 64)}:${keyHint.length}:${keyHint.slice(-48)}`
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

/**
 * 拉取远程图片 Blob；若前端直连被图床 CORS 拦截，自动回退 /api/tool-proxy 服务端代理获取。
 */
export async function fetchImageBlobWithProxyFallback(rawUrl: string): Promise<Blob | null> {
    if (typeof fetch === "undefined") return null;
    const url = (rawUrl || "").trim();
    if (!url) return null;

    const absUrl = url.startsWith("/") && typeof window !== "undefined"
        ? `${window.location.origin}${url}`
        : url;

    try {
        const directRes = await fetch(absUrl);
        if (directRes.ok) {
            const blob = await directRes.blob();
            if (blob.size > 0) return blob;
        }
    } catch {
        // Ignore and try proxy below
    }

    if (!/^https?:\/\//i.test(absUrl) || typeof window === "undefined") {
        return null;
    }

    try {
        const proxyRes = await fetch("/api/tool-proxy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: absUrl,
                method: "GET",
                timeoutMs: 15_000,
            }),
        });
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
        img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
        };
        img.onerror = () => {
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
        await decoder.tracks.ready;
        const totalFrames = Math.max(1, decoder.tracks.selectedTrack?.frameCount ?? 1);
        if (totalFrames <= 1) {
            return null;
        }

        const indices = sampleFrameIndices(totalFrames, MAX_STORYBOARD_FRAMES);
        const { cols, rows } = resolveGridShape(indices.length);

        const firstResult = await decoder.decode({ frameIndex: indices[0] });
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
                const decoded = await decoder.decode({ frameIndex: indices[i] });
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

/**
 * 将 GIF Blob 转为兼容所有大模型的静态拼图 JPEG（优先按时间序抽帧拼接，单帧或不支持时兜底首帧压缩）。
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
        const isGif = await hasGifHeader(blob);
        if (isGif) {
            const storyboard = await buildStoryboardViaImageDecoder(blob, maxCanvasSide);
            if (storyboard) {
                if (cacheKey) setBoundedCache(cacheKey, storyboard);
                return storyboard;
            }
        }
        const fallback = await rasterizeSingleStaticFrame(blob, maxCanvasSide);
        if (fallback && cacheKey) setBoundedCache(cacheKey, fallback);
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
 * 传入 GIF 的外链 URL 或 DataURL，自动完成拉图（含代理兜底）与多帧拼图。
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
