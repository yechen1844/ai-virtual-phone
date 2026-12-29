import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export const ROAM_TRAIL_ENTRIES_KEY = "ai_phone_roam_trail_entries_v1";
export const ROAM_TRAIL_PREFS_KEY = "ai_phone_roam_trail_prefs_v1";
export const ROAM_SAVED_NOTES_KEY = "ai_phone_roam_saved_notes_v1";
export const ROAM_STARRED_RUNS_KEY = "ai_phone_roam_starred_runs_v1";
export const HIDE_VIRTUAL_XHS_KEY = "ai_phone_hide_virtual_xhs_v1";
export const HIDE_VIRTUAL_XHS_PARTNER_KEY = "ai_phone_hide_virtual_xhs_partner_v1";

registerKvMigration(ROAM_TRAIL_ENTRIES_KEY);
registerKvMigration(ROAM_TRAIL_PREFS_KEY);
registerKvMigration(ROAM_SAVED_NOTES_KEY);
registerKvMigration(ROAM_STARRED_RUNS_KEY);
registerKvMigration(HIDE_VIRTUAL_XHS_KEY);
registerKvMigration(HIDE_VIRTUAL_XHS_PARTNER_KEY);

export const ROAM_TRAIL_UPDATED_EVENT = "float-roam-trail-updated";
export const ROAM_TRAIL_PREFS_CHANGED_EVENT = "float-roam-trail-prefs-changed";
export const DESKTOP_VISIBILITY_CHANGED_EVENT = "float-desktop-visibility-changed";

export type RoamTrailPrefs = {
    /** 绑定的专属角色 ID（空字符串表示未绑定） */
    boundCharacterId: string;
    /** 绑定后是否隐藏其他角色 */
    hideOtherCharacters: boolean;
    /** 漫游专用 API 配置 ID（空字符串表示沿用主聊天绑定模型） */
    apiConfigIdOverride: string;
};

export function loadRoamTrailPrefs(): RoamTrailPrefs {
    const fallback: RoamTrailPrefs = {
        boundCharacterId: "",
        hideOtherCharacters: true,
        apiConfigIdOverride: "",
    };
    if (typeof window === "undefined") return fallback;
    try {
        const raw = kvGet(ROAM_TRAIL_PREFS_KEY);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw) as Partial<RoamTrailPrefs>;
        return {
            boundCharacterId: typeof parsed.boundCharacterId === "string" ? parsed.boundCharacterId : "",
            hideOtherCharacters: parsed.hideOtherCharacters !== false,
            apiConfigIdOverride: typeof parsed.apiConfigIdOverride === "string" ? parsed.apiConfigIdOverride : "",
        };
    } catch {
        return fallback;
    }
}

export function saveRoamTrailPrefs(next: RoamTrailPrefs): void {
    if (typeof window === "undefined") return;
    kvSet(ROAM_TRAIL_PREFS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(ROAM_TRAIL_PREFS_CHANGED_EVENT));
}

export type RoamTrailPlatform = "xiaohongshu" | "weibo" | "lofter" | "tieba" | "discord" | (string & {});

export type RoamTrailActionKind =
    | "thought"   // 爱人逛完后写下的念头
    | "browse"    // 刷首页推荐
    | "search"    // 关键词搜索
    | "detail"    // 查看笔记详情/评论
    | "like"      // 点赞
    | "favorite"  // 收藏
    | "share"     // 分享帖子到聊天框
    | "message";  // 主动去聊天页面发消息

export type RoamTrailOrigin = "roam" | "chat";

export type RoamTrailNoteRef = {
    noteId: string;
    title: string;
    author?: string;
    desc?: string;
    likes?: string;
    coverUrl?: string;
    noteUrl?: string;
    xsecToken?: string;
    tags?: string[];
};

export type RoamTrailEntry = {
    id: string;
    characterId: string;
    platform: RoamTrailPlatform;
    kind: RoamTrailActionKind;
    /** 同一次漫游的编号，用来把「搜索 → 换词重搜 → 点开 → 赞藏 → 写念头」串成一张卡片 */
    runId?: string;
    /** 来源：roam=在漫游轨迹里逛的；chat=主聊天时顺手查的 */
    origin?: RoamTrailOrigin;
    /** 简短标题/摘要，例如「搜了「伦敦下雨」」「写下了漫游念头」 */
    summary: string;
    /** 爱人第一人称念头 */
    thought?: string;
    /** 这一步前爱人随口的小念叨 / 嘀咕（实时展示与回看） */
    whisper?: string;
    /** 搜索词 / 浏览主题 */
    keyword?: string;
    /** 主动消息正文（kind === "message" 时记录） */
    messageText?: string;
    /** 关联的真实帖子（看过的/赞过的/收藏的/分享的） */
    notes?: RoamTrailNoteRef[];
    createdAt: string;
    createdAtMs: number;
    /** 来自原生后台合流的去重 id */
    nativeId?: string;
};

