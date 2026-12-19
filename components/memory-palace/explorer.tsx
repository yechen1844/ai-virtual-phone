"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowLeft,
  BookOpen,
  Check,
  Clock,
  Cpu,
  Edit3,
  FileSearch,
  Layers,
  Moon,
  Orbit,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  TableProperties,
  Terminal,
  Trash2,
} from "lucide-react";
import "./palace.css";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { generateEmbedding, resolveEmbeddingModel } from "@/lib/memory-embedding";
import { resolveAuxiliaryApiConfig } from "@/lib/settings-storage";
import {
  applyPalaceLintFix,
  buildPalaceCharacterContext,
  clearPalaceFeedAudit,
  clearPalaceMigrationState,
  clearPalaceRecallReceipts,
  computePalaceMigrationDates,
  countPalaceByCharacter,
  deletePalaceBox,
  deletePalaceCharacterAll,
  deletePalaceDaily,
  deletePalaceNode,
  deletePalaceState,
  deletePalaceTension,
  drivePalaceMigration,
  getCharacterMemoryMode,
  getPalaceFeedAudit,
  getPalaceMigrationState,
  loadPalaceBoxes,
  loadPalaceCommunities,
  loadPalaceConfig,
  loadPalaceDailies,
  loadPalaceDigestReports,
  loadPalaceEmotion,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceRecallReceipts,
  loadPalaceStates,
  loadPalaceTensions,
  mirrorPalaceCoreToFloat,
  mirrorPalaceNodeToFloat,
  pausePalaceMigration,
  resumePalaceMigration,
  rewindPalaceMigrationToDate,
  runPalaceDailyAndDigestion,
  runPalaceDeepReflection,
  runPalaceMemoryLinter,
  savePalaceBox,
  savePalaceConfig,
  savePalaceEmotion,
  savePalaceNode,
  savePalacePlate,
  savePalaceState,
  savePalaceTension,
  setCharacterMemoryMode,
  skipCurrentFailedDayAndContinue,
  startPalaceMigration,
} from "@/lib/memory-palace";
import { DEFAULT_PALACE_PROMPTS } from "@/lib/memory-palace/prompts";
import type {
  MemoryEngineMode,
  PalaceCommunity,
  PalaceConfig,
  PalaceDaily,
  PalaceDigestReport,
  PalaceEmotionState,
  PalaceEventBox,
  PalaceFeedAuditEntry,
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
import { dateString, formatLocalDateTime } from "@/lib/memory-palace/utils";
import { AddMemoryModal, AddStarTriggerButton } from "./AddMemoryModal";
import { StarSeaCanvas, type PalaceTheme } from "./StarSeaCanvas";

type ViewMode = "canvas" | "directory";
type DirectoryTab =
  | "plates_lint"
  | "boxes_mesh"
  | "emotion_daily"
  | "receipts"
  | "migration"
  | "config_preset"
  | "audit";

const THEME_STORAGE_KEY = "ai_phone_mp_ui_theme_v1";
const VIEW_STORAGE_KEY = "ai_phone_mp_ui_view_v1";

const MODE_LABELS: Record<MemoryEngineMode, string> = {
  native: "原生记忆",
  complex: "复杂记忆",
  palace: "记忆宫殿",
};

const ROOM_LABELS: Record<PalacePlateRoom, string> = {
  user: "01 · 关于你",
  self: "02 · 关于我",
  bond: "03 · 我们之间",
  shared_jokes: "04 · 共同梗与约定",
};

const PROMPT_LABELS: Record<PalacePromptKey, string> = {
  extract: "对话实时提炼与状态更新",
  boxCompress: "事件盒雪球压缩",
  digestion: "每日睡前认知消化",
  daily: "第一人称日记生成",
  reflection: "跨记忆深层关联沉思",
  linter: "矛盾记忆体检官",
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
  const [config, setConfig] = useState<PalaceConfig>(() => loadPalaceConfig());
  const [counts, setCounts] = useState({
    plates: 0,
    activeStates: 0,
    boxes: 0,
    nodes: 0,
    dailies: 0,
    activeTensions: 0,
  });

  // Linter & pipeline action state
  const [lintIssues, setLintIssues] = useState<PalaceLintIssue[]>([]);
  const [busyAction, setBusyAction] = useState<string>("");
  const [migDays, setMigDays] = useState<number>(config.migrationDefaultDays ?? 0);
  const [migStart, setMigStart] = useState<string>("");
  const [migEnd, setMigEnd] = useState<string>("");
  const [migWipe, setMigWipe] = useState<boolean>(false);
  const [rewindDate, setRewindDate] = useState<string>("");
  const [confirmWipeChar, setConfirmWipeChar] = useState<boolean>(false);

  // Pagination states for directory tabs
  const [statePage, setStatePage] = useState(1);
  const [boxPage, setBoxPage] = useState(1);
  const [tensionPage, setTensionPage] = useState(1);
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

  // Load characters once on mount
  useEffect(() => {
    const chars = loadCharacters();
    setCharacters(chars);
    if (chars.length > 0 && !characterId) {
      setCharacterId(chars[0].id);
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

  const refreshData = useCallback(async () => {
    if (!characterId) return;
    setLoading(true);
    try {
      setEngineMode(getCharacterMemoryMode(characterId));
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
        cnt,
      ] = await Promise.all([
        loadPalacePlates(characterId),
        loadPalaceStates(characterId),
        loadPalaceBoxes(characterId),
        loadPalaceNodes(characterId),
        loadPalaceTensions(characterId),
        loadPalaceDailies(characterId),
        loadPalaceEmotion(characterId),
        loadPalaceCommunities(characterId),
        loadPalaceDigestReports(characterId),
        countPalaceByCharacter(characterId),
      ]);
      setPlates(pList);
      setStates(sList.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      setBoxes(bList.slice().sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)));
      setNodes(nList.slice().sort((a, b) => b.timestamp.localeCompare(a.timestamp)));
      setTensions(tList.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      setDailies(dList.slice().sort((a, b) => b.date.localeCompare(a.date)));
      setEmotion(em);
      setCommunities(commList);
      setDigestReports(repList.slice().sort((a, b) => b.date.localeCompare(a.date)));
      setCounts(cnt);
      setReceipts(loadPalaceRecallReceipts(characterId));
      setAudits(getPalaceFeedAudit().filter((a) => a.characterId === characterId));
      setMigration(getPalaceMigrationState(characterId));
    } finally {
      setLoading(false);
    }
  }, [characterId]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  // Poll migration progress while running & resume unfinished migration driver
  useEffect(() => {
    if (!characterId || migration?.status !== "running") return;
    void drivePalaceMigration(characterId, characterName);
    const timer = setInterval(() => {
      setMigration(getPalaceMigrationState(characterId));
      void refreshData();
    }, 3500);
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
    const idxText = node.content.slice(0, 80);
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
      await savePalacePlate(plate);
      await mirrorPalaceCoreToFloat(characterId).catch(() => {});
      await refreshData();
      setBanner("已更新铭牌条目。");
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
      await deletePalaceBox(id);
      await refreshData();
      setBanner("已移除该事件盒。");
    },
    [refreshData],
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
      await deletePalaceNode(id);
      await refreshData();
      setBanner("已移除该记忆片段。");
    },
    [refreshData],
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
              setCharacterId(e.target.value);
              setLintIssues([]);
              setEditingKey(null);
              setStatePage(1);
              setBoxPage(1);
              setTensionPage(1);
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
                  ["plates_lint", "门牌与体检", ShieldCheck],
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
                    ))}
                  </div>
                )}
              </div>

              {/* Temporal State Ledger */}
              <div className="mp-card space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">TEMPORAL STATE LEDGER · 时效状态板</div>
                    <h3 className="mp-serif text-sm">带期限或条件约束的现实变化（优先压制旧喜好误推荐）</h3>
                  </div>
                  <span className="mp-badge">{states.length} 条</span>
                </div>

                {(() => {
                  const filteredStates = states.filter((s) =>
                    matchesQuery(s.entity, s.state, s.affects, s.triggerKeywords),
                  );
                  if (filteredStates.length === 0) {
                    return (
                      <div className="text-xs py-2" style={{ color: "var(--mp-muted)" }}>
                        暂无匹配的时效状态条目。
                      </div>
                    );
                  }
                  const pageSize = 8;
                  const pagedStates = filteredStates.slice((statePage - 1) * pageSize, statePage * pageSize);
                  return (
                    <>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {pagedStates.map((st) => {
                          const isEdit = editingKey === `state:${st.id}`;
                          return (
                            <div key={st.id} className="mp-subcard space-y-1.5 text-xs">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className={`mp-badge ${st.status === "active" ? "mp-badge-conflict" : ""}`}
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
                  );
                })()}
              </div>

              {/* Four Room Plates */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(["user", "self", "bond", "shared_jokes"] as PalacePlateRoom[]).map((room) => {
                  const plate = plates.find((p) => p.room === room);
                  const entries = (plate?.entries || []).filter((en) => matchesQuery(en.text));
                  return (
                    <div key={room} className="mp-card space-y-2">
                      <div className="flex items-center justify-between gap-2 pb-1.5" style={{ borderBottom: "1px solid var(--mp-border)" }}>
                        <span className="mp-serif text-sm">{ROOM_LABELS[room]}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setAddingRoom(addingRoom === room ? null : room);
                            setNewRoomEntryText("");
                          }}
                          className="mp-btn py-0.5 px-2 text-[11px]"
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
                            placeholder="输入常驻认知条文…"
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
                                  id: plate?.id ?? `plate_${characterId}_${room}`,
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

                      {entries.length === 0 ? (
                        <div className="text-xs py-1" style={{ color: "var(--mp-muted)" }}>
                          暂无条目
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {entries.map((entry) => {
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
                                      <div className="leading-relaxed">{entry.text}</div>
                                      <div className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                                        印证 {entry.sourceCount} 次 · 始见 {entry.firstLearnedAt.slice(0, 10)}
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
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
                })}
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

              {/* Tensions (Attic / Windowsill with Pagination) */}
              <div className="mp-card space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="mp-kicker">ATTIC &amp; WINDOWSILL · 未落牵挂与美好期盼</div>
                    <h3 className="mp-serif text-sm">情绪张力清单（共 {tensions.length} 条）</h3>
                  </div>
                  <button
                    type="button"
                    onClick={handleRunDailyDigestion}
                    disabled={busyAction === "daily"}
                    className="mp-btn mp-btn-primary"
                  >
                    <BookOpen className="w-3.5 h-3.5" strokeWidth={1.4} />
                    <span>{busyAction === "daily" ? "整理中..." : "整理今日日记与睡前消化"}</span>
                  </button>
                </div>

                {(() => {
                  const filteredTensions = tensions.filter((t) => matchesQuery(t.content, t.relatedEntities));
                  if (filteredTensions.length === 0) {
                    return (
                      <div className="text-xs py-2" style={{ color: "var(--mp-muted)" }}>
                        暂无牵挂或期盼记录。
                      </div>
                    );
                  }
                  const pageSize = 8;
                  const pagedTensions = filteredTensions.slice((tensionPage - 1) * pageSize, tensionPage * pageSize);
                  return (
                    <>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {pagedTensions.map((tn) => {
                          const isEdit = editingKey === `tension:${tn.id}`;
                          return (
                            <div key={tn.id} className="mp-subcard text-xs space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <span className={`mp-badge ${tn.kind === "windowsill" ? "mp-badge-accent" : "mp-badge-conflict"}`}>
                                    {tn.kind === "attic" ? "阁楼牵挂" : "窗台期盼"}
                                  </span>
                                  <span className="mp-badge">{tn.status}</span>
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
                                      <option value="active">active</option>
                                      <option value="resolved">resolved</option>
                                      <option value="fulfilled">fulfilled</option>
                                      <option value="disappointed">disappointed</option>
                                      <option value="faded">faded</option>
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
                        {pagedDailies.map((d) => (
                          <div key={d.id} className="mp-subcard text-xs space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="mp-serif font-medium" style={{ color: "var(--mp-accent)" }}>
                                {d.date}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleDeleteDaily(d.id)}
                                className="mp-btn mp-btn-danger py-0.5 px-1.5"
                              >
                                <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                              </button>
                            </div>
                            <div className="leading-relaxed whitespace-pre-wrap">{d.content}</div>
                          </div>
                        ))}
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
                          <span className="mp-badge">估算约 {rc.tokenEstimate} tokens</span>
                        </div>
                        <div style={{ color: "var(--mp-muted)" }}>触发词：{rc.userQuery}</div>
                        <div className="flex flex-wrap gap-1">
                          <span className="mp-badge">铭牌条目 {rc.platesCount}</span>
                          <span className="mp-badge mp-badge-accent">活跃状态 {rc.activeStates.length}</span>
                          <span className="mp-badge">牵挂期盼 {rc.activeTensionsCount}</span>
                          <span className="mp-badge">最近片段 {rc.recentNodesCount}</span>
                          <span className="mp-badge">向量召回 {rc.recalledItems.length}</span>
                        </div>
                        {rc.activeStates.length > 0 && (
                          <div className="text-[11px]" style={{ color: "var(--mp-accent)" }}>
                            时效约束：{rc.activeStates.join("；")}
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
                    {(migration?.dates?.length ? migration.dates : plannedMigrationDates).map((d) => (
                      <option key={d} value={d}>
                        {d}{migration?.failedDates.includes(d) ? "（曾失败）" : ""}
                      </option>
                    ))}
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
                  {migration.failedDates.length > 0 && (
                    <div style={{ color: "var(--mp-conflict)" }}>
                      曾中断/跳过日期（{migration.failedDates.length}）：{migration.failedDates.join("、")}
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
                      ["dailyQuietMinutes", "每日静默消化分钟"],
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
                    {audits.slice((auditPage - 1) * 8, auditPage * 8).map((au) => (
                      <details key={au.id} className="mp-subcard space-y-1.5">
                        <summary className="cursor-pointer flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`mp-badge ${au.ok ? "mp-badge-accent" : "mp-badge-conflict"}`}>
                              {au.kind}
                            </span>
                            <span>{formatLocalDateTime(au.timestamp)}</span>
                            <span className="truncate" style={{ color: "var(--mp-muted)" }}>{au.model}</span>
                          </div>
                          {au.error && <span style={{ color: "var(--mp-conflict)" }}>{au.error}</span>}
                        </summary>
                        <div className="pt-2 space-y-2 min-w-0">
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
                    ))}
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
