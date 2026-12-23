"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpenIcon,
  PaintBrushIcon,
  PaperAirplaneIcon,
  StarIcon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/solid";
import { StarIcon as StarOutlineIcon } from "@heroicons/react/24/outline";

/* 三条粗横条的实心菜单图标，与实心图标集的笔画粗细一致 */
function SolidMenuIcon({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="3" y="4.6" width="18" height="2.8" />
      <rect x="3" y="10.6" width="18" height="2.8" />
      <rect x="3" y="16.6" width="18" height="2.8" />
    </svg>
  );
}

/* 粗笔画「‹」返回图标，笔画粗细与菜单横条一致 */
function SolidBackIcon({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M15 5 L8 12 L15 19"
        stroke="currentColor"
        strokeWidth={2.8}
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}
import CSSSchemeBar from "@/components/ui/css-scheme-picker";
import { Avatar } from "@/components/ui/primitives";
import { StoryHtmlRenderer } from "@/components/ui/story-html-renderer";
import { loadCharacters } from "@/lib/character-storage";
import { recordCharacterActivity } from "@/lib/complex-memory/guard";
import { resolveUserIdentity } from "@/lib/settings-storage";
import {
  generateStoryCompletion,
  getStoryRenderSignature,
  rebuildStorySessionRenderCache,
  renderStoryPartial,
} from "@/lib/story-engine";
import {
  addStoryFavorite,
  createOrGetStorySession,
  createStorySession,
  deleteStoryMessage,
  deleteStoryMessagesFrom,
  deleteStorySession,
  editStoryMessage,
  forkStorySession,
  getStorySessionById,
  hydrateStoryStorage,
  isExtraStorySession,
  isStoryMessageFavorited,
  loadStoryFavorites,
  loadStoryMessages,
  loadStorySessions,
  pushStoryMessage,
  removeStoryFavorite,
  removeStoryFavoriteByMessage,
  setPrimaryMainStorySession,
  toggleStorySessionFavorite,
  type StoryFavoriteItem,
  type StoryMessage,
  type StorySession,
  type StorySessionMode,
  updateStorySession,
} from "@/lib/story-storage";
import {
  addFavoriteToReadingShelf,
  addStoryToReadingShelf,
  buildStoryExcerpt,
  exportStoryFavoriteFile,
  exportStorySessionFile,
  extractCleanStoryText,
  getStorySessionDisplayLabel,
  resolveStoryMessageRenderedText,
  type StoryExportFormat,
  type StoryExportOptions,
  type StoryRenderContext,
} from "@/lib/story-export";
import {
  StoryExportModal,
  StoryForkModal,
  StoryNewSessionModal,
  StoryRenameModal,
  StoryShelfModal,
} from "./story-modals";
import { loadBindingConfig, loadPresets, resolveBinding } from "@/lib/settings-storage";
import { SessionCustomCSS } from "@/components/ui/session-custom-css";
import { STORY_CSS_EXAMPLE } from "@/lib/css-examples";
import { applyEditOutputRegex } from "@/lib/llm-prompt-assembler";
import { MacroEngine } from "@/lib/macro-engine";
import { cleanStreamText, createStreamPreviewThrottle } from "@/lib/stream-preview";
import { parseStoryStreamPreview } from "@/lib/story-parser";

type StoryAppProps = {
  onClose: () => void;
};

type StoryGenerationRun = {
  runId: string;
  controller: AbortController;
};

const activeStoryGenerationRuns = new Map<string, StoryGenerationRun>();

function createStoryGenerationRun(sessionId: string): StoryGenerationRun {
  activeStoryGenerationRuns.get(sessionId)?.controller.abort();
  const run = {
    runId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    controller: new AbortController(),
  };
  activeStoryGenerationRuns.set(sessionId, run);
  return run;
}

function isStoryGenerationRunActive(sessionId: string, runId: string): boolean {
  const run = activeStoryGenerationRuns.get(sessionId);
  return Boolean(run && run.runId === runId && !run.controller.signal.aborted);
}

function finishStoryGenerationRun(sessionId: string, runId: string): boolean {
  const run = activeStoryGenerationRuns.get(sessionId);
  if (!run || run.runId !== runId) return false;
  activeStoryGenerationRuns.delete(sessionId);
  return true;
}

function cancelStoryGenerationRun(sessionId: string): boolean {
  const run = activeStoryGenerationRuns.get(sessionId);
  if (!run) return false;
  run.controller.abort();
  activeStoryGenerationRuns.delete(sessionId);
  return true;
}

function isAbortLikeError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error) return error.name === "AbortError" || /aborted|abort/i.test(error.message);
  return false;
}

function formatStoryTime(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const CSS_EXAMPLE = STORY_CSS_EXAMPLE;
const STORY_THEMES = [
  { id: "paper", color: "#94a3b8", name: "纸白" },
  { id: "warm", color: "#b89870", name: "手账" },
  { id: "night", color: "#3a4560", name: "夜读" },
  { id: "ink", color: "#1a1a1a", name: "水墨" },
  { id: "rose", color: "#d4889a", name: "玫瑰" },
  { id: "sage", color: "#7a9a6a", name: "青苔" },
] as const;

function getStoryPreview(messages: StoryMessage[]): string {
  const last = messages[messages.length - 1];
  if (!last) return "从这里开始新的剧情。";
  const source = last.renderedContent || last.rawContent || "";
  // Strip HTML tags and collapse whitespace for preview text
  const text = source.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 60) || "继续上次的场景。";
}

function resizeStoryComposerTextarea(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 120) + "px";
}

type StoryComposerAppendRequest = {
  id: number;
  text: string;
};

const STORY_GENERATION_STATUS = ["整理场景", "续写剧情", "打磨对白", "写入故事"];
const STORY_INITIAL_LOAD = 10;
const STORY_LOAD_MORE_COUNT = 10;

