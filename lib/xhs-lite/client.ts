import { kvGet, kvSet, registerKvMigration } from "../kv-db";

const XHS_LITE_CONFIG_KEY = "ai_phone_xhs_lite_config_v1";
const XHS_LITE_NOTE_CACHE_KEY = "ai_phone_xhs_lite_note_cache_v1";
const XHS_LITE_SPIDER_STATE_KEY = "ai_phone_xhs_lite_spider_state_v1";
const XHS_LITE_CIRCUIT_KEY = "ai_phone_xhs_lite_circuit_v1";
const XHS_LITE_FEED_CURSOR_KEY = "ai_phone_xhs_lite_feed_cursor_v1";

registerKvMigration(XHS_LITE_CONFIG_KEY);
registerKvMigration(XHS_LITE_NOTE_CACHE_KEY);
registerKvMigration(XHS_LITE_SPIDER_STATE_KEY);
registerKvMigration(XHS_LITE_CIRCUIT_KEY);
registerKvMigration(XHS_LITE_FEED_CURSOR_KEY);

export const XHS_LITE_CONFIG_CHANGED_EVENT = "float-xhs-lite-config-changed";

export type XhsLiteConfig = {
    enabled: boolean;
    cookie: string;
    /** 留空默认使用本站点内置 `/api/xhs-lite`，也可填自建 Worker /api 地址 */
    customServerUrl: string;
    platform: "auto" | "xhs" | "rednote";
    loggedInNickname?: string;
    loggedInUserId?: string;
    loggedInRedId?: string;
    lastCheckAt?: number;
};

export type XhsLiteCommentItem = {
    commentId: string;
    authorName: string;
    content: string;
    likes: string;
    replies: Array<{ commentId: string; authorName: string; content: string; likes: string }>;
};

export type XhsLiteNoteSummary = {
    noteId: string;
    xsecToken: string;
    title: string;
    desc: string;
    author: string;
    authorId: string;
    likes: string;
    collectedCount?: string;
    commentCount?: string;
    coverUrl?: string;
    /** 笔记详情页全部配图 URL（用于点开详情时给支持视觉的模型看图） */
    imageUrls?: string[];
    noteType: "post" | "video";
    tags?: string[];
    platform?: "xhs" | "rednote";
    noteUrl: string;
    comments?: XhsLiteCommentItem[];
    fetchedAt: number;
};

type CircuitRecord = {
    openedAt: number;
    reason: string;
};

export function getDefaultXhsLiteConfig(): XhsLiteConfig {
    return {
        enabled: false,
        cookie: "",
        customServerUrl: "",
        platform: "auto",
    };
}

export function loadXhsLiteConfig(): XhsLiteConfig {
    if (typeof window === "undefined") return getDefaultXhsLiteConfig();
    try {
        const raw = kvGet(XHS_LITE_CONFIG_KEY);
        if (!raw) return getDefaultXhsLiteConfig();
        const parsed = JSON.parse(raw) as Partial<XhsLiteConfig>;
        return {
            enabled: Boolean(parsed.enabled),
            cookie: typeof parsed.cookie === "string" ? parsed.cookie : "",
            customServerUrl: typeof parsed.customServerUrl === "string" ? parsed.customServerUrl.trim() : "",
            platform: parsed.platform === "xhs" || parsed.platform === "rednote" ? parsed.platform : "auto",
            loggedInNickname: typeof parsed.loggedInNickname === "string" ? parsed.loggedInNickname : undefined,
            loggedInUserId: typeof parsed.loggedInUserId === "string" ? parsed.loggedInUserId : undefined,
            loggedInRedId: typeof parsed.loggedInRedId === "string" ? parsed.loggedInRedId : undefined,
            lastCheckAt: typeof parsed.lastCheckAt === "number" ? parsed.lastCheckAt : undefined,
        };
    } catch {
        return getDefaultXhsLiteConfig();
    }
}

export function saveXhsLiteConfig(next: XhsLiteConfig): void {
    if (typeof window === "undefined") return;
    kvSet(XHS_LITE_CONFIG_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(XHS_LITE_CONFIG_CHANGED_EVENT));
}

