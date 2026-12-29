"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
    AlertTriangle,
    Bookmark,
    CheckCircle2,
    ChevronDown,
    ChevronUp,
    Compass,
    ExternalLink,
    Eye,
    EyeOff,
    Feather,
    Heart,
    MessageCircle,
    Play,
    RefreshCw,
    Search,
    Send,
    Settings,
    Sparkles,
    Square,
    Star,
    Trash2,
} from "lucide-react";
import {
    PageShell,
    MenuToggleRow,
    EmptyState,
    Avatar,
    Button,
} from "@/components/ui";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { loadApiConfigs } from "@/lib/settings-storage";
import type { ApiConfig } from "@/lib/settings-types";
import {
    ROAM_TRAIL_PREFS_CHANGED_EVENT,
    ROAM_TRAIL_UPDATED_EVENT,
    clearRoamTrailEntries,
    deleteRoamTrailRun,
    getRoamPlatformLabel,
    groupRoamTrailRuns,
    isVirtualXhsHidden,
    isVirtualXhsHiddenFromPartner,
    loadRoamTrailEntries,
    loadRoamTrailPrefs,
    loadStarredRoamRunKeySet,
    queryRoamSavedNotes,
    saveRoamTrailPrefs,
    setVirtualXhsHidden,
    setVirtualXhsHiddenFromPartner,
    toggleRoamRunStarred,
    type RoamTrailActionKind,
    type RoamTrailEntry,
    type RoamTrailPrefs,
    type RoamTrailRunCard,
} from "@/lib/roam-trail-storage";
import {
    XHS_LITE_CONFIG_CHANGED_EVENT,
    buildXhsAppDeepLink,
    checkXhsLiteLogin,
    clearXhsLiteCircuit,
    loadXhsLiteCircuit,
    loadXhsLiteConfig,
    saveXhsLiteConfig,
    type XhsLiteConfig,
} from "@/lib/xhs-lite/client";
import { runXhsRoamSession } from "@/lib/xhs-roam-runner";

type TabId = "trail" | "settings";
type OriginFilter = "all" | "roam" | "chat" | "starred" | "saved";
type SavedKindFilter = "favorite" | "like" | "detail" | "share";

/* 奶油手账风统一色板（无 backdrop-filter，保证滑动丝滑） */
const JOURNAL = {
    bg: "#faf6f1",
    card: "#fffdf9",
    cardBorder: "rgba(182, 148, 128, 0.22)",
    cardShadow: "0 2px 10px rgba(130, 96, 76, 0.05)",
    softChip: "#f4ece4",
    rose: "#b86d78",
    roseDeep: "#8f4e58",
    roseBg: "#faf0ed",
    roseBorder: "rgba(184, 109, 120, 0.24)",
    ink: "#3f332d",
    inkMuted: "#86766c",
    inkFaint: "#ae9f95",
    line: "rgba(184, 148, 128, 0.34)",
    sageBg: "#eef5ef",
    sageText: "#476c52",
};