export type RoamTrailRunCard = {
    runKey: string;
    runId?: string;
    characterId: string;
    platform: RoamTrailPlatform;
    origin: RoamTrailOrigin;
    startedAt: string;
    startedAtMs: number;
    endedAt: string;
    endedAtMs: number;
    /** 按时间升序排列的步骤 */
    steps: RoamTrailEntry[];
    /** 这一趟里写下的念头（若有多条取全部合并/最新展示） */
    thoughts: RoamTrailEntry[];
    /** 这一趟里分享的帖子 */
    shares: RoamTrailEntry[];
    /** 这一趟里发出的主动消息 */
    messages: RoamTrailEntry[];
};

export type RoamSavedNoteRecord = {
    characterId: string;
    platform: RoamTrailPlatform;
    noteId: string;
    title: string;
    author?: string;
    desc?: string;
    likes?: string;
    coverUrl?: string;
    noteUrl?: string;
    xsecToken?: string;
    tags?: string[];
    /** 当前是否处于爱人已点赞状态 */
    liked: boolean;
    /** 当前是否处于爱人已收藏状态 */
    favorited: boolean;
    /** 是否被爱人点开看过 */
    viewed: boolean;
    /** 是否被爱人分享到聊天框 */
    shared: boolean;
    likedAtMs?: number;
    favoritedAtMs?: number;
    viewedAtMs?: number;
    sharedAtMs?: number;
    updatedAtMs: number;
};

export type RoamSearchKind = "all" | "like" | "favorite" | "detail" | "share" | "thought";

const MAX_ROAM_TRAIL_ENTRIES = 500;

export function getRoamPlatformLabel(platform: RoamTrailPlatform): string {
    switch (platform) {
        case "xiaohongshu": return "小红书";
        case "weibo": return "微博";
        case "lofter": return "LOFTER";
        case "tieba": return "贴吧";
        case "discord": return "Discord";
        default: return String(platform || "未知平台");
    }
}

/** 是否在桌面图标上隐藏虚拟小红书（仅影响桌面显示） */
export function isVirtualXhsHidden(): boolean {
    if (typeof window === "undefined") return false;
    try {
        return kvGet(HIDE_VIRTUAL_XHS_KEY) === "1";
    } catch {
        return false;
    }
}

export function setVirtualXhsHidden(hidden: boolean): void {
    if (typeof window === "undefined") return;
    kvSet(HIDE_VIRTUAL_XHS_KEY, hidden ? "1" : "0");
    window.dispatchEvent(new CustomEvent(DESKTOP_VISIBILITY_CHANGED_EVENT));
}

/** 是否对爱人隐藏虚拟小红书（默认 true：开启真实小红书后，在爱人记忆与上下文中过滤掉虚拟小红书） */
export function isVirtualXhsHiddenFromPartner(): boolean {
    if (typeof window === "undefined") return true;
    try {
        const raw = kvGet(HIDE_VIRTUAL_XHS_PARTNER_KEY);
        if (raw === null || raw === undefined || raw === "") return true;
        return raw === "1";
    } catch {
        return true;
    }
}

export function setVirtualXhsHiddenFromPartner(hidden: boolean): void {
    if (typeof window === "undefined") return;
    kvSet(HIDE_VIRTUAL_XHS_PARTNER_KEY, hidden ? "1" : "0");
    window.dispatchEvent(new CustomEvent(DESKTOP_VISIBILITY_CHANGED_EVENT));
}

function isRoamTrailEntry(value: unknown): value is RoamTrailEntry {
    if (!value || typeof value !== "object") return false;
    const e = value as Partial<RoamTrailEntry>;
    return typeof e.id === "string"
        && typeof e.characterId === "string"
        && typeof e.platform === "string"
        && typeof e.kind === "string"
        && typeof e.summary === "string"
        && typeof e.createdAt === "string";
}