export function resolveXhsLiteEndpointBase(customServerUrl?: string): string {
    const raw = (customServerUrl ?? loadXhsLiteConfig().customServerUrl).trim().replace(/\/+$/, "");
    if (raw) return raw;
    if (typeof window !== "undefined" && window.location?.origin) {
        return `${window.location.origin}/api/xhs-lite`;
    }
    return "/api/xhs-lite";
}

export function buildXhsNoteUrl(noteId: string, xsecToken = "", platform: "xhs" | "rednote" = "xhs"): string {
    const cleanId = noteId.trim();
    if (!cleanId) return "";
    const host = platform === "rednote" ? "https://www.rednote.com" : "https://www.xiaohongshu.com";
    const base = `${host}/discovery/item/${encodeURIComponent(cleanId)}`;
    return xsecToken ? `${base}?xsec_token=${encodeURIComponent(xsecToken)}&xsec_source=pc_feed` : base;
}

/** 唤起手机端小红书 App 并直达对应笔记的 URL Scheme */
export function buildXhsAppDeepLink(noteId: string): string {
    const cleanId = noteId.trim();
    if (!cleanId) return "";
    return `xhsdiscover://item/${encodeURIComponent(cleanId)}`;
}

/** 通过服务端跟随 302 解析小红书短链（xhslink.com / xhslink.cn）为真实长链 */
export async function resolveXhsShortLink(shortUrl: string): Promise<string | null> {
    const clean = shortUrl.trim();
    if (!clean) return null;
    try {
        const base = resolveXhsLiteEndpointBase();
        const resp = await fetch(`${base}/resolve?url=${encodeURIComponent(clean)}`);
        if (!resp.ok) return null;
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; resolvedUrl?: string };
        return data.ok && typeof data.resolvedUrl === "string" && data.resolvedUrl.trim()
            ? data.resolvedUrl.trim()
            : null;
    } catch {
        return null;
    }
}

/** 通过本地代理把小红书配图转成 data URL，供视觉模型直接查看 */
export async function fetchXhsImageAsDataUrl(imageUrl: string): Promise<string | null> {
    const clean = imageUrl.trim();
    if (!clean) return null;
    try {
        const base = resolveXhsLiteEndpointBase();
        const resp = await fetch(`${base}/image?url=${encodeURIComponent(clean)}`);
        if (!resp.ok) return null;
        const blob = await resp.blob();
        if (!blob.type.startsWith("image/")) return null;
        return await new Promise<string | null>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
        });
    } catch {
        return null;
    }
}

function extractImageUrlsFromList(rawList: unknown): string[] {
    if (!Array.isArray(rawList)) return [];
    const urls: string[] = [];
    for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const infoList = Array.isArray(obj.info_list) ? (obj.info_list as Array<{ url?: string }>) : [];
        const raw = String(obj.url_default || obj.url_pre || obj.url || infoList[0]?.url || "").trim();
        if (!raw) continue;
        const normalized = raw.replace(/^http:\/\//i, "https://");
        if (!urls.includes(normalized)) urls.push(normalized);
    }
    return urls;
}

export function loadXhsLiteCircuit(): CircuitRecord | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = kvGet(XHS_LITE_CIRCUIT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CircuitRecord>;
        if (typeof parsed.openedAt === "number" && typeof parsed.reason === "string" && parsed.reason) {
            return { openedAt: parsed.openedAt, reason: parsed.reason };
        }
        return null;
    } catch {
        return null;
    }
}

export function setXhsLiteCircuit(reason: string): void {
    if (typeof window === "undefined") return;
    kvSet(XHS_LITE_CIRCUIT_KEY, JSON.stringify({ openedAt: Date.now(), reason }));
}

export function clearXhsLiteCircuit(): void {
    if (typeof window === "undefined") return;
    kvSet(XHS_LITE_CIRCUIT_KEY, "");
}

function loadNoteCacheMap(): Record<string, XhsLiteNoteSummary> {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(XHS_LITE_NOTE_CACHE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? (parsed as Record<string, XhsLiteNoteSummary>) : {};
    } catch {
        return {};
    }
}

