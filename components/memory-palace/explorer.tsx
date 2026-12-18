"use client";

// components/memory-palace/explorer.tsx
// 新「记忆宫殿」资源库面板：独立于复杂记忆，未启用时也可挂机后台迁移 180+ 天。

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Archive,
  BookOpen,
  Clock,
  Eye,
  Heart,
  Layers,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Settings2,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Input, Textarea, Toggle } from "@/components/ui/form";
import { loadCharacters } from "@/lib/character-storage";
import {
  applyPalaceLintFix,
  buildPalaceCharacterContext,
  clearPalaceFeedAudit,
  clearPalaceMigrationState,
  clearPalaceRecallReceipts,
  computePalaceMigrationDates,
  countPalaceByCharacter,
  deletePalaceCharacterAll,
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
  pausePalaceMigration,
  resumePalaceMigration,
  runPalaceDailyAndDigestion,
  runPalaceDeepReflection,
  runPalaceMemoryLinter,
  savePalaceConfig,
  savePalacePlate,
  savePalaceState,
  savePalaceTension,
  setCharacterMemoryMode,
  startPalaceMigration,
} from "@/lib/memory-palace";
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
  PalaceRecallReceipt,
  PalaceStateItem,
  PalaceTensionItem,
} from "@/lib/memory-palace";
import { DEFAULT_PALACE_PROMPTS } from "@/lib/memory-palace/prompts";
import { dateString } from "@/lib/memory-palace/utils";

type TabId = "migration" | "plates" | "boxes" | "emotion" | "receipts" | "config" | "feed";

const TABS: Array<{ id: TabId; label: string; icon: typeof Layers }> = [
  { id: "migration", label: "一键迁移", icon: Rocket },
  { id: "plates", label: "门牌与体检", icon: Clock },
  { id: "boxes", label: "事件盒网", icon: Archive },
  { id: "emotion", label: "情绪与日志", icon: Heart },
  { id: "receipts", label: "召回回执", icon: ShieldAlert },
  { id: "config", label: "配置与预设", icon: Settings2 },
  { id: "feed", label: "投喂审计", icon: Eye },
];

const MODE_LABELS: Record<MemoryEngineMode, string> = {
  native: "原生记忆",
  complex: "复杂记忆",
  palace: "记忆宫殿（新）",
};

const PLATE_LABELS: Record<PalacePlateRoom, string> = {
  user: "关于 TA",
  self: "关于我",
  bond: "我们之间",
  shared_jokes: "共同梗与约定",
};

