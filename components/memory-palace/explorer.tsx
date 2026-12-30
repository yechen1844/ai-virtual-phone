"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  BookOpen,
  CalendarHeart,
  Check,
  Clock,
  Cpu,
  Edit3,
  FileSearch,
  History,
  Layers,
  Lock,
  Moon,
  Orbit,
  Pause,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  TableProperties,
  Terminal,
  Trash2,
} from "lucide-react";
import "./palace.css";
import { MemoryTimeline } from "@/components/memory/memory-timeline";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { CHAT_APP_SETTINGS_UPDATED_EVENT, loadChatAppSettings, saveChatAppSettings } from "@/lib/chat-storage";
import { generateEmbedding, resolveEmbeddingModel } from "@/lib/memory-embedding";
import { loadNativeTimeline, type NativeTimelineEntry } from "@/lib/short-term-assembler";
import { resolveAuxiliaryApiConfig, resolveUserIdentity } from "@/lib/settings-storage";
import { estimateTokens } from "@/lib/token-counter";
import {
  applyPalaceLintFix,
  backfillPalaceMissingEmbeddings,
  backfillSinglePalaceBoxEmbedding,
  backfillSinglePalaceDailyEmbedding,
  backfillSinglePalaceNodeEmbedding,
  buildPalaceCharacterContext,
  clearMigrationFailedDates,
  clearPalaceFeedAudit,
  clearPalaceMigrationState,
  clearPalaceRecallReceipts,
  clusterPalaceTensions,
  computePalaceMigrationDates,
  createPalaceCoreSnapshot,
  deletePalaceBox,
  deletePalaceCalendarAnchor,
  deletePalaceCharacterAll,
  deletePalaceDaily,
  deletePalaceImpressionSmart,
  deletePalaceNode,
  deletePalaceNodeMirrorFromFloat,
  deletePalaceState,
  deletePalaceTension,
  drivePalaceMigration,
  ensurePalaceImpressionsUpToDate,
  getCharacterMemoryMode,
  getPalaceFeedAudit,
  getPalaceMigrationState,
  loadPalaceBoxes,
  loadPalaceCalendarAnchors,
  loadPalaceCharacterState,
  loadPalaceCommunities,
  loadPalaceConfig,
  loadPalaceCoreSnapshots,
  loadPalaceDailies,
  loadPalaceDigestReports,
  loadPalaceEmotion,
  loadPalaceImpressions,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceRecallReceipts,
  loadPalaceStates,
  loadPalaceTensions,
  MEMORY_PALACE_UPDATED_EVENT,
  mirrorPalaceCoreToFloat,
  mirrorPalaceNodeToFloat,
  normalizeMonthDay,
  openMemoryAssistant,
  palacePlateId,
  pausePalaceMigration,
  releasePalaceLock,
  resumePalaceMigration,
  rewindPalaceMigrationToDate,
  rollbackPalaceCoreSnapshot,
  runPalaceBatchTensionReview,
  runPalaceDailyAndDigestion,
  runPalaceDeepReflection,
  runPalaceExtraction,
  runPalaceFirstPersonPolish,
  runPalaceFullStateReview,
  PLATE_CODE_PREFIX,
  runPalaceMemoryLinter,
  runPalacePlateReview,
  runPalaceStageDigestionAndReflection,
  runPalaceStateReplayByChat,
  savePalaceBox,
  savePalaceCalendarAnchor,
  savePalaceCharacterState,
  savePalaceConfig,
  savePalaceDaily,
  savePalaceEmotion,
  savePalaceImpression,
  savePalaceNode,
  savePalaceNodes,
  savePalacePlate,
  savePalaceState,
  savePalaceStates,
  savePalaceTension,
  savePalaceTensions,
  scanPalaceMissingDates,
  setCharacterMemoryMode,
  skipCurrentFailedDayAndContinue,
  startPalaceBackfillMissingDates,
  startPalaceMigration,
  upsertPalaceCalendarAnchor,
  type PalaceEmbeddingBackfillProgress,
  type PalaceMissingDatesScan,
  type PalaceMissingEmbeddingStats,
  type PalacePolishCategory,
  type PalacePolishProgress,
  type PalaceStateReplayProgress,
  type PalaceTensionBatchProgress,
} from "@/lib/memory-palace";
import { DEFAULT_PALACE_PROMPTS } from "@/lib/memory-palace/prompts";
import type {
  MemoryEngineMode,
  PalaceCalendarAnchor,
  PalaceCharacterState,
  PalaceCommunity,
  PalaceConfig,
  PalaceCoreSnapshot,
  PalaceDaily,
  PalaceDigestReport,
  PalaceEmotionState,
  PalaceEventBox,
  PalaceFeedAuditEntry,
  PalaceImpression,
  PalaceLintIssue,
  PalaceMigrationState,
  PalaceNode,
  PalacePlate,
  PalacePlateRoom,
  PalacePromptKey,
  PalaceRecallReceipt,
  PalaceStateItem,
  PalaceStateStatus,
  PalaceTensionItem,
  PalaceTensionStatus,
} from "@/lib/memory-palace/types";
import { dateFromTimestamp, dateString, formatLocalDateTime } from "@/lib/memory-palace/utils";
import { AddMemoryModal, AddStarTriggerButton } from "./AddMemoryModal";
import { StarSeaCanvas, type PalaceTheme } from "./StarSeaCanvas";

type ViewMode = "canvas" | "directory";
type DirectoryTab =
  | "plates_lint"
  | "impressions_anchors"
  | "short_term"
  | "boxes_mesh"
  | "emotion_daily"
  | "receipts"
  | "migration"
  | "config_preset"
  | "audit";

const THEME_STORAGE_KEY = "ai_phone_mp_ui_theme_v1";
const VIEW_STORAGE_KEY = "ai_phone_mp_ui_view_v1";
const LAST_CHAR_STORAGE_KEY = "ai_phone_mp_last_character_v1";

const MODE_LABELS: Record<MemoryEngineMode, string> = {
  native: "原生记忆",
  complex: "复杂记忆",
  palace: "记忆宫殿",
};

const ROOM_LABELS: Record<PalacePlateRoom, string> = {
  self_notes: "爱人自留地 · 我亲手记下的事",
  user: "01 · 关于你",
  self: "02 · 关于我",
  bond: "03 · 我们之间",
  shared_jokes: "04 · 共同梗与约定",
};

const PROMPT_LABELS: Record<PalacePromptKey, string> = {
  extract: "对话实时提炼与状态更新",
  boxCompress: "事件盒雪球压缩",
  digestion: "每日睡前增量消化",
  daily: "第一人称日记生成",
  reflection: "跨记忆深层关联沉思",
  linter: "矛盾记忆体检官",
  impression: "岁月印象温柔滤镜总结",
};

function splitTokens(raw: string): string[] {
  return raw
    .split(/[,，、\n]/u)
    .map((x) => x.trim())
    .filter(Boolean);
}