export function rememberXhsLiteNotes(items: XhsLiteNoteSummary[]): void {
    if (typeof window === "undefined" || items.length === 0) return;
    const map = loadNoteCacheMap();
    for (const item of items) {
        if (!item.noteId) continue;
        const prev = map[item.noteId];
        map[item.noteId] = {
            ...prev,
            ...item,
            xsecToken: item.xsecToken || prev?.xsecToken || "",
            coverUrl: item.coverUrl || prev?.coverUrl,
            imageUrls: item.imageUrls?.length ? item.imageUrls : prev?.imageUrls,
            tags: item.tags?.length ? item.tags : prev?.tags,
            comments: item.comments?.length ? item.comments : prev?.comments,
            noteUrl: item.noteUrl || prev?.noteUrl || buildXhsNoteUrl(item.noteId, item.xsecToken || prev?.xsecToken || "", item.platform || prev?.platform || "xhs"),
        };
    }
    const sorted = Object.values(map)
        .sort((a, b) => (b.fetchedAt || 0) - (a.fetchedAt || 0))
        .slice(0, 80);
    const trimmed: Record<string, XhsLiteNoteSummary> = {};
    for (const entry of sorted) trimmed[entry.noteId] = entry;
    kvSet(XHS_LITE_NOTE_CACHE_KEY, JSON.stringify(trimmed));
}

export function getCachedXhsLiteNote(noteId: string): XhsLiteNoteSummary | null {
    const cleanId = noteId.trim();
    if (!cleanId) return null;
    const map = loadNoteCacheMap();
    return map[cleanId] || null;
}

function normalizeCommentNode(raw: unknown): XhsLiteCommentItem | null {
    if (!raw || typeof raw !== "object") return null;
    const c = raw as Record<string, unknown>;
    const user = (c.user && typeof c.user === "object" ? c.user : {}) as Record<string, unknown>;
    const content = String(c.content || "").trim();
    if (!content) return null;
    const subRaw = Array.isArray(c.sub_comments) ? c.sub_comments : [];
    const replies = subRaw
        .map((sub) => {
            if (!sub || typeof sub !== "object") return null;
            const s = sub as Record<string, unknown>;
            const su = (s.user && typeof s.user === "object" ? s.user : {}) as Record<string, unknown>;
            const sc = String(s.content || "").trim();
            if (!sc) return null;
            return {
                commentId: String(s.commentId || s.comment_id || s.id || ""),
                authorName: String(s.author_name || s.nickname || su.nickname || "网友"),
                content: sc,
                likes: String(s.likes ?? s.like_count ?? "0"),
            };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x));

    return {
        commentId: String(c.commentId || c.comment_id || c.id || ""),
        authorName: String(c.author_name || c.nickname || user.nickname || "网友"),
        content,
        likes: String(c.likes ?? c.like_count ?? "0"),
        replies,
    };
}

function normalizeRawFeedItem(raw: unknown, fallbackPlatform: "xhs" | "rednote" = "xhs"): XhsLiteNoteSummary | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    const nc = ((item.note_card || item.noteCard || item) as Record<string, unknown>) || {};
    const user = ((item.user || nc.user || {}) as Record<string, unknown>);
    const interact = ((item.interact_info || nc.interact_info || {}) as Record<string, unknown>);
    const cover = ((item.cover || nc.cover || {}) as Record<string, unknown>);
    const noteId = String(item.noteId || item.note_id || item.id || nc.note_id || nc.id || "").trim();
    if (!noteId) return null;
    const xsecToken = String(item.xsecToken || item.xsec_token || nc.xsec_token || "").trim();
    const rawType = String(item.type || nc.type || "normal").toLowerCase();
    const noteType: "post" | "video" = rawType.includes("video") ? "video" : "post";
    const coverUrl = String(cover.url_default || cover.url_pre || cover.url || item.cover_url || "").trim() || undefined;
    return {
        noteId,
        xsecToken,
        title: String(item.title || item.display_title || nc.display_title || nc.title || "").trim() || "无标题笔记",
        desc: String(item.desc || nc.desc || "").trim(),
        author: String(item.author || item.nickname || user.nickname || "小红书用户").trim(),
        authorId: String(item.authorId || user.user_id || user.userId || "").trim(),
        likes: String(item.liked_count ?? interact.liked_count ?? "0"),
        collectedCount: interact.collected_count != null ? String(interact.collected_count) : undefined,
        commentCount: interact.comment_count != null ? String(interact.comment_count) : undefined,
        coverUrl,
        noteType,
        platform: fallbackPlatform,
        noteUrl: buildXhsNoteUrl(noteId, xsecToken, fallbackPlatform),
        fetchedAt: Date.now(),
    };
}

