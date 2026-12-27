import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export const ROAM_TRAIL_ENTRIES_KEY = "ai_phone_roam_trail_entries_v1";
export const ROAM_TRAIL_PREFS_KEY = "ai_phone_roam_trail_prefs_v1";
export const HIDE_VIRTUAL_XHS_KEY = "ai_phone_hide_virtual_xhs_v1";
export const HIDE_VIRTUAL_XHS_PARTNER_KEY = "ai_phone_hide_virtual_xhs_partner_v1";

registerKvMigration(ROAM_TRAIL_ENTRIES_KEY);
registerKvMigration(ROAM_TRAIL_PREFS_KEY);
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
    const trimmed = entries
        .slice()
        .sort((a, b) => (b.createdAtMs || Date.parse(b.createdAt)) - (a.createdAtMs || Date.parse(a.createdAt)))
        .slice(0, MAX_ROAM_TRAIL_ENTRIES);
    kvSet(ROAM_TRAIL_ENTRIES_KEY, JSON.stringify(trimmed));
    window.dispatchEvent(new CustomEvent(ROAM_TRAIL_UPDATED_EVENT));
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

/** 搜索过往轨迹（支持关键词、平台筛选、仅看念头） */
export function searchRoamTrailEntries(
    characterId: string,
    options?: { keyword?: string; platform?: RoamTrailPlatform; limit?: number; onlyThoughts?: boolean },
): RoamTrailEntry[] {
    let list = loadRoamTrailEntries(characterId);
    if (options?.platform) {
        list = list.filter((e) => e.platform === options.platform);
    }
    if (options?.onlyThoughts) {
        list = list.filter((e) => e.kind === "thought");
    }
    const kw = options?.keyword?.trim().toLowerCase();
    if (kw) {
        list = list.filter((e) => {
            const noteText = (e.notes || []).map((n) => `${n.title} ${n.author || ""} ${n.desc || ""}`).join(" ");
            const haystack = `${e.summary} ${e.thought || ""} ${e.keyword || ""} ${e.messageText || ""} ${noteText}`.toLowerCase();
            return haystack.includes(kw);
        });
    }
    if (typeof options?.limit === "number" && options.limit > 0) {
        return list.slice(0, options.limit);
    }
    return list;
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
        const stepLines: string[] = [];
        for (const step of card.steps) {
            if (step.kind === "thought") continue;
            const seg: string[] = [step.summary.trim()];
            if (step.notes?.length) {
                const titles = step.notes.map((n) => `《${n.title}》`).join("、");
                seg.push(titles);
            }
            if (step.kind === "message" && step.messageText?.trim()) {
                seg.push(`内容：“${step.messageText.trim()}”`);
            }
            stepLines.push(seg.filter(Boolean).join(" "));
        }
        const thoughtTexts = card.thoughts.map((t) => t.thought?.trim()).filter(Boolean);
        const parts: string[] = [`在${platformLabel}漫游`];
        if (stepLines.length > 0) parts.push(`过程：${stepLines.join(" → ")}`);
        if (thoughtTexts.length > 0) parts.push(`念头：“${thoughtTexts.join(" / ")}”`);
        return {
            id: `trail_proj_${card.runKey}`,
            timestamp: card.endedAt,
            platform: card.platform,
            content: parts.join("；"),
        };
    });
}
