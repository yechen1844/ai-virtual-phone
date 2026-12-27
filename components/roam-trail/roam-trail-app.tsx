"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
    Bookmark,
    CheckCircle2,
    ChevronDown,
    ChevronUp,
    Compass,
    ExternalLink,
    Heart,
    MessageCircle,
    Play,
    RefreshCw,
    Search,
    Send,
    Settings,
    Sparkles,
    Square,
    Trash2,
    AlertTriangle,
    EyeOff,
    Eye,
} from "lucide-react";
import {
    PageShell,
    GlassCard,
    MenuToggleRow,
    SectionLabel,
    EmptyState,
    Avatar,
    Badge,
    Button,
} from "@/components/ui";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import {
    ROAM_TRAIL_UPDATED_EVENT,
    clearRoamTrailEntries,
    deleteRoamTrailRun,
    getRoamPlatformLabel,
    groupRoamTrailRuns,
    isVirtualXhsHidden,
    isVirtualXhsHiddenFromPartner,
    loadRoamTrailEntries,
    setVirtualXhsHidden,
    setVirtualXhsHiddenFromPartner,
    type RoamTrailActionKind,
    type RoamTrailRunCard,
} from "@/lib/roam-trail-storage";
import {
    XHS_LITE_CONFIG_CHANGED_EVENT,
    checkXhsLiteLogin,
    clearXhsLiteCircuit,
    loadXhsLiteCircuit,
    loadXhsLiteConfig,
    saveXhsLiteConfig,
    type XhsLiteConfig,
} from "@/lib/xhs-lite/client";
import { runXhsRoamSession } from "@/lib/xhs-roam-runner";

type TabId = "trail" | "settings";
type OriginFilter = "all" | "roam" | "chat";