async function callXhsLiteApi(
    command: string,
    body: Record<string, unknown> = {},
    configOverride?: Partial<XhsLiteConfig>,
): Promise<Record<string, unknown>> {
    const cfg = { ...loadXhsLiteConfig(), ...configOverride };
    const base = resolveXhsLiteEndpointBase(cfg.customServerUrl);
    if (!cfg.cookie.trim()) {
        return { success: false, error: "尚未填写小红书小号 Cookie，请先在「轨迹」设置里粘贴。" };
    }
    const resp = await fetch(`${base}/${command}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-xhs-cookie": cfg.cookie.trim(),
            "x-xhs-platform": cfg.platform || "auto",
        },
        body: JSON.stringify(body),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (data.http_status === 406 || resp.status === 406) {
        setXhsLiteCircuit("小红书返回 406 风控拦截，已暂停自动请求，请在「轨迹」设置重新验证小号。");
    }
    return data;
}

export async function checkXhsLiteLogin(configOverride?: Partial<XhsLiteConfig>): Promise<{
    ok: boolean;
    nickname?: string;
    userId?: string;
    redId?: string;
    platform?: "xhs" | "rednote";
    error?: string;
}> {
    try {
        const res = await callXhsLiteApi("check-login", {}, configOverride);
        if (res.logged_in === true) {
            clearXhsLiteCircuit();
            return {
                ok: true,
                nickname: String(res.nickname || ""),
                userId: String(res.user_id || ""),
                redId: String(res.red_id || ""),
                platform: res.platform === "rednote" ? "rednote" : "xhs",
            };
        }
        return {
            ok: false,
            error: String(res.error || res.msg || "Cookie 登录已失效或格式不正确"),
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

function guardActiveXhsConfig(): { ok: true; config: XhsLiteConfig } | { ok: false; error: string } {
    const cfg = loadXhsLiteConfig();
    if (!cfg.enabled) {
        return { ok: false, error: "「真实小红书漫游」尚未开启，请先到桌面「轨迹」App 打开开关并配置小号。" };
    }
    if (!cfg.cookie.trim()) {
        return { ok: false, error: "尚未粘贴小红书小号 Cookie，请先到「轨迹」App 设置。" };
    }
    const circuit = loadXhsLiteCircuit();
    if (circuit && Date.now() - circuit.openedAt < 30 * 60_000) {
        return { ok: false, error: circuit.reason };
    }
    return { ok: true, config: cfg };
}

type FeedCursorRecord = {
    cursorScore: string;
    noteIndex: number;
    unreadBeginNoteId: string;
    unreadEndNoteId: string;
    unreadNoteCount: number;
    updatedAt: number;
};

function loadFeedCursorMap(): Record<string, FeedCursorRecord> {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(XHS_LITE_FEED_CURSOR_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? (parsed as Record<string, FeedCursorRecord>) : {};
    } catch {
        return {};
    }
}

function saveFeedCursor(category: string, rec: FeedCursorRecord): void {
    if (typeof window === "undefined") return;
    const map = loadFeedCursorMap();
    map[category] = rec;
    kvSet(XHS_LITE_FEED_CURSOR_KEY, JSON.stringify(map));
}

export async function listXhsLiteFeeds(category = "homefeed_recommend", options?: { refresh?: boolean }): Promise<{
    ok: boolean;
    notes: XhsLiteNoteSummary[];
    error?: string;
}> {
    const guard = guardActiveXhsConfig();
    if (!guard.ok) return { ok: false, notes: [], error: guard.error };
    try {
        const prev = loadFeedCursorMap()[category];
        // 每次主动刷首页默认做一次刷新（refresh_type=3 + 携带上次游标与首尾 ID），避免一直返回冷启动旧推荐
        const shouldRefresh = options?.refresh !== false;
        const payload = prev && shouldRefresh
            ? {
                category,
                cursor_score: prev.cursorScore || "",
                note_index: prev.noteIndex || 0,
                refresh_type: 3,
                unread_begin_note_id: prev.unreadBeginNoteId || "",
                unread_end_note_id: prev.unreadEndNoteId || "",
                unread_note_count: prev.unreadNoteCount || 0,
            }
            : { category, refresh_type: 1 };
        const res = await callXhsLiteApi("list-feeds", payload);
        if (!res.success) {
            return { ok: false, notes: [], error: String(res.error || res.msg || "获取首页推荐失败") };
        }
        const platform = res.platform === "rednote" ? "rednote" : "xhs";
        const rawFeeds = Array.isArray(res.feeds) ? res.feeds : [];
        const notes = rawFeeds
            .map((item) => normalizeRawFeedItem(item, platform))
            .filter((x): x is XhsLiteNoteSummary => Boolean(x));
        rememberXhsLiteNotes(notes);
        if (notes.length > 0) {
            saveFeedCursor(category, {
                cursorScore: typeof res.cursor_score === "string" ? res.cursor_score : (prev?.cursorScore || ""),
                noteIndex: (prev?.noteIndex || 0) + notes.length,
                unreadBeginNoteId: notes[0].noteId,
                unreadEndNoteId: notes[notes.length - 1].noteId,
                unreadNoteCount: notes.length,
                updatedAt: Date.now(),
            });
        }
        return { ok: true, notes };
    } catch (err) {
        return { ok: false, notes: [], error: err instanceof Error ? err.message : String(err) };
    }
}

export async function searchXhsLiteNotes(keyword: string, sort: "general" | "time" | "hot" = "general"): Promise<{
    ok: boolean;
    notes: XhsLiteNoteSummary[];
    error?: string;
}> {
    const guard = guardActiveXhsConfig();
    if (!guard.ok) return { ok: false, notes: [], error: guard.error };
    try {
        const res = await callXhsLiteApi("search", { keyword, page: 1, sort_by: sort });
        if (!res.success) {
            return { ok: false, notes: [], error: String(res.error || res.msg || "搜索小红书失败") };
        }
        const platform = res.platform === "rednote" ? "rednote" : "xhs";
        const rawFeeds = Array.isArray(res.feeds) ? res.feeds : [];
        const notes = rawFeeds
            .map((item) => normalizeRawFeedItem(item, platform))
            .filter((x): x is XhsLiteNoteSummary => Boolean(x));
        rememberXhsLiteNotes(notes);
        return { ok: true, notes };
    } catch (err) {
        return { ok: false, notes: [], error: err instanceof Error ? err.message : String(err) };
    }
}

export async function getXhsLiteDetail(noteId: string, explicitXsecToken?: string): Promise<{
    ok: boolean;
    note?: XhsLiteNoteSummary;
    commentsUnavailable?: boolean;
    error?: string;
}> {
    const guard = guardActiveXhsConfig();
    if (!guard.ok) return { ok: false, error: guard.error };
    const cached = getCachedXhsLiteNote(noteId);
    const xsecToken = explicitXsecToken || cached?.xsecToken || "";
    let spiderState: unknown = undefined;
    try {
        const rawSpider = kvGet(XHS_LITE_SPIDER_STATE_KEY);
        if (rawSpider) spiderState = JSON.parse(rawSpider);
    } catch { /* ignore */ }

    try {
        const res = await callXhsLiteApi("get-feed-detail", {
            feed_id: noteId.trim(),
            xsec_token: xsecToken,
            load_all_comments: true,
            spider_session_state: spiderState,
        });
        const dataObj = (res.data && typeof res.data === "object" ? res.data : {}) as Record<string, unknown>;
        if (dataObj.spider_session_state) {
            try { kvSet(XHS_LITE_SPIDER_STATE_KEY, JSON.stringify(dataObj.spider_session_state)); } catch { /* ignore */ }
        }
        if (dataObj.circuit_open) {
            setXhsLiteCircuit("小红书评论接口触发 406 保护，已自动暂停评论抓取（浏览正文仍可用）。");
        }
        if (!res.success) {
            return { ok: false, error: String(res.error || res.msg || "读取笔记详情失败（可能需要先搜索获取访问令牌）") };
        }
        const platform = res.platform === "rednote" ? "rednote" : "xhs";
        const noteRaw = ((dataObj.note || {}) as Record<string, unknown>);
        const user = ((noteRaw.user || {}) as Record<string, unknown>);
        const interact = ((noteRaw.interact_info || {}) as Record<string, unknown>);
        const commentsObj = (dataObj.comments && typeof dataObj.comments === "object" ? dataObj.comments : {}) as Record<string, unknown>;
        const commentsList = Array.isArray(commentsObj.list) ? commentsObj.list : [];
        const comments = commentsList.map(normalizeCommentNode).filter((x): x is XhsLiteCommentItem => Boolean(x));
        const tags = Array.isArray(noteRaw.tags) ? noteRaw.tags.map((t) => String(t).trim()).filter(Boolean) : cached?.tags;
        const imageUrls = extractImageUrlsFromList(noteRaw.image_list);
        const note: XhsLiteNoteSummary = {
            noteId: noteId.trim(),
            xsecToken: String(noteRaw.xsec_token || xsecToken || ""),
            title: String(noteRaw.title || cached?.title || "无标题笔记").trim(),
            desc: String(noteRaw.content || noteRaw.desc || cached?.desc || "").trim(),
            author: String(user.nickname || cached?.author || "小红书用户").trim(),
            authorId: String(user.user_id || user.userId || cached?.authorId || "").trim(),
            likes: String(interact.liked_count ?? cached?.likes ?? "0"),
            collectedCount: interact.collected_count != null ? String(interact.collected_count) : cached?.collectedCount,
            commentCount: interact.comment_count != null ? String(interact.comment_count) : cached?.commentCount,
            coverUrl: String(noteRaw.cover_url || imageUrls[0] || cached?.coverUrl || "").trim() || undefined,
            imageUrls: imageUrls.length ? imageUrls : (cached?.imageUrls || (cached?.coverUrl ? [cached.coverUrl] : undefined)),
            noteType: String(noteRaw.type || "").toLowerCase().includes("video") ? "video" : (cached?.noteType || "post"),
            tags,
            platform,
            noteUrl: buildXhsNoteUrl(noteId.trim(), String(noteRaw.xsec_token || xsecToken || ""), platform),
            comments,
            fetchedAt: Date.now(),
        };
        rememberXhsLiteNotes([note]);
        return {
            ok: true,
            note,
            commentsUnavailable: dataObj.comments_status === "unavailable",
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function likeXhsLiteNote(noteId: string, unlike = false): Promise<{ ok: boolean; error?: string }> {
    const guard = guardActiveXhsConfig();
    if (!guard.ok) return { ok: false, error: guard.error };
    try {
        const res = await callXhsLiteApi("like-feed", { feed_id: noteId.trim(), unlike });
        if (!res.success) return { ok: false, error: String(res.error || res.msg || "点赞操作失败") };
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function favoriteXhsLiteNote(noteId: string, unfavorite = false): Promise<{ ok: boolean; error?: string }> {
    const guard = guardActiveXhsConfig();
    if (!guard.ok) return { ok: false, error: guard.error };
    try {
        const res = await callXhsLiteApi("favorite-feed", { feed_id: noteId.trim(), unfavorite });
        if (!res.success) return { ok: false, error: String(res.error || res.msg || "收藏操作失败") };
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}