export function MemoryPalaceExplorer() {
  const [characters, setCharacters] = useState<Array<{ id: string; name: string; avatar?: string }>>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [tab, setTab] = useState<TabId>("migration");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [engineMode, setEngineMode] = useState<MemoryEngineMode>("native");
  const [counts, setCounts] = useState<{
    nodes: number;
    boxes: number;
    activeStates: number;
    plates: number;
    dailies: number;
    activeTensions: number;
  } | null>(null);

  const notify = useCallback((kind: "ok" | "err", text: string) => {
    setNotice({ kind, text });
  }, []);

  const refreshCounts = useCallback(async (charId: string) => {
    if (!charId) return;
    setEngineMode(getCharacterMemoryMode(charId));
    const c = await countPalaceByCharacter(charId);
    setCounts(c);
  }, []);

  useEffect(() => {
    const chars = loadCharacters().map((c) => ({ id: c.id, name: c.name, avatar: c.avatar ?? undefined }));
    setCharacters(chars);
    if (chars.length > 0 && !selectedId) {
      setSelectedId(chars[0].id);
    }
  }, [selectedId]);

  useEffect(() => {
    if (selectedId) void refreshCounts(selectedId);
  }, [selectedId, refreshCounts]);

  const selected = characters.find((c) => c.id === selectedId) ?? null;

  const handleModeSwitch = (mode: MemoryEngineMode) => {
    if (!selected) return;
    setCharacterMemoryMode(selected.id, mode);
    setEngineMode(mode);
    notify("ok", `已将「${selected.name}」的聊天记忆引擎切换为：${MODE_LABELS[mode]}`);
  };

  const handleReset = async () => {
    if (!selected) return;
    if (!window.confirm(`确定清空「${selected.name}」在新记忆宫殿中的所有数据吗？（不会影响旧复杂记忆）`)) {
      return;
    }
    await deletePalaceCharacterAll(selected.id);
    clearPalaceMigrationState(selected.id);
    await refreshCounts(selected.id);
    notify("ok", "已清空该角色的记忆宫殿数据");
  };

  return (
    <div className="cm-explorer">
      <div className="cm-toolbar">
        <div className="cm-character-select">
          <span className="cm-toolbar-label">角色</span>
          <div className="cm-character-chips" role="listbox" aria-label="选择角色">
            {characters.length === 0 && <span className="cm-meta-text">暂无角色</span>}
            {characters.map((c) => {
              const active = c.id === selectedId;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`cm-char-chip${active ? " is-active" : ""}`}
                  onClick={() => setSelectedId(c.id)}
                >
                  <span className="cm-char-avatar">
                    {c.avatar ? (
                      <img src={c.avatar} alt={c.name} loading="lazy" />
                    ) : (
                      <span className="cm-char-fallback">{c.name.slice(0, 1).toUpperCase()}</span>
                    )}
                  </span>
                  <span className="cm-char-name">{c.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        {selected && (
          <button
            type="button"
            className="ui-btn ui-btn-danger ts-12 cm-toolbar-reset"
            onClick={() => void handleReset()}
          >
            <Trash2 size={14} /> 清空宫殿库
          </button>
        )}

        <div className="cm-tabs" role="tablist">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`cm-tab ${tab === id ? "is-active" : ""}`}
              onClick={() => setTab(id)}
            >
              <Icon size={15} strokeWidth={1.8} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {notice && (
        <div
          className="ts-12 px-3 py-2 rounded-lg mb-3 flex items-center justify-between"
          style={{
            background: notice.kind === "ok" ? "rgba(47,158,151,0.14)" : "rgba(220,76,76,0.14)",
            border: `1px solid ${notice.kind === "ok" ? "rgba(47,158,151,0.4)" : "rgba(220,76,76,0.4)"}`,
          }}
        >
          <span>{notice.text}</span>
          <button type="button" className="ui-bare-btn ts-12 opacity-70" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      {selected && (
        <div className="p-3 rounded-xl mb-3 space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="ts-12">
              <strong>当前聊天模式：</strong>
              <span style={{ color: "var(--c-icon-active, #2F9E97)" }}>{MODE_LABELS[engineMode]}</span>
              {counts && (
                <span className="ml-2 opacity-70">
                  节点 {counts.nodes} · 盒 {counts.boxes} · 有效状态 {counts.activeStates} · 门牌 {counts.plates} · 牵挂/期盼 {counts.activeTensions} · 日记 {counts.dailies}
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(["native", "complex", "palace"] as MemoryEngineMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => handleModeSwitch(m)}
                  className={`ui-btn ts-12 ${engineMode === m ? "ui-btn-primary" : ""}`}
                >
                  {MODE_LABELS[m]}
                </button>
              ))}
            </div>
          </div>
          {engineMode !== "palace" && (
            <div className="ts-12 opacity-75">
              💡 你现在可以放心在下方运行 180+ 天「一键迁移」；迁移期间前台仍正常使用「{MODE_LABELS[engineMode]}」聊天，互不干扰。等明早跑完再切过来即可！
            </div>
          )}
        </div>
      )}

      {!selected ? (
        <div className="cm-empty">
          <Sparkles size={28} strokeWidth={1.5} />
          <p>请先创建一个角色，再使用记忆宫殿。</p>
        </div>
      ) : (
        <div className="cm-tab-body">
          {tab === "migration" && (
            <MigrationPanel
              characterId={selected.id}
              characterName={selected.name}
              notify={notify}
              onUpdated={() => void refreshCounts(selected.id)}
            />
          )}
          {tab === "plates" && (
            <PlatesAndStatesPanel
              characterId={selected.id}
              characterName={selected.name}
              notify={notify}
              onUpdated={() => void refreshCounts(selected.id)}
            />
          )}
          {tab === "boxes" && (
            <BoxesAndNodesPanel
              characterId={selected.id}
              characterName={selected.name}
              notify={notify}
            />
          )}
          {tab === "emotion" && (
            <EmotionAndDailyPanel
              characterId={selected.id}
              notify={notify}
              onUpdated={() => void refreshCounts(selected.id)}
            />
          )}
          {tab === "receipts" && <RecallReceiptsPanel characterId={selected.id} notify={notify} />}
          {tab === "config" && <ConfigPanel characterId={selected.id} notify={notify} />}
          {tab === "feed" && <FeedAuditPanel notify={notify} />}
        </div>
      )}
    </div>
  );
}

// ── 1. 一键迁移面板 ──
function MigrationPanel({
  characterId,
  characterName,
  notify,
  onUpdated,
}: {
  characterId: string;
  characterName: string;
  notify: (kind: "ok" | "err", text: string) => void;
  onUpdated: () => void;
}) {
  const [days, setDays] = useState<number>(0);
  const [rangeStart, setRangeStart] = useState("");
  const [rangeEnd, setRangeEnd] = useState("");
  const [wipeFirst, setWipeFirst] = useState(false);
  const [state, setState] = useState<PalaceMigrationState | null>(() => getPalaceMigrationState(characterId));
  const [previewDates, setPreviewDates] = useState<number>(0);

  useEffect(() => {
    setState(getPalaceMigrationState(characterId));
    setPreviewDates(
      computePalaceMigrationDates(characterId, days, {
        start: rangeStart || undefined,
        end: rangeEnd || undefined,
      }).length,
    );
  }, [characterId, days, rangeStart, rangeEnd]);

  useEffect(() => {
    if (state?.status !== "running") return;
    // 页面重新打开时若处于 running 状态，自动续推驱动循环
    void drivePalaceMigration(characterId, characterName);
    const timer = setInterval(() => {
      const next = getPalaceMigrationState(characterId);
      setState(next);
      onUpdated();
    }, 1500);
    return () => clearInterval(timer);
  }, [characterId, characterName, state?.status, onUpdated]);

  const handleStart = async () => {
    const res = await startPalaceMigration(characterId, characterName, {
      days,
      range: rangeStart || rangeEnd ? { start: rangeStart || undefined, end: rangeEnd || undefined } : undefined,
      wipeBeforeStart: wipeFirst,
    });
    if (!res.success) {
      notify("err", res.error || "启动迁移失败");
      return;
    }
    setState(res.state ?? null);
    notify("ok", "已启动后台迁移（按天正序整理中，可安心挂机或切换回前台聊天）");
  };

  const pct =
    state && state.totalDays > 0 ? Math.min(100, Math.round((state.doneDays / state.totalDays) * 100)) : 0;

  return (
    <div className="space-y-3 ts-12">
      <div className="p-3 rounded-xl space-y-2.5" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold flex items-center gap-1.5">
          <Rocket size={15} /> 180+ 天历史一键迁移（时间正序 · 断点续跑）
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[
            { label: "最近 30 天", val: 30 },
            { label: "最近 90 天", val: 90 },
            { label: "全量（180+天）", val: 0 },
          ].map((opt) => (
            <button
              key={opt.val}
              type="button"
              onClick={() => setDays(opt.val)}
              className={`ui-btn ts-12 ${days === opt.val ? "ui-btn-primary" : ""}`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="opacity-70">可选起始日（YYYY-MM-DD）</span>
            <Input value={rangeStart} onChange={(e) => setRangeStart(e.target.value)} placeholder="如 2026-06-01" />
          </label>
          <label className="space-y-1">
            <span className="opacity-70">可选结束日（YYYY-MM-DD）</span>
            <Input value={rangeEnd} onChange={(e) => setRangeEnd(e.target.value)} placeholder="留空表示到今天" />
          </label>
        </div>
        <label className="flex items-center gap-2 cursor-pointer">
          <Toggle checked={wipeFirst} onChange={setWipeFirst} />
          <span>开始前清空该角色现有宫殿数据（重头洗）</span>
        </label>
        <div className="opacity-75">预计整理天数：<b>{previewDates}</b> 个活跃日（复用「复杂记忆生成 API + Embedding API」）</div>
        <div className="flex flex-wrap gap-2">
          {state?.status !== "running" ? (
            <button type="button" className="ui-btn ui-btn-primary ts-12" onClick={() => void handleStart()}>
              <Play size={14} /> 开始一键迁移
            </button>
          ) : (
            <button
              type="button"
              className="ui-btn ts-12"
              onClick={() => {
                pausePalaceMigration(characterId);
                setState(getPalaceMigrationState(characterId));
              }}
            >
              <Pause size={14} /> 暂停
            </button>
          )}
          {state?.status === "paused" && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ts-12"
              onClick={() => {
                resumePalaceMigration(characterId, characterName);
                setState(getPalaceMigrationState(characterId));
              }}
            >
              <Play size={14} /> 从断点继续
            </button>
          )}
        </div>
      </div>

      {state && (
        <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
          <div className="flex items-center justify-between">
            <span>
              状态：<b>{state.status === "running" ? "整理中…" : state.status === "paused" ? "已暂停" : state.status === "done" ? "已完成 ✅" : "空闲"}</b>
              {state.currentDate ? ` · 当前处理 ${state.currentDate}` : ""}
            </span>
            <span>
              {state.doneDays} / {state.totalDays} 天（{pct}%）
            </span>
          </div>
          <div className="w-full h-2 rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,0.08)" }}>
            <div
              className="h-full transition-all"
              style={{ width: `${pct}%`, background: "var(--c-icon-active, #2F9E97)" }}
            />
          </div>
          {state.error && <div style={{ color: "var(--c-warning, #d08770)" }}>最近提示：{state.error}</div>}
          {state.failedDates.length > 0 && (
            <div style={{ color: "var(--c-danger, #e06c75)" }}>
              跳过/失败日期（可在投喂审计查看原因）：{state.failedDates.join("、")}
            </div>
          )}
          {state.report && (
            <div className="opacity-85">
              成果报告：节点 {state.report.nodes} 条 · 事件盒 {state.report.boxes} 个 · 门牌 {state.report.platesUpdated} 条 · 状态 {state.report.states} 条 · 日记 {state.report.dailies} 篇
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── 2. 常驻门牌 + 时效状态板 ──
function PlatesAndStatesPanel({
  characterId,
  characterName,
  notify,
  onUpdated,
}: {
  characterId: string;
  characterName: string;
  notify: (kind: "ok" | "err", text: string) => void;
  onUpdated: () => void;
}) {
  const [plates, setPlates] = useState<PalacePlate[]>([]);
  const [states, setStates] = useState<PalaceStateItem[]>([]);
  const [newEntity, setNewEntity] = useState("");
  const [newState, setNewState] = useState("");
  const [newAffects, setNewAffects] = useState("");
  const [newDays, setNewDays] = useState("30");
  const [digestBusy, setDigestBusy] = useState(false);
  const [lintBusy, setLintBusy] = useState(false);
  const [lintIssues, setLintIssues] = useState<PalaceLintIssue[] | null>(null);

  const reload = useCallback(async () => {
    const [p, s] = await Promise.all([loadPalacePlates(characterId), loadPalaceStates(characterId)]);
    setPlates(p);
    setStates(s);
  }, [characterId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleAddState = async () => {
    if (!newEntity.trim() || !newState.trim()) return;
    const nowIso = new Date().toISOString();
    const d = Number(newDays);
    const validUntil = Number.isFinite(d) && d > 0 ? new Date(Date.now() + d * 86_400_000).toISOString() : null;
    const item: PalaceStateItem = {
      id: `pstate_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      characterId,
      entity: newEntity.trim(),
      state: newState.trim(),
      affects: newAffects.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean),
      triggerKeywords: [newEntity.trim(), ...newAffects.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean)],
      validFrom: nowIso,
      validUntil,
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await savePalaceState(item);
    setNewEntity("");
    setNewState("");
    setNewAffects("");
    await reload();
    onUpdated();
    notify("ok", "已写入时效状态板");
  };

  const handleManualDigest = async () => {
    setDigestBusy(true);
    try {
      const res = await runPalaceDailyAndDigestion(characterId, characterName, dateString(0));
      if (res.success) {
        await reload();
        onUpdated();
        notify("ok", "已完成一次认知消化与门牌整理");
      } else {
        notify("err", res.error || "认知消化失败");
      }
    } finally {
      setDigestBusy(false);
    }
  };

  return (
    <div className="space-y-4 ts-12">
      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold flex items-center justify-between">
          <span>⏳ 时效状态板（带到期日 · 压制过时建议）</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <Input value={newEntity} onChange={(e) => setNewEntity(e.target.value)} placeholder="实体（如 校门口小吃摊）" />
          <Input value={newAffects} onChange={(e) => setNewAffects(e.target.value)} placeholder="影响词（如 土豆粉, 蛋炒饭）" />
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            className="flex-1"
            value={newState}
            onChange={(e) => setNewState(e.target.value)}
            placeholder="现状描述（如 管控暂停出摊一个月）"
          />
          <Input style={{ width: 90 }} value={newDays} onChange={(e) => setNewDays(e.target.value)} placeholder="有效天数" />
          <button type="button" className="ui-btn ui-btn-primary ts-12" onClick={() => void handleAddState()}>
            <Plus size={14} /> 添加约束
          </button>
        </div>
        <div className="space-y-1.5 pt-1">
          {states.length === 0 && <div className="opacity-60">暂无时效状态记录</div>}
          {states.map((s) => (
            <div key={s.id} className="p-2 rounded-lg flex items-start justify-between gap-2" style={{ background: "rgba(255,255,255,0.03)", border: "1px solid var(--c-border, rgba(255,255,255,0.08))" }}>
              <div>
                <div>
                  <b>【{s.entity}】</b> {s.state}{" "}
                  <span className="opacity-70">
                    ({s.status === "active" ? "生效中" : s.status}
                    {s.validUntil ? ` · 至 ${s.validUntil.slice(0, 10)}` : ""})
                  </span>
                </div>
                {s.affects.length > 0 && <div className="opacity-65">影响偏好：{s.affects.join("、")}</div>}
              </div>
              <button
                type="button"
                className="ui-bare-btn opacity-70"
                onClick={async () => {
                  await deletePalaceState(s.id);
                  await reload();
                  onUpdated();
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="p-3 rounded-xl space-y-2.5" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="flex items-center justify-between">
          <span className="font-semibold">🪧 常驻门牌（每轮免搜直注）</span>
          <button type="button" className="ui-btn ts-12" disabled={digestBusy} onClick={() => void handleManualDigest()}>
            {digestBusy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} 立即认知消化
          </button>
        </div>
        {(["user", "self", "bond", "shared_jokes"] as PalacePlateRoom[]).map((room) => {
          const plate = plates.find((p) => p.room === room);
          return (
            <div key={room} className="p-2 rounded-lg space-y-1" style={{ background: "rgba(255,255,255,0.03)" }}>
              <div className="font-semibold">{PLATE_LABELS[room]}（{plate?.entries.length ?? 0} 条）</div>
              {(!plate || plate.entries.length === 0) && <div className="opacity-60">暂无内容</div>}
              {plate?.entries.map((e) => (
                <div key={e.id} className="flex items-start justify-between gap-2 opacity-90">
                  <span>• {e.text} <span className="opacity-50">(印证 {e.sourceCount} 次)</span></span>
                  <button
                    type="button"
                    className="ui-bare-btn opacity-60"
                    onClick={async () => {
                      await savePalacePlate({
                        ...plate,
                        entries: plate.entries.filter((x) => x.id !== e.id),
                        updatedAt: new Date().toISOString(),
                      });
                      await reload();
                      onUpdated();
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          );
        })}
      </div>

      {/* Phase 3 · 记忆矛盾体检官 */}
      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">🩺 记忆矛盾体检（Memory Linter）</span>
          <button
            type="button"
            className="ui-btn ui-btn-primary ts-12"
            disabled={lintBusy}
            onClick={async () => {
              setLintBusy(true);
              try {
                const res = await runPalaceMemoryLinter(characterId, characterName);
                if (!res.success) {
                  notify("err", res.error || "体检失败");
                } else {
                  setLintIssues(res.issues);
                  notify("ok", res.issues.length === 0 ? "太棒了，暂未发现明显矛盾！" : `发现 ${res.issues.length} 处潜在冲突`);
                }
              } finally {
                setLintBusy(false);
              }
            }}
          >
            {lintBusy ? <Loader2 size={14} className="animate-spin" /> : <ShieldAlert size={14} />} 开始体检
          </button>
        </div>
        {lintIssues && lintIssues.length === 0 && (
          <div className="opacity-75">✅ 当前门牌、状态板与活跃事件盒逻辑一致，没有冲突。</div>
        )}
        {lintIssues && lintIssues.map((issue) => (
          <div key={issue.id} className="p-2 rounded bg-black/15 space-y-1">
            <div className="font-semibold">
              {issue.severity === "high" ? "🔴 高危冲突" : "🟡 建议排查"} · {issue.description}
            </div>
            <div className="opacity-75">建议：{issue.suggestion}</div>
            {issue.action !== "note_only" && (
              <button
                type="button"
                className="ui-btn ts-12"
                onClick={async () => {
                  const ok = await applyPalaceLintFix(characterId, issue);
                  if (ok) {
                    setLintIssues((prev) => (prev ? prev.filter((x) => x.id !== issue.id) : null));
                    await reload();
                    onUpdated();
                    notify("ok", "已应用修复");
                  } else {
                    notify("err", "未找到对应条目，请手动在上方检查");
                  }
                }}
              >
                一键修复
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── 3. 事件盒网 + 关联沉思主题群面板 ──
function BoxesAndNodesPanel({
  characterId,
  characterName,
  notify,
}: {
  characterId: string;
  characterName: string;
  notify: (kind: "ok" | "err", text: string) => void;
}) {
  const [boxes, setBoxes] = useState<PalaceEventBox[]>([]);
  const [nodes, setNodes] = useState<PalaceNode[]>([]);
  const [communities, setCommunities] = useState<PalaceCommunity[]>([]);
  const [openBoxId, setOpenBoxId] = useState<string | null>(null);
  const [reflectBusy, setReflectBusy] = useState(false);

  const reload = useCallback(async () => {
    const [b, n, c] = await Promise.all([
      loadPalaceBoxes(characterId),
      loadPalaceNodes(characterId),
      loadPalaceCommunities(characterId),
    ]);
    setBoxes(b);
    setNodes(n);
    setCommunities(c);
  }, [characterId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  return (
    <div className="space-y-2.5 ts-12">
      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">🕸️ 主题社区大群（关联沉思产物 · {communities.length} 群）</span>
          <button
            type="button"
            className="ui-btn ts-12"
            disabled={reflectBusy}
            onClick={async () => {
              setReflectBusy(true);
              try {
                const res = await runPalaceDeepReflection(characterId, characterName, { recentLimit: 12 });
                if (res.success) {
                  await reload();
                  notify("ok", `关联沉思完成：新增深层连线 ${res.linksAdded} 条 · 归类主题群 ${res.communitiesCount} 个`);
                } else {
                  notify("err", res.error || "关联沉思失败");
                }
              } finally {
                setReflectBusy(false);
              }
            }}
          >
            {reflectBusy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} 立即关联沉思
          </button>
        </div>
        {communities.length === 0 && <div className="opacity-60">暂无主题群（迁移每 7 天或点击上方按钮自动梳理）</div>}
        {communities.map((c) => (
          <div key={c.id} className="p-2 rounded bg-black/15 space-y-0.5">
            <div className="font-semibold">🌐 {c.title} <span className="opacity-60">({c.boxIds.length} 个事件盒)</span></div>
            <div className="opacity-85">{c.summary}</div>
          </div>
        ))}
      </div>

      {boxes.length === 0 && <div className="opacity-65 p-4 text-center">暂无事件盒（完成迁移或聊天沉淀后会自动生成）</div>}
      {boxes.map((box) => {
        const isOpen = openBoxId === box.id;
        return (
          <div key={box.id} className="p-3 rounded-xl space-y-1.5" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
            <button
              type="button"
              className="w-full text-left flex items-center justify-between gap-2 ui-bare-btn"
              onClick={() => setOpenBoxId(isOpen ? null : box.id)}
            >
              <span className="font-semibold">
                📦 {box.title} <span className="opacity-60">({box.status === "active" ? "活跃" : "休眠"} · {box.nodeIds.length} 片段)</span>
              </span>
              <span className="opacity-60">{box.lastActiveAt.slice(0, 10)}</span>
            </button>
            <div className="opacity-85 leading-relaxed">{box.summary}</div>
            {box.entities.length > 0 && <div className="opacity-60">实体：{box.entities.join(" · ")}</div>}
            {isOpen && (
              <div className="pt-2 space-y-1.5 border-t border-white/10">
                {box.nodeIds.map((nid) => {
                  const n = nodeMap.get(nid);
                  if (!n) return null;
                  return (
                    <div key={nid} className="p-2 rounded bg-black/15 space-y-0.5">
                      <div className="opacity-60">[{n.date}] 关联边 {n.links.length} 条 · 索引：{n.indexText}</div>
                      <div>{n.content}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── 4. 情绪连续体 + 阁楼/窗台 + 消化日志 + 日记 ──
function EmotionAndDailyPanel({
  characterId,
  notify,
  onUpdated,
}: {
  characterId: string;
  notify: (kind: "ok" | "err", text: string) => void;
  onUpdated: () => void;
}) {
  const [emotion, setEmotion] = useState<PalaceEmotionState | null>(null);
  const [tensions, setTensions] = useState<PalaceTensionItem[]>([]);
  const [dailies, setDailies] = useState<PalaceDaily[]>([]);
  const [reports, setReports] = useState<PalaceDigestReport[]>([]);

  const reload = useCallback(async () => {
    const [e, t, d, r] = await Promise.all([
      loadPalaceEmotion(characterId),
      loadPalaceTensions(characterId),
      loadPalaceDailies(characterId),
      loadPalaceDigestReports(characterId),
    ]);
    setEmotion(e);
    setTensions(t);
    setDailies(d.slice().reverse());
    setReports(r);
  }, [characterId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <div className="space-y-3 ts-12">
      <div className="p-3 rounded-xl space-y-1" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold flex items-center gap-1.5"><Activity size={14} /> 心境连续体（跨天余温）</div>
        {emotion ? (
          <>
            <div>效价 {emotion.valence.toFixed(2)} · 唤醒 {emotion.arousal.toFixed(2)} · 亲密 {emotion.closeness.toFixed(2)}</div>
            <div className="opacity-85">{emotion.moodNote || "暂无独白"}</div>
          </>
        ) : (
          <div className="opacity-60">暂无心境记录</div>
        )}
      </div>

      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold">🏚️ 阁楼（牵挂/心结）& 🪟 窗台（期盼/约定）</div>
        {tensions.length === 0 && <div className="opacity-60">暂无活跃条目</div>}
        {tensions.map((t) => (
          <div key={t.id} className="p-2 rounded bg-black/15 flex items-start justify-between gap-2">
            <div>
              <span>{t.kind === "attic" ? "🏚️ 牵挂" : "🪟 期盼"} · </span>
              <span>{t.content}</span>
              <span className="ml-2 opacity-60">[{t.status}]</span>
            </div>
            <div className="flex gap-1 shrink-0">
              {t.status === "active" && (
                <button
                  type="button"
                  className="ui-btn ts-12"
                  onClick={async () => {
                    await savePalaceTension({
                      ...t,
                      status: t.kind === "attic" ? "resolved" : "fulfilled",
                      updatedAt: new Date().toISOString(),
                    });
                    await reload();
                    onUpdated();
                    notify("ok", "已标记完成");
                  }}
                >
                  了结
                </button>
              )}
              <button
                type="button"
                className="ui-bare-btn opacity-60"
                onClick={async () => {
                  await deletePalaceTension(t.id);
                  await reload();
                  onUpdated();
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold">🌙 睡前认知消化日志（最近 {reports.length} 次）</div>
        {reports.length === 0 && <div className="opacity-60">暂无消化记录</div>}
        {reports.slice(0, 12).map((r) => (
          <div key={r.id} className="p-2 rounded bg-black/15 space-y-0.5">
            <div className="font-semibold">{r.date} · {r.summary}</div>
            {r.moodNote && <div className="opacity-75">睡前心境：{r.moodNote}</div>}
          </div>
        ))}
      </div>

      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold flex items-center gap-1.5"><BookOpen size={14} /> 每日日记（{dailies.length} 篇）</div>
        {dailies.slice(0, 15).map((d) => (
          <div key={d.id} className="p-2 rounded bg-black/15 space-y-1">
            <div className="font-semibold">{d.date} {d.moodSummary ? `· ${d.moodSummary}` : ""}</div>
            <div className="opacity-85 whitespace-pre-wrap">{d.content}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── 4.5 召回回执面板（Phase 3） ──
function RecallReceiptsPanel({
  characterId,
  notify,
}: {
  characterId: string;
  notify: (kind: "ok" | "err", text: string) => void;
}) {
  const [receipts, setReceipts] = useState<PalaceRecallReceipt[]>(() => loadPalaceRecallReceipts(characterId));

  useEffect(() => {
    setReceipts(loadPalaceRecallReceipts(characterId));
  }, [characterId]);

  return (
    <div className="space-y-2.5 ts-12">
      <div className="flex items-center justify-between">
        <span className="opacity-75">最近 {receipts.length} 轮对话的记忆注入回执</span>
        <div className="flex gap-2">
          <button type="button" className="ui-btn ts-12" onClick={() => setReceipts(loadPalaceRecallReceipts(characterId))}>
            刷新
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger ts-12"
            onClick={() => {
              clearPalaceRecallReceipts(characterId);
              setReceipts([]);
              notify("ok", "已清空召回回执");
            }}
          >
            清空
          </button>
        </div>
      </div>
      {receipts.length === 0 && <div className="opacity-60 p-4 text-center">暂无召回回执（切换至记忆宫殿聊天后自动记录）</div>}
      {receipts.map((rc) => (
        <details key={rc.id} className="p-2.5 rounded-xl space-y-1.5" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
          <summary className="cursor-pointer flex items-center justify-between gap-2">
            <span>💬 “{rc.userQuery || "对话"}” · 召回 {rc.recalledItems.length} 条 · ~{rc.tokenEstimate} tok</span>
            <span className="opacity-60">{new Date(rc.timestamp).toLocaleTimeString()}</span>
          </summary>
          <div className="pt-2 space-y-1.5 opacity-90">
            <div>常驻注入：门牌 {rc.platesCount} 条 · 有效状态 {rc.activeStates.length} 条 · 牵挂/期盼 {rc.activeTensionsCount} 条 · 最近节点 {rc.recentNodesCount} 条</div>
            {rc.activeStates.length > 0 && <div className="opacity-75">当前生效状态：{rc.activeStates.join("；")}</div>}
            {rc.moodNote && <div className="opacity-75">带入心境：{rc.moodNote}</div>}
            {rc.recalledItems.map((it) => (
              <div key={it.id} className="p-2 rounded bg-black/15 space-y-0.5">
                <div className="opacity-70">[{it.kind}] {it.matchedBy} · 分数 {it.score.toFixed(2)}</div>
                <div>{it.content}</div>
                {it.suppressedNote && <div style={{ color: "var(--c-warning)" }}>⚠️ {it.suppressedNote}</div>}
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

// ── 5. 配置与绑定预设通用条目预览 ──
function ConfigPanel({
  characterId,
  notify,
}: {
  characterId: string;
  notify: (kind: "ok" | "err", text: string) => void;
}) {
  const [cfg, setCfg] = useState<PalaceConfig>(() => loadPalaceConfig());
  const ctxPreview = buildPalaceCharacterContext(characterId);

  const handleSave = () => {
    savePalaceConfig(cfg);
    notify("ok", "已保存记忆宫殿配置");
  };

  return (
    <div className="space-y-3 ts-12">
      <div className="p-3 rounded-xl space-y-2" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold">🧩 自动读取的「绑定预设通用条目」（替代手动规则词）</div>
        <div className="opacity-75">当前绑定预设：<b>{ctxPreview.presetName || "默认预设"}</b></div>
        <pre className="p-2 rounded bg-black/20 whitespace-pre-wrap max-h-40 overflow-y-auto opacity-85">
          {ctxPreview.universalPresetText || "（该预设暂无无标签通用条目，总结时将仅使用角色人设）"}
        </pre>
      </div>

      <div className="p-3 rounded-xl space-y-2.5" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
        <div className="font-semibold">⚙️ 参数设置</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <label className="space-y-1">
            <span className="opacity-70">触发提取消息数</span>
            <Input
              type="number"
              value={String(cfg.eventTriggerCount)}
              onChange={(e) => setCfg({ ...cfg, eventTriggerCount: Number(e.target.value) || 24 })}
            />
          </label>
          <label className="space-y-1">
            <span className="opacity-70">事件盒休眠天数</span>
            <Input
              type="number"
              value={String(cfg.dormantDays)}
              onChange={(e) => setCfg({ ...cfg, dormantDays: Number(e.target.value) || 14 })}
            />
          </label>
          <label className="space-y-1">
            <span className="opacity-70">总注入 Token 上限</span>
            <Input
              type="number"
              value={String(cfg.totalInjectTokenBudget)}
              onChange={(e) => setCfg({ ...cfg, totalInjectTokenBudget: Number(e.target.value) || 24000 })}
            />
          </label>
        </div>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 cursor-pointer">
            <Toggle checked={cfg.autoSummarizeEnabled} onChange={(v) => setCfg({ ...cfg, autoSummarizeEnabled: v })} />
            <span>聊天自动提取总结</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <Toggle checked={cfg.mirrorToFloatEnabled} onChange={(v) => setCfg({ ...cfg, mirrorToFloatEnabled: v })} />
            <span>启用时镜像写入原生记忆（供其他 App 读取）</span>
          </label>
        </div>
        <label className="space-y-1 block">
          <span className="opacity-70">可选额外补充规则（一般无需填写，已自动读预设通用条目）</span>
          <Textarea
            rows={2}
            value={cfg.customSupplement}
            onChange={(e) => setCfg({ ...cfg, customSupplement: e.target.value })}
          />
        </label>
        <div className="flex gap-2">
          <button type="button" className="ui-btn ui-btn-primary ts-12" onClick={handleSave}>
            <Save size={14} /> 保存配置
          </button>
          <button
            type="button"
            className="ui-btn ts-12"
            onClick={() => {
              const reset = { ...cfg, prompts: { ...DEFAULT_PALACE_PROMPTS } };
              setCfg(reset);
              savePalaceConfig(reset);
              notify("ok", "已恢复默认提示词模板");
            }}
          >
            恢复默认提示词
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 6. 投喂审计面板 ──
function FeedAuditPanel({ notify }: { notify: (kind: "ok" | "err", text: string) => void }) {
  const [entries, setEntries] = useState<PalaceFeedAuditEntry[]>(() => getPalaceFeedAudit());

  return (
    <div className="space-y-2.5 ts-12">
      <div className="flex items-center justify-between">
        <span className="opacity-75">最近 {entries.length} 条投喂记录（完整 Prompt + 返回）</span>
        <div className="flex gap-2">
          <button type="button" className="ui-btn ts-12" onClick={() => setEntries(getPalaceFeedAudit())}>
            刷新
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger ts-12"
            onClick={() => {
              clearPalaceFeedAudit();
              setEntries([]);
              notify("ok", "已清空投喂审计");
            }}
          >
            清空
          </button>
        </div>
      </div>
      {entries.length === 0 && <div className="opacity-60 p-4 text-center">暂无投喂审计记录</div>}
      {entries.map((item) => (
        <details key={item.id} className="p-2.5 rounded-xl" style={{ background: "var(--c-card, rgba(255,255,255,0.04))", border: "1px solid var(--c-border, rgba(255,255,255,0.1))" }}>
          <summary className="cursor-pointer flex items-center justify-between gap-2">
            <span>
              {item.ok ? "✅" : "❌"} [{item.kind}] {item.characterName} {item.date || ""} · {item.model || ""}
            </span>
            <span className="opacity-60">{new Date(item.timestamp).toLocaleString()}</span>
          </summary>
          <div className="mt-2 space-y-2">
            {item.error && <div style={{ color: "var(--c-danger)" }}>错误：{item.error}</div>}
            <div>
              <div className="opacity-70 mb-1">投喂 Prompt：</div>
              <pre className="p-2 rounded bg-black/20 whitespace-pre-wrap max-h-48 overflow-y-auto">{item.prompt}</pre>
            </div>
            <div>
              <div className="opacity-70 mb-1">模型返回：</div>
              <pre className="p-2 rounded bg-black/20 whitespace-pre-wrap max-h-48 overflow-y-auto">{item.response}</pre>
            </div>
          </div>
        </details>
      ))}
    </div>
  );
}