export function loadRoamTrailEntries(characterId?: string): RoamTrailEntry[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(ROAM_TRAIL_ENTRIES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        const valid = parsed.filter(isRoamTrailEntry);
        const filtered = characterId ? valid.filter((item) => item.characterId === characterId) : valid;
        return filtered.sort((a, b) => (b.createdAtMs || Date.parse(b.createdAt)) - (a.createdAtMs || Date.parse(a.createdAt)));
    } catch {
        return [];
    }
}

function saveAllRoamTrailEntries(entries: RoamTrailEntry[]): void {
    if (typeof window === "undefined") return;
    const starredSet = loadStarredRoamRunKeySet();
    const sorted = entries
        .slice()
        .sort((a, b) => (b.createdAtMs || Date.parse(b.createdAt)) - (a.createdAtMs || Date.parse(a.createdAt)));
    // 永久保护被用户标星收藏的漫游卡片条目，其余普通流水保留最近 MAX_ROAM_TRAIL_ENTRIES 条
    const starredEntries: RoamTrailEntry[] = [];
    const regularEntries: RoamTrailEntry[] = [];
    for (const item of sorted) {
        const key = item.runId?.trim() || `single:${item.id}`;
        if (starredSet.has(key) || (item.runId && starredSet.has(item.runId))) {
            starredEntries.push(item);
        } else {
            regularEntries.push(item);
        }
    }
    const trimmed = [...starredEntries, ...regularEntries.slice(0, MAX_ROAM_TRAIL_ENTRIES)]
        .sort((a, b) => (b.createdAtMs || Date.parse(b.createdAt)) - (a.createdAtMs || Date.parse(a.createdAt)));
    kvSet(ROAM_TRAIL_ENTRIES_KEY, JSON.stringify(trimmed));
    window.dispatchEvent(new CustomEvent(ROAM_TRAIL_UPDATED_EVENT));
}

// ── 用户标星收藏的漫游轨迹（永久保留，不参与 500 条裁剪） ──