function formatShortTime(tsMs: number): string {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
    const d = new Date(tsMs);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function StepIcon({ kind }: { kind: RoamTrailActionKind }) {
    switch (kind) {
        case "search": return <Search size={12} strokeWidth={1.85} />;
        case "browse": return <Compass size={12} strokeWidth={1.85} />;
        case "detail": return <ExternalLink size={12} strokeWidth={1.85} />;
        case "like": return <Heart size={12} strokeWidth={1.85} />;
        case "favorite": return <Bookmark size={12} strokeWidth={1.85} />;
        case "share": return <Send size={12} strokeWidth={1.85} />;
        case "message": return <MessageCircle size={12} strokeWidth={1.85} />;
        case "thought": return <Feather size={12} strokeWidth={1.85} />;
        default: return <Compass size={12} strokeWidth={1.85} />;
    }
}

function StepList({ steps }: { steps: RoamTrailEntry[] }) {
    return (
        <div className="space-y-3 pl-1">
            {steps.map((step, idx) => {
                const isLast = idx === steps.length - 1;
                return (
                    <div key={step.id} className="relative flex gap-3">
                        {/* 细线时间轴 */}
                        <div className="flex flex-col items-center">
                            <span
                                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                                style={{
                                    backgroundColor: JOURNAL.roseBg,
                                    color: JOURNAL.rose,
                                    border: `1px solid ${JOURNAL.roseBorder}`,
                                }}
                            >
                                <StepIcon kind={step.kind} />
                            </span>
                            {!isLast && (
                                <span
                                    className="mt-1 w-px flex-1"
                                    style={{
                                        borderLeft: `1px dashed ${JOURNAL.line}`,
                                        minHeight: 14,
                                    }}
                                />
                            )}
                        </div>

                        {/* 步骤内容 */}
                        <div className="min-w-0 flex-1 pb-1">
                            {step.whisper && (
                                <p
                                    className="mb-1 text-[11.5px] italic leading-relaxed"
                                    style={{ color: JOURNAL.inkMuted }}
                                >
                                    “{step.whisper}”
                                </p>
                            )}
                            <div className="text-[12.5px] font-medium leading-snug" style={{ color: JOURNAL.ink }}>
                                {step.summary}
                            </div>

                            {step.kind === "message" && step.messageText && (
                                <div
                                    className="mt-1.5 rounded-xl px-2.5 py-1.5 text-[12px] leading-relaxed"
                                    style={{ backgroundColor: JOURNAL.sageBg, color: JOURNAL.sageText }}
                                >
                                    “{step.messageText}”
                                </div>
                            )}

                            {/* 拍立得风格帖子小卡片 */}
                            {step.notes && step.notes.length > 0 && (step.kind === "detail" || step.kind === "like" || step.kind === "favorite" || step.kind === "share") && (
                                <div className="mt-2 space-y-1.5">
                                    {step.notes.map(note => (
                                        <div
                                            key={`${step.id}_${note.noteId}`}
                                            className="flex items-center gap-2.5 rounded-xl p-2"
                                            style={{
                                                backgroundColor: "#ffffff",
                                                border: `1px solid ${JOURNAL.cardBorder}`,
                                                boxShadow: "0 1px 4px rgba(130, 96, 76, 0.06)",
                                            }}
                                        >
                                            {note.coverUrl && (
                                                <img
                                                    src={note.coverUrl}
                                                    alt=""
                                                    referrerPolicy="no-referrer"
                                                    className="h-11 w-11 shrink-0 rounded-lg object-cover bg-black/5"
                                                    style={{ border: "1px solid rgba(182, 148, 128, 0.14)" }}
                                                />
                                            )}
                                            <div className="min-w-0 flex-1">
                                                <div className="truncate text-[12px] font-medium" style={{ color: JOURNAL.ink }}>
                                                    {note.title}
                                                </div>
                                                <div className="mt-0.5 truncate text-[10.5px]" style={{ color: JOURNAL.inkMuted }}>
                                                    {note.author || "小红书用户"}{note.likes ? ` · ${note.likes}赞` : ""}
                                                </div>
                                            </div>
                                            {(note.noteId || note.noteUrl) && (
                                                <div className="flex shrink-0 flex-col items-end gap-1">
                                                    {note.noteId && (
                                                        <a
                                                            href={buildXhsAppDeepLink(note.noteId)}
                                                            className="rounded-lg px-2 py-0.5 text-[10.5px] font-medium"
                                                            style={{ backgroundColor: JOURNAL.roseBg, color: JOURNAL.roseDeep }}
                                                        >
                                                            App
                                                        </a>
                                                    )}
                                                    {note.noteUrl && (
                                                        <a
                                                            href={note.noteUrl}
                                                            target="_blank"
                                                            rel="noreferrer noopener"
                                                            className="px-1 text-[10px]"
                                                            style={{ color: JOURNAL.inkFaint }}
                                                        >
                                                            网页
                                                        </a>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* 首页/搜索看到的帖子小便签 */}
                            {step.notes && step.notes.length > 0 && (step.kind === "browse" || step.kind === "search") && (
                                <div className="mt-1.5 flex flex-wrap gap-1.5">
                                    {step.notes.slice(0, 6).map(note => (
                                        note.noteUrl ? (
                                            <a
                                                key={`${step.id}_${note.noteId}`}
                                                href={note.noteUrl}
                                                target="_blank"
                                                rel="noreferrer noopener"
                                                className="max-w-[180px] truncate rounded-lg px-2 py-1 text-[10.5px]"
                                                style={{
                                                    backgroundColor: "#ffffff",
                                                    color: JOURNAL.inkMuted,
                                                    border: `1px solid ${JOURNAL.cardBorder}`,
                                                }}
                                            >
                                                {note.title}
                                            </a>
                                        ) : (
                                            <span
                                                key={`${step.id}_${note.noteId}`}
                                                className="max-w-[180px] truncate rounded-lg px-2 py-1 text-[10.5px]"
                                                style={{
                                                    backgroundColor: "#ffffff",
                                                    color: JOURNAL.inkMuted,
                                                    border: `1px solid ${JOURNAL.cardBorder}`,
                                                }}
                                            >
                                                {note.title}
                                            </span>
                                        )
                                    ))}
                                    {step.notes.length > 6 && (
                                        <span className="self-center text-[10.5px]" style={{ color: JOURNAL.inkFaint }}>
                                            等 {step.notes.length} 篇
                                        </span>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

export function RoamTrailApp({
    onClose,
    onNotice,
    visible = true,
    onBusyChange,
}: {
    onClose: () => void;
    onNotice?: (msg: string) => void;
    visible?: boolean;
    onBusyChange?: (busy: boolean) => void;
}) {
    const [tab, setTab] = useState<TabId>("trail");
    const [characters, setCharacters] = useState<Character[]>([]);
    const [apiConfigs, setApiConfigs] = useState<ApiConfig[]>([]);
    const [prefs, setPrefs] = useState<RoamTrailPrefs>(loadRoamTrailPrefs);
    const [selectedCharId, setSelectedCharId] = useState<string>("");
    const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
    const [savedKindFilter, setSavedKindFilter] = useState<SavedKindFilter>("favorite");
    const [savedPage, setSavedPage] = useState(1);
    const [searchText, setSearchText] = useState("");
    const [entriesVersion, setEntriesVersion] = useState(0);
    const [expandedRunKeys, setExpandedRunKeys] = useState<Record<string, boolean>>({});

    // 漫游运行态
    const [roaming, setRoaming] = useState(false);
    const [activeRunId, setActiveRunId] = useState<string | null>(null);
    const [roamStatus, setRoamStatus] = useState("");
    const [liveWhisper, setLiveWhisper] = useState("");
    const [liveModelLabel, setLiveModelLabel] = useState("");
    const abortRef = useRef<AbortController | null>(null);

    // 设置态
    const [xhsCfg, setXhsCfg] = useState<XhsLiteConfig>(loadXhsLiteConfig);
    const [showCookie, setShowCookie] = useState(false);
    const [checkingLogin, setCheckingLogin] = useState(false);
    const [circuit, setCircuit] = useState(loadXhsLiteCircuit);
    const [hideFromPartner, setHideFromPartner] = useState(isVirtualXhsHiddenFromPartner);
    const [hideDesktopIcon, setHideDesktopIcon] = useState(isVirtualXhsHidden);

    useEffect(() => {
        const list = loadCharacters();
        setCharacters(list);
        setApiConfigs(loadApiConfigs());
        const currentPrefs = loadRoamTrailPrefs();
        setPrefs(currentPrefs);
        if (currentPrefs.boundCharacterId && list.some(c => c.id === currentPrefs.boundCharacterId)) {
            setSelectedCharId(currentPrefs.boundCharacterId);
        } else if (!selectedCharId && list.length > 0) {
            setSelectedCharId(list[0].id);
        }
    }, [visible, selectedCharId]);

    useEffect(() => {
        const onTrailUpdated = () => setEntriesVersion(v => v + 1);
        const onCfgUpdated = () => {
            setXhsCfg(loadXhsLiteConfig());
            setCircuit(loadXhsLiteCircuit());
        };
        const onPrefsUpdated = () => {
            const next = loadRoamTrailPrefs();
            setPrefs(next);
            if (next.boundCharacterId) setSelectedCharId(next.boundCharacterId);
        };
        window.addEventListener(ROAM_TRAIL_UPDATED_EVENT, onTrailUpdated);
        window.addEventListener(XHS_LITE_CONFIG_CHANGED_EVENT, onCfgUpdated);
        window.addEventListener(ROAM_TRAIL_PREFS_CHANGED_EVENT, onPrefsUpdated);
        return () => {
            window.removeEventListener(ROAM_TRAIL_UPDATED_EVENT, onTrailUpdated);
            window.removeEventListener(XHS_LITE_CONFIG_CHANGED_EVENT, onCfgUpdated);
            window.removeEventListener(ROAM_TRAIL_PREFS_CHANGED_EVENT, onPrefsUpdated);
        };
    }, []);

    useEffect(() => {
        onBusyChange?.(roaming);
    }, [roaming, onBusyChange]);

    const updatePrefs = (patch: Partial<RoamTrailPrefs>) => {
        const next = { ...prefs, ...patch };
        setPrefs(next);
        saveRoamTrailPrefs(next);
        if (patch.boundCharacterId) {
            setSelectedCharId(patch.boundCharacterId);
        }
    };

    const boundChar = prefs.boundCharacterId
        ? characters.find(c => c.id === prefs.boundCharacterId) || null
        : null;
    const hideOthers = Boolean(boundChar && prefs.hideOtherCharacters);
    const visibleCharacters = hideOthers && boundChar ? [boundChar] : characters;
    const selectedChar = (hideOthers && boundChar)
        ? boundChar
        : (characters.find(c => c.id === selectedCharId) || visibleCharacters[0] || null);

    const activeOverrideApi = prefs.apiConfigIdOverride
        ? apiConfigs.find(c => c.id === prefs.apiConfigIdOverride) || null
        : null;

    const allCharEntries = useMemo<RoamTrailEntry[]>(() => {
        void entriesVersion;
        if (!selectedChar?.id) return [];
        return loadRoamTrailEntries(selectedChar.id);
    }, [selectedChar?.id, entriesVersion]);

    // 实时生长中的当前趟步骤
    const liveSteps = useMemo<RoamTrailEntry[]>(() => {
        if (!activeRunId) return [];
        return allCharEntries
            .filter(e => e.runId === activeRunId && e.kind !== "thought")
            .slice()
            .sort((a, b) => (a.createdAtMs || Date.parse(a.createdAt)) - (b.createdAtMs || Date.parse(b.createdAt)));
    }, [allCharEntries, activeRunId]);

    const starredRunKeys = useMemo<Set<string>>(() => {
        void entriesVersion;
        return loadStarredRoamRunKeySet();
    }, [entriesVersion]);

    const savedNotesResult = useMemo(() => {
        void entriesVersion;
        if (!selectedChar?.id || originFilter !== "saved") {
            return { items: [], total: 0, page: 1, pageSize: 15, totalPages: 1 };
        }
        return queryRoamSavedNotes(selectedChar.id, {
            kind: savedKindFilter,
            keyword: searchText,
            page: savedPage,
            pageSize: 15,
        });
    }, [selectedChar?.id, originFilter, savedKindFilter, searchText, savedPage, entriesVersion]);

    const runCards = useMemo<RoamTrailRunCard[]>(() => {
        if (!selectedChar?.id || originFilter === "saved") return [];
        let cards = groupRoamTrailRuns(
            activeRunId ? allCharEntries.filter(e => e.runId !== activeRunId) : allCharEntries,
        );
        if (originFilter === "starred") {
            cards = cards.filter(c => starredRunKeys.has(c.runKey) || (c.runId ? starredRunKeys.has(c.runId) : false));
        } else if (originFilter !== "all") {
            cards = cards.filter(c => c.origin === originFilter);
        }
        const kw = searchText.trim().toLowerCase();
        if (kw) {
            cards = cards.filter(c => {
                const hay = c.steps
                    .map(s => `${s.summary} ${s.thought || ""} ${s.whisper || ""} ${s.keyword || ""} ${s.messageText || ""} ${(s.notes || []).map(n => `${n.title} ${n.author || ""}`).join(" ")}`)
                    .join(" ")
                    .toLowerCase();
                return hay.includes(kw);
            });
        }
        return cards;
    }, [selectedChar?.id, allCharEntries, activeRunId, originFilter, searchText, starredRunKeys]);

    const updateXhsCfg = (patch: Partial<XhsLiteConfig>) => {
        const next = { ...xhsCfg, ...patch };
        setXhsCfg(next);
        saveXhsLiteConfig(next);
    };

    const handleCheckLogin = async () => {
        if (!xhsCfg.cookie.trim()) {
            onNotice?.("请先粘贴小红书小号 Cookie");
            return;
        }
        setCheckingLogin(true);
        try {
            const res = await checkXhsLiteLogin(xhsCfg);
            if (res.ok) {
                const next: XhsLiteConfig = {
                    ...xhsCfg,
                    loggedInNickname: res.nickname || "",
                    loggedInUserId: res.userId || "",
                    loggedInRedId: res.redId || "",
                    lastCheckAt: Date.now(),
                };
                setXhsCfg(next);
                saveXhsLiteConfig(next);
                setCircuit(null);
                onNotice?.(`登录有效：${res.nickname || res.redId || "已登录"}`);
            } else {
                onNotice?.(res.error || "Cookie 验证失败");
            }
        } finally {
            setCheckingLogin(false);
        }
    };

    const handleStartRoam = async () => {
        if (!selectedChar) {
            onNotice?.("请先选择一个角色");
            return;
        }
        if (!xhsCfg.enabled || !xhsCfg.cookie.trim()) {
            setTab("settings");
            onNotice?.("请先在设置里开启真实小红书并填入小号 Cookie");
            return;
        }
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        setRoaming(true);
        setActiveRunId(null);
        setLiveWhisper("");
        setLiveModelLabel(activeOverrideApi ? (activeOverrideApi.name || activeOverrideApi.defaultModel || "") : "");
        setRoamStatus("准备出发…");
        try {
            const res = await runXhsRoamSession({
                characterId: selectedChar.id,
                signal: ctrl.signal,
                onProgress: (ev) => {
                    setActiveRunId(ev.runId);
                    setRoamStatus(ev.status);
                    if (ev.whisper) setLiveWhisper(ev.whisper);
                    if (ev.modelLabel) setLiveModelLabel(ev.modelLabel);
                },
            });
            if (res.stopped) {
                onNotice?.("已停止本次漫游");
            } else if (!res.ok) {
                onNotice?.(res.error || "漫游时遇到了问题");
            } else {
                onNotice?.(`${selectedChar.name} 逛完啦，念头已记进轨迹`);
                setExpandedRunKeys(prev => ({ ...prev, [res.runId]: true }));
            }
        } finally {
            abortRef.current = null;
            setRoaming(false);
            setActiveRunId(null);
            setRoamStatus("");
            setLiveWhisper("");
            setCircuit(loadXhsLiteCircuit());
        }
    };

    const handleStopRoam = () => {
        abortRef.current?.abort();
    };

    const handleClearChar = () => {
        if (!selectedChar) return;
        if (typeof window !== "undefined" && !window.confirm(`确定清空 ${selectedChar.name} 的全部漫游轨迹吗？`)) return;
        clearRoamTrailEntries(selectedChar.id);
        onNotice?.("已清空轨迹");
    };

    const circuitMinutesLeft = circuit
        ? Math.max(0, Math.ceil((30 * 60_000 - (Date.now() - circuit.openedAt)) / 60_000))
        : 0;

    const pageTitle = hideOthers && boundChar ? `${boundChar.name} 的轨迹` : "漫游轨迹";

    return (
        <PageShell
            title={pageTitle}
            onBack={onClose}
            rightAction={
                <button
                    type="button"
                    onClick={() => setTab(t => (t === "trail" ? "settings" : "trail"))}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full active:scale-95"
                    style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.ink }}
                    aria-label={tab === "trail" ? "打开设置" : "返回轨迹"}
                >
                    {tab === "trail" ? <Settings size={16} strokeWidth={1.8} /> : <Compass size={16} strokeWidth={1.8} />}
                </button>
            }
        >
            {/* 奶油手账背景 + 充裕左右边距，避开手机膜遮挡 */}
            <div
                className="min-h-full space-y-4"
                style={{
                    backgroundColor: JOURNAL.bg,
                    paddingLeft: 20,
                    paddingRight: 20,
                    paddingTop: 14,
                    paddingBottom: 44,
                    color: JOURNAL.ink,
                }}
            >
                {/* 顶部 Tab */}
                <div className="flex gap-1.5 rounded-2xl p-1" style={{ backgroundColor: JOURNAL.softChip }}>
                    {(["trail", "settings"] as TabId[]).map(t => (
                        <button
                            key={t}
                            type="button"
                            onClick={() => setTab(t)}
                            className="flex-1 rounded-xl py-1.5 text-xs font-medium transition-colors"
                            style={tab === t
                                ? { backgroundColor: JOURNAL.card, color: JOURNAL.ink, boxShadow: "0 1px 4px rgba(130, 96, 76, 0.08)" }
                                : { color: JOURNAL.inkMuted }}
                        >
                            {t === "trail" ? "漫游日记" : "偏好设置"}
                        </button>
                    ))}
                </div>

                {tab === "trail" ? (
                    <>
                        {/* 未隐藏其他角色时才显示角色切换条 */}
                        {!hideOthers && visibleCharacters.length > 1 && (
                            <div className="flex gap-2 overflow-x-auto pb-0.5">
                                {visibleCharacters.map(c => {
                                    const active = c.id === selectedChar?.id;
                                    return (
                                        <button
                                            key={c.id}
                                            type="button"
                                            onClick={() => setSelectedCharId(c.id)}
                                            className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs transition-colors"
                                            style={active
                                                ? { backgroundColor: JOURNAL.rose, color: "#ffffff", fontWeight: 500 }
                                                : { backgroundColor: JOURNAL.card, color: JOURNAL.ink, border: `1px solid ${JOURNAL.cardBorder}` }}
                                        >
                                            <Avatar src={c.avatar || undefined} name={c.name} size="sm" />
                                            <span>{c.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}

                        {/* 专属顶部卡片：去逛逛 / 实时正在逛 */}
                        <div
                            className="rounded-3xl p-4"
                            style={{
                                backgroundColor: JOURNAL.card,
                                border: `1px solid ${JOURNAL.cardBorder}`,
                                boxShadow: JOURNAL.cardShadow,
                            }}
                        >
                            <div className="flex items-center justify-between gap-3">
                                <div className="flex min-w-0 items-center gap-3">
                                    {selectedChar && (
                                        <div
                                            className="shrink-0 rounded-full p-0.5"
                                            style={{ border: `1.5px solid ${roaming ? JOURNAL.rose : JOURNAL.roseBorder}` }}
                                        >
                                            <Avatar src={selectedChar.avatar || undefined} name={selectedChar.name} size="md" />
                                        </div>
                                    )}
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-1.5 text-[14px] font-semibold" style={{ color: JOURNAL.ink }}>
                                            <span className="truncate">
                                                {roaming
                                                    ? `${selectedChar?.name || "TA"} 正在逛小红书`
                                                    : (hideOthers && selectedChar ? `${selectedChar.name} 的小空间` : `让 ${selectedChar?.name || "TA"} 去逛逛`)}
                                            </span>
                                            {roaming && <Sparkles size={13} style={{ color: JOURNAL.rose }} />}
                                        </div>
                                        <div className="mt-0.5 truncate text-[11.5px]" style={{ color: JOURNAL.inkMuted }}>
                                            {roaming
                                                ? (roamStatus || "顺着自己的想法浏览中…")
                                                : (xhsCfg.enabled
                                                    ? (activeOverrideApi ? `已切到专用模型：${activeOverrideApi.name || activeOverrideApi.defaultModel}` : "沿用主聊天预设与记忆，想逛多久由 TA 决定")
                                                    : "先去「偏好设置」开启真实小红书")}
                                        </div>
                                    </div>
                                </div>

                                {roaming ? (
                                    <Button
                                        variant="outline"
                                        onClick={handleStopRoam}
                                        className="!shrink-0 !rounded-full !px-3.5 !py-1.5 !text-xs"
                                        style={{ borderColor: JOURNAL.roseBorder, color: JOURNAL.roseDeep }}
                                    >
                                        <Square size={11} strokeWidth={2.2} />
                                        <span>停止</span>
                                    </Button>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={handleStartRoam}
                                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium text-white active:scale-95"
                                        style={{
                                            backgroundColor: JOURNAL.rose,
                                            boxShadow: "0 3px 10px rgba(184, 109, 120, 0.28)",
                                        }}
                                    >
                                        <Play size={11} strokeWidth={2.2} />
                                        <span>去逛逛</span>
                                    </button>
                                )}
                            </div>

                            {/* 实时正在逛的进度流：一步一步就地长出来 */}
                            {roaming && (
                                <div className="mt-3.5 pt-3" style={{ borderTop: `1px dashed ${JOURNAL.line}` }}>
                                    <div className="mb-2 flex items-center justify-between text-[11px]" style={{ color: JOURNAL.inkFaint }}>
                                        <span>正在实时记录这一趟…</span>
                                        {liveModelLabel && <span>{liveModelLabel}</span>}
                                    </div>
                                    {liveWhisper && (
                                        <div
                                            className="mb-3 rounded-2xl px-3 py-2 text-[12px] italic leading-relaxed"
                                            style={{
                                                backgroundColor: JOURNAL.roseBg,
                                                borderLeft: `2.5px solid ${JOURNAL.rose}`,
                                                color: JOURNAL.ink,
                                            }}
                                        >
                                            “{liveWhisper}”
                                        </div>
                                    )}
                                    {liveSteps.length > 0 ? (
                                        <StepList steps={liveSteps} />
                                    ) : (
                                        <div className="rounded-xl px-3 py-2 text-[12px]" style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.inkMuted }}>
                                            {roamStatus || "正在翻手机…"}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* 熔断提示 */}
                        {circuit && circuitMinutesLeft > 0 && (
                            <div
                                className="flex items-start gap-2 rounded-2xl px-3.5 py-2.5 text-xs"
                                style={{ backgroundColor: "#fdf3e3", color: "#8c5b1f", border: "1px solid rgba(196, 138, 60, 0.25)" }}
                            >
                                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                                <span>{circuit.reason}（约剩余 {circuitMinutesLeft} 分钟，可到「偏好设置」手动解除）</span>
                            </div>
                        )}

                        {/* 筛选与搜索 */}
                        <div className="space-y-2">
                            <div className="flex gap-1 overflow-x-auto rounded-xl p-0.5 text-[11px]" style={{ backgroundColor: JOURNAL.softChip }}>
                                {(["all", "roam", "chat", "starred", "saved"] as OriginFilter[]).map(key => (
                                    <button
                                        key={key}
                                        type="button"
                                        onClick={() => {
                                            setOriginFilter(key);
                                            setSavedPage(1);
                                        }}
                                        className="shrink-0 rounded-lg px-2.5 py-1"
                                        style={originFilter === key
                                            ? { backgroundColor: JOURNAL.card, color: JOURNAL.ink, fontWeight: 500, boxShadow: "0 1px 3px rgba(130, 96, 76, 0.08)" }
                                            : { color: JOURNAL.inkMuted }}
                                    >
                                        {key === "all" ? "全部"
                                            : key === "roam" ? "漫游"
                                                : key === "chat" ? "聊天时"
                                                    : key === "starred" ? "★ 收藏"
                                                        : "赞藏夹"}
                                    </button>
                                ))}
                            </div>

                            {originFilter === "saved" && (
                                <div className="flex gap-1.5 overflow-x-auto pb-0.5 text-[11px]">
                                    {(["favorite", "like", "detail", "share"] as SavedKindFilter[]).map(k => (
                                        <button
                                            key={k}
                                            type="button"
                                            onClick={() => {
                                                setSavedKindFilter(k);
                                                setSavedPage(1);
                                            }}
                                            className="shrink-0 rounded-full px-3 py-1"
                                            style={savedKindFilter === k
                                                ? { backgroundColor: JOURNAL.rose, color: "#ffffff", fontWeight: 500 }
                                                : { backgroundColor: JOURNAL.card, color: JOURNAL.inkMuted, border: `1px solid ${JOURNAL.cardBorder}` }}
                                        >
                                            {k === "favorite" ? "已收藏" : k === "like" ? "已点赞" : k === "detail" ? "看过" : "分享过"}
                                        </button>
                                    ))}
                                </div>
                            )}

                            <div className="flex items-center gap-2">
                                <div className="relative min-w-0 flex-1">
                                    <Search size={12.5} className="absolute left-2.5 top-1/2 -translate-y-1/2" style={{ color: JOURNAL.inkFaint }} />
                                    <input
                                        value={searchText}
                                        onChange={(e) => {
                                            setSearchText(e.target.value);
                                            setSavedPage(1);
                                        }}
                                        placeholder={originFilter === "saved" ? "搜标题、标签、作者（相关性排序）…" : "搜念头、关键词…"}
                                        className="w-full rounded-xl py-1.5 pl-7 pr-2.5 text-xs outline-none"
                                        style={{
                                            backgroundColor: JOURNAL.card,
                                            color: JOURNAL.ink,
                                            border: `1px solid ${JOURNAL.cardBorder}`,
                                        }}
                                    />
                                </div>
                                {originFilter !== "saved" && runCards.length > 0 && (
                                    <button
                                        type="button"
                                        onClick={handleClearChar}
                                        className="shrink-0 rounded-xl p-1.5"
                                        style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.inkMuted }}
                                        title="清空当前角色轨迹"
                                    >
                                        <Trash2 size={14} />
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* 爱人独立的赞藏 / 浏览 / 分享夹 */}
                        {originFilter === "saved" ? (
                            savedNotesResult.total === 0 ? (
                                <EmptyState
                                    icon={Bookmark}
                                    message={searchText.trim() ? "没有找到匹配的帖子，换个关键词试试。" : "这里只记录 TA 自己调工具操作过的帖子，与你自己在小红书 App 手点的分开保存。"}
                                />
                            ) : (
                                <div className="space-y-2.5">
                                    <div className="flex items-center justify-between px-1 text-[11px]" style={{ color: JOURNAL.inkFaint }}>
                                        <span>共 {savedNotesResult.total} 篇 · 独立保存不会被浏览流水挤掉</span>
                                        <span>第 {savedNotesResult.page}/{savedNotesResult.totalPages} 页</span>
                                    </div>
                                    {savedNotesResult.items.map(note => {
                                        const timeMs = savedKindFilter === "like" ? (note.likedAtMs || note.updatedAtMs)
                                            : savedKindFilter === "favorite" ? (note.favoritedAtMs || note.updatedAtMs)
                                                : savedKindFilter === "detail" ? (note.viewedAtMs || note.updatedAtMs)
                                                    : (note.sharedAtMs || note.updatedAtMs);
                                        return (
                                            <div
                                                key={`${note.platform}_${note.noteId}`}
                                                className="flex items-start gap-2.5 rounded-2xl p-3"
                                                style={{
                                                    backgroundColor: JOURNAL.card,
                                                    border: `1px solid ${JOURNAL.cardBorder}`,
                                                    boxShadow: JOURNAL.cardShadow,
                                                }}
                                            >
                                                {note.coverUrl && (
                                                    <img
                                                        src={note.coverUrl}
                                                        alt=""
                                                        referrerPolicy="no-referrer"
                                                        className="h-14 w-14 shrink-0 rounded-xl object-cover bg-black/5"
                                                        style={{ border: "1px solid rgba(182, 148, 128, 0.14)" }}
                                                    />
                                                )}
                                                <div className="min-w-0 flex-1">
                                                    <div className="text-[12.5px] font-medium leading-snug" style={{ color: JOURNAL.ink }}>
                                                        {note.title}
                                                    </div>
                                                    <div className="mt-0.5 truncate text-[10.5px]" style={{ color: JOURNAL.inkMuted }}>
                                                        {note.author || "小红书用户"} · {formatShortTime(timeMs)}
                                                    </div>
                                                    {note.tags && note.tags.length > 0 && (
                                                        <div className="mt-1 truncate text-[10px]" style={{ color: JOURNAL.inkFaint }}>
                                                            {note.tags.slice(0, 4).map(t => `#${t}`).join(" ")}
                                                        </div>
                                                    )}
                                                    <div className="mt-1.5 flex flex-wrap gap-1">
                                                        {note.favorited && (
                                                            <span className="rounded-full px-1.5 py-0.5 text-[9.5px]" style={{ backgroundColor: JOURNAL.roseBg, color: JOURNAL.roseDeep }}>已藏</span>
                                                        )}
                                                        {note.liked && (
                                                            <span className="rounded-full px-1.5 py-0.5 text-[9.5px]" style={{ backgroundColor: JOURNAL.roseBg, color: JOURNAL.roseDeep }}>已赞</span>
                                                        )}
                                                        {note.shared && (
                                                            <span className="rounded-full px-1.5 py-0.5 text-[9.5px]" style={{ backgroundColor: JOURNAL.sageBg, color: JOURNAL.sageText }}>已分享</span>
                                                        )}
                                                    </div>
                                                </div>
                                                <div className="flex shrink-0 flex-col items-end gap-1">
                                                    {note.noteId && (
                                                        <a
                                                            href={buildXhsAppDeepLink(note.noteId)}
                                                            className="rounded-lg px-2 py-0.5 text-[10.5px] font-medium"
                                                            style={{ backgroundColor: JOURNAL.roseBg, color: JOURNAL.roseDeep }}
                                                        >
                                                            App
                                                        </a>
                                                    )}
                                                    {note.noteUrl && (
                                                        <a
                                                            href={note.noteUrl}
                                                            target="_blank"
                                                            rel="noreferrer noopener"
                                                            className="px-1 text-[10px]"
                                                            style={{ color: JOURNAL.inkFaint }}
                                                        >
                                                            网页
                                                        </a>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })}
                                    {savedNotesResult.totalPages > 1 && (
                                        <div className="flex items-center justify-center gap-3 pt-1">
                                            <button
                                                type="button"
                                                disabled={savedNotesResult.page <= 1}
                                                onClick={() => setSavedPage(p => Math.max(1, p - 1))}
                                                className="rounded-full px-3.5 py-1 text-xs disabled:opacity-40"
                                                style={{ backgroundColor: JOURNAL.card, border: `1px solid ${JOURNAL.cardBorder}`, color: JOURNAL.ink }}
                                            >
                                                上一页
                                            </button>
                                            <span className="text-xs" style={{ color: JOURNAL.inkMuted }}>
                                                {savedNotesResult.page} / {savedNotesResult.totalPages}
                                            </span>
                                            <button
                                                type="button"
                                                disabled={savedNotesResult.page >= savedNotesResult.totalPages}
                                                onClick={() => setSavedPage(p => Math.min(savedNotesResult.totalPages, p + 1))}
                                                className="rounded-full px-3.5 py-1 text-xs disabled:opacity-40"
                                                style={{ backgroundColor: JOURNAL.card, border: `1px solid ${JOURNAL.cardBorder}`, color: JOURNAL.ink }}
                                            >
                                                下一页
                                            </button>
                                        </div>
                                    )}
                                </div>
                            )
                        ) : runCards.length === 0 && !roaming ? (
                            <EmptyState
                                icon={Feather}
                                message={originFilter === "starred"
                                    ? "还没有标星收藏的轨迹。点漫游卡片右上角的小星星即可永久收藏。"
                                    : "还没有漫游记录。点上方「去逛逛」，或在聊天里提到小红书，TA 逛过的帖子与念头会慢慢记在这里。"}
                            />
                        ) : (
                            <div className="space-y-3.5">
                                {runCards.map(card => {
                                    const actionSteps = card.steps.filter(s => s.kind !== "thought");
                                    const expanded = expandedRunKeys[card.runKey] ?? (card.origin === "roam" && actionSteps.length <= 6);
                                    const isStarred = starredRunKeys.has(card.runKey) || (card.runId ? starredRunKeys.has(card.runId) : false);
                                    return (
                                        <div
                                            key={card.runKey}
                                            className="rounded-3xl p-4"
                                            style={{
                                                backgroundColor: JOURNAL.card,
                                                border: `1px solid ${JOURNAL.cardBorder}`,
                                                boxShadow: JOURNAL.cardShadow,
                                            }}
                                        >
                                            {/* 卡片头部 */}
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="flex min-w-0 items-center gap-1.5 text-[11px]" style={{ color: JOURNAL.inkMuted }}>
                                                    <span>{formatShortTime(card.endedAtMs)}</span>
                                                    <span>·</span>
                                                    <span>{getRoamPlatformLabel(card.platform)}</span>
                                                    <span
                                                        className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                                                        style={card.origin === "roam"
                                                            ? { backgroundColor: JOURNAL.roseBg, color: JOURNAL.roseDeep }
                                                            : { backgroundColor: JOURNAL.softChip, color: JOURNAL.inkMuted }}
                                                    >
                                                        {card.origin === "roam" ? "漫游" : "聊天时逛的"}
                                                    </span>
                                                </div>
                                                <div className="flex shrink-0 items-center gap-0.5">
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            const next = toggleRoamRunStarred(card.runKey);
                                                            onNotice?.(next ? "已标星收藏这条轨迹（永久保留）" : "已取消标星收藏");
                                                        }}
                                                        className="rounded-lg p-1"
                                                        style={{ color: isStarred ? "#d99a3a" : JOURNAL.inkFaint }}
                                                        title={isStarred ? "取消收藏轨迹" : "收藏这条轨迹（永久保留）"}
                                                    >
                                                        <Star size={13.5} fill={isStarred ? "#d99a3a" : "none"} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => deleteRoamTrailRun(card.runId || card.steps[0].id)}
                                                        className="rounded-lg p-1"
                                                        style={{ color: JOURNAL.inkFaint }}
                                                        title="删除这条记录"
                                                    >
                                                        <Trash2 size={13} />
                                                    </button>
                                                </div>
                                            </div>

                                            {/* 奶油便签：爱人写下的念头 */}
                                            {card.thoughts.length > 0 && (
                                                <div className="mt-3 space-y-2">
                                                    {card.thoughts.map(t => (
                                                        <div
                                                            key={t.id}
                                                            className="rounded-2xl px-3.5 py-2.5 text-[13px] leading-[1.65] whitespace-pre-wrap"
                                                            style={{
                                                                backgroundColor: JOURNAL.roseBg,
                                                                borderLeft: `3px solid ${JOURNAL.rose}`,
                                                                color: JOURNAL.ink,
                                                            }}
                                                        >
                                                            {t.thought}
                                                        </div>
                                                    ))}
                                                </div>
                                            )}

                                            {/* 分享与主动消息标签 */}
                                            {(card.shares.length > 0 || card.messages.length > 0) && (
                                                <div className="mt-2.5 flex flex-wrap gap-1.5">
                                                    {card.shares.map(sh => (
                                                        <span
                                                            key={sh.id}
                                                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px]"
                                                            style={{ backgroundColor: JOURNAL.roseBg, color: JOURNAL.roseDeep }}
                                                        >
                                                            <Send size={10} />
                                                            已分享 {sh.notes?.[0]?.title ? `《${sh.notes[0].title}》` : "帖子"}
                                                        </span>
                                                    ))}
                                                    {card.messages.map(m => (
                                                        <span
                                                            key={m.id}
                                                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px]"
                                                            style={{ backgroundColor: JOURNAL.sageBg, color: JOURNAL.sageText }}
                                                        >
                                                            <MessageCircle size={10} />
                                                            主动发了：{m.messageText ? m.messageText.slice(0, 22) : "消息"}
                                                        </span>
                                                    ))}
                                                </div>
                                            )}

                                            {/* 可折叠的时间轴步骤 */}
                                            {actionSteps.length > 0 && (
                                                <div className="mt-3 pt-2.5" style={{ borderTop: `1px dashed ${JOURNAL.line}` }}>
                                                    <button
                                                        type="button"
                                                        onClick={() => setExpandedRunKeys(prev => ({ ...prev, [card.runKey]: !expanded }))}
                                                        className="flex w-full items-center justify-between text-[11.5px]"
                                                        style={{ color: JOURNAL.inkMuted }}
                                                    >
                                                        <span>这一趟逛了 {actionSteps.length} 步</span>
                                                        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                                    </button>
                                                    {expanded && (
                                                        <div className="mt-2.5">
                                                            <StepList steps={actionSteps} />
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </>
                ) : (
                    <div className="space-y-4">
                        {/* 专属角色与模型设置 */}
                        <div>
                            <div className="mb-2 px-1 text-[11px] font-medium tracking-wide" style={{ color: JOURNAL.inkMuted }}>
                                专属陪伴与模型
                            </div>
                            <div
                                className="space-y-3.5 rounded-3xl p-4"
                                style={{ backgroundColor: JOURNAL.card, border: `1px solid ${JOURNAL.cardBorder}`, boxShadow: JOURNAL.cardShadow }}
                            >
                                <div>
                                    <div className="mb-1.5 text-xs font-medium" style={{ color: JOURNAL.ink }}>
                                        绑定角色
                                    </div>
                                    <select
                                        value={prefs.boundCharacterId}
                                        onChange={(e) => updatePrefs({ boundCharacterId: e.target.value })}
                                        className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                                        style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.ink }}
                                    >
                                        <option value="">不绑定（显示全部角色）</option>
                                        {characters.map(c => (
                                            <option key={c.id} value={c.id}>{c.name}</option>
                                        ))}
                                    </select>
                                </div>

                                {prefs.boundCharacterId && (
                                    <MenuToggleRow
                                        label="隐藏其他角色"
                                        desc="开启后只保留你绑定的爱人，让「漫游轨迹」成为 TA 的专属空间"
                                        checked={prefs.hideOtherCharacters}
                                        onChange={(v) => updatePrefs({ hideOtherCharacters: v })}
                                    />
                                )}

                                <div style={{ borderTop: `1px dashed ${JOURNAL.line}`, paddingTop: 12 }}>
                                    <div className="mb-1 text-xs font-medium" style={{ color: JOURNAL.ink }}>
                                        漫游专用 API 模型
                                    </div>
                                    <p className="mb-2 text-[11px] leading-relaxed" style={{ color: JOURNAL.inkMuted }}>
                                        只切换发送请求的模型通道，预设、人设与全部记忆依然完全沿用主聊天。
                                    </p>
                                    <select
                                        value={prefs.apiConfigIdOverride}
                                        onChange={(e) => {
                                            updatePrefs({ apiConfigIdOverride: e.target.value });
                                            onNotice?.(e.target.value ? "已切换漫游专用 API" : "已恢复跟随主聊天模型");
                                        }}
                                        className="w-full rounded-xl px-3 py-2 text-xs outline-none"
                                        style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.ink }}
                                    >
                                        <option value="">跟随主聊天绑定模型（默认）</option>
                                        {apiConfigs.map(cfg => (
                                            <option key={cfg.id} value={cfg.id}>
                                                {cfg.name || cfg.defaultModel}{cfg.defaultModel && cfg.name ? ` (${cfg.defaultModel})` : ""}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </div>
                        </div>

                        {/* 真实小红书连接 */}
                        <div>
                            <div className="mb-2 px-1 text-[11px] font-medium tracking-wide" style={{ color: JOURNAL.inkMuted }}>
                                真实小红书连接
                            </div>
                            <div className="space-y-2.5">
                                <MenuToggleRow
                                    label="开启真实小红书漫游"
                                    desc="开启后，爱人在聊天里可以展开并使用小红书工具，也能在漫游日记里逛"
                                    checked={xhsCfg.enabled}
                                    onChange={(v) => updateXhsCfg({ enabled: v })}
                                />
                                <div
                                    className="space-y-3 rounded-3xl p-4"
                                    style={{ backgroundColor: JOURNAL.card, border: `1px solid ${JOURNAL.cardBorder}`, boxShadow: JOURNAL.cardShadow }}
                                >
                                    <div>
                                        <div className="mb-1.5 flex items-center justify-between text-xs">
                                            <span className="font-medium" style={{ color: JOURNAL.ink }}>小红书小号 Cookie</span>
                                            <button
                                                type="button"
                                                onClick={() => setShowCookie(s => !s)}
                                                className="inline-flex items-center gap-1 text-[11px]"
                                                style={{ color: JOURNAL.inkMuted }}
                                            >
                                                {showCookie ? <EyeOff size={12} /> : <Eye size={12} />}
                                                {showCookie ? "隐藏" : "显示"}
                                            </button>
                                        </div>
                                        <textarea
                                            rows={showCookie ? 4 : 2}
                                            value={xhsCfg.cookie}
                                            onChange={(e) => updateXhsCfg({ cookie: e.target.value })}
                                            placeholder="请粘贴网页版小红书小号的完整 Cookie（务必使用小号，服务端不保存）"
                                            style={{
                                                backgroundColor: JOURNAL.softChip,
                                                color: JOURNAL.ink,
                                                ...(showCookie ? {} : ({ WebkitTextSecurity: "disc" } as React.CSSProperties)),
                                            }}
                                            className="w-full rounded-xl p-2.5 text-xs outline-none"
                                        />
                                        <p className="mt-1 text-[11px]" style={{ color: JOURNAL.inkMuted }}>
                                            仅开放浏览、搜索、详情、点赞与收藏，不会发帖也不会在外部评论。请务必使用小号。
                                        </p>
                                    </div>

                                    <div className="grid grid-cols-2 gap-2.5">
                                        <div>
                                            <div className="mb-1 text-[11px]" style={{ color: JOURNAL.inkMuted }}>平台</div>
                                            <select
                                                value={xhsCfg.platform}
                                                onChange={(e) => updateXhsCfg({ platform: e.target.value as XhsLiteConfig["platform"] })}
                                                className="w-full rounded-xl px-2.5 py-1.5 text-xs outline-none"
                                                style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.ink }}
                                            >
                                                <option value="auto">自动识别</option>
                                                <option value="xhs">小红书</option>
                                                <option value="rednote">RedNote</option>
                                            </select>
                                        </div>
                                        <div>
                                            <div className="mb-1 text-[11px]" style={{ color: JOURNAL.inkMuted }}>自定义后端（选填）</div>
                                            <input
                                                value={xhsCfg.customServerUrl}
                                                onChange={(e) => updateXhsCfg({ customServerUrl: e.target.value })}
                                                placeholder="留空默认 /api/xhs-lite"
                                                className="w-full rounded-xl px-2.5 py-1.5 text-xs outline-none"
                                                style={{ backgroundColor: JOURNAL.softChip, color: JOURNAL.ink }}
                                            />
                                        </div>
                                    </div>

                                    <div className="flex items-center justify-between gap-2 pt-1">
                                        <div className="min-w-0 truncate text-xs" style={{ color: JOURNAL.inkMuted }}>
                                            {xhsCfg.loggedInNickname ? (
                                                <span className="inline-flex items-center gap-1" style={{ color: JOURNAL.sageText }}>
                                                    <CheckCircle2 size={13} />
                                                    已验证：{xhsCfg.loggedInNickname}
                                                </span>
                                            ) : "尚未验证登录状态"}
                                        </div>
                                        <button
                                            type="button"
                                            disabled={checkingLogin}
                                            onClick={handleCheckLogin}
                                            className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-60"
                                            style={{ backgroundColor: JOURNAL.rose }}
                                        >
                                            <RefreshCw size={12} className={checkingLogin ? "animate-spin" : ""} />
                                            <span>{checkingLogin ? "验证中…" : "验证登录"}</span>
                                        </button>
                                    </div>

                                    {circuit && (
                                        <div
                                            className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                                            style={{ backgroundColor: "#fdf3e3", color: "#8c5b1f" }}
                                        >
                                            <span className="min-w-0">{circuit.reason}</span>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    clearXhsLiteCircuit();
                                                    setCircuit(null);
                                                    onNotice?.("已解除熔断，建议先点「验证登录」确认小号状态");
                                                }}
                                                className="shrink-0 rounded-lg bg-white px-2 py-1 text-[11px] font-medium"
                                                style={{ color: "#7c4e18" }}
                                            >
                                                解除
                                            </button>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>

                        {/* 虚拟小红书 */}
                        <div>
                            <div className="mb-2 px-1 text-[11px] font-medium tracking-wide" style={{ color: JOURNAL.inkMuted }}>
                                虚拟小红书
                            </div>
                            <div className="space-y-2.5">
                                <MenuToggleRow
                                    label="对爱人隐藏虚拟小红书"
                                    desc="开启真实小红书后，在爱人的记忆与上下文中不再注入虚拟小红书内容，避免真假两套让 TA 搞混"
                                    checked={hideFromPartner}
                                    onChange={(v) => {
                                        setHideFromPartner(v);
                                        setVirtualXhsHiddenFromPartner(v);
                                        onNotice?.(v ? "已对爱人隐藏虚拟小红书" : "已恢复向爱人注入虚拟小红书");
                                    }}
                                />
                                <MenuToggleRow
                                    label="同时隐藏桌面虚拟小红书图标"
                                    desc="只影响桌面图标显示，不会删除原有数据，随时可打开恢复"
                                    checked={hideDesktopIcon}
                                    onChange={(v) => {
                                        setHideDesktopIcon(v);
                                        setVirtualXhsHidden(v);
                                    }}
                                />
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </PageShell>
    );
}