function StoryGeneratingIndicator({
  characterName,
  avatar,
}: {
  characterName: string;
  avatar?: string;
}) {
  const [statusIndex, setStatusIndex] = useState(0);
  const status = STORY_GENERATION_STATUS[statusIndex % STORY_GENERATION_STATUS.length];

  useEffect(() => {
    const timer = window.setInterval(() => {
      setStatusIndex((index) => (index + 1) % STORY_GENERATION_STATUS.length);
    }, 1400);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <article className="story-row" data-role="assistant">
      <div className="story-msg-head">
        <div className="story-avatar-wrap">
          <Avatar src={avatar || undefined} name={characterName} size="md" />
        </div>
        <div className="story-msg-meta">
          <span className="story-msg-name">{characterName}</span>
          <span className="story-msg-time story-generating-head">{status}</span>
        </div>
      </div>
      <div className="story-bubble-wrap">
        <div className="story-bubble story-generating-bubble" aria-label="正在生成剧情">
          <span className="story-generating-copy">{status}</span>
          <span className="story-generating-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
      </div>
    </article>
  );
}

/** 流式生成中的实时预览气泡：正文边生成边追加，落库后由正式消息接管。 */
function StoryStreamingBubble({
  characterName,
  avatar,
  text,
  rendered,
}: {
  characterName: string;
  avatar?: string;
  text: string;
  rendered?: boolean;
}) {
  return (
    <article className="story-row" data-role="assistant">
      <div className="story-msg-head">
        <div className="story-avatar-wrap">
          <Avatar src={avatar || undefined} name={characterName} size="md" />
        </div>
        <div className="story-msg-meta">
          <span className="story-msg-name">{characterName}</span>
          <span className="story-msg-time story-generating-head">续写中</span>
        </div>
      </div>
      <div className="story-bubble-wrap">
        <div className="story-bubble story-streaming-bubble" aria-label="正在流式生成剧情">
          {rendered ? (
            <StoryHtmlRenderer
              content={text}
              messageId="story-stream-preview"
              serifIframeFallback
            />
          ) : (
            <div className="story-stream-text">{text}</div>
          )}
        </div>
      </div>
    </article>
  );
}

const StoryComposer = memo(function StoryComposer({
  characterName,
  isGenerating,
  appendRequest,
  onSend,
  onStop,
}: {
  characterName: string;
  isGenerating: boolean;
  appendRequest: StoryComposerAppendRequest | null;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastAppendIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (!appendRequest || appendRequest.id === lastAppendIdRef.current) return;
    lastAppendIdRef.current = appendRequest.id;
    setDraft(prev => prev + appendRequest.text);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      resizeStoryComposerTextarea(textarea);
      textarea.focus();
    });
  }, [appendRequest]);

  const submit = () => {
    if (isGenerating) {
      onStop();
      return;
    }
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (textarea) resizeStoryComposerTextarea(textarea);
    });
    onSend(text);
  };

  return (
    <div className="story-composer">
      <textarea
        ref={textareaRef}
        rows={1}
        value={draft}
        onFocus={(event) => resizeStoryComposerTextarea(event.currentTarget)}
        onChange={(event) => {
          setDraft(event.target.value);
          resizeStoryComposerTextarea(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
        placeholder={`以你和“${characterName}”为主角继续这一段剧情……`}
      />
      <button
        className={`story-send-btn${isGenerating ? " is-generating" : ""}`}
        onClick={submit}
        aria-label={isGenerating ? "停止剧情生成" : "发送剧情输入"}
        title={isGenerating ? "停止剧情生成" : "发送剧情输入"}
        disabled={!isGenerating && !draft.trim()}
      >
        {isGenerating ? <StopIcon width={17} height={17} /> : <PaperAirplaneIcon width={17} height={17} className="story-send-icon" />}
      </button>
    </div>
  );
});

export function StoryApp({ onClose }: StoryAppProps) {
  const [ready, setReady] = useState(false);
  const [, setStorageVersion] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeCharacterId, setActiveCharacterId] = useState<string>("");
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [messages, setMessages] = useState<StoryMessage[]>([]);
  const [visibleMessageCount, setVisibleMessageCount] = useState(STORY_INITIAL_LOAD);
  const [composerAppendRequest, setComposerAppendRequest] = useState<StoryComposerAppendRequest | null>(null);
  const [customCssDraft, setCustomCssDraft] = useState("");
  const [foldTagsDraft, setFoldTagsDraft] = useState("");
  const [contextExcludedTagsDraft, setContextExcludedTagsDraft] = useState("");
  // 生成状态按会话记录：避免在 A 会话生成时切到 B 会话也显示"正在生成"
  const [generatingSessionIds, setGeneratingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  // 流式生成预览：累积增量 + 节流正则渲染后的内容（仅当前会话生成期间有值）
  const [streamPreview, setStreamPreview] = useState<{ text: string; rendered: boolean } | null>(null);
  const streamAccumRef = useRef("");
  const streamParseFrameRef = useRef(0);
  const streamThrottleRef = useRef(createStreamPreviewThrottle(140));
  // 抽屉滑动手势用 ref 而不是 state：手指按住时 touchmove 每帧都在触发，
  // 逐帧 setState 会让整个剧情页以事件频率重渲染（iOS 上拉到顶/底按住不动时
  // 表现为持续的重排/闪烁）
  const dragStartXRef = useRef<number | null>(null);
  const dragDeltaXRef = useRef(0);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [contextMenuPoint, setContextMenuPoint] = useState<{ x: number; y: number } | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [cssModalOpen, setCssModalOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"sessions" | "favorites" | "settings">("sessions");
  const [favScopeFilter, setFavScopeFilter] = useState<"all" | "sessions" | "messages">("all");
  const [favModeFilter, setFavModeFilter] = useState<"all" | "main" | "extra">("all");
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);
  const [newSessionModalMode, setNewSessionModalMode] = useState<StorySessionMode | null>(null);
  const [forkTarget, setForkTarget] = useState<{ messageId: string; floorNumber: number } | null>(null);
  const [renameTarget, setRenameTarget] = useState<StorySession | null>(null);
  const [exportModal, setExportModal] = useState<
    { kind: "session" } | { kind: "favorite"; favorite: StoryFavoriteItem } | null
  >(null);
  const [shelfModal, setShelfModal] = useState<
    { kind: "session" } | { kind: "favorite"; favorite: StoryFavoriteItem } | null
  >(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const shellInnerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef("");
  const cacheRefreshKeyRef = useRef<string | null>(null);
  const composerAppendIdRef = useRef(0);
  const loadMoreRestoreRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggeredRef = useRef(false);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);

  const characters = useMemo(() => loadCharacters(), []);
  const userIdentity = useMemo(
    () => resolveUserIdentity(activeCharacterId, "story") ?? resolveUserIdentity(activeCharacterId) ?? resolveUserIdentity(),
    [activeCharacterId]
  );
  const currentCharacter = useMemo(
    () => characters.find((character) => character.id === activeCharacterId) || null,
    [characters, activeCharacterId]
  );
  const sessions = loadStorySessions();
  const characterSessions = useMemo(
    () => sessions.filter((session) => session.characterId === activeCharacterId),
    [sessions, activeCharacterId]
  );
  const mainCharacterSessions = useMemo(() => {
    const list = characterSessions.filter((s) => !isExtraStorySession(s));
    const roots = list.filter((s) => !s.parentSessionId || !list.some((p) => p.id === s.parentSessionId));
    const ordered: Array<{ session: StorySession; isBranch: boolean }> = [];
    for (const root of roots) {
      ordered.push({ session: root, isBranch: false });
      const children = list.filter((s) => s.rootSessionId === root.id && s.id !== root.id);
      for (const child of children) ordered.push({ session: child, isBranch: true });
    }
    return ordered;
  }, [characterSessions]);
  const extraCharacterSessions = useMemo(() => {
    const list = characterSessions.filter((s) => isExtraStorySession(s));
    const idSet = new Set(list.map((s) => s.id));
    const roots = list.filter((s) => !s.parentSessionId || !idSet.has(s.parentSessionId));
    const ordered: Array<{ session: StorySession; isBranch: boolean }> = [];
    for (const root of roots) {
      ordered.push({ session: root, isBranch: false });
      const children = list.filter((s) => s.parentSessionId && idSet.has(s.parentSessionId) && s.rootSessionId === root.id && s.id !== root.id);
      for (const child of children) ordered.push({ session: child, isBranch: true });
    }
    return ordered;
  }, [characterSessions]);
  const branchesByMessageId = useMemo(() => {
    const map = new Map<string, StorySession[]>();
    for (const session of characterSessions) {
      if (session.parentSessionId === activeSessionId && session.forkFromMessageId) {
        const list = map.get(session.forkFromMessageId) || [];
        list.push(session);
        map.set(session.forkFromMessageId, list);
      }
    }
    return map;
  }, [characterSessions, activeSessionId]);
  const allFavorites = loadStoryFavorites();
  const filteredFavoriteSessions = useMemo(() => {
    if (favScopeFilter === "messages") return [];
    return sessions.filter((s) => {
      if (!s.isFavorite) return false;
      const extra = isExtraStorySession(s);
      if (favModeFilter === "main" && extra) return false;
      if (favModeFilter === "extra" && !extra) return false;
      return true;
    });
  }, [sessions, favScopeFilter, favModeFilter]);
  const filteredFavoriteMessages = useMemo(() => {
    if (favScopeFilter === "sessions") return [];
    return allFavorites.filter((fav) => {
      const extra = Boolean(fav.isExtraSnapshot);
      if (favModeFilter === "main" && extra) return false;
      if (favModeFilter === "extra" && !extra) return false;
      return true;
    });
  }, [allFavorites, favScopeFilter, favModeFilter]);
  const currentSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId) || null,
    [sessions, activeSessionId]
  );
  const currentSessionIsExtra = isExtraStorySession(currentSession);
  const uiPrefs = currentSession?.uiPrefs || {};
  const isGenerating = Boolean(activeSessionId) && generatingSessionIds.has(activeSessionId);

  const showToast = useCallback((text: string) => {
    setToastText(text);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastText(null);
      toastTimerRef.current = null;
    }, 2400);
  }, []);

  /** 结束流式预览：取消未执行的帧回调，清空累积与显示。 */
  const clearStreamPreview = useCallback(() => {
    if (streamParseFrameRef.current) {
      cancelAnimationFrame(streamParseFrameRef.current);
      streamParseFrameRef.current = 0;
    }
    streamThrottleRef.current.reset();
    streamAccumRef.current = "";
    setStreamPreview(null);
  }, []);

  const selectStorySession = useCallback((session: StorySession, opts?: { closeDrawer?: boolean }) => {
    setActiveCharacterId(session.characterId);
    setActiveSessionId(session.id);
    activeSessionIdRef.current = session.id;
    setVisibleMessageCount(STORY_INITIAL_LOAD);
    setMessages(loadStoryMessages(session.id));
    setCustomCssDraft(session.customCSS || "");
    setFoldTagsDraft(session.foldTags ?? "think,thinking");
    setContextExcludedTagsDraft(session.contextExcludedTags ?? "think,thinking");
    clearStreamPreview();
    setActiveMessageId(null);
    setEditingMessageId(null);
    setStorageVersion((value) => value + 1);
    if (opts?.closeDrawer) setDrawerOpen(false);
  }, [clearStreamPreview]);

  const markGenerating = useCallback((sessionId: string, on: boolean) => {
    setGeneratingSessionIds((prev) => {
      if (on === prev.has(sessionId)) return prev;
      const next = new Set(prev);
      if (on) next.add(sessionId); else next.delete(sessionId);
      return next;
    });
  }, []);

  /** 当前会话是否开启流式生成（按会话独立，默认关） */
  const streamEnabled = currentSession?.stream === true;

  /** 构造流式增量回调：累积原文 → 140ms 节流 → 正则解析 + 折叠隐藏 → StoryHtmlRenderer 实时渲染。
   *  解析异常（如未绑 API）时自动回退到 cleanStreamText 纯文本预览。 */
  const createStreamDeltaHandler = useCallback((characterId: string, foldTags: string | undefined, isCurrent: () => boolean) => {
    const effectiveFoldTags = foldTags?.trim() || "think,thinking,summary";
    const stripXmlTags = effectiveFoldTags
      .split(",").map(tag => tag.trim()).filter(Boolean);
    let renderConfig: { regexes: ReturnType<typeof getStoryRenderSignature>["regexes"]; summaryTag: string; macroEngine: MacroEngine } | null = null;
    try {
      const { regexes } = getStoryRenderSignature(characterId);
      const char = loadCharacters().find((c) => c.id === characterId);
      const user = resolveUserIdentity(characterId, "story") ?? resolveUserIdentity(characterId) ?? resolveUserIdentity();
      const bindings = loadBindingConfig();
      const slot = resolveBinding(bindings, characterId, "story");
      const presets = loadPresets();
      const boundPreset = slot.presetId
        ? presets.find((p) => p.id === slot.presetId)
        : presets.find((p) => p.builtIn);
      const summaryTag = boundPreset?.story_summary_tag?.trim() || "summary";
      const macroEngine = new MacroEngine(char?.name ?? "", user?.name ?? "用户");
      renderConfig = { regexes, summaryTag, macroEngine };
    } catch {
      renderConfig = null;
    }
    return (delta: string) => {
      if (!isCurrent()) return;
      streamAccumRef.current += delta;
      // 节流（140ms 最多重算一次）：正则 + marked 解析成本随文本增长，避免 60fps 卡顿
      streamThrottleRef.current.schedule(() => {
        if (streamParseFrameRef.current) return;
        streamParseFrameRef.current = window.requestAnimationFrame(() => {
          streamParseFrameRef.current = 0;
          if (!isCurrent()) return;
          if (renderConfig) {
            try {
              const renderedText = parseStoryStreamPreview(streamAccumRef.current, renderConfig.regexes, {
                summaryTag: renderConfig.summaryTag,
                foldTags: effectiveFoldTags,
                macroEngine: renderConfig.macroEngine,
                activeTags: ["story"],
              });
              setStreamPreview(renderedText ? { text: renderedText, rendered: true } : null);
              return;
            } catch {
              // 兜底走纯文本净化
            }
          }
          const cleaned = cleanStreamText(streamAccumRef.current, { stripXmlTags });
          setStreamPreview(cleaned ? { text: cleaned, rendered: false } : null);
        });
      });
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (streamParseFrameRef.current) {
        cancelAnimationFrame(streamParseFrameRef.current);
        streamParseFrameRef.current = 0;
      }
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (activeSessionIdRef.current) {
        cancelStoryGenerationRun(activeSessionIdRef.current);
      }
    };
  }, []);

  useEffect(() => {
    hydrateStoryStorage().then(() => {
      const initialChar = loadCharacters()[0]?.id || "";
      if (initialChar) {
        const session = createOrGetStorySession(initialChar);
        selectStorySession(session);
      }
      setReady(true);
    });
  }, [selectStorySession]);

  useEffect(() => {
    if (!activeCharacterId) return;
    const current = activeSessionIdRef.current ? getStorySessionById(activeSessionIdRef.current) : null;
    if (current && current.characterId === activeCharacterId) return;
    const session = createOrGetStorySession(activeCharacterId);
    selectStorySession(session);
  }, [activeCharacterId, selectStorySession]);

  // Listen for live CSS updates from 小卷
  useEffect(() => {
    const onCSSUpdate = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.sessionId === activeSessionId) {
        setCustomCssDraft(detail.css || "");
      }
    };
    window.addEventListener("story-session-css-updated", onCSSUpdate);
    return () => window.removeEventListener("story-session-css-updated", onCSSUpdate);
  }, [activeSessionId]);

  const autoBottomLockRef = useRef(true);
  const foldToggleSuppressUntilRef = useRef(0);
  // 段落编辑期间：贴底锁必须关掉，否则编辑框自适应高度每次变化都会被
  // ResizeObserver 拽到底部（表现为"一打字就滚到底"）
  const editingMessageIdRef = useRef<string | null>(null);
  useEffect(() => {
    editingMessageIdRef.current = editingMessageId;
    if (editingMessageId) autoBottomLockRef.current = false;
  }, [editingMessageId]);
  // 编辑草稿放 ref、textarea 非受控：逐键 setState 会让 React 回写 value，
  // 中文输入法下 iOS 会光标错位；逐键改 style.height 又会触发 iOS 自动滚动。
  // 高度自适应改由纯 CSS 镜像（.story-grow-wrap::after）完成，打字零 JS 干预。
  const editingDraftRef = useRef("");
  const scrollStoryToBottom = useCallback(() => {
    if (editingMessageIdRef.current) return; // 段落编辑期间任何路径都不允许自动贴底
    const node = scrollRef.current;
    if (!node) return;
    // 已经贴底（或 iOS 橡皮筋回弹超出底部）时不再强写 scrollTop：
    // 否则 ResizeObserver → 贴底 → scroll 事件 → 再贴底会形成每帧循环，
    // 并和 iOS 的回弹动画互相打架
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 1) return;
    const prevBehavior = node.style.scrollBehavior;
    node.style.scrollBehavior = "auto";
    node.scrollTop = node.scrollHeight;
    requestAnimationFrame(() => {
      node.scrollTop = node.scrollHeight;
      requestAnimationFrame(() => {
        node.style.scrollBehavior = prevBehavior;
      });
    });
  }, []);

  // Keep the reader at the latest story entry on entry/session switch/message append.
  const prevMsgCountRef = useRef(0);
  const prevScrollSessionRef = useRef("");
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const sessionChanged = prevScrollSessionRef.current !== activeSessionId;
    const shouldStickToBottom = sessionChanged || messages.length > prevMsgCountRef.current || prevMsgCountRef.current === 0;
    prevScrollSessionRef.current = activeSessionId;
    prevMsgCountRef.current = messages.length;
    if (!shouldStickToBottom) return;

    autoBottomLockRef.current = true;
    scrollStoryToBottom();
    const timers = [80, 300, 800, 1600].map((delay) => (
      setTimeout(() => {
        if (autoBottomLockRef.current) scrollStoryToBottom();
      }, delay)
    ));
    return () => timers.forEach(clearTimeout);
  }, [messages.length, activeSessionId, scrollStoryToBottom]);

  useEffect(() => {
    const node = scrollRef.current;
    const inner = node?.querySelector(".story-stage-inner");
    if (!node || !inner || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (performance.now() < foldToggleSuppressUntilRef.current) return;
      if (editingMessageIdRef.current) return; // 编辑中不自动贴底
      if (!autoBottomLockRef.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(scrollStoryToBottom);
    });
    observer.observe(inner);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [activeSessionId, scrollStoryToBottom]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const handleToggle = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      if (!node.contains(target)) return;
      if (!target.matches(".story-fold-block, .story-summary-fold")) return;
      foldToggleSuppressUntilRef.current = performance.now() + 500;
      autoBottomLockRef.current = false;
    };
    node.addEventListener("toggle", handleToggle, true);
    return () => node.removeEventListener("toggle", handleToggle, true);
  }, [activeSessionId]);

  const currentPreview = useMemo(() => getStoryPreview(messages), [messages]);
  const visibleMessages = useMemo(() => {
    return messages.slice(-visibleMessageCount);
  }, [messages, visibleMessageCount]);
  const hasMoreMessages = visibleMessages.length < messages.length;

  const loadMoreMessages = useCallback(() => {
    if (!hasMoreMessages) return;
    const node = scrollRef.current;
    if (node) {
      loadMoreRestoreRef.current = {
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
      };
    }
    setVisibleMessageCount((count) => Math.min(count + STORY_LOAD_MORE_COUNT, messages.length));
  }, [hasMoreMessages, messages.length]);

  useLayoutEffect(() => {
    const restore = loadMoreRestoreRef.current;
    const node = scrollRef.current;
    if (!restore || !node) return;
    node.scrollTop = restore.scrollTop + (node.scrollHeight - restore.scrollHeight);
    loadMoreRestoreRef.current = null;
  }, [visibleMessages.length]);

  const handleOptionSelect = useCallback((text: string) => {
    composerAppendIdRef.current += 1;
    setComposerAppendRequest({ id: composerAppendIdRef.current, text });
  }, []);

  // Close context menu when clicking outside (delay to avoid the opening tap closing it)
  useEffect(() => {
    if (!activeMessageId) return;
    const handler = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".story-ctx-menu")) {
        setActiveMessageId(null);
      }
    };
    const timer = setTimeout(() => {
      document.addEventListener("click", handler, true);
    }, 300);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("click", handler, true);
    };
  }, [activeMessageId]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    if (!ready || !activeCharacterId || !currentSession || isGenerating) return;

    const activeAssistantMessages = messages.filter((message) => message.role === "assistant");
    if (activeAssistantMessages.length === 0) return;

    // 配置解析可能抛错（如绑定的 API 配置已被删除）；这里在渲染 effect 里，
    // 抛出去会让整个剧情页白屏，所以失败时跳过缓存刷新，错误留到发送时提示
    let signature: { regexSignature: string; parserVersion: number };
    try {
      signature = getStoryRenderSignature(activeCharacterId);
    } catch {
      return;
    }
    const { regexSignature, parserVersion } = signature;
    const hasStaleMessage = activeAssistantMessages.some((message) => (
      !message.renderedContent
      || message.regexSignature !== regexSignature
      || message.parserVersion !== parserVersion
    ));
    if (!hasStaleMessage) return;

    const refreshKey = `${activeCharacterId}:${currentSession.id}`;
    if (cacheRefreshKeyRef.current === refreshKey) return;
    cacheRefreshKeyRef.current = refreshKey;

    let cancelled = false;
    let timeoutId: number | null = null;
    let idleId: number | null = null;

    const runRefresh = () => {
      if (cancelled) return;
      let rebuilt: StoryMessage[];
      try {
        rebuilt = rebuildStorySessionRenderCache(activeCharacterId, currentSession.id, { sessionFoldTags: currentSession.foldTags });
      } catch {
        if (cacheRefreshKeyRef.current === refreshKey) cacheRefreshKeyRef.current = null;
        return;
      }
      if (cancelled) return;
      if (activeSessionIdRef.current === currentSession.id) {
        setMessages(rebuilt);
      }
      setStorageVersion((value) => value + 1);
      if (cacheRefreshKeyRef.current === refreshKey) {
        cacheRefreshKeyRef.current = null;
      }
    };

    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(runRefresh, { timeout: 700 });
    } else {
      timeoutId = globalThis.setTimeout(runRefresh, 80) as unknown as number;
    }

    return () => {
      cancelled = true;
      if (timeoutId != null) {
        globalThis.clearTimeout(timeoutId);
      }
      if (idleId != null && typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      if (cacheRefreshKeyRef.current === refreshKey) {
        cacheRefreshKeyRef.current = null;
      }
    };
    // 依赖用 id/foldTags 原始值而不是 session 对象：会话缓存归一化会更换对象
    // 引用，按对象依赖会让本 effect 在无关渲染中反复重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, activeCharacterId, currentSession?.id, currentSession?.foldTags, messages, isGenerating]);

  /** 落库「已生成但被中断」的正文（主动停止 / 超时 / 网络异常）。
   *  解析与正常落库同一套（renderStoryPartial），解析失败也至少保留原文，绝不吞掉已生成内容。 */
  function persistInterruptedStoryText(sessionId: string, characterId: string, rawText: string, foldTags?: string) {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    let renderedText = trimmed;
    let parsed: { storySummary: string; regexSignature: string; parserVersion: number } | null = null;
    try {
      const result = renderStoryPartial(characterId, trimmed, { sessionFoldTags: foldTags });
      if (result.renderedText) renderedText = result.renderedText;
      parsed = {
        storySummary: result.storySummary,
        regexSignature: result.regexSignature,
        parserVersion: result.parserVersion,
      };
    } catch { /* 解析失败：仍以原文落库，至少纯文本可见 */ }
    pushStoryMessage({
      sessionId,
      role: "assistant",
      rawContent: trimmed,
      renderedContent: renderedText,
      storySummary: parsed?.storySummary,
      regexSignature: parsed?.regexSignature,
      parserVersion: parsed?.parserVersion,
    });
    setStorageVersion(value => value + 1);
  }

  function applySessionUpdates(updates: Partial<StorySession>) {
    if (!currentSession) return;
    const next = updateStorySession(currentSession.id, updates);
    if (!next) return;
    setCustomCssDraft(next.customCSS || "");
    setFoldTagsDraft(next.foldTags ?? "think,thinking");
    setContextExcludedTagsDraft(next.contextExcludedTags ?? "think,thinking");
    setStorageVersion((value) => value + 1);
  }

  async function handleSend(userTextInput: string) {
    const userText = userTextInput.trim();
    if (!activeSessionId || !userText || isGenerating) return;
    const sessionId = activeSessionId;
    const characterId = activeCharacterId;

    const userMessage = pushStoryMessage({
      sessionId,
      role: "user",
      rawContent: userText,
      renderedContent: userText,
    });
    setMessages((prev) => [...prev, userMessage]);
    setStorageVersion((value) => value + 1);
    markGenerating(sessionId, true);
    clearStreamPreview();
    const generationRun = createStoryGenerationRun(sessionId);
    const generationRunId = generationRun.runId;
    const isCurrentGeneration = () => mountedRef.current && isStoryGenerationRunActive(sessionId, generationRunId);

    try {
      const targetSession = getStorySessionById(sessionId) ?? currentSession;
      const targetIsExtra = isExtraStorySession(targetSession);
      const historyForGeneration = loadStoryMessages(sessionId);
      const result = await generateStoryCompletion(characterId, historyForGeneration, {
        sessionId,
        excludeFromMemory: targetIsExtra,
        sessionFoldTags: targetSession?.foldTags,
        sessionContextExcludedTags: targetSession?.contextExcludedTags,
        signal: generationRun.controller.signal,
        onStreamDelta: targetSession?.stream === true
          ? createStreamDeltaHandler(characterId, targetSession?.foldTags, isCurrentGeneration)
          : undefined,
      });
      if (!isCurrentGeneration()) return;
      clearStreamPreview();
      const assistantMessage = pushStoryMessage({
        sessionId,
        role: "assistant",
        rawContent: result.rawText,
        renderedContent: result.renderedText,
        storySummary: result.storySummary,
        regexSignature: result.regexSignature,
        parserVersion: result.parserVersion,
      });
      if (activeSessionIdRef.current === sessionId) {
        setMessages(loadStoryMessages(sessionId)); // 按会话从存储重读，杜绝跨会话串消息
      }
      setStorageVersion((value) => value + 1);

      const storyCharacter = characters.find((character) => character.id === characterId);
      if (storyCharacter && !targetIsExtra) {
        try {
          recordCharacterActivity(characterId, storyCharacter.name, 2);
        } catch (err) {
          console.warn("[StoryApp] Memory counter/summarization failed:", err);
        }
      }
    } catch (error) {
      // 已被新的生成取代：这一轮的残留交给新一轮，直接丢弃
      if (!isCurrentGeneration()) return;
      // 超时 / 网络异常：先把已收到的正文落库（主动停止由 handleStopGeneration 负责落库），
      // 避免"报了错就连带把已生成内容一起吞掉"
      persistInterruptedStoryText(sessionId, characterId, streamAccumRef.current, currentSession?.foldTags);
      if (isAbortLikeError(error)) return;
      const errText = error instanceof Error ? error.message : "剧情生成失败，请稍后再试。";
      const systemMessage = pushStoryMessage({
        sessionId,
        role: "system",
        rawContent: errText,
        renderedContent: errText,
      });
      if (activeSessionIdRef.current === sessionId) {
        setMessages(loadStoryMessages(sessionId));
      }
      setStorageVersion((value) => value + 1);
    } finally {
      if (finishStoryGenerationRun(sessionId, generationRunId)) {
        clearStreamPreview();
        markGenerating(sessionId, false);
      }
    }
  }

  function handleStopGeneration() {
    if (!activeSessionId) return;
    const sessionId = activeSessionId;
    // 中止前先取走已累积的正文：停止 ≠ 丢弃，已生成的部分要落库保留
    const partial = streamAccumRef.current;
    const cancelled = cancelStoryGenerationRun(sessionId);
    if (!cancelled && !isGenerating) return;
    clearStreamPreview();
    markGenerating(sessionId, false);
    persistInterruptedStoryText(sessionId, activeCharacterId, partial, currentSession?.foldTags);
    if (activeSessionIdRef.current === sessionId) setMessages(loadStoryMessages(sessionId));
  }

  function handleTouchStart(clientX: number) {
    dragStartXRef.current = clientX;
    dragDeltaXRef.current = 0;
  }

  function handleTouchMove(clientX: number) {
    if (dragStartXRef.current == null) return;
    dragDeltaXRef.current = clientX - dragStartXRef.current;
  }

  function handleTouchEnd() {
    const dragStartX = dragStartXRef.current;
    const dragDeltaX = dragDeltaXRef.current;
    if (dragStartX == null) return;
    // 从右边缘向左滑打开
    const screenW = typeof window !== "undefined" ? window.innerWidth : 400;
    if (!drawerOpen && dragStartX > screenW - 32 && dragDeltaX < -54) {
      setDrawerOpen(true);
    }
    // 向右滑关闭
    if (drawerOpen && dragDeltaX > 54) {
      setDrawerOpen(false);
    }
    dragStartXRef.current = null;
    dragDeltaXRef.current = 0;
  }

  // ── Long-press & context menu handlers ──
  function getClampedContextMenuPoint(clientX: number, clientY: number) {
    if (typeof window === "undefined") return { x: clientX, y: clientY };
    const menuHalfWidth = 132;
    const menuHeight = 104;
    return {
      x: Math.min(Math.max(clientX, menuHalfWidth), window.innerWidth - menuHalfWidth),
      y: Math.min(Math.max(clientY + 12, 16), window.innerHeight - menuHeight),
    };
  }

  function handleMsgPointerDown(e: React.PointerEvent, msgId: string) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Don't preventDefault — it blocks clicks on <details>, <summary>, <input> etc. inside messages
    startPosRef.current = { x: e.clientX, y: e.clientY };
    longPressTriggeredRef.current = false;
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressTriggeredRef.current = true;
      const point = startPosRef.current ?? { x: e.clientX, y: e.clientY };
      setContextMenuPoint(getClampedContextMenuPoint(point.x, point.y));
      setActiveMessageId(msgId);
      longPressTimerRef.current = null;
    }, 500);
  }
  function handleMsgPointerMove(e: React.PointerEvent) {
    if (!startPosRef.current) return;
    if (Math.abs(e.clientX - startPosRef.current.x) > 10 || Math.abs(e.clientY - startPosRef.current.y) > 10) {
      if (longPressTimerRef.current) { clearTimeout(longPressTimerRef.current); longPressTimerRef.current = null; }
    }
  }
  function handleMsgPointerUp(e: React.PointerEvent) {
    startPosRef.current = null;
    if (longPressTimerRef.current) { clearTimeout(longPressTimerRef.current); longPressTimerRef.current = null; }
    if (longPressTriggeredRef.current) { e.stopPropagation(); e.preventDefault(); longPressTriggeredRef.current = false; }
  }
  function handleMsgPointerCancel() {
    startPosRef.current = null; longPressTriggeredRef.current = false;
    if (longPressTimerRef.current) { clearTimeout(longPressTimerRef.current); longPressTimerRef.current = null; }
  }

  function handleStoryDelete(msgId: string) {
    deleteStoryMessage(msgId);
    setMessages(prev => prev.filter(m => m.id !== msgId));
    setActiveMessageId(null);
    setStorageVersion(v => v + 1);
  }
  function handleStoryDeleteFrom(msgId: string) {
    deleteStoryMessagesFrom(activeSessionId, msgId);
    setMessages(prev => { const idx = prev.findIndex(m => m.id === msgId); return idx >= 0 ? prev.slice(0, idx) : prev; });
    setActiveMessageId(null);
    setStorageVersion(v => v + 1);
  }
  function handleStoryEditStart(msg: StoryMessage) {
    setEditingMessageId(msg.id);
    setEditingContent(msg.rawContent); // 仅作为非受控 textarea 的初始值
    editingDraftRef.current = msg.rawContent;
    setActiveMessageId(null);
  }
  function handleStoryEditSave() {
    const draft = editingDraftRef.current;
    if (!editingMessageId || !draft.trim()) { setEditingMessageId(null); setEditingContent(""); return; }
    let newRawContent = draft.trim();
    // Apply runOnEdit regex rules (placement=2, isEdit=true) to the edited content.
    try {
      const { regexes } = getStoryRenderSignature(activeCharacterId);
      if (regexes.length > 0) {
        const macroEngine = new MacroEngine(currentCharacter?.name ?? "", userIdentity?.name ?? "用户");
        newRawContent = applyEditOutputRegex(newRawContent, regexes, { macroEngine, activeTags: ["story"] });
      }
    } catch {
      // If regex resolution fails, proceed with unmodified content
    }
    editStoryMessage(editingMessageId, newRawContent);
    setMessages(prev => prev.map(m => m.id === editingMessageId
      ? { ...m, rawContent: newRawContent, renderedContent: undefined, regexSignature: undefined, parserVersion: undefined }
      : m
    ));
    setEditingMessageId(null);
    setEditingContent("");
    setStorageVersion(v => v + 1);
  }
  function handleStoryCopy(text: string) {
    const fallbackCopy = () => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0";
      document.body.appendChild(ta); ta.focus(); ta.select();
      try { document.execCommand("copy"); } catch {}
      document.body.removeChild(ta);
    };
    if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(text).catch(fallbackCopy); }
    else { fallbackCopy(); }
    setActiveMessageId(null);
  }

  function resolveCurrentSummaryTag(): string {
    try {
      const bindings = loadBindingConfig();
      const slot = resolveBinding(bindings, activeCharacterId, "story");
      const presets = loadPresets();
      const boundPreset = slot.presetId
        ? presets.find((p) => p.id === slot.presetId)
        : presets.find((p) => p.builtIn);
      return boundPreset?.story_summary_tag?.trim() || "summary";
    } catch {
      return "summary";
    }
  }

  function jumpToMessage(sessionId: string, messageId: string) {
    const targetSession = getStorySessionById(sessionId);
    if (!targetSession) {
      showToast("原会话已被删除，仅保留收藏快照");
      return;
    }
    const targetMessages = loadStoryMessages(sessionId);
    const idx = targetMessages.findIndex((m) => m.id === messageId);
    if (targetSession.id !== activeSessionId) {
      selectStorySession(targetSession, { closeDrawer: true });
    } else {
      setDrawerOpen(false);
    }
    if (idx === -1) {
      showToast("原消息已被删除，已打开原会话");
      return;
    }
    const neededCount = targetMessages.length - idx;
    setVisibleMessageCount((prev) => Math.max(prev, neededCount));
    setHighlightedMessageId(messageId);
    autoBottomLockRef.current = false;
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedMessageId(null);
      highlightTimerRef.current = null;
    }, 2200);
    window.setTimeout(() => {
      const el = scrollRef.current?.querySelector(`[data-msg-id="${messageId}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 120);
  }

  function buildRenderContext(characterId: string, foldTags?: string): StoryRenderContext | undefined {
    try {
      const { regexes, regexSignature, parserVersion } = getStoryRenderSignature(characterId);
      const char = characters.find((c) => c.id === characterId);
      const user = resolveUserIdentity(characterId, "story") ?? resolveUserIdentity(characterId) ?? resolveUserIdentity();
      const bindings = loadBindingConfig();
      const slot = resolveBinding(bindings, characterId, "story");
      const presets = loadPresets();
      const boundPreset = slot.presetId
        ? presets.find((p) => p.id === slot.presetId)
        : presets.find((p) => p.builtIn);
      const summaryTag = boundPreset?.story_summary_tag?.trim() || "summary";
      return {
        regexes,
        regexSignature,
        parserVersion,
        foldTags: foldTags?.trim() || "think,thinking,summary",
        summaryTag,
        macroEngine: new MacroEngine(char?.name ?? "", user?.name ?? "用户"),
      };
    } catch {
      return undefined;
    }
  }

  function handleToggleMessageFavorite(msg: StoryMessage) {
    if (!currentSession) return;
    if (isStoryMessageFavorited(msg.id)) {
      removeStoryFavoriteByMessage(msg.id);
      showToast("已取消收藏");
    } else {
      const renderContext = buildRenderContext(currentSession.characterId, currentSession.foldTags);
      const excerpt = buildStoryExcerpt(msg, currentSession.foldTags, 180, renderContext);
      addStoryFavorite({ sessionId: currentSession.id, messageId: msg.id, excerpt });
      showToast("已加入收藏夹");
    }
    setActiveMessageId(null);
    setStorageVersion((v) => v + 1);
  }

  function handleToggleSessionFavorite(sessionId: string) {
    const updated = toggleStorySessionFavorite(sessionId);
    if (!updated) return;
    showToast(updated.isFavorite ? "已收藏整段剧情" : "已取消收藏");
    setStorageVersion((v) => v + 1);
  }

  function handleOpenFork(msgId: string) {
    const idx = messages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    setActiveMessageId(null);
    setForkTarget({ messageId: msgId, floorNumber: idx + 1 });
  }

  function handleConfirmFork(payload: { mode: StorySessionMode; branchLabel: string }) {
    if (!currentSession || !forkTarget) return;
    const forked = forkStorySession(currentSession.id, forkTarget.messageId, {
      mode: payload.mode,
      branchLabel: payload.branchLabel,
    });
    setForkTarget(null);
    if (!forked) {
      showToast("创建分支失败");
      return;
    }
    selectStorySession(forked.session);
    showToast(payload.mode === "extra" ? "已创建番外分支（不进记忆）" : "已创建主线分支");
  }

  function handleCreateNewSession(payload: { mode: StorySessionMode; title: string; branchLabel: string }) {
    if (!activeCharacterId) return;
    const created = createStorySession({
      characterId: activeCharacterId,
      mode: payload.mode,
      title: payload.title || undefined,
      branchLabel: payload.branchLabel || undefined,
      uiPrefs: currentSession?.uiPrefs,
      foldTags: currentSession?.foldTags,
      contextExcludedTags: currentSession?.contextExcludedTags,
      stream: currentSession?.stream,
      customCSS: currentSession?.customCSS,
    });
    setNewSessionModalMode(null);
    selectStorySession(created, { closeDrawer: true });
    showToast(payload.mode === "extra" ? "已新建番外（单向隔离）" : "已新建主线会话");
  }

  function handleDeleteSession(session: StorySession) {
    if (!currentCharacter) return;
    const label = getStorySessionDisplayLabel(session, currentCharacter.name);
    const hasChildren = sessions.some((s) => s.parentSessionId === session.id);
    const confirmMsg = hasChildren
      ? `确定删除「${label}」吗？\n它的子分支会保留为独立会话，不会被连带删除；收藏快照也会保留。`
      : `确定删除「${label}」吗？\n该会话的消息将被清空（已收藏的文字快照会保留）。`;
    if (!window.confirm(confirmMsg)) return;

    const wasActive = session.id === activeSessionId;
    deleteStorySession(session.id);
    const remainingForChar = loadStorySessions(session.characterId);
    if (wasActive) {
      if (remainingForChar.length > 0) {
        const nextMain = remainingForChar.find((s) => !isExtraStorySession(s) && s.isPrimaryMain)
          || remainingForChar[0];
        selectStorySession(nextMain);
      } else {
        const fresh = createOrGetStorySession(session.characterId);
        selectStorySession(fresh);
      }
    } else {
      setStorageVersion((v) => v + 1);
    }
    showToast("已删除会话");
  }

  function handleSetPrimaryMain(session: StorySession) {
    if (isExtraStorySession(session)) return;
    if (!window.confirm("设为「当前主线」后，后续短期时间线、长期记忆、复杂记忆和记忆宫殿只会读取这一条主线会话。确认切换？")) {
      return;
    }
    const updated = setPrimaryMainStorySession(session.id);
    if (updated) {
      setStorageVersion((v) => v + 1);
      showToast("已设为当前主线");
    }
  }

  function handleConfirmRename(payload: { title: string; branchLabel: string }) {
    if (!renameTarget) return;
    updateStorySession(renameTarget.id, {
      title: payload.title || undefined,
      branchLabel: payload.branchLabel || undefined,
      updatedAt: renameTarget.updatedAt,
    });
    setRenameTarget(null);
    setStorageVersion((v) => v + 1);
    showToast("已保存名称");
  }

  async function handleConfirmExport(
    format: StoryExportFormat,
    options: Omit<StoryExportOptions, "foldTags" | "summaryTag">,
  ) {
    if (!exportModal || !currentCharacter) return;
    try {
      if (exportModal.kind === "session" && currentSession) {
        const renderContext = buildRenderContext(currentSession.characterId, currentSession.foldTags);
        await exportStorySessionFile({
          characterName: currentCharacter.name,
          userName: userIdentity?.name || "我",
          session: currentSession,
          messages: loadStoryMessages(currentSession.id),
          format,
          options: {
            ...options,
            foldTags: currentSession.foldTags,
            summaryTag: renderContext?.summaryTag || resolveCurrentSummaryTag(),
            renderContext,
          },
        });
        showToast("已开始下载");
      } else if (exportModal.kind === "favorite") {
        const fav = exportModal.favorite;
        const owner = characters.find((c) => c.id === fav.characterId)?.name || currentCharacter.name;
        const liveMsg = loadStoryMessages(fav.sessionId).find((m) => m.id === fav.messageId);
        const liveSess = getStorySessionById(fav.sessionId);
        const renderContext = buildRenderContext(fav.characterId, liveSess?.foldTags);
        await exportStoryFavoriteFile({
          characterName: owner,
          favorite: fav,
          message: liveMsg,
          foldTags: liveSess?.foldTags,
          renderContext,
          format: format === "json" ? "md" : format,
        });
        showToast("已开始下载");
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "下载失败");
    } finally {
      setExportModal(null);
    }
  }

  async function handleConfirmShelf(payload: {
    title: string;
    companionCharacterId: string;
    splitMode: "per_assistant" | "single";
    excludeFoldTags: boolean;
    includeSummary: boolean;
  }) {
    if (!shelfModal || !currentCharacter) return;
    try {
      const companionName = characters.find((c) => c.id === payload.companionCharacterId)?.name || currentCharacter.name;
      if (shelfModal.kind === "session" && currentSession) {
        const renderContext = buildRenderContext(currentSession.characterId, currentSession.foldTags);
        await addStoryToReadingShelf({
          title: payload.title,
          author: `${userIdentity?.name || "我"} x ${currentCharacter.name}`,
          userName: userIdentity?.name || "我",
          characterName: currentCharacter.name,
          companionCharacterId: payload.companionCharacterId,
          messages: loadStoryMessages(currentSession.id),
          splitMode: payload.splitMode,
          excludeFoldTags: payload.excludeFoldTags,
          foldTags: currentSession.foldTags,
          includeSummary: payload.includeSummary,
          summaryTag: renderContext?.summaryTag || resolveCurrentSummaryTag(),
          renderContext,
        });
        showToast(`已加入共读书架，默认陪伴：${companionName}`);
      } else if (shelfModal.kind === "favorite") {
        const fav = shelfModal.favorite;
        const owner = characters.find((c) => c.id === fav.characterId)?.name || currentCharacter.name;
        const liveMsg = loadStoryMessages(fav.sessionId).find((m) => m.id === fav.messageId);
        const liveSess = getStorySessionById(fav.sessionId);
        const renderContext = buildRenderContext(fav.characterId, liveSess?.foldTags);
        const content = liveMsg
          ? extractCleanStoryText(resolveStoryMessageRenderedText(liveMsg, renderContext), {
            excludeFoldTags: true,
            foldTags: liveSess?.foldTags,
            includeSummary: false,
            summaryTag: renderContext?.summaryTag,
            stripMarkdown: true,
          })
          : fav.excerpt;
        await addFavoriteToReadingShelf({
          title: payload.title,
          author: `${userIdentity?.name || "我"} x ${owner}`,
          companionCharacterId: payload.companionCharacterId,
          content,
        });
        showToast(`已加入共读书架，默认陪伴：${companionName}`);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "加入书架失败");
    } finally {
      setShelfModal(null);
    }
  }
  async function handleStoryRetry(msgId: string) {
    const msgIndex = messages.findIndex(m => m.id === msgId);
    if (msgIndex === -1) return;
    const retryMessage = messages[msgIndex];
    if (retryMessage.role !== "assistant" && retryMessage.role !== "user") return;
    const sessionId = activeSessionId;
    const characterId = activeCharacterId;
    const contextMessages = retryMessage.role === "user"
      ? messages.slice(0, msgIndex + 1)
      : messages.slice(0, msgIndex);
    const firstDiscardedMessage = messages[contextMessages.length];
    if (firstDiscardedMessage) {
      deleteStoryMessagesFrom(activeSessionId, firstDiscardedMessage.id);
    }
    setMessages(contextMessages);
    setActiveMessageId(null);
    setStorageVersion(v => v + 1);
    // 重试会截掉一条长消息，内容变矮时浏览器把滚动位置钳回新底部，
    // 看起来像"页面跳到上面"；这里主动贴底，让视线落在生成指示器上
    autoBottomLockRef.current = true;
    requestAnimationFrame(() => scrollStoryToBottom());
    markGenerating(sessionId, true);
    clearStreamPreview();
    const generationRun = createStoryGenerationRun(sessionId);
    const generationRunId = generationRun.runId;
    const isCurrentGeneration = () => mountedRef.current && isStoryGenerationRunActive(sessionId, generationRunId);
    try {
      const targetSession = getStorySessionById(sessionId) ?? currentSession;
      const targetIsExtra = isExtraStorySession(targetSession);
      const result = await generateStoryCompletion(characterId, contextMessages, {
        sessionId,
        excludeFromMemory: targetIsExtra,
        sessionFoldTags: targetSession?.foldTags,
        sessionContextExcludedTags: targetSession?.contextExcludedTags,
        signal: generationRun.controller.signal,
        onStreamDelta: targetSession?.stream === true
          ? createStreamDeltaHandler(characterId, targetSession?.foldTags, isCurrentGeneration)
          : undefined,
      });
      if (!isCurrentGeneration()) return;
      clearStreamPreview();
      const assistantMessage = pushStoryMessage({
        sessionId, role: "assistant",
        rawContent: result.rawText, renderedContent: result.renderedText,
        storySummary: result.storySummary, regexSignature: result.regexSignature, parserVersion: result.parserVersion,
      });
      if (activeSessionIdRef.current === sessionId) setMessages(loadStoryMessages(sessionId));
      setStorageVersion(v => v + 1);
    } catch (error) {
      // 已被新的生成取代：丢弃本轮残留
      if (!isCurrentGeneration()) return;
      // 超时 / 网络异常：已收到的正文先落库，不吞内容
      persistInterruptedStoryText(sessionId, characterId, streamAccumRef.current, currentSession?.foldTags);
      if (isAbortLikeError(error)) return;
      const errText = error instanceof Error ? error.message : "重试失败，请稍后再试。";
      const systemMessage = pushStoryMessage({ sessionId, role: "system", rawContent: errText, renderedContent: errText });
      if (activeSessionIdRef.current === sessionId) setMessages(loadStoryMessages(sessionId));
      setStorageVersion(v => v + 1);
    } finally {
      if (finishStoryGenerationRun(sessionId, generationRunId)) {
        clearStreamPreview();
        markGenerating(sessionId, false);
      }
    }
  }

  if (!ready) return null;

  if (characters.length === 0) {
    return (
      <div className="story-app-shell" data-story-theme="paper">
        <div className="story-shell-inner">
          <div className="story-header">
            <div className="story-header-safe-area" />
            <div className="story-header-content">
              <div className="story-header-left">
                <button className="story-top-btn" onClick={onClose} aria-label="关闭剧情模式">
                  <SolidBackIcon size={16} />
                </button>
              </div>
              <div className="story-header-center">Story</div>
              <div className="story-header-right" />
            </div>
          </div>

          <div className="story-stage story-stage-empty">
            <div className="story-stage-inner">
              <div className="story-empty story-empty-panel">
                <BookOpenIcon width={30} height={30} opacity={0.45} />
                <div>
                  <div className="story-empty-title">还没有角色卡</div>
                  <div className="story-empty-desc">请先创建或导入角色卡，再进入剧情 APP 开始故事。</div>
                </div>
                <button className="story-empty-action" onClick={onClose}>
                  返回
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!currentCharacter || !currentSession) return null;

  const sessionScope = `.story-session-${currentSession.id}`;

  return (
    <div
      className={`story-app-shell story-session-${currentSession.id}`}
      data-story-theme={uiPrefs.theme || "paper"}
      onTouchStart={(event) => handleTouchStart(event.touches[0]?.clientX || 0)}
      onTouchMove={(event) => handleTouchMove(event.touches[0]?.clientX || 0)}
      onTouchEnd={handleTouchEnd}
      onMouseDown={(event) => handleTouchStart(event.clientX)}
      onMouseMove={(event) => {
        if (dragStartXRef.current != null) handleTouchMove(event.clientX);
      }}
      onMouseUp={handleTouchEnd}
      onMouseLeave={handleTouchEnd}
    >
      {/* Styles moved to styles/story.css */}
      {currentSession.customCSS ? (
        <SessionCustomCSS css={currentSession.customCSS} scope={sessionScope} />
      ) : null}

      {drawerOpen ? <div className="story-drawer-overlay" onClick={() => setDrawerOpen(false)} /> : null}
      <aside className="story-drawer" style={{ transform: drawerOpen ? "translateX(0)" : "translateX(106%)", transition: "transform 220ms ease" }}>
        <div className="story-drawer-tabs" role="tablist" aria-label="剧情侧栏">
          <button
            type="button"
            className="story-drawer-tab"
            data-active={drawerTab === "sessions" ? "true" : undefined}
            onClick={() => setDrawerTab("sessions")}
          >
            会话分支
          </button>
          <button
            type="button"
            className="story-drawer-tab"
            data-active={drawerTab === "favorites" ? "true" : undefined}
            onClick={() => setDrawerTab("favorites")}
          >
            收藏夹
          </button>
          <button
            type="button"
            className="story-drawer-tab"
            data-active={drawerTab === "settings" ? "true" : undefined}
            onClick={() => setDrawerTab("settings")}
          >
            设置
          </button>
        </div>

        {drawerTab === "sessions" ? (
          <>
            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">剧情角色</div>
              <div className="story-character-list">
                {characters.map((character) => (
                  <button
                    key={character.id}
                    className="story-character-chip"
                    data-active={character.id === activeCharacterId ? "true" : undefined}
                    onClick={() => {
                      setActiveCharacterId(character.id);
                    }}
                  >
                    <Avatar src={character.avatar || undefined} name={character.name} size="lg" />
                    <span className="story-character-name">{character.name}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">会话与分支</div>
              <div className="story-session-create-row">
                <button
                  type="button"
                  className="story-session-create-btn"
                  data-extra="true"
                  onClick={() => setNewSessionModalMode("extra")}
                >
                  + 新建番外
                </button>
                <button
                  type="button"
                  className="story-session-create-btn"
                  onClick={() => setNewSessionModalMode("main")}
                >
                  + 新建主线
                </button>
              </div>

              <div className="story-session-group-label">主线</div>
              <div className="story-session-list">
                {mainCharacterSessions.map(({ session, isBranch }) => {
                  const active = session.id === activeSessionId;
                  const label = getStorySessionDisplayLabel(session, currentCharacter.name);
                  return (
                    <div
                      key={session.id}
                      className="story-session-item"
                      data-active={active ? "true" : undefined}
                      data-branch={isBranch ? "true" : undefined}
                      onClick={() => selectStorySession(session, { closeDrawer: true })}
                    >
                      <div className="story-session-item-top">
                        <span className="story-session-item-title">{label}</span>
                        {session.isPrimaryMain ? (
                          <span className="story-mode-badge">当前主线</span>
                        ) : isBranch ? (
                          <span className="story-mode-badge">分支</span>
                        ) : null}
                      </div>
                      <div className="story-session-item-preview">
                        {session.lastMessagePreview || "还没有消息"}
                      </div>
                      <div className="story-session-item-actions" onClick={(e) => e.stopPropagation()}>
                        {!session.isPrimaryMain ? (
                          <button
                            type="button"
                            className="story-mini-action"
                            onClick={() => handleSetPrimaryMain(session)}
                          >
                            设为当前主线
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="story-mini-action"
                          data-active={session.isFavorite ? "true" : undefined}
                          onClick={() => handleToggleSessionFavorite(session.id)}
                        >
                          {session.isFavorite ? "已收藏" : "收藏"}
                        </button>
                        <button
                          type="button"
                          className="story-mini-action"
                          onClick={() => setRenameTarget(session)}
                        >
                          重命名
                        </button>
                        <button
                          type="button"
                          className="story-mini-action"
                          data-danger="true"
                          onClick={() => handleDeleteSession(session)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="story-session-group-label" style={{ marginTop: 18 }}>番外（单向隔离）</div>
              <div className="story-session-group-note">
                可读取主线记忆与本分支上下文；绝不进入长期记忆、记忆宫殿或复杂记忆。
              </div>
              {extraCharacterSessions.length === 0 ? (
                <div className="story-session-group-note" style={{ marginTop: 2 }}>
                  还没有番外，点上方「+ 新建番外」或在任意消息长按「开分支」。
                </div>
              ) : (
                <div className="story-session-list">
                  {extraCharacterSessions.map(({ session, isBranch }) => {
                    const active = session.id === activeSessionId;
                    const label = getStorySessionDisplayLabel(session, currentCharacter.name);
                    return (
                      <div
                        key={session.id}
                        className="story-session-item"
                        data-active={active ? "true" : undefined}
                        data-extra="true"
                        data-branch={isBranch ? "true" : undefined}
                        onClick={() => selectStorySession(session, { closeDrawer: true })}
                      >
                        <div className="story-session-item-top">
                          <span className="story-session-item-title">{label}</span>
                          <span className="story-mode-badge" data-mode="extra">
                            {isBranch ? "番外分支" : "番外"}
                          </span>
                        </div>
                        <div className="story-session-item-preview">
                          {session.lastMessagePreview || "还没有消息"}
                        </div>
                        <div className="story-session-item-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="story-mini-action"
                            data-active={session.isFavorite ? "true" : undefined}
                            onClick={() => handleToggleSessionFavorite(session.id)}
                          >
                            {session.isFavorite ? "已收藏" : "收藏"}
                          </button>
                          <button
                            type="button"
                            className="story-mini-action"
                            onClick={() => setRenameTarget(session)}
                          >
                            重命名
                          </button>
                          <button
                            type="button"
                            className="story-mini-action"
                            data-danger="true"
                            onClick={() => handleDeleteSession(session)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">导出与共读</div>
              <div className="story-drawer-btn-grid">
                <button
                  type="button"
                  className="story-tool-btn"
                  onClick={() => { setExportModal({ kind: "session" }); setDrawerOpen(false); }}
                >
                  下载当前剧情
                </button>
                <button
                  type="button"
                  className="story-tool-btn"
                  onClick={() => { setShelfModal({ kind: "session" }); setDrawerOpen(false); }}
                >
                  加入共读书架
                </button>
              </div>
            </div>
          </>
        ) : drawerTab === "favorites" ? (
          <div className="story-drawer-section">
            <div className="story-drawer-eyebrow">收藏夹</div>
            <div className="story-fav-filters">
              {(["all", "sessions", "messages"] as const).map((scope) => (
                <button
                  key={scope}
                  type="button"
                  className="story-mini-action"
                  data-active={favScopeFilter === scope ? "true" : undefined}
                  onClick={() => setFavScopeFilter(scope)}
                >
                  {scope === "all" ? "全部" : scope === "sessions" ? "整篇" : "片段"}
                </button>
              ))}
              {(["all", "main", "extra"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className="story-mini-action"
                  data-active={favModeFilter === mode ? "true" : undefined}
                  onClick={() => setFavModeFilter(mode)}
                >
                  {mode === "all" ? "不限模式" : mode === "main" ? "主线" : "番外"}
                </button>
              ))}
            </div>

            {filteredFavoriteSessions.length === 0 && filteredFavoriteMessages.length === 0 ? (
              <div className="story-session-group-note" style={{ marginTop: 8 }}>
                暂无收藏。可点右上角星标收藏整篇，或长按任意消息收藏精彩片段。
              </div>
            ) : (
              <div className="story-session-list">
                {filteredFavoriteSessions.map((session) => {
                  const ownerName = characters.find((c) => c.id === session.characterId)?.name || "角色";
                  const extra = isExtraStorySession(session);
                  return (
                    <div
                      key={`fav_sess_${session.id}`}
                      className="story-fav-card"
                      onClick={() => selectStorySession(session, { closeDrawer: true })}
                    >
                      <div className="story-session-item-top">
                        <span className="story-session-item-title">
                          {getStorySessionDisplayLabel(session, ownerName)}
                        </span>
                        <span className="story-mode-badge" data-mode={extra ? "extra" : undefined}>
                          {extra ? "整篇番外" : "整篇主线"}
                        </span>
                      </div>
                      <div className="story-session-item-preview">
                        {session.lastMessagePreview || "还没有消息"}
                      </div>
                      <div className="story-session-item-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="story-mini-action"
                          onClick={() => { selectStorySession(session, { closeDrawer: true }); setExportModal({ kind: "session" }); }}
                        >
                          下载
                        </button>
                        <button
                          type="button"
                          className="story-mini-action"
                          onClick={() => { selectStorySession(session, { closeDrawer: true }); setShelfModal({ kind: "session" }); }}
                        >
                          共读
                        </button>
                        <button
                          type="button"
                          className="story-mini-action"
                          data-danger="true"
                          onClick={() => handleToggleSessionFavorite(session.id)}
                        >
                          取消收藏
                        </button>
                      </div>
                    </div>
                  );
                })}

                {filteredFavoriteMessages.map((fav) => {
                  const ownerName = characters.find((c) => c.id === fav.characterId)?.name || "角色";
                  const liveSession = getStorySessionById(fav.sessionId);
                  const liveExists = Boolean(liveSession && loadStoryMessages(fav.sessionId).some((m) => m.id === fav.messageId));
                  return (
                    <div
                      key={fav.id}
                      className="story-fav-card"
                      onClick={() => jumpToMessage(fav.sessionId, fav.messageId)}
                    >
                      <div className="story-session-item-top">
                        <span className="story-session-item-title">{ownerName}</span>
                        <span className="story-mode-badge" data-mode={fav.isExtraSnapshot ? "extra" : undefined}>
                          {fav.isExtraSnapshot ? "番外片段" : "主线片段"}
                        </span>
                      </div>
                      <div className="story-fav-excerpt">{fav.excerpt}</div>
                      {!liveExists ? (
                        <div className="story-session-group-note" style={{ margin: 0 }}>原消息已删除，当前显示收藏快照</div>
                      ) : null}
                      <div className="story-session-item-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="story-mini-action"
                          onClick={() => { setExportModal({ kind: "favorite", favorite: fav }); setDrawerOpen(false); }}
                        >
                          下载
                        </button>
                        <button
                          type="button"
                          className="story-mini-action"
                          onClick={() => { setShelfModal({ kind: "favorite", favorite: fav }); setDrawerOpen(false); }}
                        >
                          共读
                        </button>
                        <button
                          type="button"
                          className="story-mini-action"
                          data-danger="true"
                          onClick={() => {
                            removeStoryFavorite(fav.id);
                            setStorageVersion((v) => v + 1);
                            showToast("已移除收藏");
                          }}
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">显示选项</div>
              <div style={{ padding: "10px 0", borderBottom: "1px solid var(--c-story-drawer-border, rgba(124, 104, 68, 0.08))" }}>
                <label style={{ fontSize: "calc(13px*var(--app-text-scale,1))", color: "var(--c-story-sub, rgba(95, 82, 61, 0.72))", display: "block", marginBottom: 6 }}>
                  折叠标签
                </label>
                <input
                  type="text"
                  value={foldTagsDraft}
                  onChange={(e) => setFoldTagsDraft(e.target.value)}
                  onBlur={() => applySessionUpdates({ foldTags: foldTagsDraft.trim() || undefined })}
                  placeholder="think,thinking"
                  style={{
                    width: "100%", boxSizing: "border-box",
                    padding: "8px 12px", borderRadius: 0,
                    border: "none", boxShadow: "inset 0 1px 3px rgba(0,0,0,0.06)",
                    background: "var(--c-story-css-box-bg, rgba(255, 251, 246, 0.88))",
                    color: "var(--c-story-text, #4b4335)",
                    fontSize: "calc(13px*var(--app-text-scale,1))", lineHeight: 1.6, fontFamily: "inherit",
                  }}
                />
                <div style={{ fontSize: "calc(11px*var(--app-text-scale,1))", marginTop: 4, color: "var(--c-story-sub, rgba(95, 82, 61, 0.72))" }}>
                  逗号分隔标签名，如 think,thinking,reasoning
                </div>
              </div>
              <div style={{ padding: "10px 0", borderBottom: "1px solid var(--c-story-drawer-border, rgba(124, 104, 68, 0.08))" }}>
                <label style={{ fontSize: "calc(13px*var(--app-text-scale,1))", color: "var(--c-story-sub, rgba(95, 82, 61, 0.72))", display: "block", marginBottom: 6 }}>
                  不进上下文标签
                </label>
                <input
                  type="text"
                  value={contextExcludedTagsDraft}
                  onChange={(e) => setContextExcludedTagsDraft(e.target.value)}
                  onBlur={() => applySessionUpdates({ contextExcludedTags: contextExcludedTagsDraft.trim() || undefined })}
                  placeholder="think,thinking"
                  style={{
                    width: "100%", boxSizing: "border-box",
                    padding: "8px 12px", borderRadius: 0,
                    border: "none", boxShadow: "inset 0 1px 3px rgba(0,0,0,0.06)",
                    background: "var(--c-story-css-box-bg, rgba(255, 251, 246, 0.88))",
                    color: "var(--c-story-text, #4b4335)",
                    fontSize: "calc(13px*var(--app-text-scale,1))", lineHeight: 1.6, fontFamily: "inherit",
                  }}
                />
                <div style={{ fontSize: "calc(11px*var(--app-text-scale,1))", marginTop: 4, color: "var(--c-story-sub, rgba(95, 82, 61, 0.72))" }}>
                  默认 think,thinking；影响后续生成上下文，不影响显示与保存
                </div>
              </div>
            </div>

            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">生成</div>
              <button
                type="button"
                className="story-tool-btn"
                data-active={streamEnabled ? "true" : undefined}
                aria-pressed={streamEnabled}
                onClick={() => applySessionUpdates({ stream: !streamEnabled })}
              >
                流式生成：{streamEnabled ? "开" : "关"}
              </button>
              <div style={{ fontSize: "calc(11px*var(--app-text-scale,1))", marginTop: 6, lineHeight: 1.6, color: "var(--c-story-sub, rgba(95, 82, 61, 0.72))" }}>
                开启后剧情正文边生成边显示，可随时中断；关闭则整段生成后一次出现
              </div>
            </div>

            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">导出与共读</div>
              <div className="story-drawer-btn-grid">
                <button
                  type="button"
                  className="story-tool-btn"
                  onClick={() => { setExportModal({ kind: "session" }); setDrawerOpen(false); }}
                >
                  下载当前剧情
                </button>
                <button
                  type="button"
                  className="story-tool-btn"
                  onClick={() => { setShelfModal({ kind: "session" }); setDrawerOpen(false); }}
                >
                  加入共读书架
                </button>
              </div>
            </div>

            <div className="story-drawer-section">
              <div className="story-drawer-eyebrow">工具</div>
              <button
                className="story-tool-btn"
                onClick={() => {
                  try {
                    const rebuilt = rebuildStorySessionRenderCache(activeCharacterId, currentSession.id, { sessionFoldTags: currentSession.foldTags });
                    setMessages(rebuilt);
                    setStorageVersion((value) => value + 1);
                    alert(`缓存重建完成，${rebuilt.length} 条消息已更新`);
                  } catch (error) {
                    alert(error instanceof Error ? error.message : "缓存重建失败，请检查 API 绑定配置");
                  }
                }}
              >
                重建渲染缓存
              </button>
            </div>
          </>
        )}
      </aside>

      <div className="story-shell-inner" ref={shellInnerRef}>

        {/* ====== 固定顶部标题栏 ====== */}
        <div className="story-header">
          <div className="story-header-safe-area" />
          <div className="story-header-content">
            <div className="story-header-left">
              <button className="story-top-btn" onClick={onClose} aria-label="关闭剧情模式">
                <SolidBackIcon size={16} />
              </button>
            </div>
            <div className="story-header-center">
              <div className="story-header-title-stack">
                <span>Story</span>
                <span className="story-mode-badge" data-mode={currentSessionIsExtra ? "extra" : undefined}>
                  {currentSessionIsExtra ? "番外 · 不进记忆" : currentSession.isPrimaryMain ? "主线" : "主线分支"}
                </span>
              </div>
            </div>
            <div className="story-header-right" style={{ gap: 8 }}>
              <button
                className="story-top-btn"
                data-active={currentSession.isFavorite ? "true" : undefined}
                onClick={() => handleToggleSessionFavorite(currentSession.id)}
                aria-label={currentSession.isFavorite ? "取消收藏整篇" : "收藏整篇剧情"}
                title={currentSession.isFavorite ? "取消收藏整篇" : "收藏整篇剧情"}
              >
                {currentSession.isFavorite ? <StarIcon width={16} height={16} /> : <StarOutlineIcon width={16} height={16} />}
              </button>
              <button className="story-top-btn" onClick={() => setCssModalOpen(true)} aria-label="页面样式">
                <PaintBrushIcon width={16} height={16} />
              </button>
              <button className="story-top-btn" onClick={() => setDrawerOpen(true)} aria-label="打开剧情侧栏">
                <SolidMenuIcon size={16} />
              </button>
            </div>
          </div>
        </div>

        <div
          className="story-stage"
          ref={scrollRef}
          onScroll={(event) => {
            const node = event.currentTarget;
            if (performance.now() < foldToggleSuppressUntilRef.current) return;
            const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
            autoBottomLockRef.current = distanceFromBottom <= 12;
          }}
        >
          <div className="story-stage-inner">
            
            {/* ====== 顶部信息阅读卡片 ====== */}
            <div className="story-meta">
              <div className="story-meta-layout">
                <div className="story-meta-cover">
                  {currentCharacter.avatar ? (
                    <img src={currentCharacter.avatar} alt="cover" />
                  ) : (
                    <div className="story-meta-cover-fallback" aria-hidden="true">
                      <span className="story-meta-cover-char">{currentCharacter.name.trim().charAt(0) || "书"}</span>
                      <span className="story-meta-cover-line" />
                      <span className="story-meta-cover-sub">STORY</span>
                    </div>
                  )}
                </div>
                <div className="story-meta-body">
                  <div className="story-meta-title">
                    本次阅读：《 {getStorySessionDisplayLabel(currentSession, currentCharacter.name)} 》
                  </div>
                  <div className="story-meta-tags">
                    {userIdentity?.name || "我"} x {currentCharacter.name}
                  </div>
                  <div className="story-meta-badges">
                    <span className="story-mode-badge" data-mode={currentSessionIsExtra ? "extra" : undefined}>
                      {currentSessionIsExtra ? "番外 · 单向隔离（不进记忆）" : currentSession.isPrimaryMain ? "当前主线" : "主线分支"}
                    </span>
                    {currentSession.branchLabel ? (
                      <span className="story-mode-badge">{currentSession.branchLabel}</span>
                    ) : null}
                  </div>
                  <div className="story-meta-desc">
                    {currentSessionIsExtra
                      ? "“本篇为番外，可以看到主线记忆与本分支上下文，但不会写入任何长期记忆或其他 App。”"
                      : "“有些故事，在开始之前就已经写好了结局。”"}
                  </div>
                </div>
              </div>
            </div>

            {messages.length === 0 ? (
              <div className="story-empty">
                <BookOpenIcon width={28} height={28} opacity={0.45} />
                <div>
                  <div className="text-[calc(14px*var(--app-text-scale,1))] font-medium text-[var(--c-story-heading,#1e293b)] mb-1">故事从这里开始</div>
                  <div className="text-[calc(12px*var(--app-text-scale,1))] opacity-70">从底部输入一段引导，剧情会继续展开。</div>
                </div>
              </div>
            ) : (
              <>
                {hasMoreMessages ? (
                  <button
                    type="button"
                    className="story-load-more-btn"
                    onClick={loadMoreMessages}
                  >
                    <span>查看更多消息</span>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="18 15 12 9 6 15" />
                    </svg>
                  </button>
                ) : null}
                {visibleMessages.map((message) => {
                  const speakerName = message.role === "user"
                    ? (userIdentity?.name?.trim() || "我")
                    : message.role === "assistant"
                      ? currentCharacter.name
                      : "系统";
                  const avatarUrl = message.role === "user"
                    ? (userIdentity?.avatarUrl || undefined)
                    : message.role === "assistant"
                      ? (currentCharacter.avatar || undefined)
                      : undefined;
                  const isFav = isStoryMessageFavorited(message.id);
                  const forkedBranches = branchesByMessageId.get(message.id) || [];
                  return (
                    <article
                      key={message.id}
                      className="story-row"
                      data-role={message.role}
                      data-msg-id={message.id}
                      data-highlight={highlightedMessageId === message.id ? "true" : undefined}
                      onPointerDown={(e) => handleMsgPointerDown(e, message.id)}
                      onPointerMove={handleMsgPointerMove}
                      onPointerUp={handleMsgPointerUp}
                      onPointerCancel={handleMsgPointerCancel}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setContextMenuPoint(getClampedContextMenuPoint(e.clientX, e.clientY));
                        setActiveMessageId(message.id);
                      }}
                    >
                      {message.role !== "system" ? (
                        <div className="story-msg-head">
                          <div className="story-avatar-wrap">
                            <Avatar src={avatarUrl} name={speakerName} size="md" />
                          </div>
                          <div className="story-msg-meta">
                            <span className="story-msg-name">{speakerName}</span>
                            <span className="story-msg-time">
                              {formatStoryTime(message.createdAt)}
                              {isFav ? <span className="story-fav-tag"> · 已收藏</span> : null}
                            </span>
                          </div>
                        </div>
                      ) : null}
                      <div className="story-bubble-wrap" style={{ position: "relative" }}>
                        <div className="story-bubble">
                          {editingMessageId === message.id ? (
                            <div className="story-inline-edit">
                              <div className="story-grow-wrap" data-value={editingContent}>
                                <textarea
                                  autoFocus
                                  defaultValue={editingContent}
                                  onInput={(e) => {
                                    const el = e.currentTarget;
                                    editingDraftRef.current = el.value;
                                    const wrap = el.parentElement;
                                    if (wrap) wrap.dataset.value = el.value;
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); handleStoryEditSave(); }
                                    if (e.key === "Escape") { setEditingMessageId(null); setEditingContent(""); }
                                  }}
                                />
                              </div>
                              <div className="story-inline-edit-actions">
                                <button onClick={() => { setEditingMessageId(null); setEditingContent(""); }} className="story-inline-edit-btn">取消</button>
                                <button onClick={handleStoryEditSave} className="story-inline-edit-btn story-inline-edit-btn-save">保存</button>
                              </div>
                            </div>
                          ) : (
                            <StoryHtmlRenderer
                              content={message.renderedContent || message.rawContent}
                              messageId={message.id}
                              onOptionSelect={handleOptionSelect}
                              serifIframeFallback
                            />
                          )}
                        </div>
                        {forkedBranches.length > 0 ? (
                          <div className="story-branch-chips">
                            {forkedBranches.map((branch) => {
                              const extra = isExtraStorySession(branch);
                              return (
                                <button
                                  key={branch.id}
                                  type="button"
                                  className="story-branch-chip"
                                  data-extra={extra ? "true" : undefined}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    selectStorySession(branch);
                                  }}
                                >
                                  分支：{branch.branchLabel || (extra ? "番外" : "主线")}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}
                        {activeMessageId === message.id && (() => {
                          const menu = (
                            <div
                              className="story-ctx-menu"
                              style={contextMenuPoint ? { left: contextMenuPoint.x, top: contextMenuPoint.y } : undefined}
                              onPointerDown={(e) => e.stopPropagation()}
                            >
                              <div style={{ display: "flex" }}>
                                <button onClick={() => handleStoryCopy(message.rawContent)} className="story-ctx-btn">复制</button>
                                <button onClick={() => handleStoryEditStart(message)} className="story-ctx-btn">编辑</button>
                                {(message.role === "assistant" || message.role === "user") && (
                                  <button onClick={() => { void handleStoryRetry(message.id); }} className="story-ctx-btn story-ctx-btn-danger">重试</button>
                                )}
                              </div>
                              <div style={{ display: "flex" }}>
                                <button onClick={() => handleOpenFork(message.id)} className="story-ctx-btn">开分支</button>
                                <button onClick={() => handleToggleMessageFavorite(message)} className="story-ctx-btn">
                                  {isFav ? "取消收藏" : "收藏"}
                                </button>
                                <button onClick={() => handleStoryDelete(message.id)} className="story-ctx-btn story-ctx-btn-danger">删除</button>
                                <button onClick={() => handleStoryDeleteFrom(message.id)} className="story-ctx-btn story-ctx-btn-danger">删以下</button>
                              </div>
                              <div className="story-ctx-triangle" />
                            </div>
                          );
                          return shellInnerRef.current ? createPortal(menu, shellInnerRef.current) : menu;
                        })()}
                      </div>
                    </article>
                  );
                })}
              </>
            )}
            {isGenerating ? (
              streamPreview ? (
                <StoryStreamingBubble
                  characterName={currentCharacter.name}
                  avatar={currentCharacter.avatar || undefined}
                  text={streamPreview.text}
                  rendered={streamPreview.rendered}
                />
              ) : (
                <StoryGeneratingIndicator
                  characterName={currentCharacter.name}
                  avatar={currentCharacter.avatar || undefined}
                />
              )
            ) : null}
          </div>
        </div>
      </div>

      <StoryComposer
        characterName={currentCharacter.name}
        isGenerating={isGenerating}
        appendRequest={composerAppendRequest}
        onSend={(text) => { void handleSend(text); }}
        onStop={handleStopGeneration}
      />

      {/* CSS Style Modal */}
      {cssModalOpen && (
        <div style={{
          position: "absolute", inset: 0, zIndex: 300,
          background: "var(--c-story-bg-top, #fdfdfd)",
          display: "flex", flexDirection: "column",
        }}>
          <div style={{
            display: "flex", justifyContent: "space-between", alignItems: "center",
            padding: "52px 20px 14px",
            borderBottom: "1px solid rgba(0,0,0,0.04)",
          }}>
            <span style={{ fontSize: "calc(13px*var(--app-text-scale,1))", letterSpacing: "0.08em", textTransform: "uppercase" as const, fontWeight: 500, color: "var(--c-story-sub, #94a3b8)" }}>
              页面样式
            </span>
            <button className="story-top-btn" onClick={() => setCssModalOpen(false)}>
              <XMarkIcon width={17} height={17} />
            </button>
          </div>
          <div style={{ flex: 1, overflow: "auto", padding: "14px 20px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", flexDirection: "column" }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 8 }}>
                {STORY_THEMES.map(t => {
                  const active = (uiPrefs.theme || "paper") === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-label={`切换到${t.name}主题`}
                      aria-pressed={active}
                      onClick={() => applySessionUpdates({ uiPrefs: { ...uiPrefs, theme: t.id } })}
                      style={{
                        minHeight: 54,
                        borderRadius: 0,
                        border: "none",
                        boxShadow: "none",
                        background: active ? "var(--c-story-panel-active, rgba(148,163,184,0.12))" : "var(--c-story-panel, rgba(255,255,255,0.5))",
                        color: "var(--c-story-text, #3a3b3c)",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 5,
                        padding: "7px 4px",
                        cursor: "pointer",
                      }}
                    >
                      <span style={{
                        width: 22,
                        height: 22,
                        borderRadius: "50%",
                        background: t.color,
                        border: "none",
                        boxShadow: active
                          ? "inset 0 0 0 2px var(--c-story-bg-top, #fdfdfd), 0 0 0 2px var(--c-story-text, #3a3b3c)"
                          : "none",
                      }} />
                      <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "var(--c-story-sub, #94a3b8)", lineHeight: 1.1 }}>{t.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            <textarea
              className="story-css-box"
              value={customCssDraft}
              onChange={(event) => setCustomCssDraft(event.target.value)}
              placeholder={`/* 这里写剧情模式的 session CSS */\n.story-bubble { border-radius: 30px; }\n.story-composer { backdrop-filter: blur(24px); }`}
              style={{ flex: 1, minHeight: 280 }}
            />
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <CSSSchemeBar target="story" currentCSS={customCssDraft} onLoad={setCustomCssDraft} btnStyle={{
                border: "none",
                borderRadius: 0,
                boxShadow: "none",
                background: "var(--c-story-btn-bg, rgba(255,255,255,0.5))",
                color: "var(--c-story-text, #3a3b3c)",
              }} modalVars={{
                panel: "var(--c-story-drawer-top, #fdfdfd)",
                border: "var(--c-story-drawer-border, rgba(0,0,0,0.06))",
                text: "var(--c-story-text, #3a3b3c)",
                textDim: "var(--c-story-sub, #94a3b8)",
                input: "var(--c-story-css-box-bg, rgba(248,250,252,0.6))",
                inputBorder: "var(--c-story-panel-border, rgba(0,0,0,0.06))",
                accent: "var(--c-story-send-bg-active, #0f172a)",
              }} />
              <button
                onClick={() => setCustomCssDraft(CSS_EXAMPLE)}
                style={{
                  flex: 1, padding: "12px 0", borderRadius: 0,
                  border: "none", boxShadow: "none",
                  background: "var(--c-story-btn-bg, rgba(255,255,255,0.5))", color: "var(--c-story-text, #3a3b3c)",
                  fontSize: "calc(12px*var(--app-text-scale,1))", fontWeight: 500, cursor: "pointer",
                }}
              >
                加载示例
              </button>
              <button
                onClick={() => setCustomCssDraft("")}
                style={{
                  flex: 1, padding: "12px 0", borderRadius: 0,
                  border: "none", boxShadow: "none",
                  background: "var(--c-story-btn-bg, rgba(255,255,255,0.5))", color: "var(--c-story-text, #3a3b3c)",
                  fontSize: "calc(12px*var(--app-text-scale,1))", fontWeight: 500, cursor: "pointer",
                }}
              >
                清除
              </button>
              <button
                onClick={() => { applySessionUpdates({ customCSS: customCssDraft }); setCssModalOpen(false); }}
                style={{
                  flex: 1, padding: "12px 0", borderRadius: 0, border: "none", boxShadow: "none",
                  background: "var(--c-story-send-bg-active, #dbe3ea)", color: "var(--c-story-send-color-active, #475569)",
                  fontSize: "calc(12px*var(--app-text-scale,1))", fontWeight: 500, cursor: "pointer",
                }}
              >
                应用
              </button>
            </div>
          </div>
        </div>
      )}

      {newSessionModalMode ? (
        <StoryNewSessionModal
          defaultMode={newSessionModalMode}
          onClose={() => setNewSessionModalMode(null)}
          onConfirm={handleCreateNewSession}
        />
      ) : null}

      {forkTarget ? (
        <StoryForkModal
          sourceIsExtra={currentSessionIsExtra}
          defaultLabel={currentSessionIsExtra ? `番外分支 #${forkTarget.floorNumber}` : `分支 #${forkTarget.floorNumber}`}
          floorNumber={forkTarget.floorNumber}
          onClose={() => setForkTarget(null)}
          onConfirm={handleConfirmFork}
        />
      ) : null}

      {renameTarget ? (
        <StoryRenameModal
          initialTitle={renameTarget.title || ""}
          initialBranchLabel={renameTarget.branchLabel || ""}
          onClose={() => setRenameTarget(null)}
          onConfirm={handleConfirmRename}
        />
      ) : null}

      {exportModal ? (
        <StoryExportModal
          sessionLabel={
            exportModal.kind === "session"
              ? getStorySessionDisplayLabel(currentSession, currentCharacter.name)
              : (characters.find((c) => c.id === exportModal.favorite.characterId)?.name || currentCharacter.name)
          }
          messageCount={messages.length}
          favoriteOnly={exportModal.kind === "favorite"}
          onClose={() => setExportModal(null)}
          onConfirm={(format, options) => { void handleConfirmExport(format, options); }}
        />
      ) : null}

      {shelfModal ? (
        <StoryShelfModal
          defaultTitle={
            shelfModal.kind === "session"
              ? getStorySessionDisplayLabel(currentSession, currentCharacter.name)
              : `${characters.find((c) => c.id === shelfModal.favorite.characterId)?.name || currentCharacter.name} · 收藏片段`
          }
          defaultCompanionId={
            shelfModal.kind === "session"
              ? currentCharacter.id
              : shelfModal.favorite.characterId
          }
          characters={characters.map((c) => ({ id: c.id, name: c.name }))}
          isFavoriteExcerpt={shelfModal.kind === "favorite"}
          onClose={() => setShelfModal(null)}
          onConfirm={(payload) => { void handleConfirmShelf(payload); }}
        />
      ) : null}

      {toastText ? <div className="story-toast" role="status">{toastText}</div> : null}
    </div>
  );
}