export function loadStarredRoamRunKeySet(): Set<string> {
    if (typeof window === "undefined") return new Set();
    try {
        const raw = kvGet(ROAM_STARRED_RUNS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
    } catch {
        return new Set();
    }
}

export function isRoamRunStarred(runKey: string): boolean {
    if (!runKey) return false;
    return loadStarredRoamRunKeySet().has(runKey);
}

export function toggleRoamRunStarred(runKey: string): boolean {
    if (typeof window === "undefined" || !runKey) return false;
    const set = loadStarredRoamRunKeySet();
    let nextStarred = false;
    if (set.has(runKey)) {
        set.delete(runKey);
        nextStarred = false;
    } else {
        set.add(runKey);
        nextStarred = true;
    }
    kvSet(ROAM_STARRED_RUNS_KEY, JSON.stringify(Array.from(set)));
    window.dispatchEvent(new CustomEvent(ROAM_TRAIL_UPDATED_EVENT));
    return nextStarred;
}

// ── 爱人独立的帖子赞藏 / 浏览 / 分享库（与用户真实 App 手点的完全分开，不参与 500 条流水裁剪） ──

function savedNoteKey(characterId: string, platform: RoamTrailPlatform, noteId: string): string {
    return `${characterId}::${platform}::${noteId}`;
}

function loadSavedNoteMap(): Record<string, RoamSavedNoteRecord> {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(ROAM_SAVED_NOTES_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === "object" ? (parsed as Record<string, RoamSavedNoteRecord>) : {};
    } catch {
        return {};
    }
}

function saveSavedNoteMap(map: Record<string, RoamSavedNoteRecord>): void {
    if (typeof window === "undefined") return;
    kvSet(ROAM_SAVED_NOTES_KEY, JSON.stringify(map));
}

function applyEntryToSavedNoteMap(map: Record<string, RoamSavedNoteRecord>, entry: RoamTrailEntry): boolean {
    if (!entry.notes?.length) return false;
    if (entry.kind !== "like" && entry.kind !== "favorite" && entry.kind !== "detail" && entry.kind !== "share") {
        return false;
    }
    const ts = entry.createdAtMs || Date.parse(entry.createdAt) || Date.now();
    const isUnlike = entry.kind === "like" && entry.summary.startsWith("取消点赞");
    const isUnfavorite = entry.kind === "favorite" && entry.summary.startsWith("取消收藏");
    let changed = false;

    for (const note of entry.notes) {
        if (!note.noteId?.trim()) continue;
        const k = savedNoteKey(entry.characterId, entry.platform, note.noteId.trim());
        const prev = map[k];
        const next: RoamSavedNoteRecord = {
            characterId: entry.characterId,
            platform: entry.platform,
            noteId: note.noteId.trim(),
            title: note.title && note.title !== note.noteId ? note.title : (prev?.title || note.title || note.noteId),
            author: note.author || prev?.author,
            desc: note.desc || prev?.desc,
            likes: note.likes || prev?.likes,
            coverUrl: note.coverUrl || prev?.coverUrl,
            noteUrl: note.noteUrl || prev?.noteUrl,
            xsecToken: note.xsecToken || prev?.xsecToken,
            tags: note.tags?.length ? note.tags : prev?.tags,
            liked: prev?.liked ?? false,
            favorited: prev?.favorited ?? false,
            viewed: prev?.viewed ?? false,
            shared: prev?.shared ?? false,
            likedAtMs: prev?.likedAtMs,
            favoritedAtMs: prev?.favoritedAtMs,
            viewedAtMs: prev?.viewedAtMs,
            sharedAtMs: prev?.sharedAtMs,
            updatedAtMs: Math.max(prev?.updatedAtMs || 0, ts),
        };
        if (entry.kind === "like" && ts >= (prev?.likedAtMs || 0)) {
            next.liked = !isUnlike;
            next.likedAtMs = ts;
        } else if (entry.kind === "favorite" && ts >= (prev?.favoritedAtMs || 0)) {
            next.favorited = !isUnfavorite;
            next.favoritedAtMs = ts;
        } else if (entry.kind === "detail") {
            next.viewed = true;
            next.viewedAtMs = Math.max(prev?.viewedAtMs || 0, ts);
        } else if (entry.kind === "share") {
            next.shared = true;
            next.sharedAtMs = Math.max(prev?.sharedAtMs || 0, ts);
        }
        map[k] = next;
        changed = true;
    }
    return changed;
}

/** 从现有历史轨迹中回填爱人的独立赞藏库（确保旧点赞/收藏/浏览不丢） */
function loadSavedNotesWithBackfill(characterId?: string): RoamSavedNoteRecord[] {
    const map = loadSavedNoteMap();
    if (Object.keys(map).length === 0) {
        const legacy = loadRoamTrailEntries().slice().sort(
            (a, b) => (a.createdAtMs || Date.parse(a.createdAt)) - (b.createdAtMs || Date.parse(b.createdAt)),
        );
        let changed = false;
        for (const e of legacy) {
            if (applyEntryToSavedNoteMap(map, e)) changed = true;
        }
        if (changed) saveSavedNoteMap(map);
    }
    const list = Object.values(map);
    return characterId ? list.filter((n) => n.characterId === characterId) : list;
}

/** 轻量本地关键词相关性打分（零额外 API / token 成本） */
function scoreTextMatch(keyword: string, fields: Array<{ text?: string; weight: number }>): number {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return 0;
    const tokens = kw.split(/\s+/).filter(Boolean);
    let score = 0;
    for (const field of fields) {
        const value = (field.text || "").toLowerCase();
        if (!value) continue;
        if (value.includes(kw)) score += field.weight * 2;
        for (const token of tokens) {
            if (token && value.includes(token)) score += field.weight;
        }
    }
    return score;
}

export function queryRoamSavedNotes(
    characterId: string,
    options?: {
        kind?: "like" | "favorite" | "detail" | "share" | "all";
        platform?: RoamTrailPlatform;
        keyword?: string;
        page?: number;
        pageSize?: number;
    },
): {
    items: RoamSavedNoteRecord[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
} {
    const kind = options?.kind || "all";
    let list = loadSavedNotesWithBackfill(characterId);
    if (options?.platform) list = list.filter((n) => n.platform === options.platform);
    if (kind === "like") list = list.filter((n) => n.liked);
    else if (kind === "favorite") list = list.filter((n) => n.favorited);
    else if (kind === "detail") list = list.filter((n) => n.viewed);
    else if (kind === "share") list = list.filter((n) => n.shared);

    const timeOf = (n: RoamSavedNoteRecord) => {
        if (kind === "like") return n.likedAtMs || n.updatedAtMs;
        if (kind === "favorite") return n.favoritedAtMs || n.updatedAtMs;
        if (kind === "detail") return n.viewedAtMs || n.updatedAtMs;
        if (kind === "share") return n.sharedAtMs || n.updatedAtMs;
        return n.updatedAtMs;
    };

    const kw = options?.keyword?.trim() || "";
    if (kw) {
        list = list
            .map((n) => ({
                item: n,
                score: scoreTextMatch(kw, [
                    { text: n.title, weight: 10 },
                    { text: (n.tags || []).join(" "), weight: 6 },
                    { text: n.author, weight: 4 },
                    { text: n.desc, weight: 3 },
                ]),
            }))
            .filter((x) => x.score > 0)
            .sort((a, b) => (b.score - a.score) || (timeOf(b.item) - timeOf(a.item)))
            .map((x) => x.item);
    } else {
        list.sort((a, b) => timeOf(b) - timeOf(a));
    }

    const pageSize = Math.max(1, Math.min(50, options?.pageSize ?? 15));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, Math.trunc(options?.page ?? 1)));
    const start = (page - 1) * pageSize;
    return {
        items: list.slice(start, start + pageSize),
        total,
        page,
        pageSize,
        totalPages,
    };
}

