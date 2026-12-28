// lib/xhs-share.ts
// 小红书帖子抓取：
// - 优先使用 Float 自带的 xhs-lite 通道（小号 Cookie + 完整签名 + /api/xhs-lite/resolve + /api/xhs-lite/image）
// - 未开启 xhs-lite 或失败时回退原有外部 CF/Vercel 代理链（兼容老用法）
// 支持网页长链（xiaohongshu.com / rednote.com）与 App 分享口令短链（xhslink.com / xhslink.cn）。

import { saveChatImageToIndexedDB } from "./chat-asset-storage";
import { formatXiaohongshuShareForPrompt } from "./chat-share";
import {
    buildXhsNoteUrl,
    getXhsLiteDetail,
    loadXhsLiteConfig,
    resolveXhsLiteEndpointBase,
    resolveXhsShortLink,
} from "./xhs-lite/client";

const BUILTIN_CF_PROXY = "https://456.chajianreader.cc.cd";
const BUILTIN_VERCEL_PROXY = "https://vercel.chajianreader.cc.cd";

const CUSTOM_PROXY_KEY = "xhs_custom_cf_proxy";

export type XhsNoteComment = {
    nickname: string;
    content: string;
    likedCount?: number | string;
};

export type XhsNote = {
    noteId: string;
    noteUrl?: string;
    isReal?: boolean;
    title: string;
    desc: string;
    type: "post" | "video";
    authorName: string;
    images: string[];
    tags: string[];
    likedCount?: number | string;
    collectedCount?: number | string;
    commentCount?: number | string;
    shareCount?: number | string;
    comments: XhsNoteComment[];
};

// ── 自定义 CF Worker 地址（可选，localStorage 持久化） ──

export function loadXhsCustomProxy(): string {
    if (typeof window === "undefined") return "";
    try {
        return window.localStorage.getItem(CUSTOM_PROXY_KEY)?.trim() || "";
    } catch {
        return "";
    }
}

export function saveXhsCustomProxy(url: string): void {
    try {
        const trimmed = url.trim();
        if (trimmed) window.localStorage.setItem(CUSTOM_PROXY_KEY, trimmed);
        else window.localStorage.removeItem(CUSTOM_PROXY_KEY);
    } catch { /* ignore */ }
}

// ── 链接提取（覆盖 App 分享口令短链与网页长链，含 rednote.com） ──

export function extractXhsUrl(text: string): string | null {
    if (!text) return null;
    const m = text.match(
        /https?:\/\/(?:xhslink\.(?:com|cn)\/[^\s`'"（()）,。！？；、）)\]》\u4e00-\u9fa5]+|(?:www\.)?(?:xiaohongshu|rednote)\.com\/[^\s`'"（()）,。！？；、）)\]》\u4e00-\u9fa5]+)/i,
    );
    return m ? m[0] : null;
}

/** 从长链中提取 noteId 与 xsec_token */
export function parseXhsNoteIdAndToken(rawUrl: string): {
    noteId: string;
    xsecToken: string;
    platform: "xhs" | "rednote";
} | null {
    if (!rawUrl) return null;
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        const platform: "xhs" | "rednote" = host.includes("rednote.com") ? "rednote" : "xhs";
        const pathMatch = parsed.pathname.match(/\/(?:explore|discovery\/item|item)\/([0-9a-zA-Z]{16,32})/);
        const noteId = pathMatch?.[1] || parsed.searchParams.get("note_id") || parsed.searchParams.get("source_note_id") || "";
        if (!noteId) return null;
        const xsecToken = parsed.searchParams.get("xsec_token") || "";
        return { noteId, xsecToken, platform };
    } catch {
        return null;
    }
}

function isShortXhsUrl(url: string): boolean {
    return /^https?:\/\/(?:www\.)?xhslink\.(?:com|cn)\//i.test(url);
}

/** 从 App 分享口令中剥离固定引导词与链接，保留用户自己顺便写的话 */
export function extractXhsShareExtraText(rawText: string, matchedUrl: string): string {
    let rest = rawText.replace(matchedUrl, " ");
    // 移除常见的小红书 App 分享口令尾部/前缀模板
    rest = rest
        .replace(/复制后打开【小红书】查看笔记[！!]?/g, " ")
        .replace(/复制本条信息，打开【小红书】App\s*查看精彩内容[！!]?/g, " ")
        .replace(/小红书/g, (m) => m)
        .replace(/[0-9]+\s*\[[^\]]*\]/g, (m) => (m.includes("话题") ? " " : m))
        .replace(/\b[A-Za-z0-9]{10,}\b/g, (token) => (/^\d+$/.test(token) ? token : " "))
        .replace(/[：:]\s*$/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return rest;
}

// ── 抓取 ──

function buildProxyList(): { name: string; url: (target: string) => string }[] {
    const list: { name: string; url: (target: string) => string }[] = [];
    const custom = loadXhsCustomProxy();
    if (custom) {
        list.push({ name: "自定义CF", url: (u) => custom.replace(/\/$/, "") + "?url=" + encodeURIComponent(u) });
    }
    list.push({ name: "内置主代理", url: (u) => BUILTIN_CF_PROXY.replace(/\/$/, "") + "?url=" + encodeURIComponent(u) });
    list.push({ name: "Vercel回退", url: (u) => BUILTIN_VERCEL_PROXY.replace(/\/$/, "") + "?url=" + encodeURIComponent(u) });
    return list;
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        window.clearTimeout(timer);
    }
}