function PaginationBar({
  page,
  pageSize,
  total,
  onChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onChange: (nextPage: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  const safePage = Math.min(totalPages, Math.max(1, page));
  return (
    <div className="mp-pagination">
      <span style={{ color: "var(--mp-muted)" }}>
        共 {total} 条 · 第 {safePage} / {totalPages} 页
      </span>
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={() => onChange(1)}
          disabled={safePage <= 1}
          className="mp-btn py-1 px-2 text-[11px]"
        >
          首页
        </button>
        <button
          type="button"
          onClick={() => onChange(safePage - 1)}
          disabled={safePage <= 1}
          className="mp-btn py-1 px-2 text-[11px]"
        >
          上一页
        </button>
        <button
          type="button"
          onClick={() => onChange(safePage + 1)}
          disabled={safePage >= totalPages}
          className="mp-btn py-1 px-2 text-[11px]"
        >
          下一页
        </button>
        <button
          type="button"
          onClick={() => onChange(totalPages)}
          disabled={safePage >= totalPages}
          className="mp-btn py-1 px-2 text-[11px]"
        >
          末页
        </button>
      </div>
    </div>
  );
}

export function MemoryPalaceExplorer({ onBack }: { onBack?: () => void }) {
  const [theme, setTheme] = useState<PalaceTheme>(() => {
    if (typeof window === "undefined") return "night";
    return localStorage.getItem(THEME_STORAGE_KEY) === "day" ? "day" : "night";
  });
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    if (typeof window === "undefined") return "canvas";
    return localStorage.getItem(VIEW_STORAGE_KEY) === "directory" ? "directory" : "canvas";
  });
  const [dirTab, setDirTab] = useState<DirectoryTab>("plates_lint");

  const [characters, setCharacters] = useState<Character[]>([]);
  const [characterId, setCharacterId] = useState<string>("");
  const [engineMode, setEngineMode] = useState<MemoryEngineMode>("complex");

  // Core data stores
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<string>("");
  const [retryPhaseNote, setRetryPhaseNote] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [addModalOpen, setAddModalOpen] = useState(false);

  const [plates, setPlates] = useState<PalacePlate[]>([]);
  const [states, setStates] = useState<PalaceStateItem[]>([]);
  const [boxes, setBoxes] = useState<PalaceEventBox[]>([]);
  const [nodes, setNodes] = useState<PalaceNode[]>([]);
  const [tensions, setTensions] = useState<PalaceTensionItem[]>([]);
  const [dailies, setDailies] = useState<PalaceDaily[]>([]);
  const [emotion, setEmotion] = useState<PalaceEmotionState | null>(null);
  const [communities, setCommunities] = useState<PalaceCommunity[]>([]);
  const [digestReports, setDigestReports] = useState<PalaceDigestReport[]>([]);
  const [receipts, setReceipts] = useState<PalaceRecallReceipt[]>([]);
  const [audits, setAudits] = useState<PalaceFeedAuditEntry[]>([]);
  const [migration, setMigration] = useState<PalaceMigrationState | null>(null);
  const [impressions, setImpressions] = useState<PalaceImpression[]>([]);
  const [calendarAnchors, setCalendarAnchors] = useState<PalaceCalendarAnchor[]>([]);
  const [snapshots, setSnapshots] = useState<PalaceCoreSnapshot[]>([]);
  const [charRunState, setCharRunState] = useState<PalaceCharacterState | null>(null);
  const [shortEvents, setShortEvents] = useState<NativeTimelineEntry[]>([]);
  const [sharedEvents, setSharedEvents] = useState<NativeTimelineEntry[]>([]);
  const [shortSubTab, setShortSubTab] = useState<"short" | "shared">("short");
  const [newAnchorMd, setNewAnchorMd] = useState("");
  const [newAnchorTitle, setNewAnchorTitle] = useState("");
  const [newAnchorSummary, setNewAnchorSummary] = useState("");
  const [showFoldedImpressions, setShowFoldedImpressions] = useState(false);
  const [diffSnapId, setDiffSnapId] = useState<string | null>(null);
  const [config, setConfig] = useState<PalaceConfig>(() => loadPalaceConfig());
  const [counts, setCounts] = useState({
    plates: 0,
    activeStates: 0,
    boxes: 0,
    nodes: 0,
    dailies: 0,
    activeTensions: 0,
    impressions: 0,
    anchors: 0,
  });

  // Linter & pipeline action state
  const [lintIssues, setLintIssues] = useState<PalaceLintIssue[]>([]);
  const [busyAction, setBusyAction] = useState<string>("");
  const [migDays, setMigDays] = useState<number>(config.migrationDefaultDays ?? 0);
  const [migStart, setMigStart] = useState<string>("");
  const [migEnd, setMigEnd] = useState<string>("");
  const [migWipe, setMigWipe] = useState<boolean>(false);
  const [missingScan, setMissingScan] = useState<PalaceMissingDatesScan | null>(null);
  const [rewindDate, setRewindDate] = useState<string>("");
  const [confirmWipeChar, setConfirmWipeChar] = useState<boolean>(false);

  // Pagination states for directory tabs
  const [statePage, setStatePage] = useState(1);
  const [stateStatusFilter, setStateStatusFilter] = useState<PalaceStateStatus | "all">("active");
  const [selectedStateIds, setSelectedStateIds] = useState<string[]>([]);
  const [stateReplayProgress, setStateReplayProgress] = useState<PalaceStateReplayProgress | null>(null);
  const [stateReplayNextIdx, setStateReplayNextIdx] = useState<number>(0);
  const stateReplayStopRef = useRef(false);
  const [boxPage, setBoxPage] = useState(1);
  const [standalonePage, setStandalonePage] = useState(1);
  const [tensionPage, setTensionPage] = useState(1);
  const [tensionStatusFilter, setTensionStatusFilter] = useState<"active" | "archived" | "all">("active");
  const [tensionClusterView, setTensionClusterView] = useState<boolean>(false);
  const [selectedTensionIds, setSelectedTensionIds] = useState<string[]>([]);
  const [tensionBatchProgress, setTensionBatchProgress] = useState<PalaceTensionBatchProgress | null>(null);
  const tensionBatchStopRef = useRef(false);
  const [missingEmbStats, setMissingEmbStats] = useState<PalaceMissingEmbeddingStats>({
    nodes: 0,
    boxes: 0,
    dailies: 0,
    communities: 0,
    total: 0,
  });
  const [embBackfillProgress, setEmbBackfillProgress] = useState<PalaceEmbeddingBackfillProgress | null>(null);
  const embBackfillStopRef = useRef(false);
  const [polishCategories, setPolishCategories] = useState<PalacePolishCategory[]>([
    "plates",
    "boxes",
    "states",
    "activeTensions",
    "nodes",
    "impressions",
  ]);
  const [polishProgress, setPolishProgress] = useState<PalacePolishProgress | null>(null);
  const polishStopRef = useRef(false);
  const [dailyPage, setDailyPage] = useState(1);
  const [receiptPage, setReceiptPage] = useState(1);
  const [auditPage, setAuditPage] = useState(1);

  // Directory inline editing state
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editEntities, setEditEntities] = useState("");
  const [editAffects, setEditAffects] = useState("");
  const [editKeywords, setEditKeywords] = useState("");
  const [editValidUntil, setEditValidUntil] = useState("");
  const [editStatus, setEditStatus] = useState("");
  const [addingRoom, setAddingRoom] = useState<PalacePlateRoom | null>(null);
  const [newRoomEntryText, setNewRoomEntryText] = useState("");

  const currentCharacter = useMemo(
    () => characters.find((c) => c.id === characterId) || null,
    [characters, characterId],
  );
  const characterName = currentCharacter?.name || "角色";

  // Load characters once on mount, restoring the last viewed character
  useEffect(() => {
    const chars = loadCharacters();
    setCharacters(chars);
    if (chars.length > 0 && !characterId) {
      const savedId = typeof window !== "undefined" ? localStorage.getItem(LAST_CHAR_STORAGE_KEY) : null;
      const nextId = savedId && chars.some((c) => c.id === savedId) ? savedId : chars[0].id;
      setCharacterId(nextId);
    }
  }, [characterId]);

  // Persist theme & view
  const changeTheme = (next: PalaceTheme) => {
    setTheme(next);
    if (typeof window !== "undefined") localStorage.setItem(THEME_STORAGE_KEY, next);
  };

  const changeView = (next: ViewMode) => {
    setViewMode(next);
    if (typeof window !== "undefined") localStorage.setItem(VIEW_STORAGE_KEY, next);
  };

  const refreshInFlightRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const refreshPendingRef = useRef(false);
  const refreshDataRef = useRef<() => Promise<void>>(async () => {});
  const characterIdRef = useRef(characterId);
  const viewModeRef = useRef(viewMode);
  const dirTabRef = useRef(dirTab);
  characterIdRef.current = characterId;
  viewModeRef.current = viewMode;
  dirTabRef.current = dirTab;

  const refreshShortTermTimeline = useCallback((targetCharId: string) => {
    if (!targetCharId) {
      setShortEvents([]);
      setSharedEvents([]);
      return;
    }
    const timeline = loadNativeTimeline(targetCharId).slice(-200);
    setShortEvents(
      timeline.filter(
        (e) =>
          !(e.sourceApp === "moments" && e.postAuthorType === "user") &&
          !(e.sourceApp === "interview_magazine" && e.sourceDetail === "interview_shared_issue"),
      ),
    );
    setSharedEvents(
      timeline.filter(
        (e) =>
          (e.sourceApp === "moments" && e.postAuthorType === "user") ||
          (e.sourceApp === "chat" && e.sourceDetail === "group") ||
          (e.sourceApp === "interview_magazine" && e.sourceDetail === "interview_shared_issue"),
      ),
    );
  }, []);

  const refreshData = useCallback(async () => {
    const targetCharId = characterId;
    if (!targetCharId) return;
    if (refreshInFlightRef.current) {
      refreshPendingRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    const mySeq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      setEngineMode(getCharacterMemoryMode(targetCharId));
      const [
        pList,
        sList,
        bList,
        nList,
        tList,
        dList,
        em,
        commList,
        repList,
        impList,
        anchList,
        snapList,
      ] = await Promise.all([
        loadPalacePlates(targetCharId),
        loadPalaceStates(targetCharId),
        loadPalaceBoxes(targetCharId),
        loadPalaceNodes(targetCharId),
        loadPalaceTensions(targetCharId),
        loadPalaceDailies(targetCharId),
        loadPalaceEmotion(targetCharId),
        loadPalaceCommunities(targetCharId),
        loadPalaceDigestReports(targetCharId),
        loadPalaceImpressions(targetCharId),
        loadPalaceCalendarAnchors(targetCharId),
        loadPalaceCoreSnapshots(targetCharId),
      ]);
      // Discard stale results if character switched while loading
      if (mySeq !== refreshSeqRef.current || characterIdRef.current !== targetCharId) return;
      const hasEmb = (v: number[] | undefined) => Array.isArray(v) && v.length > 0;
      const missingNodes = nList.filter(
        (n) => n.content.trim().length > 0 && (!hasEmb(n.contentEmbedding) || !hasEmb(n.indexEmbedding)),
      ).length;
      const missingBoxes = bList.filter(
        (b) => b.summary.trim().length > 0 && (!hasEmb(b.summaryEmbedding) || !hasEmb(b.indexEmbedding)),
      ).length;
      const missingDailies = dList.filter(
        (d) => d.content.trim().length > 0 && (!hasEmb(d.contentEmbedding) || !hasEmb(d.indexEmbedding)),
      ).length;
      const missingCommunities = commList.filter(
        (c) => `${c.title}${c.summary}`.trim().length > 0 && !hasEmb(c.embedding),
      ).length;
      setPlates(pList);
      setStates(sList.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      setBoxes(bList.slice().sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)));
      setNodes(nList.slice().sort((a, b) => b.timestamp.localeCompare(a.timestamp)));
      setTensions(tList.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      setDailies(dList.slice().sort((a, b) => b.date.localeCompare(a.date)));
      setEmotion(em);
      setCommunities(commList);
      setDigestReports(repList.slice().sort((a, b) => b.date.localeCompare(a.date)));
      setImpressions(impList);
      setCalendarAnchors(anchList);
      setSnapshots(snapList);
      setCharRunState(loadPalaceCharacterState(targetCharId));
      // 仅在打开「短期与缓冲」页签时才组装跨 16 个来源的原生时间线，避免平时刷新白做开销
      if (viewModeRef.current === "directory" && dirTabRef.current === "short_term") {
        refreshShortTermTimeline(targetCharId);
      }
      setCounts({
        nodes: nList.length,
        boxes: bList.length,
        activeStates: sList.filter((s) => s.status === "active").length,
        plates: pList.reduce((acc, p) => acc + p.entries.length, 0),
        dailies: dList.length,
        activeTensions: tList.filter((t) => t.status === "active").length,
        impressions: impList.filter((i) => !i.foldedIntoId).length,
        anchors: anchList.length,
      });
      setMissingEmbStats({
        nodes: missingNodes,
        boxes: missingBoxes,
        dailies: missingDailies,
        communities: missingCommunities,
        total: missingNodes + missingBoxes + missingDailies + missingCommunities,
      });
      setReceipts(loadPalaceRecallReceipts(targetCharId));
      setAudits(getPalaceFeedAudit().filter((a) => a.characterId === targetCharId));
      setMigration(getPalaceMigrationState(targetCharId));
    } finally {
      refreshInFlightRef.current = false;
      setLoading(false);
      if (refreshPendingRef.current) {
        refreshPendingRef.current = false;
        void refreshDataRef.current();
      }
    }
  }, [characterId, refreshShortTermTimeline]);
  refreshDataRef.current = refreshData;

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  useEffect(() => {
    if (!characterId) {
      setShortEvents([]);
      setSharedEvents([]);
      return;
    }
    if (viewMode === "directory" && dirTab === "short_term") {
      refreshShortTermTimeline(characterId);
    }
  }, [characterId, viewMode, dirTab, refreshShortTermTimeline]);

  // Refresh live when Memory Assistant applies an edit/archive
  useEffect(() => {
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ characterId?: string }>).detail;
      if (!detail?.characterId || detail.characterId === characterId) {
        void refreshData();
      }
    };
    window.addEventListener(MEMORY_PALACE_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(MEMORY_PALACE_UPDATED_EVENT, onUpdated);
  }, [characterId, refreshData]);

  const [assistantBallEnabled, setAssistantBallEnabled] = useState(false);
  useEffect(() => {
    const sync = () => setAssistantBallEnabled(loadChatAppSettings().memoryAssistantEnabled === true);
    sync();
    window.addEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, sync);
    return () => window.removeEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, sync);
  }, []);

  // Poll lightweight migration progress while running; refresh full data only when a day completes or status changes
  useEffect(() => {
    if (!characterId || migration?.status !== "running") return;
    void drivePalaceMigration(characterId, characterName);
    let lastDayIndex = getPalaceMigrationState(characterId)?.dayIndex ?? -1;
    const timer = setInterval(() => {
      const next = getPalaceMigrationState(characterId);
      setMigration(next);
      if (next && (next.dayIndex !== lastDayIndex || next.status !== "running")) {
        lastDayIndex = next.dayIndex;
        void refreshData();
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [characterId, characterName, migration?.status, refreshData]);

  // Re-embedding helper when editing boxes or nodes
  const withBoxEmbeddings = useCallback(async (box: PalaceEventBox): Promise<PalaceEventBox> => {
    const cfg = loadPalaceConfig();
    if (!cfg.vectorRecallEnabled) return box;
    const embCfg = resolveAuxiliaryApiConfig("embeddingApiConfigId");
    if (!embCfg || !resolveEmbeddingModel(embCfg)) return box;
    const [sEmb, iEmb] = await Promise.all([
      generateEmbedding(box.summary, embCfg).catch(() => null),
      generateEmbedding(`${box.title} ${box.entities.join(" ")} ${box.tags.join(" ")}`, embCfg).catch(() => null),
    ]);
    return {
      ...box,
      summaryEmbedding: sEmb ?? box.summaryEmbedding,
      indexEmbedding: iEmb ?? box.indexEmbedding,
    };
  }, []);

  const withNodeEmbeddings = useCallback(async (node: PalaceNode): Promise<PalaceNode> => {
    const cfg = loadPalaceConfig();
    if (!cfg.vectorRecallEnabled) return node;
    const embCfg = resolveAuxiliaryApiConfig("embeddingApiConfigId");
    if (!embCfg || !resolveEmbeddingModel(embCfg)) return node;
    const idxText = (node.indexText || "").trim() || node.content.slice(0, 80);
    const [cEmb, iEmb] = await Promise.all([
      generateEmbedding(node.content, embCfg).catch(() => null),
      generateEmbedding(`${idxText} ${node.entities.join(" ")} ${node.keywords.join(" ")}`, embCfg).catch(() => null),
    ]);
    return {
      ...node,
      indexText: idxText,
      contentEmbedding: cEmb ?? node.contentEmbedding,
      indexEmbedding: iEmb ?? node.indexEmbedding,
    };
  }, []);

  // Unified CRUD handlers (shared between StarSeaCanvas & Directory)
  const handleSavePlate = useCallback(
    async (plate: PalacePlate) => {
      await createPalaceCoreSnapshot(characterId, dateString(0), "manual_edit").catch(() => {});
      await savePalacePlate(plate);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner("已更新铭牌条目（已自动留存回滚快照）。");
    },
    [characterId, refreshData],
  );

  const handleSaveState = useCallback(
    async (item: PalaceStateItem) => {
      await savePalaceState(item);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner(`已更新时效状态「${item.entity}」。`);
    },
    [characterId, refreshData],
  );

  const handleDeleteState = useCallback(
    async (id: string) => {
      await deletePalaceState(id);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner("已移除该时效状态。");
    },
    [characterId, refreshData],
  );

  const handleSaveBox = useCallback(
    async (box: PalaceEventBox) => {
      const updated = await withBoxEmbeddings(box);
      await savePalaceBox(updated);
      await refreshData();
      setBanner(`已保存事件盒「${box.title}」。`);
    },
    [refreshData, withBoxEmbeddings],
  );

  const handleDeleteBox = useCallback(
    async (id: string) => {
      const childNodes = nodes.filter((n) => n.boxId === id);
      if (childNodes.length > 0) {
        await savePalaceNodes(childNodes.map((n) => ({ ...n, boxId: null })));
      }
      await deletePalaceBox(id);
      await refreshData();
      setBanner("已移除该事件盒（旗下片段已保留为独立片段）。");
    },
    [nodes, refreshData],
  );

  const handleSaveNode = useCallback(
    async (node: PalaceNode) => {
      const updated = await withNodeEmbeddings(node);
      await savePalaceNode(updated);
      await mirrorPalaceNodeToFloat(updated).catch(() => {});
      await refreshData();
      setBanner("已更新记忆片段。");
    },
    [refreshData, withNodeEmbeddings],
  );

  const handleDeleteNode = useCallback(
    async (id: string) => {
      const ownerBoxes = boxes.filter((b) => b.nodeIds.includes(id));
      for (const box of ownerBoxes) {
        const nextNodeIds = box.nodeIds.filter((nid) => nid !== id);
        await savePalaceBox({
          ...box,
          nodeIds: nextNodeIds,
          compressedNodeCount: Math.min(box.compressedNodeCount, nextNodeIds.length),
          updatedAt: new Date().toISOString(),
        });
      }
      const linkedOthers = nodes.filter(
        (n) => n.id !== id && n.links.some((l) => l.targetId === id),
      );
      if (linkedOthers.length > 0) {
        await savePalaceNodes(
          linkedOthers.map((n) => ({
            ...n,
            links: n.links.filter((l) => l.targetId !== id),
          })),
        );
      }
      await deletePalaceNode(id);
      await deletePalaceNodeMirrorFromFloat(id).catch(() => {});
      await refreshData();
      setBanner("已移除该记忆片段并清理关联引用。");
    },
    [boxes, nodes, refreshData],
  );

  const handleSaveTension = useCallback(
    async (item: PalaceTensionItem) => {
      await savePalaceTension(item);
      await refreshData();
      setBanner("已更新牵挂与期盼。");
    },
    [refreshData],
  );

  const handleDeleteTension = useCallback(
    async (id: string) => {
      await deletePalaceTension(id);
      await refreshData();
      setBanner("已移除该条牵挂或期盼。");
    },
    [refreshData],
  );

  const handleDeleteDaily = useCallback(
    async (id: string) => {
      await deletePalaceDaily(id);
      await refreshData();
      setBanner("已移除该日日记。");
    },
    [refreshData],
  );

  const handleSaveImpression = useCallback(
    async (imp: PalaceImpression) => {
      await savePalaceImpression(imp);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner("已更新岁月印象。");
    },
    [characterId, refreshData],
  );

  const handleDeleteImpression = useCallback(
    async (id: string) => {
      await deletePalaceImpressionSmart(characterId, id);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner("已级联清理该岁月印象。");
    },
    [characterId, refreshData],
  );

  const handleSaveAnchor = useCallback(
    async (anchor: PalaceCalendarAnchor) => {
      await createPalaceCoreSnapshot(characterId, dateString(0), "manual_edit").catch(() => {});
      await savePalaceCalendarAnchor(anchor);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner(`已更新纪念日「${anchor.title}」。`);
    },
    [characterId, refreshData],
  );

  const handleDeleteAnchor = useCallback(
    async (id: string) => {
      await createPalaceCoreSnapshot(characterId, dateString(0), "manual_edit").catch(() => {});
      await deletePalaceCalendarAnchor(id);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner("已移除该纪念日锚点。");
    },
    [characterId, refreshData],
  );

  // Mode Switch
  const handleSwitchMode = (nextMode: MemoryEngineMode) => {
    if (!characterId) return;
    setCharacterMemoryMode(characterId, nextMode);
    setEngineMode(nextMode);
    setBanner(`已将「${characterName}」切换至 ${MODE_LABELS[nextMode]}。`);
  };

  // Search matching helper
  const q = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback(
    (...parts: Array<string | string[] | undefined>) => {
      if (!q) return true;
      for (const p of parts) {
        if (Array.isArray(p)) {
          if (p.some((item) => item.toLowerCase().includes(q))) return true;
        } else if (typeof p === "string" && p.toLowerCase().includes(q)) {
          return true;
        }
      }
      return false;
    },
    [q],
  );

  // Preset Context Preview
  const presetContext = useMemo(() => {
    if (!characterId) return null;
    try {
      return buildPalaceCharacterContext(characterId);
    } catch {
      return null;
    }
  }, [characterId]);

  const plannedMigrationDates = useMemo(() => {
    if (!characterId) return [];
    return computePalaceMigrationDates(characterId, migDays, {
      start: migStart || undefined,
      end: migEnd || undefined,
    });
  }, [characterId, migDays, migEnd, migStart]);

  // Actions in Directory tools
  const handleRunLint = async () => {
    if (!characterId || busyAction) return;
    setBusyAction("lint");
    try {
      const res = await runPalaceMemoryLinter(characterId, characterName);
      if (!res.success) setBanner(res.error || "体检执行失败。");
      else {
        setLintIssues(res.issues);
        setBanner(
          res.issues.length === 0
            ? "记忆体检完成，当前认知之间没有明显打架。"
            : `记忆体检完成，发现 ${res.issues.length} 处潜在矛盾或过时条目。`,
        );
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleApplyLintFix = async (issue: PalaceLintIssue) => {
    if (!characterId || busyAction) return;
    setBusyAction(issue.id);
    try {
      const ok = await applyPalaceLintFix(characterId, issue);
      if (ok) {
        setLintIssues((prev) => prev.filter((x) => x.id !== issue.id));
        await refreshData();
        setBanner("已执行一键修复并刷新状态。");
      } else {
        setBanner("该条建议为人工提示型，请直接点击对应条目手动修订。");
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleRunReflection = async () => {
    if (!characterId || busyAction) return;
    setBusyAction("reflect");
    try {
      const res = await runPalaceDeepReflection(characterId, characterName);
      await refreshData();
      setBanner(
        res.success
          ? `深层沉思完成：新增 ${res.linksAdded} 条跨节点关联，聚合 ${res.communitiesCount} 个生活主题社区。`
          : res.error || "深层沉思失败。",
      );
    } finally {
      setBusyAction("");
    }
  };

  const handleRunDailyDigestion = async () => {
    if (!characterId || busyAction) return;
    setBusyAction("daily");
    try {
      const today = dateString(0);
      const res = await runPalaceDailyAndDigestion(characterId, characterName, today);
      await refreshData();
      setBanner(
        res.success
          ? `已完成 ${today} 的日记、门牌演进与睡前认知消化。`
          : res.error || "整理日记与消化失败。",
      );
    } finally {
      setBusyAction("");
    }
  };

  const handleStartMigration = async () => {
    if (!characterId || busyAction) return;
    setBusyAction("migrate");
    try {
      const res = await startPalaceMigration(characterId, characterName, {
        days: migDays,
        range: { start: migStart || undefined, end: migEnd || undefined },
        wipeBeforeStart: migWipe,
      });
      setMigration(res.state ?? getPalaceMigrationState(characterId));
      setBanner(
        res.success
          ? "已启动历史记忆后台回放迁移；即使不切换前台模式也会安稳推进。"
          : res.error || "启动迁移失败。",
      );
    } finally {
      setBusyAction("");
    }
  };

  return (
    <div className="mp-root" data-theme={theme}>
      {/* Editorial Top Bar */}
      <header className="mp-header">
        <div className="flex items-center gap-2.5 min-w-0">
          {onBack && (
            <button type="button" onClick={onBack} className="mp-btn px-2 py-1" title="返回">
              <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.35} />
            </button>
          )}
          <div className="min-w-0">
            <div className="mp-kicker">MEMORY PALACE · SANCTUM</div>
            <div className="flex items-center gap-2">
              <h2 className="mp-serif text-base font-medium truncate">记忆宫殿</h2>
              <span className="mp-badge mp-badge-accent">{MODE_LABELS[engineMode]}</span>
            </div>
          </div>
        </div>

        <div className="mp-header-controls">
          {/* Character Select */}
          <select
            className="mp-select w-auto min-w-[110px] max-w-full"
            value={characterId}
            onChange={(e) => {
              const nextId = e.target.value;
              setCharacterId(nextId);
              if (typeof window !== "undefined") localStorage.setItem(LAST_CHAR_STORAGE_KEY, nextId);
              setLintIssues([]);
              setEditingKey(null);
              setStatePage(1);
              setStateReplayProgress(null);
              setStateReplayNextIdx(0);
              setBoxPage(1);
              setTensionPage(1);
              setSelectedTensionIds([]);
              setDailyPage(1);
              setReceiptPage(1);
              setAuditPage(1);
            }}
          >
            {characters.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {ch.name}
              </option>
            ))}
          </select>

          {/* 3-way Engine Switcher */}
          <div className="mp-seg" role="group" aria-label="记忆系统切换">
            {(["native", "complex", "palace"] as MemoryEngineMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => handleSwitchMode(mode)}
                className={`mp-seg-btn ${engineMode === mode ? "is-active" : ""}`}
              >
                {MODE_LABELS[mode]}
              </button>
            ))}
          </div>

          {/* Theme Switcher (Night Milky Way <-> Day Horology) */}
          <div className="mp-seg" role="group" aria-label="昼夜主题">
            <button
              type="button"
              onClick={() => changeTheme("night")}
              className={`mp-seg-btn ${theme === "night" ? "is-active" : ""}`}
            >
              <Moon className="w-3.5 h-3.5" strokeWidth={1.35} />
              <span>黑夜星海</span>
            </button>
            <button
              type="button"
              onClick={() => changeTheme("day")}
              className={`mp-seg-btn ${theme === "day" ? "is-active" : ""}`}
            >
              <Sun className="w-3.5 h-3.5" strokeWidth={1.35} />
              <span>白昼钟表</span>
            </button>
          </div>

          {/* View Switcher (Star Sea Canvas <-> Directory Table) */}
          <div className="mp-seg" role="group" aria-label="视图切换">
            <button
              type="button"
              onClick={() => changeView("canvas")}
              className={`mp-seg-btn ${viewMode === "canvas" ? "is-active" : ""}`}
            >
              <Orbit className="w-3.5 h-3.5" strokeWidth={1.35} />
              <span>星海图谱</span>
            </button>
            <button
              type="button"
              onClick={() => changeView("directory")}
              className={`mp-seg-btn ${viewMode === "directory" ? "is-active" : ""}`}
            >
              <TableProperties className="w-3.5 h-3.5" strokeWidth={1.35} />
              <span>目录表格</span>
            </button>
          </div>

          <AddStarTriggerButton onClick={() => setAddModalOpen(true)} />

          <button
            type="button"
            onClick={() => refreshData()}
            disabled={loading}
            className="mp-btn px-2"
            title="刷新记忆库"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} strokeWidth={1.35} />
          </button>
        </div>
      </header>

      {/* Background Migration Safety Notice */}
      {engineMode !== "palace" && (
        <div
          className="mp-subcard flex flex-wrap items-center justify-between gap-2 text-xs"
          style={{ borderColor: "var(--mp-border-strong)" }}
        >
          <span>
            当前前台仍由「{MODE_LABELS[engineMode]}」驱动主聊天；你可先在后台完成 180 天记忆梳理与校对，随时无损切换回「记忆宫殿」。
          </span>
          <button
            type="button"
            onClick={() => {
              changeView("directory");
              setDirTab("migration");
            }}
            className="mp-btn py-1 px-2.5 text-[11px]"
          >
            打开一键迁移
          </button>
        </div>
      )}

      {/* Status Notice Banner */}
      {banner && (
        <div className="mp-subcard flex items-center justify-between gap-2 text-xs">
          <span style={{ color: "var(--mp-accent)" }}>{banner}</span>
          <button type="button" onClick={() => setBanner("")} className="mp-btn py-0.5 px-2 text-[11px]">
            收起
          </button>
        </div>
      )}

      {/* Mood Continuum & Atlas Summary Strip (完整展示心境 + 绝不横向撑爆) */}
      <div className="mp-card space-y-2 py-2.5 min-w-0 max-w-full">
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
            <div className="flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 shrink-0" strokeWidth={1.35} style={{ color: "var(--mp-accent)" }} />
              <span className="mp-serif">长期心境连续体</span>
            </div>
            {emotion ? (
              <>
                <span className="mp-badge">愉悦 {emotion.valence.toFixed(2)}</span>
                <span className="mp-badge">唤醒 {emotion.arousal.toFixed(2)}</span>
                <span className="mp-badge">亲密 {emotion.closeness.toFixed(2)}</span>
              </>
            ) : (
              <span className="text-xs" style={{ color: "var(--mp-muted)" }}>
                暂无情绪基线，首轮提炼或睡前消化后自动建立
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className="mp-badge">铭牌 {counts.plates}</span>
            <span className="mp-badge mp-badge-conflict">生效状态 {counts.activeStates}</span>
            <span className="mp-badge">事件盒 {counts.boxes}</span>
            <span className="mp-badge">片段 {counts.nodes}</span>
            <span className="mp-badge">牵挂期盼 {counts.activeTensions}</span>
            <span className="mp-badge">日记 {counts.dailies}</span>
          </div>
        </div>

        {emotion?.moodNote && (
          <div
            className="text-xs leading-relaxed whitespace-pre-wrap break-words pt-1.5"
            style={{ color: "var(--mp-ink)", borderTop: "1px solid var(--mp-border)" }}
          >
            「{emotion.moodNote}」
          </div>
        )}
      </div>

      {/* VIEW A: Star Sea / Horology Canvas */}
      {viewMode === "canvas" ? (
        <StarSeaCanvas
          theme={theme}
          plates={plates}
          states={states}
          boxes={boxes}
          nodes={nodes}
          tensions={tensions}
          dailies={dailies}
          communities={communities}
          impressions={impressions}
          calendarAnchors={calendarAnchors}
          onSavePlate={handleSavePlate}
          onSaveState={handleSaveState}
          onDeleteState={handleDeleteState}
          onSaveBox={handleSaveBox}
          onDeleteBox={handleDeleteBox}
          onSaveNode={handleSaveNode}
          onDeleteNode={handleDeleteNode}
          onSaveTension={handleSaveTension}
          onDeleteTension={handleDeleteTension}
          onDeleteDaily={handleDeleteDaily}
          onSaveImpression={handleSaveImpression}
          onDeleteImpression={handleDeleteImpression}
          onSaveAnchor={handleSaveAnchor}
          onDeleteAnchor={handleDeleteAnchor}
          onOpenAddModal={() => setAddModalOpen(true)}
        />
      ) : (
        /* VIEW B: Editorial Directory & Management Suite */
        <div className="space-y-3 min-w-0 max-w-full">
          {/* Search + Tabs */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0">
            <div className="relative w-full sm:flex-1 sm:max-w-md min-w-0">
              <Search
                className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                strokeWidth={1.35}
                style={{ color: "var(--mp-muted)" }}
              />
              <input
                className="mp-input pl-8"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setStatePage(1);
                  setBoxPage(1);
                  setTensionPage(1);
                  setDailyPage(1);
                  setReceiptPage(1);
                  setAuditPage(1);
                }}
                placeholder="检索铭牌、时效状态、事件盒、片段或牵挂…"
              />
            </div>

            <div className="mp-tab-strip">
              {(
                [
                  ["plates_lint", "门牌与快照", ShieldCheck],
                  ["impressions_anchors", "岁月与纪念日", CalendarHeart],
                  ["short_term", "短期与缓冲", Activity],
                  ["boxes_mesh", "事件盒网", Layers],
                  ["emotion_daily", "情绪与日记", BookOpen],
                  ["receipts", "召回回执", FileSearch],
                  ["migration", "一键迁移", Clock],
                  ["config_preset", "配置与预设", SlidersHorizontal],
                  ["audit", "投喂审计", Terminal],
                ] as Array<[DirectoryTab, string, React.ComponentType<{ className?: string; strokeWidth?: number }>]>
              ).map(([tabKey, label, Icon]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setDirTab(tabKey)}
                  className={`mp-tab ${dirTab === tabKey ? "is-active" : ""}`}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={1.35} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* TAB 1: Plates, Temporal State Ledger & Linter */}
          {dirTab === "plates_lint" && (
            <div className="space-y-3">
              {/* Memory Linter */}
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">MEMORY LINTER · 认知矛盾体检官</div>
                    <h3 className="mp-serif text-sm">检查常驻铭牌、时效状态板与活跃事件盒是否互相打架</h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        setBusyAction("stage_digest");
                        try {
                          const res = await runPalaceStageDigestionAndReflection(characterId, characterName);
                          await refreshData();
                          if (res.success) {
                            setBanner(
                              `已完成阶段消化与第一人称沉思：更新门牌 ${res.platesUpdated} 项，建立深层连线 ${res.linksAdded} 条，主题群落 ${res.communitiesCount} 个。`,
                            );
                          } else {
                            setBanner(res.error || "阶段消化与沉思失败。");
                          }
                        } finally {
                          setBusyAction("");
                        }
                      }}
                      disabled={busyAction === "stage_digest"}
                      className="mp-btn"
                    >
                      <Sparkles className="w-3.5 h-3.5" strokeWidth={1.4} />
                      <span>{busyAction === "stage_digest" ? "沉思关联中..." : "让 TA 阶段消化与沉思"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleRunLint}
                      disabled={busyAction === "lint"}
                      className="mp-btn mp-btn-primary"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.4} />
                      <span>{busyAction === "lint" ? "体检中..." : "开始全面体检"}</span>
                    </button>
                  </div>
                </div>

                {lintIssues.length > 0 && (
                  <div className="space-y-2 pt-1">
                    {lintIssues.map((issue) => (
                      <div key={issue.id} className="mp-subcard flex flex-wrap items-start justify-between gap-2 text-xs">
                        <div className="space-y-1 flex-1 min-w-[200px]">
                          <div className="flex items-center gap-1.5">
                            <span className={`mp-badge ${issue.severity === "high" ? "mp-badge-conflict" : ""}`}>
                              {issue.severity === "high" ? "高冲突" : "提醒"}
                            </span>
                            <span className="font-medium">{issue.description}</span>
                          </div>
                          {issue.suggestion && (
                            <div style={{ color: "var(--mp-muted)" }}>建议：{issue.suggestion}</div>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              openMemoryAssistant({
                                characterId,
                                tab: "discuss",
                                lintIssue: issue,
                                autoSend: true,
                              })
                            }
                            className="mp-btn mp-btn-primary py-1 px-2.5"
                          >
                            <Sparkles className="w-3 h-3" strokeWidth={1.4} />
                            <span>交给记忆助手核对</span>
                          </button>
                          {issue.action !== "note_only" && (
                            <button
                              type="button"
                              onClick={() => handleApplyLintFix(issue)}
                              disabled={busyAction === issue.id}
                              className="mp-btn py-1 px-2.5"
                            >
                              {busyAction === issue.id ? "修复中..." : "一键修复"}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Temporal State Ledger */}
              <div className="mp-card space-y-2.5">
                {(() => {
                  const activeCount = states.filter((s) => s.status === "active").length;
                  const expiredCount = states.filter((s) => s.status === "expired").length;
                  const suspendedCount = states.filter((s) => s.status === "suspended").length;
                  const supersededCount = states.filter((s) => s.status === "superseded").length;
                  const filteredStates = states.filter((s) => {
                    if (stateStatusFilter !== "all" && s.status !== stateStatusFilter) return false;
                    return matchesQuery(s.entity, s.state, s.affects, s.triggerKeywords);
                  });
                  const pageSize = 8;
                  const pagedStates = filteredStates.slice((statePage - 1) * pageSize, statePage * pageSize);
                  const selectedActiveIds = selectedStateIds.filter((id) =>
                    states.some((s) => s.id === id && s.status === "active"),
                  );
                  const toggleStateSelect = (id: string) => {
                    setSelectedStateIds((prev) =>
                      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
                    );
                  };
                  const statusLabels: Record<PalaceStateStatus | "all", string> = {
                    active: `生效中 ${activeCount}`,
                    expired: `已到期 ${expiredCount}`,
                    suspended: `已暂停 ${suspendedCount}`,
                    superseded: `已被替代 ${supersededCount}`,
                    all: `全部 ${states.length}`,
                  };

                  return (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="mp-kicker">TEMPORAL STATE LEDGER · 时效状态板</div>
                          <h3 className="mp-serif text-sm">近期生活状况与阶段变化（归档后不再常驻注入，仍保留供关键词与本地资料库查阅）</h3>
                        </div>
                        <span className="mp-badge mp-badge-conflict">
                          活跃 {activeCount} / 总计 {states.length}
                        </span>
                      </div>

                      {/* 状态筛选 + 全量审视沉淀 / 批量归档 */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(["active", "expired", "suspended", "superseded", "all"] as Array<PalaceStateStatus | "all">).map(
                            (stKey) => (
                              <button
                                key={stKey}
                                type="button"
                                onClick={() => {
                                  setStateStatusFilter(stKey);
                                  setStatePage(1);
                                }}
                                className={`mp-btn py-0.5 px-2 text-[11px] ${
                                  stateStatusFilter === stKey ? "mp-btn-primary" : ""
                                }`}
                              >
                                {statusLabels[stKey]}
                              </button>
                            ),
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {busyAction === "state_replay" ? (
                            <button
                              type="button"
                              onClick={() => {
                                stateReplayStopRef.current = true;
                              }}
                              className="mp-btn mp-btn-danger py-1 px-2.5 text-[11px]"
                            >
                              <Pause className="w-3 h-3" strokeWidth={1.4} />
                              <span>暂停分批归档</span>
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={Boolean(busyAction) || activeCount === 0}
                                onClick={async () => {
                                  stateReplayStopRef.current = false;
                                  setBusyAction("state_replay");
                                  const startFrom = stateReplayNextIdx;
                                  try {
                                    const res = await runPalaceStateReplayByChat(characterId, characterName, {
                                      batchSize: 35,
                                      startBatchIndex: startFrom,
                                      shouldStop: () => stateReplayStopRef.current,
                                      onProgress: async (prog) => {
                                        setStateReplayProgress(prog);
                                        setStateReplayNextIdx(prog.nextBatchIndex);
                                        await refreshData();
                                      },
                                    });
                                    await refreshData();
                                    if (res.stopped) {
                                      setStateReplayNextIdx(res.nextBatchIndex);
                                      setBanner(
                                        `已暂停分批带证据归档（已完成 ${res.doneBatches}/${res.totalBatches} 批）：本次归档 ${res.archivedCount} 条，可随时继续。`,
                                      );
                                    } else if (res.success) {
                                      setStateReplayNextIdx(0);
                                      setStateReplayProgress(null);
                                      setSelectedStateIds([]);
                                      setBanner(
                                        `已完成全部 ${res.totalBatches} 批带证据状态归档审视：共归档 ${res.archivedCount} 条（未修改任何原文）。`,
                                      );
                                    } else {
                                      setStateReplayNextIdx(res.nextBatchIndex);
                                      setBanner(res.error || "分批归档审视暂停。");
                                    }
                                  } finally {
                                    setBusyAction("");
                                  }
                                }}
                                className="mp-btn mp-btn-primary py-1 px-2.5 text-[11px]"
                              >
                                <History className="w-3 h-3" strokeWidth={1.4} />
                                <span>
                                  {stateReplayNextIdx > 0
                                    ? `继续分批归档（第 ${stateReplayNextIdx + 1} 批）`
                                    : "分批带证据审视归档（35条/批）"}
                                </span>
                              </button>
                              {stateReplayNextIdx > 0 && (
                                <button
                                  type="button"
                                  disabled={Boolean(busyAction)}
                                  onClick={() => {
                                    setStateReplayNextIdx(0);
                                    setStateReplayProgress(null);
                                  }}
                                  className="mp-btn py-1 px-2 text-[11px]"
                                  title="清除当前回放断点，下次从最早活跃状态重新开始"
                                >
                                  重置断点
                                </button>
                              )}
                            </>
                          )}
                          <button
                            type="button"
                            disabled={Boolean(busyAction) || activeCount === 0}
                            onClick={async () => {
                              setBusyAction("state_review");
                              try {
                                const res = await runPalaceFullStateReview(characterId, characterName);
                                await refreshData();
                                if (res.success) {
                                  setSelectedStateIds([]);
                                  setBanner(
                                    `已完成全量审视沉淀（共 ${res.totalReviewed} 条）：归档 ${res.archivedCount} 条，精简 ${res.refinedCount} 条${res.note ? `。${res.note}` : "。"}`,
                                  );
                                } else {
                                  setBanner(res.error || "全量审视沉淀失败。");
                                }
                              } finally {
                                setBusyAction("");
                              }
                            }}
                            className="mp-btn py-1 px-2.5 text-[11px]"
                          >
                            <Sparkles className="w-3 h-3" strokeWidth={1.4} />
                            <span>{busyAction === "state_review" ? "审视沉淀中..." : "全量审视（近期聊天）"}</span>
                          </button>
                          {selectedActiveIds.length > 0 && (
                            <>
                              <button
                                type="button"
                                disabled={busyAction === "state_review"}
                                onClick={async () => {
                                  setBusyAction("state_review");
                                  try {
                                    const res = await runPalaceFullStateReview(characterId, characterName, {
                                      targetIds: selectedActiveIds,
                                    });
                                    await refreshData();
                                    if (res.success) {
                                      setSelectedStateIds([]);
                                      setBanner(
                                        `已完成选中审视沉淀（共 ${res.totalReviewed} 条）：归档 ${res.archivedCount} 条，精简 ${res.refinedCount} 条${res.note ? `。${res.note}` : "。"}`,
                                      );
                                    } else {
                                      setBanner(res.error || "选中审视沉淀失败。");
                                    }
                                  } finally {
                                    setBusyAction("");
                                  }
                                }}
                                className="mp-btn py-1 px-2.5 text-[11px]"
                              >
                                审视沉淀选中（{selectedActiveIds.length}）
                              </button>
                              <button
                                type="button"
                                disabled={busyAction === "state_archive"}
                                onClick={async () => {
                                  setBusyAction("state_archive");
                                  try {
                                    const nowIso = new Date().toISOString();
                                    const toArchive = states
                                      .filter((s) => selectedActiveIds.includes(s.id) && s.status === "active")
                                      .map((s) => ({ ...s, status: "expired" as const, updatedAt: nowIso }));
                                    if (toArchive.length > 0) {
                                      await savePalaceStates(toArchive);
                                      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
                                    }
                                    setSelectedStateIds([]);
                                    await refreshData();
                                    setBanner(`已将 ${toArchive.length} 条状态归档为已到期（未删除，仍可通过关键词与本地资料库查阅）。`);
                                  } finally {
                                    setBusyAction("");
                                  }
                                }}
                                className="mp-btn py-1 px-2.5 text-[11px]"
                              >
                                批量归档（{selectedActiveIds.length}）
                              </button>
                            </>
                          )}
                          {pagedStates.some((s) => s.status === "active") && (
                            <button
                              type="button"
                              onClick={() => {
                                const pageActiveIds = pagedStates.filter((s) => s.status === "active").map((s) => s.id);
                                const allPicked = pageActiveIds.every((id) => selectedStateIds.includes(id));
                                setSelectedStateIds((prev) =>
                                  allPicked
                                    ? prev.filter((id) => !pageActiveIds.includes(id))
                                    : Array.from(new Set([...prev, ...pageActiveIds])),
                                );
                              }}
                              className="mp-btn py-0.5 px-2 text-[11px]"
                            >
                              全选本页活跃
                            </button>
                          )}
                          {selectedStateIds.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setSelectedStateIds([])}
                              className="mp-btn py-0.5 px-2 text-[11px]"
                            >
                              清空勾选
                            </button>
                          )}
                        </div>
                      </div>

                      {stateReplayProgress && (
                        <div className="mp-subcard space-y-1.5 text-[11px]">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              分批带证据归档进度：第 {stateReplayProgress.doneBatches} / {stateReplayProgress.totalBatches} 批（{stateReplayProgress.currentRange}）
                            </span>
                            <span style={{ color: "var(--mp-accent)" }}>
                              已归档 {stateReplayProgress.archivedCount} · 剩余活跃 {stateReplayProgress.remainingActive}
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full overflow-hidden" style={{ background: "rgba(128,128,128,0.2)" }}>
                            <div
                              className="h-full transition-all"
                              style={{
                                width: `${Math.min(
                                  100,
                                  Math.round(
                                    (stateReplayProgress.doneBatches / Math.max(1, stateReplayProgress.totalBatches)) * 100,
                                  ),
                                )}%`,
                                background: "var(--mp-accent)",
                              }}
                            />
                          </div>
                        </div>
                      )}

                      {filteredStates.length === 0 ? (
                        <div className="text-xs py-2" style={{ color: "var(--mp-muted)" }}>
                          当前筛选下暂无匹配的时效状态条目。
                        </div>
                      ) : (
                        <>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            {pagedStates.map((st) => {
                              const isEdit = editingKey === `state:${st.id}`;
                              const isChecked = selectedStateIds.includes(st.id);
                              return (
                                <div key={st.id} className="mp-subcard space-y-1.5 text-xs">
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      {st.status === "active" && (
                                        <input
                                          type="checkbox"
                                          checked={isChecked}
                                          onChange={() => toggleStateSelect(st.id)}
                                          className="shrink-0"
                                          aria-label={`选择状态 ${st.entity}`}
                                        />
                                      )}
                                      <span
                                        className={`mp-badge shrink-0 ${st.status === "active" ? "mp-badge-conflict" : ""}`}
                                      >
                                        {st.status}
                                      </span>
                                      <span className="mp-serif font-medium truncate">{st.entity}</span>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (isEdit) {
                                            setEditingKey(null);
                                          } else {
                                            setEditingKey(`state:${st.id}`);
                                            setEditTitle(st.entity);
                                            setEditBody(st.state);
                                            setEditAffects(st.affects.join("、"));
                                            setEditKeywords(st.triggerKeywords.join("、"));
                                            setEditValidUntil(st.validUntil ? st.validUntil.slice(0, 10) : "");
                                            setEditStatus(st.status);
                                          }
                                        }}
                                        className="mp-btn py-0.5 px-2 text-[11px]"
                                      >
                                        <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                        <span>{isEdit ? "收起" : "编辑"}</span>
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteState(st.id)}
                                        className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                      >
                                        <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                      </button>
                                    </div>
                                  </div>

                                  {isEdit ? (
                                    <div className="space-y-1.5 pt-1">
                                      <input className="mp-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                                      <textarea rows={2} className="mp-textarea" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
                                      <input className="mp-input" value={editAffects} onChange={(e) => setEditAffects(e.target.value)} placeholder="影响范围（顿号分隔）" />
                                      <input className="mp-input" value={editKeywords} onChange={(e) => setEditKeywords(e.target.value)} placeholder="触发关键词（顿号分隔）" />
                                      <div className="grid grid-cols-2 gap-1.5">
                                        <input type="date" className="mp-input" value={editValidUntil} onChange={(e) => setEditValidUntil(e.target.value)} />
                                        <select className="mp-select" value={editStatus} onChange={(e) => setEditStatus(e.target.value)}>
                                          <option value="active">active (生效)</option>
                                          <option value="suspended">suspended (暂停)</option>
                                          <option value="expired">expired (到期)</option>
                                          <option value="superseded">superseded (已替代)</option>
                                        </select>
                                      </div>
                                      <div className="flex justify-end gap-1.5">
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            await handleSaveState({
                                              ...st,
                                              entity: editTitle.trim() || st.entity,
                                              state: editBody.trim() || st.state,
                                              affects: splitTokens(editAffects),
                                              triggerKeywords: splitTokens(editKeywords),
                                              validUntil: editValidUntil.trim() ? `${editValidUntil.trim()}T23:59:59.000Z` : null,
                                              status: (editStatus as PalaceStateStatus) || st.status,
                                              updatedAt: new Date().toISOString(),
                                            });
                                            setEditingKey(null);
                                          }}
                                          className="mp-btn mp-btn-primary py-1 px-2.5"
                                        >
                                          <Check className="w-3 h-3" strokeWidth={1.5} />
                                          <span>保存</span>
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <>
                                      <div className="leading-relaxed">{st.state}</div>
                                      <div className="flex flex-wrap gap-1 text-[11px]" style={{ color: "var(--mp-muted)" }}>
                                        <span>{st.validUntil ? `至 ${st.validUntil.slice(0, 10)}` : "长期生效"}</span>
                                        {st.affects.length > 0 && <span>· 影响：{st.affects.join("、")}</span>}
                                      </div>
                                    </>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          <PaginationBar page={statePage} pageSize={pageSize} total={filteredStates.length} onChange={setStatePage} />
                        </>
                      )}
                    </>
                  );
                })()}
              </div>

              {/* Core Plates: Partner Self-Notes + Four System Room Plates */}
              <div className="mp-card space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">CORE PLATES · 常驻门牌（每轮直注 · 支持编号增改归档）</div>
                    <h3 className="mp-serif text-sm">「我亲手记下的事」专属于爱人，后台消化与容量上限不会触碰；其余四块由系统协同维护</h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(() => {
                      const totalEntries = plates.reduce((s, p) => s + p.entries.length, 0);
                      const totalChars = plates.reduce(
                        (s, p) => s + p.entries.reduce((acc, e) => acc + e.text.length, 0),
                        0,
                      );
                      return (
                        <>
                          <span className="mp-badge">
                            {totalEntries} 条 · 共 {totalChars} 字
                          </span>
                          <button
                            type="button"
                            disabled={busyAction === "plate_review" || totalEntries === 0}
                            onClick={async () => {
                              setBusyAction("plate_review");
                              try {
                                const res = await runPalacePlateReview(characterId, characterName);
                                await refreshData();
                                if (res.success) {
                                  setBanner(
                                    `已完成门牌审视精简（共 ${res.totalReviewed} 条）：精简 ${res.updatedCount} 条，降级归档 ${res.demotedCount} 条（已自动备份快照）${res.note ? `。${res.note}` : "。"}`,
                                  );
                                } else {
                                  setBanner(res.error || "门牌审视精简失败。");
                                }
                              } finally {
                                setBusyAction("");
                              }
                            }}
                            className="mp-btn mp-btn-primary py-1 px-2.5 text-[11px]"
                          >
                            <Sparkles className="w-3 h-3" strokeWidth={1.4} />
                            <span>{busyAction === "plate_review" ? "精简梳理中..." : "审视精简当前门牌"}</span>
                          </button>
                        </>
                      );
                    })()}
                  </div>
                </div>

                {(() => {
                  const renderRoomCard = (room: PalacePlateRoom, isSelfNotes: boolean) => {
                    const plate = plates.find((p) => p.room === room);
                    const allEntries = plate?.entries || [];
                    const entriesWithIndex = allEntries
                      .map((entry, idx) => ({ entry, code: `${PLATE_CODE_PREFIX[room]}${idx + 1}` }))
                      .filter(({ entry }) => matchesQuery(entry.text));
                    return (
                      <div
                        key={room}
                        className="mp-subcard space-y-2"
                        style={isSelfNotes ? { borderColor: "var(--mp-accent)" } : undefined}
                      >
                        <div className="flex items-center justify-between gap-2 pb-1.5" style={{ borderBottom: "1px solid var(--mp-border)" }}>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="mp-serif text-sm">{ROOM_LABELS[room]}</span>
                              <span className="mp-badge">{allEntries.length} 条</span>
                              {isSelfNotes && <span className="mp-badge mp-badge-accent">不受后台消化与容量限制</span>}
                            </div>
                            {isSelfNotes && (
                              <div className="text-[11px] mt-0.5" style={{ color: "var(--mp-muted)" }}>
                                爱人调用「写入记忆」默认写在这里（编号 P1、P2…），可自由增改归档；也可按编号修正下方四块门牌的误记条文。
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setAddingRoom(addingRoom === room ? null : room);
                              setNewRoomEntryText("");
                            }}
                            className="mp-btn py-0.5 px-2 text-[11px] shrink-0"
                          >
                            {addingRoom === room ? "取消" : "+ 刻录条文"}
                          </button>
                        </div>

                        {addingRoom === room && (
                          <div className="mp-subcard space-y-1.5">
                            <textarea
                              rows={2}
                              className="mp-textarea"
                              value={newRoomEntryText}
                              onChange={(e) => setNewRoomEntryText(e.target.value)}
                              placeholder={isSelfNotes ? "输入想让爱人常驻记住的话…" : "输入常驻认知条文…"}
                            />
                            <div className="flex justify-end">
                              <button
                                type="button"
                                onClick={async () => {
                                  const txt = newRoomEntryText.trim();
                                  if (!txt || !characterId) return;
                                  const nowIso = new Date().toISOString();
                                  const entry = {
                                    id: `pplate_${room}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                                    text: txt,
                                    firstLearnedAt: nowIso,
                                    sourceCount: 1,
                                    updatedAt: nowIso,
                                  };
                                  await handleSavePlate({
                                    id: plate?.id ?? palacePlateId(characterId, room),
                                    characterId,
                                    room,
                                    entries: plate ? [...plate.entries, entry] : [entry],
                                    updatedAt: nowIso,
                                  });
                                  setAddingRoom(null);
                                  setNewRoomEntryText("");
                                }}
                                className="mp-btn mp-btn-primary py-1 px-2.5 text-[11px]"
                              >
                                写入铭牌
                              </button>
                            </div>
                          </div>
                        )}

                        {entriesWithIndex.length === 0 ? (
                          <div className="text-xs py-1" style={{ color: "var(--mp-muted)" }}>
                            {isSelfNotes ? "爱人还没有亲手写下条目" : "暂无条目"}
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {entriesWithIndex.map(({ entry, code }) => {
                              const eKey = `plate:${room}:${entry.id}`;
                              const isEdit = editingKey === eKey;
                              return (
                                <div key={entry.id} className="mp-subcard text-xs space-y-1">
                                  {isEdit ? (
                                    <div className="space-y-1.5">
                                      <textarea rows={2} className="mp-textarea" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
                                      <div className="flex justify-end gap-1">
                                        <button type="button" onClick={() => setEditingKey(null)} className="mp-btn py-0.5 px-2 text-[11px]">取消</button>
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            if (!plate) return;
                                            const nowIso = new Date().toISOString();
                                            await handleSavePlate({
                                              ...plate,
                                              entries: plate.entries.map((x) =>
                                                x.id === entry.id ? { ...x, text: editBody.trim() || x.text, updatedAt: nowIso } : x,
                                              ),
                                              updatedAt: nowIso,
                                            });
                                            setEditingKey(null);
                                          }}
                                          className="mp-btn mp-btn-primary py-0.5 px-2 text-[11px]"
                                        >
                                          保存
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="flex items-start justify-between gap-2">
                                      <div className="space-y-0.5 flex-1">
                                        <div className="leading-relaxed">
                                          <span className="mp-badge mp-mono mr-1">[{code}]</span>
                                          {entry.locked && <span className="mp-badge mp-badge-accent mr-1">已锁</span>}
                                          {entry.pinned && <span className="mp-badge mr-1">置顶</span>}
                                          {entry.text}
                                        </div>
                                        <div className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                                          印证 {entry.sourceCount} 次 · 始见 {entry.firstLearnedAt.slice(0, 10)} · {entry.text.length} 字
                                        </div>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        {!isSelfNotes && (
                                          <button
                                            type="button"
                                            onClick={async () => {
                                              if (!plate) return;
                                              await handleSavePlate({
                                                ...plate,
                                                entries: plate.entries.map((x) =>
                                                  x.id === entry.id ? { ...x, pinned: !x.pinned } : x,
                                                ),
                                                updatedAt: new Date().toISOString(),
                                              });
                                            }}
                                            className={`mp-btn py-0.5 px-1.5 ${entry.pinned ? "mp-btn-primary" : ""}`}
                                            title={entry.pinned ? "取消置顶（允许自动归档）" : "置顶（防止超容量被自动归档）"}
                                          >
                                            <Pin className="w-3 h-3" strokeWidth={1.35} />
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            if (!plate) return;
                                            await handleSavePlate({
                                              ...plate,
                                              entries: plate.entries.map((x) =>
                                                x.id === entry.id ? { ...x, locked: !x.locked } : x,
                                              ),
                                              updatedAt: new Date().toISOString(),
                                            });
                                          }}
                                          className={`mp-btn py-0.5 px-1.5 ${entry.locked ? "mp-btn-primary" : ""}`}
                                          title={entry.locked ? "解锁（允许模型修订或归档）" : "锁定（禁止模型修改或归档）"}
                                        >
                                          <Lock className="w-3 h-3" strokeWidth={1.35} />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setEditingKey(eKey);
                                            setEditBody(entry.text);
                                          }}
                                          className="mp-btn py-0.5 px-1.5"
                                          title="编辑"
                                        >
                                          <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            if (!plate) return;
                                            await handleSavePlate({
                                              ...plate,
                                              entries: plate.entries.filter((x) => x.id !== entry.id),
                                              updatedAt: new Date().toISOString(),
                                            });
                                          }}
                                          className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                          title="删除"
                                        >
                                          <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  };

                  return (
                    <>
                      {renderRoomCard("self_notes", true)}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {(["user", "self", "bond", "shared_jokes"] as PalacePlateRoom[]).map((room) =>
                          renderRoomCard(room, false),
                        )}
                      </div>
                    </>
                  );
                })()}
              </div>

              {/* Core Version Snapshots & Rollback */}
              <div className="mp-card space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">CORE SNAPSHOTS · 核心记忆版本快照（支持一键回滚）</div>
                    <h3 className="mp-serif text-sm">每次认知消化、工具写入或手动编辑前自动备份</h3>
                  </div>
                  <span className="mp-badge">{snapshots.length} 个快照</span>
                </div>
                {snapshots.length === 0 ? (
                  <div className="text-xs py-2" style={{ color: "var(--mp-muted)" }}>
                    暂无版本快照。下次发生门牌更新、纪念日增改或手动编辑时会自动留档。
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-96 overflow-y-auto">
                    {snapshots.slice(0, 12).map((snap) => {
                      const totalItems = snap.plates.reduce((s, p) => s + p.entries.length, 0);
                      const reasonLabel =
                        snap.reason === "digestion"
                          ? "夜间消化前"
                          : snap.reason === "tool_write"
                            ? "主动写入前"
                            : snap.reason === "linter_fix"
                              ? "体检修复前"
                              : snap.reason === "plate_review"
                                ? "门牌精简前"
                                : snap.reason === "rollback"
                                  ? "回滚兜底"
                                  : "手动修改前";
                      const isDiffOpen = diffSnapId === snap.id;
                      const diffInfo = isDiffOpen
                        ? (() => {
                            const curPlateSet = new Set<string>();
                            for (const p of plates) {
                              for (const en of p.entries) {
                                curPlateSet.add(`[${ROOM_LABELS[p.room]}] ${en.text.trim()}`);
                              }
                            }
                            const snapPlateSet = new Set<string>();
                            for (const p of snap.plates) {
                              for (const en of p.entries) {
                                snapPlateSet.add(`[${ROOM_LABELS[p.room]}] ${en.text.trim()}`);
                              }
                            }
                            const curAnchorSet = new Set(
                              calendarAnchors.map((a) => `${a.monthDay} ${a.title}：${a.summary}`),
                            );
                            const snapAnchorSet = new Set(
                              snap.anchors.map((a) => `${a.monthDay} ${a.title}：${a.summary}`),
                            );
                            return {
                              platesToRestore: Array.from(snapPlateSet).filter((x) => !curPlateSet.has(x)),
                              platesToRemove: Array.from(curPlateSet).filter((x) => !snapPlateSet.has(x)),
                              anchorsToRestore: Array.from(snapAnchorSet).filter((x) => !curAnchorSet.has(x)),
                              anchorsToRemove: Array.from(curAnchorSet).filter((x) => !snapAnchorSet.has(x)),
                            };
                          })()
                        : null;
                      return (
                        <div key={snap.id} className="mp-subcard space-y-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <History className="w-3 h-3" strokeWidth={1.35} />
                                <span className="font-medium">{formatLocalDateTime(snap.createdAt)}</span>
                                <span className="mp-badge">{reasonLabel}</span>
                                <span className="mp-badge">门牌 {totalItems} 条 · 锚点 {snap.anchors.length} 个</span>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setDiffSnapId(isDiffOpen ? null : snap.id)}
                                className={`mp-btn py-1 px-2 text-[11px] ${isDiffOpen ? "mp-btn-primary" : ""}`}
                              >
                                {isDiffOpen ? "收起对比" : "对比差异"}
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  setBusyAction(`rollback:${snap.id}`);
                                  try {
                                    const ok = await rollbackPalaceCoreSnapshot(characterId, snap.id);
                                    setDiffSnapId(null);
                                    await refreshData();
                                    setBanner(ok ? "已回滚到该历史核心版本。" : "未找到目标快照。");
                                  } finally {
                                    setBusyAction("");
                                  }
                                }}
                                disabled={busyAction === `rollback:${snap.id}`}
                                className="mp-btn py-1 px-2.5 text-[11px]"
                              >
                                {busyAction === `rollback:${snap.id}` ? "回滚中..." : "回滚到此版本"}
                              </button>
                            </div>
                          </div>
                          {diffInfo && (
                            <div
                              className="p-2 rounded space-y-1.5 text-[11px]"
                              style={{ background: "rgba(0,0,0,0.14)", border: "1px solid var(--mp-border)" }}
                            >
                              {diffInfo.platesToRestore.length === 0 &&
                              diffInfo.platesToRemove.length === 0 &&
                              diffInfo.anchorsToRestore.length === 0 &&
                              diffInfo.anchorsToRemove.length === 0 ? (
                                <div style={{ color: "var(--mp-muted)" }}>
                                  该快照与当前门牌及纪念日完全一致，回滚不会产生变更。
                                </div>
                              ) : (
                                <>
                                  {diffInfo.platesToRestore.length > 0 && (
                                    <div className="space-y-0.5">
                                      <div className="font-medium" style={{ color: "#34d399" }}>
                                        + 回滚后将恢复的门牌（{diffInfo.platesToRestore.length}）
                                      </div>
                                      {diffInfo.platesToRestore.map((line) => (
                                        <div key={`pr:${line}`} className="pl-2 opacity-90">+ {line}</div>
                                      ))}
                                    </div>
                                  )}
                                  {diffInfo.platesToRemove.length > 0 && (
                                    <div className="space-y-0.5">
                                      <div className="font-medium" style={{ color: "#f87171" }}>
                                        - 回滚后将撤回的新增门牌（{diffInfo.platesToRemove.length}）
                                      </div>
                                      {diffInfo.platesToRemove.map((line) => (
                                        <div key={`pm:${line}`} className="pl-2 opacity-90">- {line}</div>
                                      ))}
                                    </div>
                                  )}
                                  {diffInfo.anchorsToRestore.length > 0 && (
                                    <div className="space-y-0.5">
                                      <div className="font-medium" style={{ color: "#34d399" }}>
                                        + 回滚后将恢复的纪念日（{diffInfo.anchorsToRestore.length}）
                                      </div>
                                      {diffInfo.anchorsToRestore.map((line) => (
                                        <div key={`ar:${line}`} className="pl-2 opacity-90">+ {line}</div>
                                      ))}
                                    </div>
                                  )}
                                  {diffInfo.anchorsToRemove.length > 0 && (
                                    <div className="space-y-0.5">
                                      <div className="font-medium" style={{ color: "#f87171" }}>
                                        - 回滚后将撤回的新增纪念日（{diffInfo.anchorsToRemove.length}）
                                      </div>
                                      {diffInfo.anchorsToRemove.map((line) => (
                                        <div key={`am:${line}`} className="pl-2 opacity-90">- {line}</div>
                                      ))}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 1.5: Time-Ladder Impressions & Calendar Anchors */}
          {dirTab === "impressions_anchors" && (
            <div className="space-y-3 text-xs">
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">TIME-LADDER IMPRESSIONS · 岁月温柔滤镜印象（拼入核心记忆）</div>
                    <h3 className="mp-serif text-sm">
                      每月 {config.anchorDay} 日切分：月度 -&gt; 季度(3m) -&gt; 半年度(6m) -&gt; 年度(12m封顶且免算预算)
                    </h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setShowFoldedImpressions((v) => !v)}
                      className="mp-btn py-1 px-2.5"
                    >
                      {showFoldedImpressions ? "仅看当前注入" : "查看已折叠底稿"}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        setBusyAction("impressions");
                        try {
                          const res = await ensurePalaceImpressionsUpToDate(characterId, characterName);
                          await refreshData();
                          if (res.error) {
                            setBanner(`周期印象已暂停（未跳过）：${res.error}（本次已新生成 ${res.generated} 份、折叠 ${res.folded} 份，可稍后继续补全）`);
                          } else {
                            setBanner(`周期印象梳理完成：新生成 ${res.generated} 份，向上折叠 ${res.folded} 份。`);
                          }
                        } finally {
                          setBusyAction("");
                        }
                      }}
                      disabled={busyAction === "impressions"}
                      className="mp-btn mp-btn-primary"
                    >
                      <Sparkles className="w-3.5 h-3.5" strokeWidth={1.35} />
                      <span>{busyAction === "impressions" ? "回望整理中..." : "补全/折叠周期印象"}</span>
                    </button>
                  </div>
                </div>

                {(() => {
                  const visible = impressions.filter((imp) => {
                    if (!imp.summary.trim()) return false;
                    if (!showFoldedImpressions && imp.granularity !== "year" && imp.foldedIntoId) return false;
                    return matchesQuery(imp.summary, imp.emotionalTone, imp.periodStart, imp.periodEnd);
                  });
                  if (visible.length === 0) {
                    return (
                      <div className="py-4 text-center" style={{ color: "var(--mp-muted)" }}>
                        暂无可展示的岁月印象。满一个月周期（每月 {config.anchorDay} 日）后会自动提炼，或点击右上角「补全/折叠周期印象」。
                      </div>
                    );
                  }
                  const granLabel: Record<PalaceImpression["granularity"], string> = {
                    year: "年度印象（常驻豁免预算）",
                    half_year: "半年度印象（6个月）",
                    quarter: "季度印象（3个月）",
                    month: "月度印象",
                  };
                  return (
                    <div className="space-y-2">
                      {visible.map((imp) => {
                        const eKey = `imp:${imp.id}`;
                        const isEdit = editingKey === eKey;
                        const isInjected = imp.granularity === "year" || !imp.foldedIntoId;
                        return (
                          <div key={imp.id} className="mp-subcard space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className={`mp-badge ${imp.granularity === "year" ? "mp-badge-accent" : ""}`}>
                                  {granLabel[imp.granularity]}
                                </span>
                                <span className="font-medium">{imp.periodStart} ~ {imp.periodEnd}</span>
                                {imp.emotionalTone && <span className="mp-badge">{imp.emotionalTone}</span>}
                                {isInjected ? (
                                  <span className="mp-badge mp-badge-accent">每轮直注核心</span>
                                ) : (
                                  <span className="mp-badge">已折叠归档底稿</span>
                                )}
                              </div>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingKey(eKey);
                                    setEditBody(imp.summary);
                                    setEditTitle(imp.emotionalTone);
                                    setEditValidUntil(imp.periodStart);
                                    setEditAffects(imp.periodEnd);
                                  }}
                                  className="mp-btn py-0.5 px-1.5"
                                  title="修改印象日期与措辞"
                                >
                                  <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await deletePalaceImpressionSmart(characterId, imp.id);
                                    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
                                    await refreshData();
                                    setBanner("已级联清理该印象，如需重生成可再次点击补全。");
                                  }}
                                  className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                  title="删除"
                                >
                                  <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                </button>
                              </div>
                            </div>
                            {isEdit ? (
                              <div className="space-y-1.5">
                                <div className="grid grid-cols-2 gap-1.5">
                                  <input
                                    type="date"
                                    className="mp-input"
                                    value={editValidUntil}
                                    onChange={(e) => setEditValidUntil(e.target.value)}
                                    title="周期开始日期"
                                  />
                                  <input
                                    type="date"
                                    className="mp-input"
                                    value={editAffects}
                                    onChange={(e) => setEditAffects(e.target.value)}
                                    title="周期结束日期"
                                  />
                                </div>
                                <input
                                  className="mp-input"
                                  value={editTitle}
                                  onChange={(e) => setEditTitle(e.target.value)}
                                  placeholder="情绪滤镜底色"
                                />
                                <textarea
                                  rows={3}
                                  className="mp-textarea"
                                  value={editBody}
                                  onChange={(e) => setEditBody(e.target.value)}
                                />
                                <div className="flex justify-end gap-1">
                                  <button type="button" onClick={() => setEditingKey(null)} className="mp-btn py-0.5 px-2 text-[11px]">取消</button>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const nextStart = editValidUntil.trim() || imp.periodStart;
                                      const nextEnd = editAffects.trim() || imp.periodEnd;
                                      if (nextStart > nextEnd) {
                                        setBanner("周期开始日期不能晚于结束日期。");
                                        return;
                                      }
                                      await savePalaceImpression({
                                        ...imp,
                                        periodStart: nextStart,
                                        periodEnd: nextEnd,
                                        emotionalTone: editTitle.trim() || imp.emotionalTone,
                                        summary: editBody.trim() || imp.summary,
                                        updatedAt: new Date().toISOString(),
                                      });
                                      setEditingKey(null);
                                      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
                                      await refreshData();
                                      setBanner("已保存修改后的岁月印象。");
                                    }}
                                    className="mp-btn mp-btn-primary py-0.5 px-2 text-[11px]"
                                  >
                                    保存
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="leading-relaxed">{imp.summary}</div>
                                {imp.majorSwings.length > 0 && (
                                  <div className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                                    关键情绪起伏：{imp.majorSwings.join(" · ")}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>

              {/* Calendar Anchors (06-15, 07-15, birthdays...) */}
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">CALENDAR ANCHORS · 纪念日与重要月日锚点</div>
                    <h3 className="mp-serif text-sm">
                      平时仅以一行短索引常驻核心；前后 ±{config.calendarWindowDays} 天或聊到时连续 {config.stickyMentionTurns} 轮展开完整经过
                    </h3>
                  </div>
                  <span className="mp-badge">{calendarAnchors.length} 个日历锚点</span>
                </div>

                <div className="mp-subcard grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <input
                    className="mp-input"
                    value={newAnchorMd}
                    onChange={(e) => setNewAnchorMd(e.target.value)}
                    placeholder="月日，如 06-15"
                  />
                  <input
                    className="mp-input"
                    value={newAnchorTitle}
                    onChange={(e) => setNewAnchorTitle(e.target.value)}
                    placeholder="名称，如 相识纪念日"
                  />
                  <input
                    className="mp-input sm:col-span-2"
                    value={newAnchorSummary}
                    onChange={(e) => setNewAnchorSummary(e.target.value)}
                    placeholder="展开时显示的详细回忆经过"
                  />
                  <div className="sm:col-span-4 flex justify-end">
                    <button
                      type="button"
                      onClick={async () => {
                        const created = await upsertPalaceCalendarAnchor(characterId, {
                          monthDay: newAnchorMd,
                          title: newAnchorTitle,
                          summary: newAnchorSummary,
                        });
                        if (!created) {
                          setBanner("请填写合法的月日（如 06-15）与纪念日名称。");
                          return;
                        }
                        setNewAnchorMd("");
                        setNewAnchorTitle("");
                        setNewAnchorSummary("");
                        await mirrorPalaceCoreToFloat(characterId).catch(() => {});
                        await refreshData();
                        setBanner(`已登记日历锚点：${created.monthDay} ${created.title}。`);
                      }}
                      className="mp-btn mp-btn-primary py-1 px-3"
                    >
                      + 添加/合并纪念日
                    </button>
                  </div>
                </div>

                {calendarAnchors.length === 0 ? (
                  <div className="py-3 text-center" style={{ color: "var(--mp-muted)" }}>
                    暂无独立登记的纪念日锚点，可在上方手动添加，夜间消化检测到重要日子时也会自动收入。
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {calendarAnchors
                      .filter((a) => matchesQuery(a.monthDay, a.title, a.summary))
                      .map((anchor) => {
                        const aKey = `anchor:${anchor.id}`;
                        const isEdit = editingKey === aKey;
                        return (
                          <div key={anchor.id} className="mp-subcard space-y-1.5">
                            <div className="flex items-start justify-between gap-2">
                              <div className="space-y-0.5 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="mp-badge mp-badge-accent">{anchor.monthDay}</span>
                                  <span className="font-medium">{anchor.title}</span>
                                  {typeof anchor.windowDays === "number" && (
                                    <span className="mp-badge">±{anchor.windowDays}天</span>
                                  )}
                                  {anchor.stickyTurnsLeft > 0 && (
                                    <span className="mp-badge">对话展开保持中（余 {anchor.stickyTurnsLeft} 轮）</span>
                                  )}
                                </div>
                                {!isEdit && (
                                  <div className="leading-relaxed" style={{ color: "var(--mp-muted)" }}>
                                    {anchor.summary}
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isEdit) {
                                      setEditingKey(null);
                                    } else {
                                      setEditingKey(aKey);
                                      setEditKeywords(anchor.monthDay);
                                      setEditTitle(anchor.title);
                                      setEditBody(anchor.summary);
                                      setEditAffects(
                                        typeof anchor.windowDays === "number" ? String(anchor.windowDays) : "",
                                      );
                                    }
                                  }}
                                  className="mp-btn py-0.5 px-1.5"
                                  title={isEdit ? "收起编辑" : "编辑纪念日"}
                                >
                                  <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await handleDeleteAnchor(anchor.id);
                                  }}
                                  className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                  title="删除"
                                >
                                  <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                </button>
                              </div>
                            </div>
                            {isEdit && (
                              <div className="space-y-1.5 pt-1">
                                <div className="grid grid-cols-1 sm:grid-cols-4 gap-1.5">
                                  <input
                                    className="mp-input"
                                    value={editKeywords}
                                    onChange={(e) => setEditKeywords(e.target.value)}
                                    placeholder="月日，如 06-15"
                                  />
                                  <input
                                    className="mp-input sm:col-span-2"
                                    value={editTitle}
                                    onChange={(e) => setEditTitle(e.target.value)}
                                    placeholder="纪念日名称"
                                  />
                                  <input
                                    type="number"
                                    min={1}
                                    max={30}
                                    className="mp-input"
                                    value={editAffects}
                                    onChange={(e) => setEditAffects(e.target.value)}
                                    placeholder={`窗口天(默认${config.calendarWindowDays})`}
                                  />
                                </div>
                                <textarea
                                  rows={3}
                                  className="mp-textarea"
                                  value={editBody}
                                  onChange={(e) => setEditBody(e.target.value)}
                                  placeholder="展开时显示的详细回忆经过"
                                />
                                <div className="flex justify-end gap-1">
                                  <button
                                    type="button"
                                    onClick={() => setEditingKey(null)}
                                    className="mp-btn py-0.5 px-2 text-[11px]"
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const md = normalizeMonthDay(editKeywords);
                                      const title = editTitle.trim();
                                      if (!md || !title) {
                                        setBanner("请填写合法的月日（如 06-15）与纪念日名称。");
                                        return;
                                      }
                                      const rawWin = editAffects.trim();
                                      const parsedWin = rawWin ? Math.round(Number(rawWin)) : undefined;
                                      const windowDays =
                                        parsedWin && Number.isFinite(parsedWin) && parsedWin >= 1 && parsedWin <= 30
                                          ? parsedWin
                                          : undefined;
                                      await handleSaveAnchor({
                                        ...anchor,
                                        monthDay: md,
                                        title,
                                        summary: editBody.trim() || title,
                                        windowDays,
                                        updatedAt: new Date().toISOString(),
                                      });
                                      setEditingKey(null);
                                    }}
                                    className="mp-btn mp-btn-primary py-0.5 px-2 text-[11px]"
                                  >
                                    <Check className="w-3 h-3" strokeWidth={1.5} />
                                    <span>保存</span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 1.8: Short-Term Context & Ring Buffer Transparency */}
          {dirTab === "short_term" && (
            <div className="space-y-3 text-xs">
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">RING BUFFER &amp; SHORT-TERM · 实时缓冲水位与短期记忆上下文</div>
                    <h3 className="mp-serif text-sm">
                      聊天中每轮自动直注最近 {config.fixedShortTermEntries} 条短期消息；缓冲区攒满 {config.eventTriggerCount} 条触发后台事件提取
                    </h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mp-badge mp-badge-accent">
                      缓冲进度 {charRunState?.ringBuffer.pendingCount ?? 0} / {config.eventTriggerCount}
                    </span>
                    <span className="mp-badge">
                      阶段消化轮数：{charRunState?.digestRoundCount ?? 0} / {config.roundDigestInterval} 轮
                    </span>
                    <span className="mp-badge">
                      上次跨日消化：{charRunState?.lastDailyDate || "尚无"}
                    </span>
                  </div>
                </div>
                <div className="h-2 rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,0.08)" }}>
                  <div
                    className="h-full transition-all"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round(
                          ((charRunState?.ringBuffer.pendingCount ?? 0) / Math.max(1, config.eventTriggerCount)) * 100,
                        ),
                      )}%`,
                      background: "var(--mp-accent)",
                    }}
                  />
                </div>
                <div style={{ color: "var(--mp-muted)" }}>
                  最近已提炼水位线：{charRunState?.ringBuffer.watermarkTimestamp ? formatLocalDateTime(charRunState.ringBuffer.watermarkTimestamp) : "尚未完成首轮总结（均留在上方短期上下文直注中）"}
                </div>

                {charRunState?.generationLock && (
                  <div
                    className="mp-subcard flex flex-wrap items-center justify-between gap-2"
                    style={{ borderColor: "color-mix(in srgb, var(--mp-conflict) 45%, transparent)" }}
                  >
                    <span style={{ color: "var(--mp-conflict)" }}>
                      当前存在后台任务锁（{charRunState.generationLock.kind} · 开始于 {formatLocalDateTime(charRunState.generationLock.startedAt)}）
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        releasePalaceLock(characterId);
                        void refreshData();
                        setBanner("已手动解除后台任务锁。");
                      }}
                      className="mp-btn py-1 px-2"
                    >
                      强制解锁
                    </button>
                  </div>
                )}

                {charRunState?.lastExtractError && (
                  <div
                    className="mp-subcard flex flex-wrap items-center justify-between gap-2"
                    style={{ borderColor: "color-mix(in srgb, var(--mp-conflict) 45%, transparent)" }}
                  >
                    <div className="min-w-0 flex-1" style={{ color: "var(--mp-conflict)" }}>
                      最近一次后台提取失败（{formatLocalDateTime(charRunState.lastExtractError.at)}）：{charRunState.lastExtractError.reason}
                    </div>
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      onClick={async () => {
                        setBusyAction("retry_extract");
                        setRetryPhaseNote("正在重试后台事件提取…");
                        try {
                          const res = await runPalaceExtraction(characterId, characterName);
                          if (res.success) {
                            const st = loadPalaceCharacterState(characterId);
                            delete st.lastExtractError;
                            savePalaceCharacterState(st);
                          }
                          await refreshData();
                          const msg = res.success ? "后台提取重试成功。" : `重试失败：${res.error || "未知错误"}`;
                          setBanner(msg);
                          setRetryPhaseNote(res.success ? "" : msg);
                        } catch (err) {
                          const msg = `重试提取异常：${err instanceof Error ? err.message : String(err)}`;
                          setBanner(msg);
                          setRetryPhaseNote(msg);
                        } finally {
                          setBusyAction("");
                        }
                      }}
                      className="mp-btn mp-btn-primary py-1 px-2.5 shrink-0"
                    >
                      {busyAction === "retry_extract" ? "提取中..." : "立即重试提取"}
                    </button>
                  </div>
                )}

                {(charRunState?.failedDailyDates?.length ?? 0) > 0 && (
                  <div
                    className="mp-subcard space-y-1.5"
                    style={{ borderColor: "color-mix(in srgb, var(--mp-conflict) 45%, transparent)" }}
                  >
                    <div className="font-medium" style={{ color: "var(--mp-conflict)" }}>
                      跨日日记 / 消化失败记录（{charRunState!.failedDailyDates.length} 天）
                    </div>
                    {charRunState!.failedDailyDates.map((item) => (
                      <div key={item.date} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 flex-1 break-words" style={{ color: "var(--mp-muted)" }}>
                          <strong style={{ color: "var(--mp-text)" }}>{item.date}</strong>：{item.reason}
                        </span>
                        <button
                          type="button"
                          disabled={Boolean(busyAction)}
                          onClick={async () => {
                            setBusyAction(`retry_daily_${item.date}`);
                            setRetryPhaseNote(`${item.date} · 开始补写…`);
                            try {
                              const res = await runPalaceDailyAndDigestion(characterId, characterName, item.date, {
                                onPhase: (p) => setRetryPhaseNote(p),
                              });
                              await refreshData();
                              const msg = res.success
                                ? `${item.date} 日记与消化补写完成。`
                                : `${item.date} 补写失败：${res.error || "未知错误"}`;
                              setBanner(msg);
                              setRetryPhaseNote(msg);
                            } catch (err) {
                              const msg = `${item.date} 补写异常：${err instanceof Error ? err.message : String(err)}`;
                              setBanner(msg);
                              setRetryPhaseNote(msg);
                            } finally {
                              setBusyAction("");
                            }
                          }}
                          className="mp-btn mp-btn-primary py-0.5 px-2 shrink-0"
                        >
                          {busyAction === `retry_daily_${item.date}` ? "补写中..." : "重试该日"}
                        </button>
                      </div>
                    ))}
                    {retryPhaseNote && (
                      <div className="pt-1 text-[11px]" style={{ color: "var(--mp-accent)" }}>
                        当前状态：{retryPhaseNote}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="mp-card space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="mp-kicker">
                    当前可见时间线 · 短期截取窗 {Math.min(shortEvents.length, config.fixedShortTermEntries)}/{shortEvents.length} 条 · 共享事件 {sharedEvents.length} 条
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setShortSubTab("short")}
                      className={`mp-btn py-1 px-2.5 ${shortSubTab === "short" ? "mp-btn-primary" : ""}`}
                    >
                      短期上下文 ({Math.min(shortEvents.length, config.fixedShortTermEntries)})
                    </button>
                    <button
                      type="button"
                      onClick={() => setShortSubTab("shared")}
                      className={`mp-btn py-1 px-2.5 ${shortSubTab === "shared" ? "mp-btn-primary" : ""}`}
                    >
                      跨应用共享 ({sharedEvents.length})
                    </button>
                  </div>
                </div>
                <div className="max-h-[460px] overflow-y-auto pr-1">
                  {shortSubTab === "short" ? (
                    shortEvents.length === 0 ? (
                      <div className="py-4 text-center" style={{ color: "var(--mp-muted)" }}>暂无短期上下文记录。</div>
                    ) : (
                      <MemoryTimeline
                        events={shortEvents.slice(-Math.max(1, config.fixedShortTermEntries))}
                        userName={resolveUserIdentity(characterId, "chat")?.name || "用户"}
                      />
                    )
                  ) : sharedEvents.length === 0 ? (
                    <div className="py-4 text-center" style={{ color: "var(--mp-muted)" }}>暂无共享事件。</div>
                  ) : (
                    <MemoryTimeline
                      events={sharedEvents}
                      userName={resolveUserIdentity(characterId, "chat")?.name || "用户"}
                    />
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: EventBoxes & Nodes + Deep Reflection Communities */}
          {dirTab === "boxes_mesh" && (
            <div className="space-y-3">
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">DEEP REFLECTION · 关联沉思与主题社区</div>
                    <h3 className="mp-serif text-sm">主动思考新旧事件之间的因果与情绪隐喻</h3>
                  </div>
                  <button
                    type="button"
                    onClick={handleRunReflection}
                    disabled={busyAction === "reflect"}
                    className="mp-btn mp-btn-primary"
                  >
                    <Cpu className="w-3.5 h-3.5" strokeWidth={1.4} />
                    <span>{busyAction === "reflect" ? "沉思连线中..." : "执行关联沉思"}</span>
                  </button>
                </div>

                {communities.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {communities.map((comm) => (
                      <div key={comm.id} className="mp-subcard text-xs space-y-1">
                        <div className="mp-serif font-medium" style={{ color: "var(--mp-accent)" }}>
                          {comm.title}（{comm.boxIds.length} 盒）
                        </div>
                        <div style={{ color: "var(--mp-muted)" }}>{comm.summary}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* EventBoxes List (with Pagination) */}
              {(() => {
                const filteredBoxes = boxes.filter((b) =>
                  matchesQuery(b.title, b.summary, b.entities, b.tags),
                );
                if (filteredBoxes.length === 0) {
                  return (
                    <div className="mp-card text-xs py-6 text-center" style={{ color: "var(--mp-muted)" }}>
                      暂无匹配的事件盒。
                    </div>
                  );
                }
                const pageSize = 8;
                const pagedBoxes = filteredBoxes.slice((boxPage - 1) * pageSize, boxPage * pageSize);
                return (
                  <div className="space-y-2.5">
                    {pagedBoxes.map((box) => {
                      const childNodes = nodes.filter((n) => n.boxId === box.id);
                      const isEdit = editingKey === `box:${box.id}`;
                      return (
                        <div key={box.id} className="mp-card space-y-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className={`mp-badge ${box.status === "active" ? "mp-badge-accent" : ""}`}>
                                {box.status === "active" ? "活跃" : "休眠"}
                              </span>
                              <span className="mp-serif text-sm font-medium truncate">{box.title}</span>
                              <span style={{ color: "var(--mp-muted)" }}>
                                ({childNodes.length} 片段 · 更新 {box.lastActiveAt.slice(0, 10)})
                              </span>
                              {(!box.summaryEmbedding?.length || !box.indexEmbedding?.length) && (
                                <button
                                  type="button"
                                  disabled={Boolean(busyAction)}
                                  onClick={async () => {
                                    setBusyAction(`emb_box:${box.id}`);
                                    try {
                                      const res = await backfillSinglePalaceBoxEmbedding(box);
                                      await refreshData();
                                      setBanner(res.ok ? `已补齐事件盒「${box.title}」的向量。` : res.error || "补向量失败");
                                    } finally {
                                      setBusyAction("");
                                    }
                                  }}
                                  className="mp-badge mp-badge-conflict cursor-pointer"
                                >
                                  {busyAction === `emb_box:${box.id}` ? "补向量中..." : "未向量化 · 点此补"}
                                </button>
                              )}
                            </div>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => {
                                  if (isEdit) {
                                    setEditingKey(null);
                                  } else {
                                    setEditingKey(`box:${box.id}`);
                                    setEditTitle(box.title);
                                    setEditBody(box.summary);
                                    setEditEntities(box.entities.join("、"));
                                    setEditStatus(box.status);
                                  }
                                }}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                <span>{isEdit ? "收起" : "编辑盒"}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteBox(box.id)}
                                className="mp-btn mp-btn-danger py-0.5 px-1.5"
                              >
                                <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                              </button>
                            </div>
                          </div>

                          {isEdit ? (
                            <div className="mp-subcard space-y-1.5">
                              <input className="mp-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                              <textarea rows={3} className="mp-textarea" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                <input className="mp-input" value={editEntities} onChange={(e) => setEditEntities(e.target.value)} placeholder="关联实体（顿号分隔）" />
                                <select className="mp-select" value={editStatus} onChange={(e) => setEditStatus(e.target.value)}>
                                  <option value="active">active (活跃)</option>
                                  <option value="dormant">dormant (休眠)</option>
                                </select>
                              </div>
                              <div className="flex justify-end">
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await handleSaveBox({
                                      ...box,
                                      title: editTitle.trim() || box.title,
                                      summary: editBody.trim() || box.summary,
                                      entities: splitTokens(editEntities),
                                      status: editStatus === "dormant" ? "dormant" : "active",
                                      updatedAt: new Date().toISOString(),
                                    });
                                    setEditingKey(null);
                                  }}
                                  className="mp-btn mp-btn-primary py-1 px-2.5"
                                >
                                  保存并重建向量
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="leading-relaxed">{box.summary}</div>
                              {box.entities.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {box.entities.map((ent) => (
                                    <span key={ent} className="mp-badge">{ent}</span>
                                  ))}
                                </div>
                              )}
                            </>
                          )}

                          {childNodes.length > 0 && (
                            <div className="space-y-1.5 pt-1" style={{ borderTop: "1px solid var(--mp-border)" }}>
                              {childNodes.map((cn) => {
                                const nEdit = editingKey === `node:${cn.id}`;
                                return (
                                  <div key={cn.id} className="mp-subcard space-y-1">
                                    {nEdit ? (
                                      <div className="space-y-1.5">
                                        <textarea rows={2} className="mp-textarea" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
                                        <input className="mp-input" value={editEntities} onChange={(e) => setEditEntities(e.target.value)} placeholder="关联实体（顿号分隔）" />
                                        <div className="flex justify-end gap-1">
                                          <button type="button" onClick={() => setEditingKey(null)} className="mp-btn py-0.5 px-2 text-[11px]">取消</button>
                                          <button
                                            type="button"
                                            onClick={async () => {
                                              await handleSaveNode({
                                                ...cn,
                                                content: editBody.trim() || cn.content,
                                                entities: splitTokens(editEntities),
                                              });
                                              setEditingKey(null);
                                            }}
                                            className="mp-btn mp-btn-primary py-0.5 px-2 text-[11px]"
                                          >
                                            保存片段
                                          </button>
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="flex items-start justify-between gap-2">
                                        <div className="flex-1 leading-relaxed min-w-0">
                                          <span style={{ color: "var(--mp-accent)" }}>[{cn.date}] </span>
                                          {cn.content}
                                          {cn.links.length > 0 && (
                                            <span className="ml-2 text-[11px]" style={{ color: "var(--mp-muted)" }}>
                                              · {cn.links.length} 条深层连线
                                            </span>
                                          )}
                                          {(!cn.contentEmbedding?.length || !cn.indexEmbedding?.length) && (
                                            <button
                                              type="button"
                                              disabled={Boolean(busyAction)}
                                              onClick={async () => {
                                                setBusyAction(`emb_node:${cn.id}`);
                                                try {
                                                  const res = await backfillSinglePalaceNodeEmbedding(cn);
                                                  await refreshData();
                                                  setBanner(res.ok ? `已补齐 ${cn.date} 片段的向量。` : res.error || "补向量失败");
                                                } finally {
                                                  setBusyAction("");
                                                }
                                              }}
                                              className="mp-badge mp-badge-conflict ml-2 cursor-pointer"
                                            >
                                              {busyAction === `emb_node:${cn.id}` ? "补向量中..." : "未向量化 · 点此补"}
                                            </button>
                                          )}
                                        </div>
                                        <div className="flex items-center gap-1 shrink-0">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingKey(`node:${cn.id}`);
                                              setEditBody(cn.content);
                                              setEditEntities(cn.entities.join("、"));
                                            }}
                                            className="mp-btn py-0.5 px-1.5"
                                          >
                                            <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => handleDeleteNode(cn.id)}
                                            className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                          >
                                            <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    <PaginationBar page={boxPage} pageSize={pageSize} total={filteredBoxes.length} onChange={setBoxPage} />
                  </div>
                );
              })()}

              {/* Standalone & Core-Archived Nodes */}
              {(() => {
                const boxIdSet = new Set(boxes.map((b) => b.id));
                const standaloneNodes = nodes.filter(
                  (n) => (!n.boxId || !boxIdSet.has(n.boxId)) && matchesQuery(n.content, n.entities, n.tags, n.date),
                );
                if (standaloneNodes.length === 0) return null;
                const pageSize = 10;
                const pagedStandalone = standaloneNodes.slice((standalonePage - 1) * pageSize, standalonePage * pageSize);
                return (
                  <div className="mp-card space-y-2 text-xs">
                    <div>
                      <div className="mp-kicker">STANDALONE &amp; ARCHIVED · 独立与核心归档片段</div>
                      <h3 className="mp-serif text-sm">未归盒独立片段 / 主动写入与核心归档（共 {standaloneNodes.length} 条）</h3>
                    </div>
                    <div className="space-y-1.5">
                      {pagedStandalone.map((sn) => {
                        const sEdit = editingKey === `node:${sn.id}`;
                        return (
                          <div key={sn.id} className="mp-subcard space-y-1">
                            {sEdit ? (
                              <div className="space-y-1.5">
                                <textarea rows={3} className="mp-textarea" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
                                <input className="mp-input" value={editEntities} onChange={(e) => setEditEntities(e.target.value)} placeholder="关联实体（顿号分隔）" />
                                <div className="flex justify-end gap-1">
                                  <button type="button" onClick={() => setEditingKey(null)} className="mp-btn py-0.5 px-2 text-[11px]">取消</button>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      await handleSaveNode({
                                        ...sn,
                                        content: editBody.trim() || sn.content,
                                        entities: splitTokens(editEntities),
                                      });
                                      setEditingKey(null);
                                    }}
                                    className="mp-btn mp-btn-primary py-0.5 px-2 text-[11px]"
                                  >
                                    保存片段
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex-1 leading-relaxed min-w-0">
                                  <span style={{ color: "var(--mp-accent)" }}>[{sn.date}] </span>
                                  {sn.tags.includes("核心归档") && (
                                    <span className="mp-badge mr-1.5">核心归档</span>
                                  )}
                                  {sn.tags.includes("主动写入") && (
                                    <span className="mp-badge mp-badge-accent mr-1.5">主动写入</span>
                                  )}
                                  {sn.content}
                                  {sn.archiveReason && (
                                    <div className="text-[11px] mt-0.5" style={{ color: "var(--mp-muted)" }}>
                                      归档说明：{sn.archiveReason}（仅界面备注，不注入对话）
                                    </div>
                                  )}
                                  {(!sn.contentEmbedding?.length || !sn.indexEmbedding?.length) && (
                                    <button
                                      type="button"
                                      disabled={Boolean(busyAction)}
                                      onClick={async () => {
                                        setBusyAction(`emb_node:${sn.id}`);
                                        try {
                                          const res = await backfillSinglePalaceNodeEmbedding(sn);
                                          await refreshData();
                                          setBanner(res.ok ? `已补齐 ${sn.date} 独立片段的向量。` : res.error || "补向量失败");
                                        } finally {
                                          setBusyAction("");
                                        }
                                      }}
                                      className="mp-badge mp-badge-conflict ml-2 cursor-pointer"
                                    >
                                      {busyAction === `emb_node:${sn.id}` ? "补向量中..." : "未向量化 · 点此补"}
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingKey(`node:${sn.id}`);
                                      setEditBody(sn.content);
                                      setEditEntities(sn.entities.join("、"));
                                    }}
                                    className="mp-btn py-0.5 px-1.5"
                                  >
                                    <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteNode(sn.id)}
                                    className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                  >
                                    <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    <PaginationBar page={standalonePage} pageSize={pageSize} total={standaloneNodes.length} onChange={setStandalonePage} />
                  </div>
                );
              })()}
            </div>
          )}

          {/* TAB 3: Emotion, Tensions & Dailies */}
          {dirTab === "emotion_daily" && (
            <div className="space-y-3">
              {/* Full Affective Continuum Card (完整心境显示与手动校准) */}
              <div className="mp-card space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">AFFECTIVE CONTINUUM · 长期心境连续体</div>
                    <h3 className="mp-serif text-sm">完整情绪基线与心境独白（绝不截断）</h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (editingKey === "emotion_mood") {
                        setEditingKey(null);
                      } else {
                        setEditingKey("emotion_mood");
                        setEditTitle(String(emotion?.valence ?? 0.2));
                        setEditEntities(String(emotion?.arousal ?? 0.3));
                        setEditAffects(String(emotion?.closeness ?? 0.65));
                        setEditBody(emotion?.moodNote ?? "");
                      }
                    }}
                    className="mp-btn py-1 px-2.5 text-[11px]"
                  >
                    <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                    <span>{editingKey === "emotion_mood" ? "收起" : "校准心境"}</span>
                  </button>
                </div>

                {editingKey === "emotion_mood" ? (
                  <div className="mp-subcard space-y-2">
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <div className="mb-1" style={{ color: "var(--mp-muted)" }}>愉悦 (-1~1)</div>
                        <input type="number" step="0.05" min="-1" max="1" className="mp-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                      </div>
                      <div>
                        <div className="mb-1" style={{ color: "var(--mp-muted)" }}>唤醒 (0~1)</div>
                        <input type="number" step="0.05" min="0" max="1" className="mp-input" value={editEntities} onChange={(e) => setEditEntities(e.target.value)} />
                      </div>
                      <div>
                        <div className="mb-1" style={{ color: "var(--mp-muted)" }}>亲密 (0~1)</div>
                        <input type="number" step="0.05" min="0" max="1" className="mp-input" value={editAffects} onChange={(e) => setEditAffects(e.target.value)} />
                      </div>
                    </div>
                    <textarea
                      rows={3}
                      className="mp-textarea"
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      placeholder="第一人称此刻心境独白…"
                    />
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={async () => {
                          if (!characterId) return;
                          await savePalaceEmotion({
                            characterId,
                            valence: Math.max(-1, Math.min(1, Number(editTitle) || 0)),
                            arousal: Math.max(0, Math.min(1, Number(editEntities) || 0.3)),
                            closeness: Math.max(0, Math.min(1, Number(editAffects) || 0.65)),
                            moodNote: editBody.trim(),
                            updatedAt: new Date().toISOString(),
                          });
                          setEditingKey(null);
                          await refreshData();
                          setBanner("已保存长期心境校准。");
                        }}
                        className="mp-btn mp-btn-primary py-1 px-2.5"
                      >
                        <Check className="w-3 h-3" strokeWidth={1.4} />
                        <span>保存心境</span>
                      </button>
                    </div>
                  </div>
                ) : emotion ? (
                  <div className="mp-subcard space-y-1.5">
                    <div className="flex flex-wrap gap-1.5">
                      <span className="mp-badge">愉悦 {emotion.valence.toFixed(2)}</span>
                      <span className="mp-badge">唤醒 {emotion.arousal.toFixed(2)}</span>
                      <span className="mp-badge">亲密 {emotion.closeness.toFixed(2)}</span>
                      <span style={{ color: "var(--mp-muted)" }}>更新：{formatLocalDateTime(emotion.updatedAt)}</span>
                    </div>
                    <div className="leading-relaxed whitespace-pre-wrap break-words">
                      {emotion.moodNote || "（暂未填写心境独白）"}
                    </div>
                  </div>
                ) : (
                  <div style={{ color: "var(--mp-muted)" }}>暂无心境记录。</div>
                )}
              </div>

              {/* Tensions (Attic / Windowsill with Status Filter, Cluster Preview, Multi-Select, Batch Review & Pagination) */}
              <div className="mp-card space-y-2.5">
                {(() => {
                  const activeTensionCount = tensions.filter((t) => t.status === "active").length;
                  const archivedTensionCount = tensions.length - activeTensionCount;
                  const filteredBase = tensions.filter((t) => {
                    if (tensionStatusFilter === "active" && t.status !== "active") return false;
                    if (tensionStatusFilter === "archived" && t.status === "active") return false;
                    return matchesQuery(t.content, t.relatedEntities, dateFromTimestamp(t.createdAt));
                  });
                  const clusters = tensionClusterView ? clusterPalaceTensions(filteredBase) : [];
                  const clusterLabelMap = new Map<string, string>();
                  const clusterSizeMap = new Map<string, number>();
                  const multiClusterCount = clusters.filter((c) => c.items.length >= 2).length;
                  const filteredTensions = tensionClusterView
                    ? clusters.flatMap((c) => {
                        if (c.clusterLabel) {
                          for (const it of c.items) {
                            clusterLabelMap.set(it.id, c.clusterLabel);
                            clusterSizeMap.set(it.id, c.items.length);
                          }
                        }
                        return c.items;
                      })
                    : filteredBase;
                  const statusLabelMap: Record<PalaceTensionStatus, string> = {
                    active: "活跃",
                    resolved: "已释怀",
                    fulfilled: "已实现",
                    disappointed: "已落空",
                    faded: "已淡化",
                  };
                  const pageSize = 8;
                  const pagedTensions = filteredTensions.slice((tensionPage - 1) * pageSize, tensionPage * pageSize);
                  const selectedSet = new Set(selectedTensionIds);
                  const selectedItems = tensions.filter((t) => selectedSet.has(t.id));
                  const selectedActiveIds = selectedItems.filter((t) => t.status === "active").map((t) => t.id);

                  const applyBatchTensionStatus = async (nextStatus: PalaceTensionStatus) => {
                    if (!characterId || selectedItems.length === 0 || busyAction) return;
                    setBusyAction("tension_status");
                    try {
                      const nowIso = new Date().toISOString();
                      await savePalaceTensions(
                        selectedItems.map((it) => ({ ...it, status: nextStatus, updatedAt: nowIso })),
                      );
                      const count = selectedItems.length;
                      setSelectedTensionIds([]);
                      await refreshData();
                      setBanner(`已将选中的 ${count} 条标记为「${statusLabelMap[nextStatus]}」。`);
                    } finally {
                      setBusyAction("");
                    }
                  };

                  const startTensionReviewRun = async (targetIds?: string[]) => {
                    if (!characterId || busyAction) return;
                    const countToReview = targetIds ? targetIds.length : activeTensionCount;
                    if (countToReview === 0) return;
                    tensionBatchStopRef.current = false;
                    setBusyAction("tension_batch");
                    setTensionBatchProgress({
                      doneBatches: 0,
                      totalBatches: Math.ceil(countToReview / 30),
                      archivedCount: 0,
                      mergedCount: 0,
                      clustersCount: 0,
                    });
                    try {
                      const res = await runPalaceBatchTensionReview(characterId, characterName, {
                        batchSize: 30,
                        targetIds,
                        shouldStop: () => tensionBatchStopRef.current,
                        onProgress: async (prog) => {
                          setTensionBatchProgress(prog);
                          await refreshData();
                        },
                      });
                      if (targetIds) setSelectedTensionIds([]);
                      await refreshData();
                      setTensionPage(1);
                      const prefix = targetIds ? `选中项（${targetIds.length} 条）梳理` : "归拢分批梳理";
                      if (!res.success) {
                        setBanner(
                          `${res.error || `${prefix}中断`}（此前已完成 ${res.doneBatches}/${res.totalBatches} 批，识别相似组 ${res.clustersCount} 组，归档 ${res.archivedCount} 条、归并重复 ${res.mergedCount} 条）`,
                        );
                      } else if (res.stopped) {
                        setBanner(
                          `已暂停${prefix}：已完成 ${res.doneBatches}/${res.totalBatches} 批，识别相似组 ${res.clustersCount} 组，归档 ${res.archivedCount} 条、归并重复 ${res.mergedCount} 条。`,
                        );
                      } else {
                        setBanner(
                          `${prefix}完成（共 ${res.doneBatches} 批，识别相似组 ${res.clustersCount} 组）：标记释怀/实现/落空/淡化 ${res.archivedCount} 条，归并重复项 ${res.mergedCount} 条。`,
                        );
                      }
                    } finally {
                      setBusyAction("");
                      setTensionBatchProgress(null);
                      tensionBatchStopRef.current = false;
                    }
                  };

                  return (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="mp-kicker">ATTIC &amp; WINDOWSILL · 未落牵挂与美好期盼</div>
                          <h3 className="mp-serif text-sm">
                            情绪张力清单（活跃 {activeTensionCount} 条 · 已归档 {archivedTensionCount} 条 · 共 {tensions.length} 条）
                          </h3>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {busyAction === "tension_batch" ? (
                            <button
                              type="button"
                              onClick={() => {
                                tensionBatchStopRef.current = true;
                                setBanner("已请求在本批完成后暂停梳理…");
                              }}
                              className="mp-btn"
                            >
                              <Pause className="w-3.5 h-3.5" strokeWidth={1.4} />
                              <span>
                                暂停梳理
                                {tensionBatchProgress
                                  ? ` (${tensionBatchProgress.doneBatches}/${tensionBatchProgress.totalBatches})`
                                  : ""}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={!characterId || activeTensionCount === 0 || Boolean(busyAction)}
                              onClick={() => startTensionReviewRun(undefined)}
                              className="mp-btn"
                            >
                              <Sparkles className="w-3.5 h-3.5" strokeWidth={1.4} />
                              <span>归拢并分批梳理全部活跃</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={handleRunDailyDigestion}
                            disabled={Boolean(busyAction)}
                            className="mp-btn mp-btn-primary"
                          >
                            <BookOpen className="w-3.5 h-3.5" strokeWidth={1.4} />
                            <span>{busyAction === "daily" ? "整理中..." : "整理今日日记与睡前消化"}</span>
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="mp-seg" role="group" aria-label="牵挂状态筛选">
                            {(
                              [
                                ["active", `仅看活跃 (${activeTensionCount})`],
                                ["archived", `已归档 (${archivedTensionCount})`],
                                ["all", `全部 (${tensions.length})`],
                              ] as const
                            ).map(([fKey, fLabel]) => (
                              <button
                                key={fKey}
                                type="button"
                                onClick={() => {
                                  setTensionStatusFilter(fKey);
                                  setTensionPage(1);
                                }}
                                className={`mp-seg-btn ${tensionStatusFilter === fKey ? "is-active" : ""}`}
                              >
                                {fLabel}
                              </button>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setTensionClusterView((v) => !v);
                              setTensionPage(1);
                            }}
                            className={`mp-btn py-1 px-2.5 text-[11px] ${tensionClusterView ? "mp-btn-primary" : ""}`}
                          >
                            <Layers className="w-3 h-3" strokeWidth={1.35} />
                            <span>
                              {tensionClusterView
                                ? `已按相似归拢 (${multiClusterCount} 组重合)`
                                : "相似聚组预览"}
                            </span>
                          </button>
                        </div>
                        {tensionBatchProgress && (
                          <span className="text-xs" style={{ color: "var(--mp-accent)" }}>
                            已完成 {tensionBatchProgress.doneBatches}/{tensionBatchProgress.totalBatches} 批 · 相似组 {tensionBatchProgress.clustersCount} 组 · 归档 {tensionBatchProgress.archivedCount} 条 · 归并 {tensionBatchProgress.mergedCount} 条
                          </span>
                        )}
                      </div>

                      {filteredTensions.length > 0 && (
                        <div className="mp-subcard flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                const pageIds = pagedTensions.map((t) => t.id);
                                const allOnPageSelected = pageIds.every((id) => selectedSet.has(id));
                                if (allOnPageSelected) {
                                  setSelectedTensionIds((prev) => prev.filter((id) => !pageIds.includes(id)));
                                } else {
                                  setSelectedTensionIds((prev) => Array.from(new Set([...prev, ...pageIds])));
                                }
                              }}
                              className="mp-btn py-0.5 px-2 text-[11px]"
                            >
                              {pagedTensions.length > 0 && pagedTensions.every((t) => selectedSet.has(t.id))
                                ? "取消当前页"
                                : "全选当前页"}
                            </button>
                            {selectedTensionIds.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setSelectedTensionIds([])}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                清空选择 ({selectedTensionIds.length})
                              </button>
                            )}
                            {selectedTensionIds.length === 0 && (
                              <span style={{ color: "var(--mp-muted)" }}>
                                勾选多条后可一键交由模型梳理归并，或直接批量修改状态。
                              </span>
                            )}
                          </div>
                          {selectedTensionIds.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <button
                                type="button"
                                disabled={Boolean(busyAction) || selectedActiveIds.length === 0}
                                onClick={() => startTensionReviewRun(selectedActiveIds)}
                                className="mp-btn mp-btn-primary py-0.5 px-2 text-[11px]"
                              >
                                <Sparkles className="w-3 h-3" strokeWidth={1.35} />
                                <span>一键梳理选中活跃 ({selectedActiveIds.length})</span>
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyAction)}
                                onClick={() => applyBatchTensionStatus("resolved")}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                已释怀
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyAction)}
                                onClick={() => applyBatchTensionStatus("fulfilled")}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                已实现
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyAction)}
                                onClick={() => applyBatchTensionStatus("disappointed")}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                已落空
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyAction)}
                                onClick={() => applyBatchTensionStatus("faded")}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                已淡化
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyAction)}
                                onClick={() => applyBatchTensionStatus("active")}
                                className="mp-btn py-0.5 px-2 text-[11px]"
                              >
                                恢复活跃
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {filteredTensions.length === 0 ? (
                        <div className="text-xs py-2" style={{ color: "var(--mp-muted)" }}>
                          当前筛选下暂无牵挂或期盼记录。
                        </div>
                      ) : (
                        <>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            {pagedTensions.map((tn) => {
                              const isEdit = editingKey === `tension:${tn.id}`;
                              const isSelected = selectedSet.has(tn.id);
                              const cLabel = clusterLabelMap.get(tn.id);
                              const cSize = clusterSizeMap.get(tn.id);
                              return (
                                <div
                                  key={tn.id}
                                  className="mp-subcard text-xs space-y-1.5"
                                  style={isSelected ? { borderColor: "var(--mp-accent)" } : undefined}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <input
                                        type="checkbox"
                                        checked={isSelected}
                                        onChange={(e) => {
                                          setSelectedTensionIds((prev) =>
                                            e.target.checked
                                              ? Array.from(new Set([...prev, tn.id]))
                                              : prev.filter((id) => id !== tn.id),
                                          );
                                        }}
                                        aria-label="勾选此条牵挂或期盼"
                                      />
                                      <span className={`mp-badge ${tn.kind === "windowsill" ? "mp-badge-accent" : "mp-badge-conflict"}`}>
                                        {tn.kind === "attic" ? "阁楼牵挂" : "窗台期盼"}
                                      </span>
                                      {cLabel && (
                                        <span className="mp-badge mp-badge-accent">
                                          相似{cLabel} ({cSize})
                                        </span>
                                      )}
                                      <span className="mp-badge">
                                        {statusLabelMap[tn.status] || tn.status}
                                      </span>
                                      <span className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                                        {dateFromTimestamp(tn.createdAt)}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (isEdit) {
                                            setEditingKey(null);
                                          } else {
                                            setEditingKey(`tension:${tn.id}`);
                                            setEditBody(tn.content);
                                            setEditEntities(tn.relatedEntities.join("、"));
                                            setEditStatus(tn.status);
                                          }
                                        }}
                                        className="mp-btn py-0.5 px-2 text-[11px]"
                                      >
                                        {isEdit ? "收起" : "编辑"}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteTension(tn.id)}
                                        className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                      >
                                        <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                      </button>
                                    </div>
                                  </div>
                                  {isEdit ? (
                                    <div className="space-y-1.5">
                                      <textarea rows={2} className="mp-textarea" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
                                      <div className="grid grid-cols-2 gap-1.5">
                                        <input className="mp-input" value={editEntities} onChange={(e) => setEditEntities(e.target.value)} placeholder="关联线索" />
                                        <select className="mp-select" value={editStatus} onChange={(e) => setEditStatus(e.target.value)}>
                                          <option value="active">active (活跃)</option>
                                          <option value="resolved">resolved (已释怀)</option>
                                          <option value="fulfilled">fulfilled (已实现)</option>
                                          <option value="disappointed">disappointed (已落空)</option>
                                          <option value="faded">faded (已淡化)</option>
                                        </select>
                                      </div>
                                      <div className="flex justify-end">
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            await handleSaveTension({
                                              ...tn,
                                              content: editBody.trim() || tn.content,
                                              relatedEntities: splitTokens(editEntities),
                                              status: (editStatus as PalaceTensionStatus) || tn.status,
                                              updatedAt: new Date().toISOString(),
                                            });
                                            setEditingKey(null);
                                          }}
                                          className="mp-btn mp-btn-primary py-1 px-2.5"
                                        >
                                          保存
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="leading-relaxed">{tn.content}</div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          <PaginationBar page={tensionPage} pageSize={pageSize} total={filteredTensions.length} onChange={setTensionPage} />
                        </>
                      )}
                    </>
                  );
                })()}
              </div>

              {/* Dailies (with Pagination) */}
              <div className="mp-card space-y-2">
                <div className="mp-kicker">DAILY CHRONICLE · 每日第一人称日记 ({dailies.length})</div>
                {(() => {
                  const filteredDailies = dailies.filter((d) => matchesQuery(d.date, d.content));
                  if (filteredDailies.length === 0) {
                    return (
                      <div className="text-xs py-2" style={{ color: "var(--mp-muted)" }}>
                        暂无日记记录。
                      </div>
                    );
                  }
                  const pageSize = 7;
                  const pagedDailies = filteredDailies.slice((dailyPage - 1) * pageSize, dailyPage * pageSize);
                  return (
                    <>
                      <div className="space-y-2">
                        {pagedDailies.map((d) => {
                          const dEdit = editingKey === `daily:${d.id}`;
                          return (
                            <div key={d.id} className="mp-subcard text-xs space-y-1.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="mp-serif font-medium" style={{ color: "var(--mp-accent)" }}>
                                    {d.date}
                                  </span>
                                  {(!d.contentEmbedding?.length || !d.indexEmbedding?.length) && (
                                    <button
                                      type="button"
                                      disabled={Boolean(busyAction)}
                                      onClick={async () => {
                                        setBusyAction(`emb_daily:${d.id}`);
                                        try {
                                          const res = await backfillSinglePalaceDailyEmbedding(d);
                                          await refreshData();
                                          setBanner(res.ok ? `已补齐 ${d.date} 日记的向量。` : res.error || "补向量失败");
                                        } finally {
                                          setBusyAction("");
                                        }
                                      }}
                                      className="mp-badge mp-badge-conflict cursor-pointer"
                                    >
                                      {busyAction === `emb_daily:${d.id}` ? "补向量中..." : "未向量化 · 点此补"}
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (dEdit) {
                                        setEditingKey(null);
                                      } else {
                                        setEditingKey(`daily:${d.id}`);
                                        setEditBody(d.content);
                                        setEditTitle(d.moodSummary || "");
                                      }
                                    }}
                                    className="mp-btn py-0.5 px-2 text-[11px]"
                                  >
                                    {dEdit ? "收起" : "编辑"}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteDaily(d.id)}
                                    className="mp-btn mp-btn-danger py-0.5 px-1.5"
                                  >
                                    <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                                  </button>
                                </div>
                              </div>
                              {dEdit ? (
                                <div className="space-y-1.5">
                                  <input
                                    className="mp-input"
                                    value={editTitle}
                                    onChange={(e) => setEditTitle(e.target.value)}
                                    placeholder="一句话今日心境（可选）"
                                  />
                                  <textarea
                                    rows={6}
                                    className="mp-textarea"
                                    value={editBody}
                                    onChange={(e) => setEditBody(e.target.value)}
                                  />
                                  <div className="flex justify-end gap-1">
                                    <button type="button" onClick={() => setEditingKey(null)} className="mp-btn py-0.5 px-2 text-[11px]">取消</button>
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        const nextContent = editBody.trim() || d.content;
                                        const nextMood = editTitle.trim() || undefined;
                                        const nowIso = new Date().toISOString();
                                        const cfg = loadPalaceConfig();
                                        const embCfg = cfg.vectorRecallEnabled
                                          ? resolveAuxiliaryApiConfig("embeddingApiConfigId")
                                          : null;
                                        let contentEmbedding = d.contentEmbedding;
                                        let indexEmbedding = d.indexEmbedding;
                                        if (embCfg && resolveEmbeddingModel(embCfg)) {
                                          const idxText = (d.indexText || "").trim() || nextContent.slice(0, 70);
                                          const [cEmb, iEmb] = await Promise.all([
                                            generateEmbedding(nextContent, embCfg).catch(() => null),
                                            generateEmbedding(idxText, embCfg).catch(() => null),
                                          ]);
                                          if (cEmb) contentEmbedding = cEmb;
                                          if (iEmb) indexEmbedding = iEmb;
                                        }
                                        await savePalaceDaily({
                                          ...d,
                                          content: nextContent,
                                          moodSummary: nextMood,
                                          contentEmbedding,
                                          indexEmbedding,
                                          updatedAt: nowIso,
                                        });
                                        setEditingKey(null);
                                        await refreshData();
                                        setBanner(`已保存 ${d.date} 日记并刷新向量。`);
                                      }}
                                      className="mp-btn mp-btn-primary py-0.5 px-2.5 text-[11px]"
                                    >
                                      保存并刷新向量
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div className="leading-relaxed whitespace-pre-wrap">{d.content}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      <PaginationBar page={dailyPage} pageSize={pageSize} total={filteredDailies.length} onChange={setDailyPage} />
                    </>
                  );
                })()}
              </div>

              {/* Digest Reports */}
              {digestReports.length > 0 && (
                <div className="mp-card space-y-2">
                  <div className="mp-kicker">DIGESTION REPORTS · 睡前认知消化记录</div>
                  <div className="space-y-1.5">
                    {digestReports.slice(0, 10).map((rep) => (
                      <div key={rep.id} className="mp-subcard text-xs flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">{rep.date}</span>
                        <span style={{ color: "var(--mp-muted)" }}>
                          铭牌更新 {rep.platesUpdated} · 过期状态 {rep.expiredStatesCount} · 休眠盒 {rep.dormantBoxesCount}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* TAB 4: Recall Receipts */}
          {dirTab === "receipts" && (
            <div className="mp-card space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="mp-kicker">RECALL RECEIPTS · 本轮召回回执</div>
                  <h3 className="mp-serif text-sm">查看每轮对话往角色脑海里注入了什么</h3>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    clearPalaceRecallReceipts(characterId);
                    setReceipts([]);
                  }}
                  className="mp-btn mp-btn-danger py-1 px-2.5 text-xs"
                >
                  清空回执
                </button>
              </div>
              {receipts.length === 0 ? (
                <div className="text-xs py-4 text-center" style={{ color: "var(--mp-muted)" }}>
                  暂无召回回执。当角色切换至「记忆宫殿」并在主聊天发生对话后，这里将记录每一轮的零延迟召回详情。
                </div>
              ) : (
                <>
                  <div className="space-y-2">
                    {receipts.slice((receiptPage - 1) * 8, receiptPage * 8).map((rc) => (
                      <div key={rc.id} className="mp-subcard text-xs space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium">{formatLocalDateTime(rc.timestamp)}</span>
                          <div className="flex flex-wrap items-center gap-1">
                            {typeof rc.budgetExemptTokens === "number" && rc.budgetExemptTokens > 0 && (
                              <span className="mp-badge mp-badge-accent">年度免算 {rc.budgetExemptTokens} tok</span>
                            )}
                            <span className="mp-badge">预算内约 {rc.tokenEstimate} tokens</span>
                          </div>
                        </div>
                        <div style={{ color: "var(--mp-muted)" }}>触发词：{rc.userQuery}</div>
                        <div className="flex flex-wrap gap-1">
                          {typeof rc.shortTermCount === "number" && (
                            <span className="mp-badge">短期直注 {rc.shortTermCount} 条</span>
                          )}
                          <span className="mp-badge">铭牌条目 {rc.platesCount}</span>
                          {typeof rc.impressionsCount === "number" && (
                            <span className="mp-badge">岁月印象 {rc.impressionsCount} 份</span>
                          )}
                          {typeof rc.anchorsTriggeredCount === "number" && rc.anchorsTriggeredCount > 0 && (
                            <span className="mp-badge mp-badge-accent">纪念日展开 {rc.anchorsTriggeredCount} 个</span>
                          )}
                          <span className="mp-badge mp-badge-accent">活跃状态 {rc.activeStates.length}</span>
                          <span className="mp-badge">牵挂期盼 {rc.activeTensionsCount}</span>
                          <span className="mp-badge">最近片段 {rc.recentNodesCount}</span>
                          <span className="mp-badge">按需召回 {rc.recalledItems.length}</span>
                        </div>
                        {Array.isArray(rc.sectionStats) && rc.sectionStats.length > 0 && (
                          <div
                            className="grid grid-cols-1 sm:grid-cols-2 gap-1 pt-1"
                            style={{ borderTop: "1px solid var(--mp-border)" }}
                          >
                            {rc.sectionStats
                              .slice()
                              .sort((a, b) => b.tokens - a.tokens)
                              .map((st) => (
                                <div
                                  key={st.key}
                                  className="flex items-center justify-between gap-2 text-[11px] px-2 py-1 rounded"
                                  style={{ background: "rgba(0,0,0,0.12)" }}
                                >
                                  <span className="truncate">
                                    {st.label}
                                    {typeof st.count === "number" ? ` (${st.count})` : ""}
                                    {st.exempt ? " · 免算" : ""}
                                  </span>
                                  <span
                                    className="shrink-0 tabular-nums"
                                    style={{ color: st.tokens >= 2000 ? "#f87171" : "var(--mp-muted)" }}
                                  >
                                    {st.chars.toLocaleString()}字 · ~{st.tokens.toLocaleString()}tok
                                  </span>
                                </div>
                              ))}
                          </div>
                        )}
                        {rc.activeStates.length > 0 && (
                          <div className="text-[11px]" style={{ color: "var(--mp-accent)" }}>
                            近期状况：{rc.activeStates.join("；")}
                          </div>
                        )}
                        {rc.recalledItems.length > 0 && (
                          <div className="space-y-1 pt-1">
                            {rc.recalledItems.map((it) => (
                              <div key={`${it.kind}-${it.id}`} className="text-[11px] leading-snug" style={{ color: "var(--mp-muted)" }}>
                                [{it.kind} · {it.matchedBy} · {it.score.toFixed(2)}] {it.content}
                                {it.suppressedNote ? `（约束提示：${it.suppressedNote}）` : ""}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                  <PaginationBar page={receiptPage} pageSize={8} total={receipts.length} onChange={setReceiptPage} />
                </>
              )}
            </div>
          )}

          {/* TAB 5: One-Click 180+ Day Background Migration */}
          {dirTab === "migration" && (
            <div className="mp-card space-y-3 text-xs">
              <div>
                <div className="mp-kicker">OVERNIGHT MIGRATION · 180+ 天历史记忆一键后台整理</div>
                <h3 className="mp-serif text-sm">按日时间正序重放 · 严禁静默跳过（任意失败即暂停在精确断点）</h3>
              </div>

              <div className="mp-subcard flex flex-wrap items-center justify-between gap-2">
                <span>
                  当前切片窗口上限：<strong>{config.eventWindowMaxEntries}</strong> 条/批（日常实时触发阈值：{config.eventTriggerCount} 条 · 多于上限会自动按顺序切多批跑完，绝不丢消息）
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>回溯天数（0 = 全量历史）</div>
                  <input
                    type="number"
                    min="0"
                    className="mp-input"
                    value={migDays}
                    onChange={(e) => setMigDays(Math.max(0, Number(e.target.value) || 0))}
                  />
                </div>
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>起始日期（可选）</div>
                  <input type="date" className="mp-input" value={migStart} onChange={(e) => setMigStart(e.target.value)} />
                </div>
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>截止日期（可选）</div>
                  <input type="date" className="mp-input" value={migEnd} onChange={(e) => setMigEnd(e.target.value)} />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 mp-subcard">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={migWipe} onChange={(e) => setMigWipe(e.target.checked)} />
                  <span>重跑前清空该角色现有宫殿数据（仅当需要完全重来时勾选）</span>
                </label>
                <span style={{ color: "var(--mp-muted)" }}>待整理天数：{plannedMigrationDates.length} 天</span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {migration?.status !== "running" && (
                  <button type="button" onClick={handleStartMigration} className="mp-btn mp-btn-primary">
                    <Play className="w-3.5 h-3.5" strokeWidth={1.4} />
                    <span>{migration ? "重新从头开始迁移" : "启动夜间迁移"}</span>
                  </button>
                )}
                {migration?.status === "running" && (
                  <button
                    type="button"
                    onClick={() => {
                      pausePalaceMigration(characterId);
                      setMigration(getPalaceMigrationState(characterId));
                    }}
                    className="mp-btn"
                  >
                    <Pause className="w-3.5 h-3.5" strokeWidth={1.4} />
                    <span>暂停</span>
                  </button>
                )}
                {migration?.status === "paused" && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        resumePalaceMigration(characterId, characterName);
                        setMigration(getPalaceMigrationState(characterId));
                        setBanner("已从当前失败/暂停断点继续运行。");
                      }}
                      className="mp-btn mp-btn-primary"
                    >
                      <Play className="w-3.5 h-3.5" strokeWidth={1.4} />
                      <span>从失败/暂停断点继续</span>
                    </button>
                    {migration.error && (
                      <button
                        type="button"
                        onClick={() => {
                          skipCurrentFailedDayAndContinue(characterId, characterName);
                          setMigration(getPalaceMigrationState(characterId));
                          setBanner("已按你的手动确认跳过该日，继续推进后续日期。");
                        }}
                        className="mp-btn mp-btn-danger"
                      >
                        <span>手动跳过该日（谨慎）</span>
                      </button>
                    )}
                  </>
                )}
                {migration && (
                  <button
                    type="button"
                    onClick={() => {
                      clearPalaceMigrationState(characterId);
                      setMigration(null);
                    }}
                    className="mp-btn"
                  >
                    清除状态记录
                  </button>
                )}
              </div>

              {/* 扫描并只补跑此前漏掉的日期 */}
              <div className="mp-subcard space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-medium">补漏工具 · 扫描并仅补跑缺失日期</div>
                    <div style={{ color: "var(--mp-muted)" }}>
                      纯本地比对（不花额度）：已有提取的日期自动跳过提取只补日记/消化，缺提取的日期完整走事件盒与关联连线。
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!characterId || busyAction === "scan_missing"}
                    onClick={async () => {
                      setBusyAction("scan_missing");
                      try {
                        const res = await scanPalaceMissingDates(characterId, {
                          days: migDays,
                          range: { start: migStart || undefined, end: migEnd || undefined },
                        });
                        setMissingScan(res);
                        setBanner(
                          res.allMissingDates.length === 0
                            ? `扫描完成：所选 ${res.totalSourceDays} 天均已完整，没有遗漏日期。`
                            : `扫描完成：共发现 ${res.allMissingDates.length} 天存在缺失（缺提取 ${res.missingExtractDates.length} 天 · 缺日记 ${res.missingDailyDates.length} 天）。`,
                        );
                      } finally {
                        setBusyAction("");
                      }
                    }}
                    className="mp-btn py-1 px-2.5"
                  >
                    <Search className="w-3.5 h-3.5" strokeWidth={1.35} />
                    <span>{busyAction === "scan_missing" ? "扫描中..." : "扫描缺失日期"}</span>
                  </button>
                </div>

                {missingScan && (
                  <div className="space-y-1.5 pt-1" style={{ borderTop: "1px solid var(--mp-border)" }}>
                    {missingScan.allMissingDates.length === 0 ? (
                      <div style={{ color: "var(--mp-accent)" }}>
                        所选 {missingScan.totalSourceDays} 天全部已有事件提取与日记，无任何遗漏。
                      </div>
                    ) : (
                      <>
                        {missingScan.missingExtractDates.length > 0 && (
                          <div className="leading-relaxed">
                            <span className="mp-badge mp-badge-conflict mr-1.5">
                              缺事件提取（{missingScan.missingExtractDates.length} 天）
                            </span>
                            <span style={{ color: "var(--mp-muted)" }}>
                              {missingScan.missingExtractDates.join("、")}
                            </span>
                          </div>
                        )}
                        {missingScan.missingDailyDates.length > 0 && (
                          <div className="leading-relaxed">
                            <span className="mp-badge mp-badge-accent mr-1.5">
                              缺当日日记（{missingScan.missingDailyDates.length} 天）
                            </span>
                            <span style={{ color: "var(--mp-muted)" }}>
                              {missingScan.missingDailyDates.join("、")}
                            </span>
                          </div>
                        )}
                        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => setMissingScan(null)}
                            className="mp-btn py-1 px-2"
                          >
                            收起清单
                          </button>
                          <button
                            type="button"
                            disabled={migration?.status === "running"}
                            onClick={async () => {
                              const res = await startPalaceBackfillMissingDates(
                                characterId,
                                characterName,
                                missingScan.allMissingDates,
                              );
                              if (res.success && res.state) {
                                setMigration(res.state);
                                setBanner(`已启动缺失日补跑（共 ${missingScan.allMissingDates.length} 天，失败即暂停绝不跳过）。`);
                              } else {
                                setBanner(res.error || "启动补跑失败。");
                              }
                            }}
                            className="mp-btn mp-btn-primary py-1 px-2.5"
                          >
                            <Play className="w-3.5 h-3.5" strokeWidth={1.35} />
                            <span>仅补跑这 {missingScan.allMissingDates.length} 个缺失日</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* 回溯到指定日期重跑 */}
              <div className="mp-subcard flex flex-wrap items-end gap-2">
                <div className="flex-1 min-w-[160px]">
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    回溯到指定日期重跑（清掉该日及之后的失败标记，保留此前成果）
                  </div>
                  <select
                    className="mp-select"
                    value={rewindDate || migration?.currentDate || migration?.failedDates[0] || plannedMigrationDates[0] || ""}
                    onChange={(e) => setRewindDate(e.target.value)}
                  >
                    {(migration?.dates?.length ? migration.dates : plannedMigrationDates).map((d) => {
                      const isSkipped = migration?.skippedDates?.includes(d);
                      const isFailed = migration?.failedDates.includes(d);
                      return (
                        <option key={d} value={d}>
                          {d}{isSkipped ? "（手动跳过）" : isFailed ? "（曾暂停）" : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <button
                  type="button"
                  disabled={(migration?.dates?.length ? migration.dates : plannedMigrationDates).length === 0}
                  onClick={() => {
                    const target = rewindDate || migration?.currentDate || migration?.failedDates[0] || plannedMigrationDates[0];
                    if (!target) return;
                    const res = rewindPalaceMigrationToDate(characterId, characterName, target, true);
                    if (res.success && res.state) {
                      setMigration(res.state);
                      setBanner(`已回溯至 ${target} 第 1 条重新开始提取。`);
                    } else {
                      setBanner(res.error || "回溯失败。");
                    }
                  }}
                  className="mp-btn mp-btn-primary"
                >
                  <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.35} />
                  <span>回溯至该日重跑</span>
                </button>
              </div>

              {migration && (
                <div className="mp-subcard space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">
                      状态：{migration.status} · 当前日期：{migration.currentDate || "已收尾"}（第 {migration.timelineCursor} 条游标）
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="mp-badge">已发起 LLM {migration.llmCalls ?? 0} 次</span>
                      <span>
                        {migration.doneDays} / {migration.totalDays} 天
                      </span>
                    </div>
                  </div>
                  <div className="w-full h-1.5 rounded overflow-hidden" style={{ background: "var(--mp-border)" }}>
                    <div
                      className="h-full transition-all"
                      style={{
                        width: `${migration.totalDays > 0 ? Math.min(100, (migration.doneDays / migration.totalDays) * 100) : 0}%`,
                        background: "var(--mp-accent)",
                      }}
                    />
                  </div>
                  {migration.status === "running" && migration.currentPhase && (
                    <div style={{ color: "var(--mp-accent)" }}>
                      当前步骤：{migration.currentPhase}
                    </div>
                  )}
                  {migration.error && (
                    <div
                      className="p-2 rounded leading-relaxed"
                      style={{
                        color: "var(--mp-conflict)",
                        border: "1px solid color-mix(in srgb, var(--mp-conflict) 45%, transparent)",
                      }}
                    >
                      暂停原因（已停在精准断点，未跳过）：{migration.error}
                    </div>
                  )}
                  {(migration.skippedDates?.length ?? 0) > 0 && (
                    <div style={{ color: "var(--mp-conflict)" }}>
                      手动跳过日期（{migration.skippedDates!.length}，未总结）：{migration.skippedDates!.join("、")}
                    </div>
                  )}
                  {migration.failedDates.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2" style={{ color: "var(--mp-conflict)" }}>
                      <span>
                        {migration.status === "done"
                          ? `曾中断日期记录（${migration.failedDates.length} · 若点击继续未跳过则已补跑完成）：`
                          : `待重跑/暂停日期（${migration.failedDates.length}）：`}
                        {migration.failedDates.join("、")}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          clearMigrationFailedDates(characterId);
                          setMigration(getPalaceMigrationState(characterId));
                        }}
                        className="mp-btn py-0.5 px-2 text-[11px]"
                      >
                        清除已恢复标记
                      </button>
                    </div>
                  )}
                  {migration.report && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <span className="mp-badge">片段 {migration.report.nodes}</span>
                      <span className="mp-badge">事件盒 {migration.report.boxes}</span>
                      <span className="mp-badge">活跃状态 {migration.report.states}</span>
                      <span className="mp-badge">日记 {migration.report.dailies}</span>
                      <span className="mp-badge">牵挂期盼 {migration.report.tensions}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 6: Config, Prompts & Preset Universal Entries Preview */}
          {dirTab === "config_preset" && (
            <div className="space-y-3 text-xs">
              {/* Universal Preset Preview */}
              <div className="mp-card space-y-2">
                <div className="mp-kicker">BOUND PRESET ENTRIES · 角色人设与通用预设条目（总结时同步阅读）</div>
                {presetContext ? (
                  <div className="space-y-2">
                    <div className="mp-subcard max-h-36 overflow-y-auto whitespace-pre-wrap leading-relaxed">
                      {presetContext.universalPresetText || "该角色当前绑定的预设下无无分组/无标签通用条目。"}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Thresholds */}
              <div className="mp-card space-y-2.5">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="mp-kicker">PALACE PARAMETERS · 宫殿运行阈值</div>
                    <h3 className="mp-serif text-sm">窗口大小、静默休眠与注入预算</h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      savePalaceConfig(config);
                      setBanner("已保存记忆宫殿参数与提示词配置。");
                    }}
                    className="mp-btn mp-btn-primary"
                  >
                    <Check className="w-3.5 h-3.5" strokeWidth={1.4} />
                    <span>保存全部配置</span>
                  </button>
                </div>

                <div className="mp-subcard leading-relaxed" style={{ color: "var(--mp-muted)" }}>
                  「触发总结条数」只控制平时聊天攒够几条新消息才唤醒总结（默认 100 条）；「单窗上限」控制每次送进大模型最多打包多少条，迁移也会按单窗上限把每天的聊天切批逐段跑完（默认 200 条，绝不丢弃超出的消息）。
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(
                    [
                      ["eventTriggerCount", "实时触发阈值（平时攒够）"],
                      ["eventWindowMaxEntries", "单窗上限（每批/迁移切片）"],
                      ["fixedShortTermEntries", "固定短期保留数"],
                      ["fixedRecentNodeCount", "固定注入最近节点"],
                      ["totalInjectTokenBudget", "注入 Token 预算"],
                      ["dormantDays", "事件盒休眠天数"],
                      ["anchorDay", "岁月印象锚点日（默认15号）"],
                      ["calendarWindowDays", "纪念日提前展开天数"],
                      ["stickyMentionTurns", "提及纪念日保持轮数"],
                      ["roundDigestInterval", "阶段消化沉思间隔（Sully默认50轮）"],
                      ["retryCount", "迁移失败重试次数"],
                    ] as Array<[keyof PalaceConfig, string]>
                  ).map(([field, label]) => (
                    <div key={String(field)}>
                      <div className="mb-1" style={{ color: "var(--mp-muted)" }}>{label}</div>
                      <input
                        type="number"
                        className="mp-input"
                        value={Number(config[field])}
                        onChange={(e) =>
                          setConfig((prev) => ({
                            ...prev,
                            [field]: Number(e.target.value) || 0,
                          }))
                        }
                      />
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap gap-4 pt-1">
                  {(
                    [
                      ["autoSummarizeEnabled", "聊天自动提炼记忆"],
                      ["autoRoundDigestEnabled", "按轮数自动阶段消化与爱人沉思关联"],
                      ["mirrorToFloatEnabled", "启用后镜像写入原生库"],
                      ["vectorRecallEnabled", "启用双向量精确召回"],
                    ] as Array<[keyof PalaceConfig, string]>
                  ).map(([field, label]) => (
                    <label key={String(field)} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(config[field])}
                        onChange={(e) =>
                          setConfig((prev) => ({ ...prev, [field]: e.target.checked }))
                        }
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={assistantBallEnabled}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setAssistantBallEnabled(next);
                        saveChatAppSettings({
                          ...loadChatAppSettings(),
                          memoryAssistantEnabled: next,
                        });
                        setBanner(next ? "已开启记忆助手悬浮球。" : "已关闭记忆助手悬浮球。");
                      }}
                    />
                    <span>开启记忆助手悬浮球（可查本轮注入/查原文/审视矛盾）</span>
                  </label>
                </div>

                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    附加语气/总结要求（customSupplement）
                  </div>
                  <textarea
                    rows={2}
                    className="mp-textarea"
                    value={config.customSupplement}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, customSupplement: e.target.value }))
                    }
                    placeholder="可选：补充希望总结器额外注意的习惯或称呼规范。"
                  />
                </div>
              </div>

              {/* Card A: Missing Embedding Backfill */}
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">VECTOR BACKFILL · 缺失向量检查与一键补齐</div>
                    <h3 className="mp-serif text-sm">仅调用 Embedding 向量模型（0 LLM 消耗）</h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {busyAction === "emb_backfill" ? (
                      <button
                        type="button"
                        onClick={() => {
                          embBackfillStopRef.current = true;
                          setBanner("已请求在当前条完成后暂停补向量…");
                        }}
                        className="mp-btn"
                      >
                        <Pause className="w-3.5 h-3.5" strokeWidth={1.4} />
                        <span>
                          暂停
                          {embBackfillProgress
                            ? ` (${embBackfillProgress.done}/${embBackfillProgress.total})`
                            : ""}
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={!characterId || missingEmbStats.total === 0 || Boolean(busyAction)}
                        onClick={async () => {
                          if (!characterId || busyAction) return;
                          embBackfillStopRef.current = false;
                          setBusyAction("emb_backfill");
                          setEmbBackfillProgress({
                            done: 0,
                            total: missingEmbStats.total,
                            succeeded: 0,
                            failed: 0,
                            currentLabel: "准备中",
                          });
                          try {
                            const res = await backfillPalaceMissingEmbeddings(characterId, {
                              shouldStop: () => embBackfillStopRef.current,
                              onProgress: (p) => setEmbBackfillProgress(p),
                            });
                            await refreshData();
                            if (!res.success) {
                              setBanner(res.error || "补向量中断");
                            } else if (res.stopped) {
                              setBanner(`已暂停补向量：已完成 ${res.done}/${res.total}（成功 ${res.succeeded} · 失败 ${res.failed}）。`);
                            } else {
                              setBanner(`缺失向量补齐完成：共成功 ${res.succeeded}/${res.total} 条。`);
                            }
                          } finally {
                            setBusyAction("");
                            setEmbBackfillProgress(null);
                            embBackfillStopRef.current = false;
                          }
                        }}
                        className="mp-btn mp-btn-primary"
                      >
                        <Sparkles className="w-3.5 h-3.5" strokeWidth={1.4} />
                        <span>一键补齐全部缺失向量 ({missingEmbStats.total})</span>
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <span className={`mp-badge ${missingEmbStats.nodes > 0 ? "mp-badge-conflict" : ""}`}>
                    片段缺向量 {missingEmbStats.nodes}
                  </span>
                  <span className={`mp-badge ${missingEmbStats.boxes > 0 ? "mp-badge-conflict" : ""}`}>
                    事件盒缺向量 {missingEmbStats.boxes}
                  </span>
                  <span className={`mp-badge ${missingEmbStats.dailies > 0 ? "mp-badge-conflict" : ""}`}>
                    日记缺向量 {missingEmbStats.dailies}
                  </span>
                  <span className={`mp-badge ${missingEmbStats.communities > 0 ? "mp-badge-conflict" : ""}`}>
                    主题社区缺向量 {missingEmbStats.communities}
                  </span>
                </div>
                {embBackfillProgress && (
                  <div style={{ color: "var(--mp-accent)" }}>
                    正在补向量：{embBackfillProgress.done}/{embBackfillProgress.total} · {embBackfillProgress.currentLabel}（成功 {embBackfillProgress.succeeded} / 失败 {embBackfillProgress.failed}）
                  </div>
                )}
              </div>

              {/* Card B: Lightweight First-Person Polish */}
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">FIRST-PERSON POLISH · 存量第一人称轻量翻新</div>
                    <h3 className="mp-serif text-sm">不重读 180 天聊天记录 · 原位润色并保留全部事实、日期与关联边</h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {busyAction === "fp_polish" ? (
                      <button
                        type="button"
                        onClick={() => {
                          polishStopRef.current = true;
                          setBanner("已请求在本批完成后暂停翻新…");
                        }}
                        className="mp-btn"
                      >
                        <Pause className="w-3.5 h-3.5" strokeWidth={1.4} />
                        <span>
                          暂停
                          {polishProgress
                            ? ` (${polishProgress.categoryLabel} ${polishProgress.doneBatches}/${polishProgress.totalBatches})`
                            : ""}
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={!characterId || polishCategories.length === 0 || Boolean(busyAction)}
                        onClick={async () => {
                          if (!characterId || busyAction) return;
                          polishStopRef.current = false;
                          setBusyAction("fp_polish");
                          setPolishProgress(null);
                          try {
                            const res = await runPalaceFirstPersonPolish(
                              characterId,
                              characterName,
                              polishCategories,
                              {
                                shouldStop: () => polishStopRef.current,
                                onProgress: async (p) => {
                                  setPolishProgress(p);
                                  await refreshData();
                                },
                              },
                            );
                            await refreshData();
                            if (!res.success) {
                              setBanner(`${res.error || "翻新暂停"}（此前已更新 ${res.updatedCount} 条）`);
                            } else if (res.stopped) {
                              setBanner(`已暂停第一人称翻新，本次已更新 ${res.updatedCount} 条。`);
                            } else {
                              setBanner(`存量第一人称翻新完成，共润色更新 ${res.updatedCount} 条。`);
                            }
                          } finally {
                            setBusyAction("");
                            setPolishProgress(null);
                            polishStopRef.current = false;
                          }
                        }}
                        className="mp-btn mp-btn-primary"
                      >
                        <Sparkles className="w-3.5 h-3.5" strokeWidth={1.4} />
                        <span>开始翻新选中项</span>
                      </button>
                    )}
                  </div>
                </div>
                <div className="mp-subcard leading-relaxed" style={{ color: "var(--mp-muted)" }}>
                  润色时会同步带入人设、绑定预设通用条目、附加要求与完整核心记忆（门牌 + 纪念日 + 岁月印象）。门牌修改前会自动留存回滚快照；任意一批报错立即暂停，绝不跳过。
                </div>
                <div className="flex flex-wrap gap-3">
                  {(
                    [
                      ["plates", "常驻门牌"],
                      ["boxes", "事件盒"],
                      ["states", "活跃时效状态"],
                      ["activeTensions", "活跃牵挂期盼"],
                      ["nodes", "历史记忆片段"],
                      ["impressions", "岁月印象"],
                    ] as Array<[PalacePolishCategory, string]>
                  ).map(([cat, label]) => {
                    const checked = polishCategories.includes(cat);
                    return (
                      <label key={cat} className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setPolishCategories((prev) =>
                              e.target.checked
                                ? Array.from(new Set([...prev, cat]))
                                : prev.filter((x) => x !== cat),
                            );
                          }}
                        />
                        <span>{label}</span>
                      </label>
                    );
                  })}
                </div>
                {polishProgress && (
                  <div style={{ color: "var(--mp-accent)" }}>
                    正在翻新「{polishProgress.categoryLabel}」：{polishProgress.doneBatches}/{polishProgress.totalBatches} 批 · 已更新 {polishProgress.updatedCount} 条
                  </div>
                )}
              </div>

              {/* Prompt Templates */}
              <div className="mp-card space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="mp-kicker">PROMPT TEMPLATES · 认知链路提示词模板</span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfig((prev) => ({ ...prev, prompts: { ...DEFAULT_PALACE_PROMPTS } }));
                      setBanner("已恢复默认提示词模板，点击「保存全部配置」后生效。");
                    }}
                    className="mp-btn py-0.5 px-2 text-[11px]"
                  >
                    <RotateCcw className="w-3 h-3" strokeWidth={1.35} />
                    <span>恢复默认模板</span>
                  </button>
                </div>

                {(Object.keys(PROMPT_LABELS) as PalacePromptKey[]).map((key) => (
                  <div key={key} className="space-y-1">
                    <div style={{ color: "var(--mp-muted)" }}>{PROMPT_LABELS[key]}</div>
                    <textarea
                      rows={4}
                      className="mp-textarea font-mono text-[11px]"
                      value={config.prompts[key]}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          prompts: { ...prev.prompts, [key]: e.target.value },
                        }))
                      }
                    />
                  </div>
                ))}
              </div>

              {/* Danger Zone */}
              <div className="mp-card flex flex-wrap items-center justify-between gap-2">
                <span style={{ color: "var(--mp-muted)" }}>
                  危险操作：清空「{characterName}」在记忆宫殿中的所有数据（不影响原复杂记忆与原生库）。
                </span>
                {confirmWipeChar ? (
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={() => setConfirmWipeChar(false)} className="mp-btn py-1 px-2">
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deletePalaceCharacterAll(characterId);
                        clearPalaceMigrationState(characterId);
                        setConfirmWipeChar(false);
                        await refreshData();
                        setBanner(`已清空「${characterName}」的记忆宫殿库。`);
                      }}
                      className="mp-btn mp-btn-danger py-1 px-2.5"
                    >
                      确认永久清空
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmWipeChar(true)}
                    className="mp-btn mp-btn-danger py-1 px-2.5"
                  >
                    清空该角色宫殿库
                  </button>
                )}
              </div>
            </div>
          )}

          {/* TAB 7: Feed Audit */}
          {dirTab === "audit" && (
            <div className="mp-card space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="mp-kicker">FEED AUDIT · 投喂审计日志</div>
                  <h3 className="mp-serif text-sm">查看后台模型每一次提炼、压缩、消化与体检的原始输入输出</h3>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    clearPalaceFeedAudit();
                    setAudits([]);
                  }}
                  className="mp-btn mp-btn-danger py-1 px-2.5"
                >
                  清空日志
                </button>
              </div>

              {audits.length === 0 ? (
                <div className="py-4 text-center" style={{ color: "var(--mp-muted)" }}>
                  暂无投喂审计记录。
                </div>
              ) : (
                <>
                  <div className="space-y-2">
                    {audits.slice((auditPage - 1) * 8, auditPage * 8).map((au) => {
                      const fallbackLabelMap: Record<string, string> = {
                        extract: "实时·提取",
                        migration: "迁移·提取",
                        box: "事件盒整合",
                        daily: "每日日记",
                        digestion: "认知消化",
                        reflection: "关联沉思",
                        linter: "矛盾体检",
                        impression: "岁月印象",
                        tool_write: "记忆助手",
                      };
                      const sourceText = au.sourceLabel || fallbackLabelMap[au.kind] || au.kind;
                      const promptTokens = au.usage?.prompt_tokens;
                      const isHeavy = typeof promptTokens === "number" && promptTokens >= 100_000;
                      const sections = (() => {
                        const raw = au.prompt || "";
                        if (!raw) return [];
                        const re = /^【[^】\n]{1,60}】/gm;
                        const matches: Array<{ idx: number; title: string }> = [];
                        let m: RegExpExecArray | null;
                        while ((m = re.exec(raw)) !== null) {
                          matches.push({ idx: m.index, title: m[0] });
                        }
                        const out: Array<{ label: string; chars: number; tokens: number }> = [];
                        if (matches.length === 0) {
                          out.push({ label: "全部正文", chars: raw.length, tokens: estimateTokens(raw) });
                          return out;
                        }
                        if (matches[0].idx > 0) {
                          const head = raw.slice(0, matches[0].idx).trim();
                          if (head) {
                            out.push({ label: "开场指令", chars: head.length, tokens: estimateTokens(head) });
                          }
                        }
                        for (let i = 0; i < matches.length; i++) {
                          const start = matches[i].idx;
                          const end = i + 1 < matches.length ? matches[i + 1].idx : raw.length;
                          const chunk = raw.slice(start, end).trim();
                          if (!chunk) continue;
                          const label = matches[i].title.replace(/^【|】$/g, "");
                          out.push({ label, chars: chunk.length, tokens: estimateTokens(chunk) });
                        }
                        return out.sort((a, b) => b.tokens - a.tokens);
                      })();
                      const textTotalChars = au.prompt.length;
                      const textTotalTokens = sections.reduce((sum, s) => sum + s.tokens, 0) || estimateTokens(au.prompt);
                      const topSection = sections[0];
                      const apiDiffTokens =
                        typeof promptTokens === "number" ? promptTokens - textTotalTokens : null;
                      const denom = typeof promptTokens === "number" && promptTokens > textTotalTokens ? promptTokens : textTotalTokens;
                      return (
                      <details key={au.id} className="mp-subcard space-y-1.5">
                        <summary className="cursor-pointer flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className={`mp-badge ${au.ok ? "mp-badge-accent" : "mp-badge-conflict"}`}>
                              {sourceText}
                            </span>
                            <span className={`mp-badge ${isHeavy ? "mp-badge-conflict" : ""}`}>
                              {typeof promptTokens === "number"
                                ? `输入 ${promptTokens.toLocaleString()} tok`
                                : `约 ${textTotalTokens.toLocaleString()} tok`}
                            </span>
                            {typeof au.imageCount === "number" && au.imageCount > 0 && (
                              <span className="mp-badge">附图 {au.imageCount} 张</span>
                            )}
                            {topSection && (
                              <span className="mp-badge">
                                最大：{topSection.label.slice(0, 14)} ~{topSection.tokens.toLocaleString()}tok
                              </span>
                            )}
                            {typeof au.usage?.completion_tokens === "number" && (
                              <span style={{ color: "var(--mp-muted)" }}>
                                输出 {au.usage.completion_tokens.toLocaleString()} tok
                              </span>
                            )}
                            <span>{formatLocalDateTime(au.timestamp)}</span>
                            <span className="truncate" style={{ color: "var(--mp-muted)" }}>{au.model}</span>
                          </div>
                          {au.error && <span style={{ color: "var(--mp-conflict)" }}>{au.error}</span>}
                        </summary>
                        <div className="pt-2 space-y-2 min-w-0">
                          <div className="p-2 rounded space-y-1.5" style={{ background: "var(--mp-surface-solid)", border: "1px solid var(--mp-border)" }}>
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                              <span className="font-medium">
                                分项 Token 明细（文本共 {textTotalChars.toLocaleString()} 字 · ~{textTotalTokens.toLocaleString()} tok）
                              </span>
                              {typeof apiDiffTokens === "number" && Math.abs(apiDiffTokens) > 1000 && (
                                <span style={{ color: apiDiffTokens > 0 ? "#f87171" : "var(--mp-muted)" }}>
                                  {apiDiffTokens > 0
                                    ? `API 实际多出约 ${apiDiffTokens.toLocaleString()} tok（多半来自多模态附图或分词差异）`
                                    : `API 实际少约 ${Math.abs(apiDiffTokens).toLocaleString()} tok（分词差异）`}
                                </span>
                              )}
                            </div>
                            <div className="space-y-1 max-h-60 overflow-y-auto pr-1">
                              {sections.map((sec, sIdx) => {
                                const pct = denom > 0 ? Math.round((sec.tokens / denom) * 100) : 0;
                                const heavySec = sec.tokens >= 2000;
                                return (
                                  <div key={`${au.id}-sec-${sIdx}`} className="space-y-0.5 text-[11px]">
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="truncate">{sec.label}</span>
                                      <span
                                        className="shrink-0 tabular-nums"
                                        style={{ color: heavySec ? "#f87171" : "var(--mp-muted)" }}
                                      >
                                        {sec.chars.toLocaleString()} 字 · ~{sec.tokens.toLocaleString()} tok（{pct}%）
                                      </span>
                                    </div>
                                    <div className="h-1 rounded overflow-hidden" style={{ background: "rgba(128,128,128,0.2)" }}>
                                      <div
                                        className="h-full"
                                        style={{
                                          width: `${Math.min(100, Math.max(pct, sec.tokens > 0 ? 1 : 0))}%`,
                                          background: heavySec ? "#f87171" : "var(--mp-accent)",
                                        }}
                                      />
                                    </div>
                                  </div>
                                );
                              })}
                              {typeof apiDiffTokens === "number" && apiDiffTokens > 1000 && (
                                <div className="space-y-0.5 text-[11px] pt-1" style={{ borderTop: "1px dashed var(--mp-border)" }}>
                                  <div className="flex items-center justify-between gap-2">
                                    <span>非文本 / 附图差额{typeof au.imageCount === "number" && au.imageCount > 0 ? `（含 ${au.imageCount} 张附图）` : "（可能是多模态附图或分词差异）"}</span>
                                    <span className="shrink-0 tabular-nums" style={{ color: "#f87171" }}>
                                      +{apiDiffTokens.toLocaleString()} tok（{denom > 0 ? Math.round((apiDiffTokens / denom) * 100) : 0}%）
                                    </span>
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                          <div>
                            <div className="mb-1" style={{ color: "var(--mp-muted)" }}>Prompt：</div>
                            <pre className="p-2 rounded overflow-x-auto max-h-48 whitespace-pre-wrap break-words text-[11px]" style={{ background: "var(--mp-surface-solid)" }}>
                              {au.prompt}
                            </pre>
                          </div>
                          <div>
                            <div className="mb-1" style={{ color: "var(--mp-muted)" }}>Response：</div>
                            <pre className="p-2 rounded overflow-x-auto max-h-48 whitespace-pre-wrap break-words text-[11px]" style={{ background: "var(--mp-surface-solid)" }}>
                              {au.response}
                            </pre>
                          </div>
                        </div>
                      </details>
                      );
                    })}
                  </div>
                  <PaginationBar page={auditPage} pageSize={8} total={audits.length} onChange={setAuditPage} />
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Manual Add Memory Modal */}
      <AddMemoryModal
        open={addModalOpen}
        characterId={characterId}
        characterName={characterName}
        boxes={boxes}
        onClose={() => setAddModalOpen(false)}
        onSaved={async (msg) => {
          setBanner(msg);
          await refreshData();
        }}
      />
    </div>
  );
}