export function appendRoamTrailEntry(input: Omit<RoamTrailEntry, "id" | "createdAt" | "createdAtMs"> & {
    id?: string;
    createdAt?: string;
    createdAtMs?: number;
}): RoamTrailEntry {
    const nowMs = input.createdAtMs ?? Date.now();
    const entry: RoamTrailEntry = {
        ...input,
        id: input.id || `trail_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
        createdAt: input.createdAt || new Date(nowMs).toISOString(),
        createdAtMs: nowMs,
    };
    const all = loadRoamTrailEntries();
    if (entry.nativeId && all.some((item) => item.nativeId === entry.nativeId)) {
        return entry;
    }
    all.unshift(entry);
    // 同步维护爱人独立的赞藏/浏览/分享库（永不被浏览流水挤掉）
    const noteMap = loadSavedNoteMap();
    if (applyEntryToSavedNoteMap(noteMap, entry)) {
        saveSavedNoteMap(noteMap);
    }
    saveAllRoamTrailEntries(all);
    return entry;
}

export function deleteRoamTrailEntry(id: string): void {
    saveAllRoamTrailEntries(loadRoamTrailEntries().filter((item) => item.id !== id));
}

export function deleteRoamTrailRun(runId: string): void {
    saveAllRoamTrailEntries(loadRoamTrailEntries().filter((item) => item.runId !== runId && item.id !== runId));
}

export function clearRoamTrailEntries(characterId?: string): void {
    if (!characterId) {
        saveAllRoamTrailEntries([]);
        return;
    }
    saveAllRoamTrailEntries(loadRoamTrailEntries().filter((item) => item.characterId !== characterId));
}

/** 把零散步骤按 runId 聚合成「一趟漫游 = 一张卡片」（按时间倒序返回卡片，卡片内步骤按时间升序） */
export function groupRoamTrailRuns(entries: RoamTrailEntry[]): RoamTrailRunCard[] {
    const map = new Map<string, RoamTrailEntry[]>();
    for (const entry of entries) {
        const key = entry.runId?.trim() || `single:${entry.id}`;
        const list = map.get(key);
        if (list) list.push(entry);
        else map.set(key, [entry]);
    }
    const cards: RoamTrailRunCard[] = [];
    for (const [runKey, list] of map.entries()) {
        const sorted = list.slice().sort((a, b) => (a.createdAtMs || Date.parse(a.createdAt)) - (b.createdAtMs || Date.parse(b.createdAt)));
        const first = sorted[0];
        const last = sorted[sorted.length - 1];
        cards.push({
            runKey,
            runId: first.runId,
            characterId: first.characterId,
            platform: first.platform,
            origin: sorted.some((e) => e.origin === "roam") ? "roam" : (first.origin || "chat"),
            startedAt: first.createdAt,
            startedAtMs: first.createdAtMs || Date.parse(first.createdAt),
            endedAt: last.createdAt,
            endedAtMs: last.createdAtMs || Date.parse(last.createdAt),
            steps: sorted,
            thoughts: sorted.filter((e) => e.kind === "thought" && e.thought?.trim()),
            shares: sorted.filter((e) => e.kind === "share"),
            messages: sorted.filter((e) => e.kind === "message"),
        });
    }
    return cards.sort((a, b) => b.endedAtMs - a.endedAtMs);
}

/** 搜索过往轨迹（支持关键词轻量相关性排序、平台/类型筛选与分页） */
export function searchRoamTrailEntriesPaged(
    characterId: string,
    options?: {
        keyword?: string;
        platform?: RoamTrailPlatform;
        onlyThoughts?: boolean;
        page?: number;
        pageSize?: number;
    },
): {
    items: RoamTrailEntry[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
} {
    let list = loadRoamTrailEntries(characterId);
    if (options?.platform) {
        list = list.filter((e) => e.platform === options.platform);
    }
    if (options?.onlyThoughts) {
        list = list.filter((e) => e.kind === "thought");
    }
    const kw = options?.keyword?.trim() || "";
    if (kw) {
        list = list
            .map((e) => ({
                item: e,
                score: scoreTextMatch(kw, [
                    { text: e.keyword, weight: 8 },
                    { text: (e.notes || []).map((n) => n.title).join(" "), weight: 8 },
                    { text: (e.notes || []).map((n) => (n.tags || []).join(" ")).join(" "), weight: 5 },
                    { text: e.thought, weight: 6 },
                    { text: e.summary, weight: 4 },
                    { text: e.messageText, weight: 4 },
                    { text: (e.notes || []).map((n) => `${n.author || ""} ${n.desc || ""}`).join(" "), weight: 2 },
                ]),
            }))
            .filter((x) => x.score > 0)
            .sort((a, b) => (b.score - a.score) || ((b.item.createdAtMs || Date.parse(b.item.createdAt)) - (a.item.createdAtMs || Date.parse(a.item.createdAt))))
            .map((x) => x.item);
    }
    const pageSize = Math.max(1, Math.min(50, options?.pageSize ?? 15));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, Math.trunc(options?.page ?? 1)));
    const start = (page - 1) * pageSize;
    return {
        items: list.slice(start, start + pageSize),
        total,
        page,
        pageSize,
        totalPages,
    };
}

/** 搜索过往轨迹（兼容旧调用） */
export function searchRoamTrailEntries(
    characterId: string,
    options?: { keyword?: string; platform?: RoamTrailPlatform; limit?: number; onlyThoughts?: boolean },
): RoamTrailEntry[] {
    const res = searchRoamTrailEntriesPaged(characterId, {
        keyword: options?.keyword,
        platform: options?.platform,
        onlyThoughts: options?.onlyThoughts,
        page: 1,
        pageSize: options?.limit && options.limit > 0 ? options.limit : 50,
    });
    return res.items;
}

/**
 * 投射到 Float 原生短期记忆时间线：
 * 正常保留全部漫游记录（不做硬截断、不排斥浏览与搜索步骤），由 Float 原有的 shortTermTokenBudget 统一管理预算。
 * 按 runId 把同一趟漫游的步骤合成为一条清晰的自然记录。
 */
export function loadRoamTrailProjectionEntries(
    characterId: string,
    options?: { afterTimestamp?: string },
): Array<{ id: string; timestamp: string; content: string; platform: RoamTrailPlatform }> {
    const entries = loadRoamTrailEntries(characterId).filter((e) => {
        if (options?.afterTimestamp && e.createdAt <= options.afterTimestamp) return false;
        // 主聊天里顺手调用工具的记录已经在当前对话历史里了；这里优先投射漫游记录（origin === "roam" 或无 origin 的旧记录）
        return e.origin !== "chat";
    });
    const cards = groupRoamTrailRuns(entries).reverse(); // 升序进时间线
    return cards.map((card) => {
        const platformLabel = getRoamPlatformLabel(card.platform);
        const lines: string[] = [`在${platformLabel}漫游：`];
        for (const step of card.steps) {
            if (step.kind === "thought") continue;
            if (step.kind === "search" || step.kind === "browse") {
                const titles = (step.notes || []).map((n) => `《${n.title}》`).join("");
                lines.push(`- ${step.summary.trim()}${titles ? `：${titles}` : ""}`);
            } else if (step.kind === "message" && step.messageText?.trim()) {
                lines.push(`- ${step.summary.trim()}：“${step.messageText.trim()}”`);
            } else {
                lines.push(`- ${step.summary.trim()}`);
            }
        }
        const thoughtTexts = card.thoughts.map((t) => t.thought?.trim()).filter(Boolean);
        if (thoughtTexts.length > 0) {
            lines.push(`当时的念头：“${thoughtTexts.join(" / ")}”`);
        }
        return {
            id: `trail_proj_${card.runKey}`,
            timestamp: card.endedAt,
            platform: card.platform,
            content: lines.join("\n"),
        };
    });
}