function normalizeImgUrl(url: string): string {
    if (!url) return "";
    if (url.startsWith("//")) return "https:" + url;
    if (!url.startsWith("http")) return "";
    return url.replace(/^http:\/\//i, "https://");
}

function isNoteJson(parsed: unknown): boolean {
    const obj = parsed as Record<string, unknown> | null;
    return !!obj && typeof obj === "object"
        && Boolean(obj.noteId || obj.title || obj.desc || obj.images);
}

/** 把外部代理返回的解析 JSON 归一化为 XhsNote */
function convertJsonToNote(d: Record<string, unknown>, fallbackUrl?: string): XhsNote {
    const author = d.author as { nickname?: string } | undefined;
    const rawImages = Array.isArray(d.images) ? d.images : [];
    const images = rawImages
        .map((img) => normalizeImgUrl(typeof img === "string" ? img : ((img as { url?: string; urlDefault?: string })?.url || (img as { urlDefault?: string })?.urlDefault || "")))
        .filter(Boolean);
    const rawTags = Array.isArray(d.tags) ? d.tags : [];
    const tags = rawTags
        .map((t) => (typeof t === "string" ? t : ((t as { name?: string })?.name || "")))
        .filter(Boolean);
    const rawComments = Array.isArray(d.comments) ? d.comments : [];
    const comments: XhsNoteComment[] = rawComments
        .map((c) => {
            const item = c as { content?: string; nickname?: string; author?: string; likedCount?: number | string; time?: number | string };
            return {
                content: String(item.content || "").trim(),
                nickname: String(item.nickname || item.author || "").trim(),
                likedCount: item.likedCount,
            };
        })
        .filter((c) => c.content)
        .slice(0, 5);
    const noteId = String(d.noteId || "").trim();
    return {
        noteId,
        noteUrl: fallbackUrl || (noteId ? buildXhsNoteUrl(noteId) : undefined),
        isReal: Boolean(noteId),
        title: String(d.title || "").trim(),
        desc: String(d.desc || "").trim(),
        type: d.type === "video" ? "video" : "post",
        authorName: String(author?.nickname || "").trim(),
        images,
        tags,
        likedCount: d.likedCount as number | string | undefined,
        collectedCount: d.collectedCount as number | string | undefined,
        commentCount: d.commentCount as number | string | undefined,
        shareCount: d.shareCount as number | string | undefined,
        comments,
    };
}

/** 优先用 xhs-lite 抓取（支持 App 短链 + 网页长链，拿全配图） */
async function fetchXhsNoteViaLite(xhsUrl: string): Promise<XhsNote | null> {
    const cfg = loadXhsLiteConfig();
    if (!cfg.enabled || !cfg.cookie.trim()) return null;

    let targetUrl = xhsUrl;
    if (isShortXhsUrl(targetUrl)) {
        const resolved = await resolveXhsShortLink(targetUrl);
        if (!resolved) return null;
        targetUrl = resolved;
    }

    const parsed = parseXhsNoteIdAndToken(targetUrl);
    if (!parsed) return null;

    const detail = await getXhsLiteDetail(parsed.noteId, parsed.xsecToken);
    if (!detail.ok || !detail.note) return null;
    const n = detail.note;
    const images = (n.imageUrls?.length ? n.imageUrls : (n.coverUrl ? [n.coverUrl] : []))
        .map(normalizeImgUrl)
        .filter(Boolean);
    return {
        noteId: n.noteId,
        noteUrl: n.noteUrl || buildXhsNoteUrl(n.noteId, n.xsecToken, parsed.platform),
        isReal: true,
        title: n.title,
        desc: n.desc,
        type: n.noteType,
        authorName: n.author,
        images,
        tags: n.tags || [],
        likedCount: n.likes,
        collectedCount: n.collectedCount,
        commentCount: n.commentCount,
        comments: (n.comments || []).slice(0, 5).map(c => ({
            nickname: c.authorName,
            content: c.content,
            likedCount: c.likes,
        })),
    };
}

/** 抓取小红书笔记（优先 xhs-lite，失败/未开启时回退旧代理链） */
export async function fetchXhsNote(xhsUrl: string): Promise<XhsNote> {
    if (!xhsUrl) throw new Error("链接为空");

    // 1. 优先走 xhs-lite（带小号 Cookie，拿全部配图最稳）
    try {
        const liteNote = await fetchXhsNoteViaLite(xhsUrl);
        if (liteNote) return liteNote;
    } catch {
        // 继续尝试回退代理
    }

    // 2. 回退外部 CF/Vercel 代理链
    const proxies = buildProxyList();
    if (proxies.length === 0) throw new Error("没有可用的抓取代理");

    const errors: string[] = [];
    for (const proxy of proxies) {
        try {
            const resp = await fetchWithTimeout(proxy.url(xhsUrl), 20000);
            if (!resp.ok) {
                errors.push(`${proxy.name}: HTTP ${resp.status}`);
                continue;
            }
            const text = await resp.text();
            let parsed: unknown;
            try {
                parsed = JSON.parse(text);
            } catch {
                errors.push(`${proxy.name}: 返回非 JSON`);
                continue;
            }
            const obj = parsed as Record<string, unknown> | null;
            if (!isNoteJson(parsed)) {
                const msg = obj && typeof obj === "object" && typeof obj.error === "string" ? obj.error : "无笔记数据";
                errors.push(`${proxy.name}: ${msg}`);
                continue;
            }
            return convertJsonToNote(obj as Record<string, unknown>, xhsUrl);
        } catch (e) {
            const msg = e instanceof Error ? (e.name === "AbortError" ? "请求超时" : e.message) : "请求失败";
            errors.push(`${proxy.name}: ${msg}`);
        }
    }
    throw new Error(`抓取失败（请确认已开启「轨迹 → 偏好设置」真实小红书或代理可用）：${errors.join(" | ")}`);
}

/** 下载笔记配图（优先走本站点 /api/xhs-lite/image 绕过防盗链，失败再回退外部代理） */
export async function fetchXhsImageBlob(imageUrl: string): Promise<Blob> {
    if (!imageUrl) throw new Error("图片地址为空");

    // 1. 本地内置代理（最稳、无防盗链）
    try {
        const base = resolveXhsLiteEndpointBase();
        const resp = await fetchWithTimeout(`${base}/image?url=${encodeURIComponent(imageUrl)}`, 25000);
        if (resp.ok) {
            const blob = await resp.blob();
            if (blob.size > 0 && blob.type.startsWith("image/")) {
                return blob;
            }
        }
    } catch { /* fallback below */ }

    // 2. 回退外部代理链
    const proxies = buildProxyList();
    const errors: string[] = [];
    for (const proxy of proxies) {
        try {
            const resp = await fetchWithTimeout(proxy.url(imageUrl), 25000);
            if (!resp.ok) {
                errors.push(`${proxy.name}: HTTP ${resp.status}`);
                continue;
            }
            const blob = await resp.blob();
            if (blob.size === 0) {
                errors.push(`${proxy.name}: 空图片`);
                continue;
            }
            return blob;
        } catch (e) {
            errors.push(`${proxy.name}: ${e instanceof Error ? e.message : "请求失败"}`);
        }
    }
    throw new Error(`图片下载失败：${errors.join(" | ")}`);
}

/** 压缩图片（默认最长边压到 maxDim，转 JPEG），失败时返回原图 */
export async function compressXhsImageBlob(blob: Blob, maxDim = 640, quality = 0.82): Promise<Blob> {
    try {
        const bitmap = await createImageBitmap(blob);
        const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return blob;
        ctx.drawImage(bitmap, 0, 0, w, h);
        bitmap.close?.();
        const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        return out && out.size > 0 ? out : blob;
    } catch {
        return blob;
    }
}

/** 一键抓取小红书链接 + 全部配图，生成可直接发送的分享卡片载荷 */
export async function fetchAndBuildXhsSharePayload(
    xhsUrl: string,
    onImageProgress?: (done: number, total: number) => void,
): Promise<{
    note: XhsNote;
    imageUrls: string[];
    coverAssetId: string;
    mediaData: Record<string, unknown>;
    content: string;
}> {
    const note = await fetchXhsNote(xhsUrl);
    const imageUrls: string[] = [];
    let coverAssetId = "";
    for (let i = 0; i < note.images.length; i += 1) {
        onImageProgress?.(i + 1, note.images.length);
        try {
            const blob = await fetchXhsImageBlob(note.images[i]);
            const compressed = await compressXhsImageBlob(blob, 768, 0.8);
            const dataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as string);
                reader.onerror = () => reject(new Error("图片编码失败"));
                reader.readAsDataURL(compressed);
            });
            if (dataUrl.startsWith("data:image/")) {
                imageUrls.push(dataUrl);
                if (i === 0) coverAssetId = await saveChatImageToIndexedDB(compressed);
            }
        } catch { /* 单张失败跳过，不阻塞其余图片 */ }
    }

    const stats = [
        note.likedCount ? `赞${note.likedCount}` : "",
        note.collectedCount ? `收藏${note.collectedCount}` : "",
        note.commentCount ? `评论${note.commentCount}` : "",
    ].filter(Boolean).join("·");

    const content = formatXiaohongshuShareForPrompt({
        author: note.authorName,
        title: note.title,
        body: note.desc,
        noteType: note.type,
        tags: note.tags,
        hotComments: note.comments,
        stats: stats || undefined,
    });

    return {
        note,
        imageUrls,
        coverAssetId,
        content,
        mediaData: {
            xiaohongshuAuthor: note.authorName,
            xiaohongshuTitle: note.title,
            xiaohongshuBody: note.desc,
            xiaohongshuNoteType: note.type,
            xiaohongshuTags: note.tags,
            xiaohongshuImageAssetId: coverAssetId || undefined,
            xiaohongshuImages: imageUrls.length ? imageUrls : undefined,
            xiaohongshuHotComments: note.comments.length ? note.comments : undefined,
            xiaohongshuStats: stats || undefined,
            xiaohongshuNoteId: note.noteId || undefined,
            xiaohongshuNoteUrl: note.noteUrl || xhsUrl,
            xiaohongshuIsReal: note.isReal !== false,
        },
    };
}