function formatShortTime(tsMs: number): string {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
    const d = new Date(tsMs);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function StepIcon({ kind }: { kind: RoamTrailActionKind }) {
    switch (kind) {
        case "search": return <Search size={13} strokeWidth={1.8} />;
        case "browse": return <Compass size={13} strokeWidth={1.8} />;
        case "detail": return <ExternalLink size={13} strokeWidth={1.8} />;
        case "like": return <Heart size={13} strokeWidth={1.8} />;
        case "favorite": return <Bookmark size={13} strokeWidth={1.8} />;
        case "share": return <Send size={13} strokeWidth={1.8} />;
        case "message": return <MessageCircle size={13} strokeWidth={1.8} />;
        case "thought": return <Sparkles size={13} strokeWidth={1.8} />;
        default: return <Compass size={13} strokeWidth={1.8} />;
    }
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
    const [selectedCharId, setSelectedCharId] = useState<string>("");
    const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
    const [searchText, setSearchText] = useState("");
    const [entriesVersion, setEntriesVersion] = useState(0);
    const [expandedRunKeys, setExpandedRunKeys] = useState<Record<string, boolean>>({});

    // 漫游运行态
    const [roaming, setRoaming] = useState(false);
    const [roamStatus, setRoamStatus] = useState("");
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
        if (!selectedCharId && list.length > 0) {
            setSelectedCharId(list[0].id);
        }
    }, [visible, selectedCharId]);

    useEffect(() => {
        const onTrailUpdated = () => setEntriesVersion(v => v + 1);
        const onCfgUpdated = () => {
            setXhsCfg(loadXhsLiteConfig());
            setCircuit(loadXhsLiteCircuit());
        };
        window.addEventListener(ROAM_TRAIL_UPDATED_EVENT, onTrailUpdated);
        window.addEventListener(XHS_LITE_CONFIG_CHANGED_EVENT, onCfgUpdated);
        return () => {
            window.removeEventListener(ROAM_TRAIL_UPDATED_EVENT, onTrailUpdated);
            window.removeEventListener(XHS_LITE_CONFIG_CHANGED_EVENT, onCfgUpdated);
        };
    }, []);

    useEffect(() => {
        onBusyChange?.(roaming);
    }, [roaming, onBusyChange]);

    const selectedChar = characters.find(c => c.id === selectedCharId) || null;

    const runCards = useMemo<RoamTrailRunCard[]>(() => {
        void entriesVersion;
        if (!selectedCharId) return [];
        const raw = loadRoamTrailEntries(selectedCharId);
        let cards = groupRoamTrailRuns(raw);
        if (originFilter !== "all") {
            cards = cards.filter(c => c.origin === originFilter);
        }
        const kw = searchText.trim().toLowerCase();
        if (kw) {
            cards = cards.filter(c => {
                const hay = [
                    ...c.steps.map(s => `${s.summary} ${s.thought || ""} ${s.keyword || ""} ${s.messageText || ""} ${(s.notes || []).map(n => `${n.title} ${n.author || ""}`).join(" ")}`),
                ].join(" ").toLowerCase();
                return hay.includes(kw);
            });
        }
        return cards;
    }, [selectedCharId, originFilter, searchText, entriesVersion]);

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
        setRoamStatus("准备出发…");
        try {
            const res = await runXhsRoamSession({
                characterId: selectedChar.id,
                signal: ctrl.signal,
                onProgress: (ev) => setRoamStatus(ev.status),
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
            setRoamStatus("");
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

    return (
        <PageShell
            title="漫游轨迹"
            onBack={onClose}
            rightAction={
                <button
                    type="button"
                    onClick={() => setTab(t => (t === "trail" ? "settings" : "trail"))}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/[0.04] text-[var(--c-text,#111827)] active:scale-95"
                    aria-label={tab === "trail" ? "打开设置" : "返回轨迹"}
                >
                    {tab === "trail" ? <Settings size={16} strokeWidth={1.8} /> : <Compass size={16} strokeWidth={1.8} />}
                </button>
            }
        >
            <div className="space-y-4 pb-10">
            {/* 顶部 Tab */}
            <div className="flex gap-2 rounded-2xl bg-black/[0.04] p-1">
                <button
                    type="button"
                    onClick={() => setTab("trail")}
                    className={`flex-1 rounded-xl py-1.5 text-xs font-medium transition-colors ${
                        tab === "trail" ? "bg-white text-[var(--c-text,#111827)] shadow-sm" : "text-[var(--c-text-muted,#6b7280)]"
                    }`}
                >
                    轨迹
                </button>
                <button
                    type="button"
                    onClick={() => setTab("settings")}
                    className={`flex-1 rounded-xl py-1.5 text-xs font-medium transition-colors ${
                        tab === "settings" ? "bg-white text-[var(--c-text,#111827)] shadow-sm" : "text-[var(--c-text-muted,#6b7280)]"
                    }`}
                >
                    设置
                </button>
            </div>

            {tab === "trail" ? (
                <>
                    {/* 角色选择 */}
                    {characters.length > 0 && (
                        <div className="flex gap-2 overflow-x-auto pb-1">
                            {characters.map(c => {
                                const active = c.id === selectedCharId;
                                return (
                                    <button
                                        key={c.id}
                                        type="button"
                                        onClick={() => setSelectedCharId(c.id)}
                                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs transition-colors ${
                                            active
                                                ? "bg-[var(--c-icon-rose,#e11d48)] text-white font-medium"
                                                : "bg-black/[0.04] text-[var(--c-text,#111827)]"
                                        }`}
                                    >
                                        <Avatar src={c.avatar || undefined} name={c.name} size="sm" />
                                        <span>{c.name}</span>
                                    </button>
                                );
                            })}
                        </div>
                    )}

                    {/* 去逛逛操作条 */}
                    <GlassCard className="p-3.5">
                        <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                                <div className="text-sm font-medium text-[var(--c-text,#111827)]">
                                    {roaming ? `${selectedChar?.name || "TA"} 正在逛小红书` : `让 ${selectedChar?.name || "TA"} 去逛逛`}
                                </div>
                                <div className="mt-0.5 truncate text-xs text-[var(--c-text-muted,#6b7280)]">
                                    {roaming
                                        ? roamStatus || "顺着自己的想法浏览中…"
                                        : (xhsCfg.enabled ? "沿用主聊天预设与记忆，由 TA 自己决定怎么逛、何时写念头" : "尚未开启真实小红书，先去「设置」配置小号")}
                                </div>
                            </div>
                            {roaming ? (
                                <Button variant="outline" onClick={handleStopRoam} className="!shrink-0 !px-3 !py-1.5 !text-xs">
                                    <Square size={12} strokeWidth={2} />
                                    <span>停止</span>
                                </Button>
                            ) : (
                                <Button variant="primary" onClick={handleStartRoam} className="!shrink-0 !px-3 !py-1.5 !text-xs">
                                    <Play size={12} strokeWidth={2} />
                                    <span>去逛逛</span>
                                </Button>
                            )}
                        </div>
                    </GlassCard>

                    {/* 熔断提示 */}
                    {circuit && circuitMinutesLeft > 0 && (
                        <div className="flex items-start gap-2 rounded-2xl bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800">
                            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                            <span>{circuit.reason}（约剩余 {circuitMinutesLeft} 分钟，可到「设置」手动解除）</span>
                        </div>
                    )}

                    {/* 筛选与搜索 */}
                    <div className="flex items-center gap-2">
                        <div className="flex shrink-0 gap-1 rounded-xl bg-black/[0.04] p-0.5 text-[11px]">
                            {(["all", "roam", "chat"] as OriginFilter[]).map(key => (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => setOriginFilter(key)}
                                    className={`rounded-lg px-2.5 py-1 ${
                                        originFilter === key ? "bg-white text-[var(--c-text,#111827)] font-medium shadow-sm" : "text-[var(--c-text-muted,#6b7280)]"
                                    }`}
                                >
                                    {key === "all" ? "全部" : key === "roam" ? "漫游" : "聊天时逛的"}
                                </button>
                            ))}
                        </div>
                        <div className="relative min-w-0 flex-1">
                            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--c-text-muted,#6b7280)]" />
                            <input
                                value={searchText}
                                onChange={(e) => setSearchText(e.target.value)}
                                placeholder="搜念头、关键词或帖子…"
                                className="w-full rounded-xl bg-black/[0.04] py-1.5 pl-7 pr-2.5 text-xs text-[var(--c-text,#111827)] outline-none placeholder:text-[var(--c-text-muted,#9ca3af)]"
                            />
                        </div>
                        {runCards.length > 0 && (
                            <button
                                type="button"
                                onClick={handleClearChar}
                                className="shrink-0 rounded-xl bg-black/[0.04] p-1.5 text-[var(--c-text-muted,#6b7280)]"
                                title="清空当前角色轨迹"
                            >
                                <Trash2 size={14} />
                            </button>
                        )}
                    </div>

                    {/* 漫游卡片列表（不使用 backdrop-filter 以保障滚动流畅） */}
                    {runCards.length === 0 ? (
                        <EmptyState
                            icon={Compass}
                            message="还没有漫游轨迹。点击上方「去逛逛」，或在聊天里和 TA 聊聊小红书，TA 看过的帖子和念头会记录在这里。"
                        />
                    ) : (
                        <div className="space-y-3">
                            {runCards.map(card => {
                                const actionSteps = card.steps.filter(s => s.kind !== "thought");
                                const expanded = expandedRunKeys[card.runKey] ?? (card.origin === "roam" && actionSteps.length <= 6);
                                return (
                                    <div
                                        key={card.runKey}
                                        className="rounded-2xl border border-black/[0.06] bg-white p-3.5 shadow-[0_1px_4px_rgba(0,0,0,0.03)]"
                                    >
                                        {/* 头部 */}
                                        <div className="flex items-center justify-between gap-2">
                                            <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                                                <span>{formatShortTime(card.endedAtMs)}</span>
                                                <span>·</span>
                                                <span>{getRoamPlatformLabel(card.platform)}</span>
                                                <Badge variant={card.origin === "roam" ? "default" : "muted"}>
                                                    {card.origin === "roam" ? "漫游" : "聊天时逛的"}
                                                </Badge>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => deleteRoamTrailRun(card.runId || card.steps[0].id)}
                                                className="rounded-lg p-1 text-[var(--c-text-muted,#9ca3af)] hover:text-red-500"
                                                title="删除这条记录"
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </div>

                                        {/* 爱人写下的念头 */}
                                        {card.thoughts.length > 0 && (
                                            <div className="mt-2.5 space-y-1.5">
                                                {card.thoughts.map(t => (
                                                    <p
                                                        key={t.id}
                                                        className="rounded-xl bg-rose-50/70 px-3 py-2 text-[13px] leading-relaxed text-[var(--c-text,#1f2937)] whitespace-pre-wrap"
                                                    >
                                                        {t.thought}
                                                    </p>
                                                ))}
                                            </div>
                                        )}

                                        {/* 分享 & 主动消息徽章 */}
                                        {(card.shares.length > 0 || card.messages.length > 0) && (
                                            <div className="mt-2 flex flex-wrap gap-1.5">
                                                {card.shares.map(sh => (
                                                    <span
                                                        key={sh.id}
                                                        className="inline-flex items-center gap-1 rounded-full bg-rose-500/10 px-2.5 py-0.5 text-[11px] text-rose-700"
                                                    >
                                                        <Send size={10} />
                                                        已分享 {sh.notes?.[0]?.title ? `《${sh.notes[0].title}》` : "帖子"}
                                                    </span>
                                                ))}
                                                {card.messages.map(m => (
                                                    <span
                                                        key={m.id}
                                                        className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-[11px] text-emerald-700"
                                                    >
                                                        <MessageCircle size={10} />
                                                        主动发了：{m.messageText ? m.messageText.slice(0, 24) : "消息"}
                                                    </span>
                                                ))}
                                            </div>
                                        )}

                                        {/* 按顺序展开每一步（换词重搜全部保留） */}
                                        {actionSteps.length > 0 && (
                                            <div className="mt-2.5 border-t border-black/[0.05] pt-2">
                                                <button
                                                    type="button"
                                                    onClick={() => setExpandedRunKeys(prev => ({ ...prev, [card.runKey]: !expanded }))}
                                                    className="flex w-full items-center justify-between text-xs text-[var(--c-text-muted,#6b7280)]"
                                                >
                                                    <span>这次逛了 {actionSteps.length} 步</span>
                                                    {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                                </button>

                                                {expanded && (
                                                    <div className="mt-2 space-y-2">
                                                        {actionSteps.map((step, idx) => (
                                                            <div key={step.id} className="rounded-xl bg-black/[0.025] px-2.5 py-2 text-xs">
                                                                <div className="flex items-center gap-1.5 text-[var(--c-text,#111827)]">
                                                                    <span className="text-[var(--c-text-muted,#9ca3af)]">{idx + 1}.</span>
                                                                    <span className="text-rose-500"><StepIcon kind={step.kind} /></span>
                                                                    <span className="font-medium">{step.summary}</span>
                                                                </div>
                                                                {step.kind === "message" && step.messageText && (
                                                                    <div className="mt-1 pl-5 text-[12px] text-[var(--c-text-muted,#4b5563)]">
                                                                        “{step.messageText}”
                                                                    </div>
                                                                )}
                                                                {step.notes && step.notes.length > 0 && (step.kind === "detail" || step.kind === "like" || step.kind === "favorite" || step.kind === "share") && (
                                                                    <div className="mt-1.5 space-y-1 pl-5">
                                                                        {step.notes.map(note => (
                                                                            <div
                                                                                key={`${step.id}_${note.noteId}`}
                                                                                className="flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 border border-black/[0.05]"
                                                                            >
                                                                                {note.coverUrl && (
                                                                                    <img
                                                                                        src={note.coverUrl}
                                                                                        alt=""
                                                                                        referrerPolicy="no-referrer"
                                                                                        className="h-9 w-9 shrink-0 rounded-md object-cover bg-black/5"
                                                                                    />
                                                                                )}
                                                                                <div className="min-w-0 flex-1">
                                                                                    <div className="truncate text-[12px] font-medium text-[var(--c-text,#111827)]">
                                                                                        {note.title}
                                                                                    </div>
                                                                                    <div className="truncate text-[10px] text-[var(--c-text-muted,#6b7280)]">
                                                                                        {note.author || "小红书用户"}{note.likes ? ` · ${note.likes}赞` : ""}
                                                                                    </div>
                                                                                </div>
                                                                                {note.noteUrl && (
                                                                                    <a
                                                                                        href={note.noteUrl}
                                                                                        target="_blank"
                                                                                        rel="noreferrer noopener"
                                                                                        className="shrink-0 rounded-md bg-rose-50 px-2 py-1 text-[10px] text-rose-600"
                                                                                    >
                                                                                        原帖
                                                                                    </a>
                                                                                )}
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                )}
                                                                {step.notes && step.notes.length > 0 && (step.kind === "browse" || step.kind === "search") && (
                                                                    <div className="mt-1 flex flex-wrap gap-1 pl-5">
                                                                        {step.notes.slice(0, 6).map(note => (
                                                                            note.noteUrl ? (
                                                                                <a
                                                                                    key={`${step.id}_${note.noteId}`}
                                                                                    href={note.noteUrl}
                                                                                    target="_blank"
                                                                                    rel="noreferrer noopener"
                                                                                    className="max-w-[180px] truncate rounded-md bg-white px-2 py-0.5 text-[10px] text-[var(--c-text-muted,#4b5563)] border border-black/[0.05]"
                                                                                >
                                                                                    {note.title}
                                                                                </a>
                                                                            ) : (
                                                                                <span
                                                                                    key={`${step.id}_${note.noteId}`}
                                                                                    className="max-w-[180px] truncate rounded-md bg-white px-2 py-0.5 text-[10px] text-[var(--c-text-muted,#4b5563)] border border-black/[0.05]"
                                                                                >
                                                                                    {note.title}
                                                                                </span>
                                                                            )
                                                                        ))}
                                                                        {step.notes.length > 6 && (
                                                                            <span className="text-[10px] text-[var(--c-text-muted,#9ca3af)]">
                                                                                等 {step.notes.length} 篇
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        ))}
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
                <>
                    <div>
                        <SectionLabel>真实小红书连接</SectionLabel>
                        <div className="space-y-2">
                            <MenuToggleRow
                                label="开启真实小红书漫游"
                                desc="开启后，爱人在聊天里可以展开并使用小红书工具，也能在漫游轨迹里逛"
                                checked={xhsCfg.enabled}
                                onChange={(v) => updateXhsCfg({ enabled: v })}
                            />
                            <GlassCard className="p-3.5 space-y-3">
                                <div>
                                    <div className="mb-1 flex items-center justify-between text-xs">
                                        <span className="font-medium text-[var(--c-text,#111827)]">小红书小号 Cookie</span>
                                        <button
                                            type="button"
                                            onClick={() => setShowCookie(s => !s)}
                                            className="inline-flex items-center gap-1 text-[11px] text-[var(--c-text-muted,#6b7280)]"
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
                                        style={showCookie ? undefined : ({ WebkitTextSecurity: "disc" } as React.CSSProperties)}
                                        className="w-full rounded-xl bg-black/[0.04] p-2.5 text-xs outline-none placeholder:text-[var(--c-text-muted,#9ca3af)]"
                                    />
                                    <p className="mt-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                                        仅开放浏览、搜索、详情、点赞与收藏，不会发帖也不会在外部评论。请务必使用小号。
                                    </p>
                                </div>

                                <div className="grid grid-cols-2 gap-2">
                                    <div>
                                        <div className="mb-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">平台</div>
                                        <select
                                            value={xhsCfg.platform}
                                            onChange={(e) => updateXhsCfg({ platform: e.target.value as XhsLiteConfig["platform"] })}
                                            className="w-full rounded-xl bg-black/[0.04] px-2.5 py-1.5 text-xs outline-none"
                                        >
                                            <option value="auto">自动识别</option>
                                            <option value="xhs">小红书 (xiaohongshu.com)</option>
                                            <option value="rednote">RedNote (rednote.com)</option>
                                        </select>
                                    </div>
                                    <div>
                                        <div className="mb-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">自定义后端（选填）</div>
                                        <input
                                            value={xhsCfg.customServerUrl}
                                            onChange={(e) => updateXhsCfg({ customServerUrl: e.target.value })}
                                            placeholder="留空默认 /api/xhs-lite"
                                            className="w-full rounded-xl bg-black/[0.04] px-2.5 py-1.5 text-xs outline-none placeholder:text-[var(--c-text-muted,#9ca3af)]"
                                        />
                                    </div>
                                </div>

                                <div className="flex items-center justify-between gap-2 pt-1">
                                    <div className="min-w-0 truncate text-xs text-[var(--c-text-muted,#6b7280)]">
                                        {xhsCfg.loggedInNickname ? (
                                            <span className="inline-flex items-center gap-1 text-emerald-700">
                                                <CheckCircle2 size={13} />
                                                已验证：{xhsCfg.loggedInNickname}
                                            </span>
                                        ) : "尚未验证登录状态"}
                                    </div>
                                    <Button variant="primary" disabled={checkingLogin} onClick={handleCheckLogin} className="!shrink-0 !px-3 !py-1.5 !text-xs">
                                        <RefreshCw size={12} className={checkingLogin ? "animate-spin" : ""} />
                                        <span>{checkingLogin ? "验证中…" : "验证登录"}</span>
                                    </Button>
                                </div>

                                {circuit && (
                                    <div className="flex items-center justify-between gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-800">
                                        <span className="min-w-0">{circuit.reason}</span>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                clearXhsLiteCircuit();
                                                setCircuit(null);
                                                onNotice?.("已解除熔断，建议先点「验证登录」确认小号状态");
                                            }}
                                            className="shrink-0 rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-amber-900"
                                        >
                                            解除
                                        </button>
                                    </div>
                                )}
                            </GlassCard>
                        </div>
                    </div>

                    <div>
                        <SectionLabel>虚拟小红书</SectionLabel>
                        <div className="space-y-2">
                            <MenuToggleRow
                                label="对爱人隐藏虚拟小红书"
                                desc="开启真实小红书后，在爱人的记忆与上下文中不再注入虚拟小红书内容，避免真假两套小红书让 TA 搞混"
                                checked={hideFromPartner}
                                onChange={(v) => {
                                    setHideFromPartner(v);
                                    setVirtualXhsHiddenFromPartner(v);
                                    onNotice?.(v ? "已对爱人隐藏虚拟小红书" : "已恢复向爱人注入虚拟小红书");
                                }}
                            />
                            <MenuToggleRow
                                label="同时隐藏桌面虚拟小红书图标"
                                desc="只影响你桌面上的图标显示，不会删除原有数据，随时可打开恢复"
                                checked={hideDesktopIcon}
                                onChange={(v) => {
                                    setHideDesktopIcon(v);
                                    setVirtualXhsHidden(v);
                                }}
                            />
                        </div>
                    </div>
                </>
            )}
            </div>
        </PageShell>
    );
}
