"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Archive,
  BookOpenCheck,
  Check,
  Edit3,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { CHAT_APP_SETTINGS_UPDATED_EVENT, loadChatAppSettings } from "@/lib/chat-storage";
import { getDebugChatState, subscribeDebugChatState } from "@/lib/debug-store";
import { kvGet, kvSet } from "@/lib/kv-db";
import {
  applyAssistantProposal,
  applyPalaceLintFix,
  directArchiveMemoryItem,
  directUpdateMemoryItem,
  loadPalacePlates,
  loadPalaceRecallReceipts,
  loadPalaceStates,
  loadPalaceTensions,
  OPEN_MEMORY_ASSISTANT_EVENT,
  resolveAssistantItems,
  runPalaceAssistantTurn,
  runPalaceMemoryLinter,
  type OpenMemoryAssistantDetail,
  type ResolvedAssistantItem,
} from "@/lib/memory-palace";
import type {
  PalaceAssistantMessage,
  PalaceAssistantProposal,
  PalaceAssistantRef,
  PalaceAssistantStep,
  PalaceAssistantVoice,
  PalaceLintIssue,
  PalaceRecallReceipt,
} from "@/lib/memory-palace/types";
import { formatLocalDateTime } from "@/lib/memory-palace/utils";
import { loadApiConfigs, resolveAuxiliaryApiConfig } from "@/lib/settings-storage";
import type { ApiConfig } from "@/lib/settings-types";

type AssistantTab = "injected" | "discuss" | "lint";

type FloatPos = { left: number; top: number };

const POS_KEY = "float_memory_assistant_pos";
const VOICE_KEY = "float_memory_assistant_voice";
const API_KEY = "float_memory_assistant_api";
const INCLUDE_INJ_KEY = "float_memory_assistant_include_inj";
const HISTORY_PREFIX = "float_memory_assistant_hist_v1_";

const TOOL_LABELS: Record<string, string> = {
  search_memory: "搜记忆库",
  search_chat_log: "搜聊天记录",
  get_chat_by_date: "查指定日期聊天",
  get_last_injection: "读本轮注入",
};

function renderStepsList(steps: PalaceAssistantStep[]) {
  return (
    <div className="space-y-1.5 pt-1 text-[11px] leading-snug">
      {steps.map((step) => (
        <div
          key={`step-${step.round}`}
          className="rounded px-2 py-1 space-y-0.5"
          style={{ background: "rgba(0,0,0,0.22)" }}
        >
          <div style={{ color: "#D8BA7A" }}>
            第 {step.round} 步{step.thought ? `：${step.thought}` : ""}
          </div>
          {step.calls.map((c, idx) => (
            <div key={`call-${step.round}-${idx}`} className="pl-2 break-words" style={{ color: "rgba(239,232,218,0.8)" }}>
              · {TOOL_LABELS[c.name] || c.name}
              {c.args && Object.keys(c.args).length > 0 ? `(${JSON.stringify(c.args)})` : ""} → {c.summary}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

const OP_LABELS: Record<PalaceAssistantProposal["op"], string> = {
  update_plate: "修改门牌",
  add_plate: "新增门牌",
  demote_plate: "归档门牌",
  update_state: "修改状态",
  expire_state: "归档状态",
  add_state: "新增状态",
  update_box: "修改事件盒",
  update_node: "修改记忆片段",
  add_node: "补录记忆片段",
  update_tension: "修改牵挂/期盼",
  archive_tension: "归档牵挂/期盼",
  update_daily: "修改日记",
  update_anchor: "更新纪念日",
};

function clampPos(pos: FloatPos): FloatPos {
  if (typeof window === "undefined") return pos;
  const maxL = Math.max(12, window.innerWidth - 64);
  const maxT = Math.max(12, window.innerHeight - 64);
  return {
    left: Math.min(maxL, Math.max(12, pos.left)),
    top: Math.min(maxT, Math.max(12, pos.top)),
  };
}

function loadHistory(characterId: string): PalaceAssistantMessage[] {
  if (!characterId) return [];
  try {
    const raw = kvGet(`${HISTORY_PREFIX}${characterId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PalaceAssistantMessage[]) : [];
  } catch {
    return [];
  }
}

function saveHistory(characterId: string, messages: PalaceAssistantMessage[]): void {
  if (!characterId) return;
  try {
    kvSet(`${HISTORY_PREFIX}${characterId}`, JSON.stringify(messages));
  } catch {
    // ignore storage errors
  }
}

function buildLintPrompt(issue: PalaceLintIssue): string {
  const detailParts = [
    `体检发现一条疑似矛盾，请你先查一下相关记忆条目以及对应的原始聊天记录原文，帮我核实前因后果（看看是不是提取时漏记了什么过渡解释），再和我讨论怎么处理：`,
    `- 严重度：${issue.severity === "high" ? "高冲突" : "提醒"}`,
    `- 描述：${issue.description}`,
    issue.suggestion ? `- 体检建议：${issue.suggestion}` : "",
    issue.targetKind ? `- 涉事类型：${issue.targetKind}` : "",
    issue.targetId ? `- 涉事 id：${issue.targetId}` : "",
    issue.targetRoom ? `- 涉事门牌房间：${issue.targetRoom}` : "",
    issue.targetText ? `- 涉事原文：${issue.targetText}` : "",
  ].filter(Boolean);
  return detailParts.join("\n");
}

function ItemCard({
  characterId,
  item,
  onMutated,
  onAsk,
}: {
  characterId: string;
  item: ResolvedAssistantItem;
  onMutated: (msg: string) => void;
  onAsk?: (item: ResolvedAssistantItem) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editing) setDraft(item.text);
  }, [item.text, editing]);

  const canArchive = item.kind === "plate" || item.kind === "state" || item.kind === "tension";

  return (
    <div
      className="rounded p-2 text-xs space-y-1.5"
      style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(216,186,122,0.22)" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium truncate" style={{ color: "#E8D2A0" }}>
            {item.title}
          </div>
          {item.subtitle && (
            <div className="text-[11px]" style={{ color: "rgba(239,232,218,0.6)" }}>
              {item.subtitle}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {!editing && (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="px-1.5 py-0.5 rounded text-[11px] flex items-center gap-0.5"
              style={{ border: "1px solid rgba(216,186,122,0.3)", color: "#EFE8DA" }}
              title="原地编辑"
            >
              <Edit3 className="w-3 h-3" strokeWidth={1.5} />
              <span>改</span>
            </button>
          )}
          {canArchive && !editing && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await directArchiveMemoryItem(characterId, item);
                  onMutated(res.message);
                } finally {
                  setBusy(false);
                }
              }}
              className="px-1.5 py-0.5 rounded text-[11px] flex items-center gap-0.5"
              style={{ border: "1px solid rgba(224,125,95,0.45)", color: "#F2A58D" }}
              title="归档（不物理删除）"
            >
              <Archive className="w-3 h-3" strokeWidth={1.5} />
              <span>归档</span>
            </button>
          )}
          {onAsk && !editing && (
            <button
              type="button"
              onClick={() => onAsk(item)}
              className="px-1.5 py-0.5 rounded text-[11px] flex items-center gap-0.5"
              style={{ border: "1px solid rgba(144,191,227,0.4)", color: "#B8D9F3" }}
              title="带入讨论"
            >
              <MessageSquare className="w-3 h-3" strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="space-y-1.5">
          <textarea
            rows={3}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="w-full rounded px-2 py-1.5 text-xs outline-none"
            style={{
              background: "rgba(7,9,18,0.85)",
              color: "#EFE8DA",
              border: "1px solid rgba(216,186,122,0.4)",
            }}
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setDraft(item.text);
                setEditing(false);
              }}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{ border: "1px solid rgba(255,255,255,0.2)", color: "#EFE8DA" }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await directUpdateMemoryItem(characterId, item, draft);
                  if (res.ok) setEditing(false);
                  onMutated(res.message);
                } finally {
                  setBusy(false);
                }
              }}
              className="px-2 py-0.5 rounded text-[11px] font-medium flex items-center gap-1"
              style={{ background: "#D8BA7A", color: "#0B0E18" }}
            >
              <Check className="w-3 h-3" strokeWidth={1.8} />
              <span>{busy ? "保存中" : "保存"}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="leading-relaxed whitespace-pre-wrap break-words" style={{ color: "#EFE8DA" }}>
          {item.text}
        </div>
      )}
    </div>
  );
}

function ProposalCard({
  characterId,
  proposal,
  onStatusChange,
  onNotice,
}: {
  characterId: string;
  proposal: PalaceAssistantProposal;
  onStatusChange: (nextStatus: "applied" | "dismissed", nextText: string) => void;
  onNotice: (msg: string) => void;
}) {
  const [draft, setDraft] = useState(proposal.newText);
  const [busy, setBusy] = useState(false);

  const isArchiveOp =
    proposal.op === "demote_plate" ||
    proposal.op === "expire_state" ||
    proposal.op === "archive_tension";

  return (
    <div
      className="rounded p-2 text-xs space-y-1.5"
      style={{
        background:
          proposal.status === "applied"
            ? "rgba(127,194,170,0.12)"
            : proposal.status === "dismissed"
              ? "rgba(255,255,255,0.02)"
              : "rgba(216,186,122,0.09)",
        border:
          proposal.status === "applied"
            ? "1px solid rgba(127,194,170,0.45)"
            : "1px solid rgba(216,186,122,0.4)",
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium" style={{ color: isArchiveOp ? "#F2A58D" : "#E8D2A0" }}>
          {OP_LABELS[proposal.op] || proposal.op}
          {proposal.entity ? ` · ${proposal.entity}` : ""}
          {proposal.title ? ` · ${proposal.title}` : ""}
          {proposal.room ? ` · ${proposal.room}` : ""}
        </span>
        <span className="text-[11px]" style={{ color: "rgba(239,232,218,0.65)" }}>
          {proposal.status === "applied"
            ? "已应用"
            : proposal.status === "dismissed"
              ? "已忽略"
              : "待你确认"}
        </span>
      </div>

      {proposal.originalText && (
        <div
          className="text-[11px] px-2 py-1 rounded whitespace-pre-wrap break-words"
          style={{ background: "rgba(0,0,0,0.28)", color: "rgba(239,232,218,0.65)" }}
        >
          原：{proposal.originalText}
        </div>
      )}

      {!isArchiveOp && (
        <textarea
          rows={3}
          disabled={proposal.status !== "pending"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="w-full rounded px-2 py-1.5 text-xs outline-none"
          style={{
            background: "rgba(7,9,18,0.85)",
            color: "#EFE8DA",
            border: "1px solid rgba(216,186,122,0.3)",
            opacity: proposal.status === "pending" ? 1 : 0.72,
          }}
        />
      )}

      {proposal.reason && (
        <div className="text-[11px]" style={{ color: "rgba(239,232,218,0.65)" }}>
          依据：{proposal.reason}
        </div>
      )}

      {proposal.status === "pending" && (
        <div className="flex justify-end gap-1.5 pt-0.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => onStatusChange("dismissed", draft)}
            className="px-2 py-0.5 rounded text-[11px]"
            style={{ border: "1px solid rgba(255,255,255,0.22)", color: "#EFE8DA" }}
          >
            忽略
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const res = await applyAssistantProposal(characterId, proposal, isArchiveOp ? undefined : draft);
                if (res.ok) {
                  onStatusChange("applied", draft);
                }
                onNotice(res.message);
              } finally {
                setBusy(false);
              }
            }}
            className="px-2.5 py-0.5 rounded text-[11px] font-medium flex items-center gap-1"
            style={{ background: "#D8BA7A", color: "#0B0E18" }}
          >
            <Check className="w-3 h-3" strokeWidth={1.8} />
            <span>{busy ? "应用中" : "确认应用"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function MemoryAssistantFloat() {
  const debugChat = useSyncExternalStore(subscribeDebugChatState, getDebugChatState, () => null);
  const [enabled, setEnabled] = useState(false);
  const [dockMode, setDockMode] = useState(false);
  const [open, setOpen] = useState(false);
  const [tempVisible, setTempVisible] = useState(false);
  const [tab, setTab] = useState<AssistantTab>("injected");
  const [characters, setCharacters] = useState<Character[]>([]);
  const [apiConfigs, setApiConfigs] = useState<ApiConfig[]>([]);
  const [characterId, setCharacterId] = useState("");
  const [voice, setVoice] = useState<PalaceAssistantVoice>(() => {
    const saved = kvGet(VOICE_KEY);
    return saved === "partner" ? "partner" : "assistant";
  });
  const [selectedApiId, setSelectedApiId] = useState(() => kvGet(API_KEY) || "");
  const [includeLastInjection, setIncludeLastInjection] = useState(() => kvGet(INCLUDE_INJ_KEY) !== "0");
  const [notice, setNotice] = useState("");

  // Float dragging state
  const [pos, setPos] = useState<FloatPos | null>(() => {
    try {
      const raw = kvGet(POS_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw) as FloatPos;
      return typeof p?.left === "number" && typeof p?.top === "number" ? p : null;
    } catch {
      return null;
    }
  });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    origL: number;
    origT: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  // Tab 1: Injected state
  const [receipt, setReceipt] = useState<PalaceRecallReceipt | null>(null);
  const [injectedGroups, setInjectedGroups] = useState<Array<{ label: string; items: ResolvedAssistantItem[] }>>([]);
  const [loadingInjected, setLoadingInjected] = useState(false);

  // Tab 2: Discuss state
  const [messages, setMessages] = useState<PalaceAssistantMessage[]>([]);
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [liveSteps, setLiveSteps] = useState<PalaceAssistantStep[]>([]);
  const [refMap, setRefMap] = useState<Record<string, ResolvedAssistantItem>>({});
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingAutoSendRef = useRef<{ charId: string; text: string } | null>(null);

  // Tab 3: Linter state
  const [lintIssues, setLintIssues] = useState<PalaceLintIssue[]>([]);
  const [lintBusy, setLintBusy] = useState(false);
  const [lintFixBusyId, setLintFixBusyId] = useState("");

  // Sync settings
  useEffect(() => {
    const sync = () => {
      const s = loadChatAppSettings();
      setEnabled(s.memoryAssistantEnabled === true);
      setDockMode(s.floatingDockEnabled === true);
      setCharacters(loadCharacters());
      setApiConfigs(loadApiConfigs());
    };
    sync();
    window.addEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, sync);
    return () => window.removeEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, sync);
  }, []);

  // Follow active chat session character automatically when opened
  useEffect(() => {
    const activeCharId = debugChat?.session && !debugChat.session.isGroup ? debugChat.session.contactId : "";
    if (activeCharId && !characterId) {
      setCharacterId(activeCharId);
      return;
    }
    if (!characterId && characters.length > 0) {
      setCharacterId(characters[0].id);
    }
  }, [debugChat?.session, characterId, characters]);

  const currentChar = useMemo(
    () => characters.find((c) => c.id === characterId) || null,
    [characters, characterId],
  );
  const characterName = currentChar?.name || "角色";

  // Load history when character changes
  const loadedHistoryCharIdRef = useRef<string>("");
  const injectedSeqRef = useRef(0);
  const refResolveSeqRef = useRef(0);

  useEffect(() => {
    if (!characterId) {
      loadedHistoryCharIdRef.current = "";
      setMessages([]);
      return;
    }
    loadedHistoryCharIdRef.current = characterId;
    setMessages(loadHistory(characterId));
    setLintIssues([]);
  }, [characterId]);

  // Resolve referenced items appearing in discussion messages
  useEffect(() => {
    if (!open || !characterId || messages.length === 0) return;
    const refs: PalaceAssistantRef[] = [];
    for (const m of messages) {
      if (m.referencedItems) refs.push(...m.referencedItems);
    }
    if (refs.length === 0) return;
    const seq = ++refResolveSeqRef.current;
    const targetCharId = characterId;
    void resolveAssistantItems(targetCharId, refs).then((resolved) => {
      if (seq !== refResolveSeqRef.current) return;
      const next: Record<string, ResolvedAssistantItem> = {};
      for (const it of resolved) {
        next[`${it.kind}:${it.room || ""}:${it.id}`] = it;
      }
      setRefMap(next);
    });
  }, [open, characterId, messages]);

  const loadInjected = useCallback(async () => {
    if (!characterId) return;
    const seq = ++injectedSeqRef.current;
    const targetCharId = characterId;
    setLoadingInjected(true);
    try {
      const latest = loadPalaceRecallReceipts(targetCharId)[0] ?? null;
      setReceipt(latest);

      const groups: Array<{ label: string; items: ResolvedAssistantItem[] }> = [];
      if (latest?.injectedIds) {
        const ids = latest.injectedIds;
        const [plateItems, stateItems, tensionItems, recentItems, anchorItems, impItems, dailyItems] =
          await Promise.all([
            resolveAssistantItems(
              targetCharId,
              ids.plateEntryIds.map((p) => ({ kind: "plate" as const, id: p.id, room: p.room })),
            ),
            resolveAssistantItems(
              targetCharId,
              ids.stateIds.map((id) => ({ kind: "state" as const, id })),
            ),
            resolveAssistantItems(
              targetCharId,
              ids.tensionIds.map((id) => ({ kind: "tension" as const, id })),
            ),
            resolveAssistantItems(
              targetCharId,
              ids.recentNodeIds.map((id) => ({ kind: "node" as const, id })),
            ),
            resolveAssistantItems(
              targetCharId,
              ids.anchorIds.map((id) => ({ kind: "anchor" as const, id })),
            ),
            resolveAssistantItems(
              targetCharId,
              ids.impressionIds.map((id) => ({ kind: "impression" as const, id })),
            ),
            ids.yesterdayDailyId
              ? resolveAssistantItems(targetCharId, [{ kind: "daily", id: ids.yesterdayDailyId }])
              : Promise.resolve([]),
          ]);
        if (seq !== injectedSeqRef.current) return;
        if (plateItems.length > 0) groups.push({ label: `常驻门牌（${plateItems.length}）`, items: plateItems });
        if (stateItems.length > 0) groups.push({ label: `活跃时效状态（${stateItems.length}）`, items: stateItems });
        if (tensionItems.length > 0) groups.push({ label: `阁楼与窗台（${tensionItems.length}）`, items: tensionItems });
        if (anchorItems.length > 0) groups.push({ label: `触发纪念日（${anchorItems.length}）`, items: anchorItems });
        if (impItems.length > 0) groups.push({ label: `岁月印象（${impItems.length}）`, items: impItems });
        if (recentItems.length + dailyItems.length > 0) {
          groups.push({ label: `最近片段与昨日日记`, items: [...recentItems, ...dailyItems] });
        }
      } else {
        // 兼容旧回执：直接拉当前门牌 + 活跃状态 + 活跃牵挂
        const [plates, states, tensions] = await Promise.all([
          loadPalacePlates(targetCharId),
          loadPalaceStates(targetCharId),
          loadPalaceTensions(targetCharId),
        ]);
        const plateRefs: PalaceAssistantRef[] = [];
        plates.forEach((p) => p.entries.forEach((e) => plateRefs.push({ kind: "plate", id: e.id, room: p.room })));
        const [plateItems, stateItems, tensionItems] = await Promise.all([
          resolveAssistantItems(targetCharId, plateRefs),
          resolveAssistantItems(
            targetCharId,
            states.filter((s) => s.status === "active").slice(0, 30).map((s) => ({ kind: "state" as const, id: s.id })),
          ),
          resolveAssistantItems(
            targetCharId,
            tensions.filter((t) => t.status === "active").slice(0, 12).map((t) => ({ kind: "tension" as const, id: t.id })),
          ),
        ]);
        if (seq !== injectedSeqRef.current) return;
        if (plateItems.length > 0) groups.push({ label: `常驻门牌（${plateItems.length}）`, items: plateItems });
        if (stateItems.length > 0) groups.push({ label: `活跃状态（${stateItems.length}）`, items: stateItems });
        if (tensionItems.length > 0) groups.push({ label: `活跃牵挂期盼（${tensionItems.length}）`, items: tensionItems });
      }

      if (latest?.recalledItems?.length) {
        const recallRefs: PalaceAssistantRef[] = latest.recalledItems
          .map((it): PalaceAssistantRef | null => {
            if (it.kind === "archived_state") return { kind: "state", id: it.id };
            if (it.kind === "box" || it.kind === "node" || it.kind === "daily" || it.kind === "anchor") {
              return { kind: it.kind, id: it.id };
            }
            return null;
          })
          .filter((x): x is PalaceAssistantRef => x !== null);
        const recalledResolved = await resolveAssistantItems(targetCharId, recallRefs);
        if (seq !== injectedSeqRef.current) return;
        if (recalledResolved.length > 0) {
          groups.push({ label: `按需召回与归档命中（${recalledResolved.length}）`, items: recalledResolved });
        }
      }

      setInjectedGroups(groups);
    } finally {
      setLoadingInjected(false);
    }
  }, [characterId]);

  useEffect(() => {
    if (open && tab === "injected" && characterId) {
      void loadInjected();
    }
  }, [open, tab, characterId, loadInjected]);

  const sendMessage = useCallback(
    async (textOverride?: string, targetCharId?: string) => {
      const cid = targetCharId || characterId;
      const cName = characters.find((c) => c.id === cid)?.name || characterName;
      const content = (textOverride !== undefined ? textOverride : inputText).trim();
      if (!cid || !content || sending) return;

      const userMsg: PalaceAssistantMessage = {
        id: `musr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        role: "user",
        content,
        timestamp: new Date().toISOString(),
      };
      const baseHist =
        cid === characterId && loadedHistoryCharIdRef.current === cid ? messages : loadHistory(cid);
      const nextHist = [...baseHist, userMsg];
      if (cid === characterId && loadedHistoryCharIdRef.current === cid) {
        setMessages(nextHist);
        setInputText("");
      }
      saveHistory(cid, nextHist);
      setSending(true);
      setLiveSteps([]);
      setNotice("");

      try {
        const res = await runPalaceAssistantTurn({
          characterId: cid,
          characterName: cName,
          voice,
          history: baseHist,
          userText: content,
          apiConfigId: selectedApiId || undefined,
          includeLastInjection,
          onStep: (step) => {
            if (cid === characterId) {
              setLiveSteps((prev) => [...prev, step]);
              setTimeout(() => {
                chatScrollRef.current?.scrollTo({ top: chatScrollRef.current.scrollHeight, behavior: "smooth" });
              }, 20);
            }
          },
        });
        if (res.ok) {
          const finalHist = [...nextHist, res.message];
          saveHistory(cid, finalHist);
          if (cid === characterId) setMessages(finalHist);
        } else {
          const errMsg: PalaceAssistantMessage = {
            id: `merr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            role: "assistant",
            content: `调用失败：${res.error}`,
            timestamp: new Date().toISOString(),
            voice,
            isError: true,
            ...(res.steps.length > 0 ? { steps: res.steps } : {}),
          };
          const finalHist = [...nextHist, errMsg];
          saveHistory(cid, finalHist);
          if (cid === characterId) setMessages(finalHist);
          setNotice(res.error);
        }
      } finally {
        setSending(false);
        setLiveSteps([]);
        setTimeout(() => {
          chatScrollRef.current?.scrollTo({ top: chatScrollRef.current.scrollHeight, behavior: "smooth" });
        }, 40);
      }
    },
    [characterId, characters, characterName, inputText, messages, sending, voice, selectedApiId, includeLastInjection],
  );

  // Listen for external open requests (e.g. from Memory Palace linter)
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenMemoryAssistantDetail>).detail || {};
      const nextCharId = detail.characterId || characterId;
      setCharacters(loadCharacters());
      setApiConfigs(loadApiConfigs());
      setTempVisible(true);
      setOpen(true);
      if (nextCharId) setCharacterId(nextCharId);
      setTab(detail.tab || (detail.lintIssue || detail.focusPrompt ? "discuss" : "injected"));

      if (detail.lintIssue) {
        const prompt = buildLintPrompt(detail.lintIssue);
        if (detail.autoSend !== false && nextCharId) {
          pendingAutoSendRef.current = { charId: nextCharId, text: prompt };
        } else {
          setInputText(prompt);
        }
      } else if (detail.focusPrompt) {
        if (detail.autoSend && nextCharId) {
          pendingAutoSendRef.current = { charId: nextCharId, text: detail.focusPrompt };
        } else {
          setInputText(detail.focusPrompt);
        }
      }
    };
    window.addEventListener(OPEN_MEMORY_ASSISTANT_EVENT, handler);
    return () => window.removeEventListener(OPEN_MEMORY_ASSISTANT_EVENT, handler);
  }, [characterId]);

  useEffect(() => {
    if (!pendingAutoSendRef.current || !open || !characterId) return;
    if (pendingAutoSendRef.current.charId !== characterId) return;
    // Wait until the history effect has loaded this character's messages
    if (loadedHistoryCharIdRef.current !== characterId) return;
    const job = pendingAutoSendRef.current;
    pendingAutoSendRef.current = null;
    void sendMessage(job.text, job.charId);
  }, [open, characterId, sendMessage]);

  const handleClose = () => {
    setOpen(false);
    setTempVisible(false);
  };

  const handleAskAboutItem = (item: ResolvedAssistantItem) => {
    setTab("discuss");
    setInputText(
      `帮我看看这条记忆并核对一下当时的原始聊天记录：\n- 类型：${item.title}（id: ${item.id}）\n- 内容：${item.text}\n`,
    );
  };

  const handleProposalStatus = (msgId: string, propId: string, status: "applied" | "dismissed", nextText: string) => {
    setMessages((prev) => {
      const next = prev.map((m) =>
        m.id !== msgId
          ? m
          : {
              ...m,
              proposals: m.proposals?.map((p) =>
                p.id === propId ? { ...p, status, newText: nextText } : p,
              ),
            },
      );
      saveHistory(characterId, next);
      return next;
    });
    if (status === "applied" && tab === "injected") {
      void loadInjected();
    }
  };

  const onBallPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origL: rect.left,
      origT: rect.top,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onBallPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.abs(dx) <= 3 && Math.abs(dy) <= 3) return;
    d.moved = true;
    setDragging(true);
    setPos(clampPos({ left: d.origL + dx, top: d.origT + dy }));
  };

  const onBallPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.moved) {
      suppressClickRef.current = true;
      const curL = d.origL + (e.clientX - d.startX);
      const curT = d.origT + (e.clientY - d.startY);
      const snapLeft = curL < window.innerWidth / 2 ? 12 : Math.max(12, window.innerWidth - 56);
      const snapped = clampPos({ left: snapLeft, top: curT });
      setPos(snapped);
      kvSet(POS_KEY, JSON.stringify(snapped));
    }
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const defaultApiCfg = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");

  if (!enabled && !tempVisible && !open) return null;

  const ballStyle: React.CSSProperties = pos
    ? { left: pos.left, top: pos.top }
    : { right: 14, bottom: 210 };

  return (
    <>
      {enabled && (
        <button
          type="button"
          aria-label={open ? "关闭记忆助手" : "打开记忆助手"}
          onPointerDown={onBallPointerDown}
          onPointerMove={onBallPointerMove}
          onPointerUp={onBallPointerUp}
          onPointerCancel={onBallPointerUp}
          onClick={(e) => {
            e.stopPropagation();
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            if (open) handleClose();
            else {
              setCharacters(loadCharacters());
              setApiConfigs(loadApiConfigs());
              setOpen(true);
            }
          }}
          style={{
            position: "fixed",
            zIndex: open ? 100003 : 99990,
            width: 46,
            height: 46,
            borderRadius: "999px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: open ? "#D8BA7A" : "rgba(13,17,30,0.92)",
            color: open ? "#0B0E18" : "#E8D2A0",
            border: "1px solid rgba(216,186,122,0.65)",
            boxShadow: "0 8px 24px rgba(0,0,0,0.4)",
            opacity: dockMode && !open && !dragging ? 0.58 : 1,
            touchAction: "none",
            cursor: dragging ? "grabbing" : "grab",
            transition: dragging ? "none" : "opacity 0.2s ease",
            ...ballStyle,
          }}
        >
          <BookOpenCheck className="w-5 h-5" strokeWidth={1.7} />
        </button>
      )}

      {open && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            inset: "max(12px, env(safe-area-inset-top, 12px)) 10px max(12px, env(safe-area-inset-bottom, 12px)) 10px",
            maxWidth: 520,
            maxHeight: "88dvh",
            margin: "auto",
            zIndex: 100002,
            display: "flex",
            flexDirection: "column",
            background: "#0D111E",
            color: "#EFE8DA",
            border: "1px solid rgba(216,186,122,0.45)",
            borderRadius: 10,
            boxShadow: "0 18px 48px rgba(0,0,0,0.62)",
            overflow: "hidden",
          }}
        >
          {/* Header */}
          <div
            className="px-3 py-2 flex items-center justify-between gap-2 shrink-0"
            style={{ borderBottom: "1px solid rgba(216,186,122,0.22)" }}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <Sparkles className="w-4 h-4 shrink-0" style={{ color: "#D8BA7A" }} strokeWidth={1.6} />
              <span className="text-sm font-medium truncate">记忆助手</span>
              <select
                value={characterId}
                onChange={(e) => setCharacterId(e.target.value)}
                className="rounded px-1.5 py-0.5 text-xs outline-none max-w-[110px]"
                style={{
                  background: "rgba(255,255,255,0.06)",
                  color: "#EFE8DA",
                  border: "1px solid rgba(216,186,122,0.25)",
                }}
              >
                {characters.map((c) => (
                  <option key={c.id} value={c.id} style={{ background: "#0D111E" }}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={handleClose}
              aria-label="关闭记忆助手"
              className="p-1 rounded"
              style={{ color: "#EFE8DA" }}
            >
              <X className="w-4 h-4" strokeWidth={1.8} />
            </button>
          </div>

          {/* Voice + Model selector bar */}
          <div
            className="px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0 text-[11px]"
            style={{ background: "rgba(255,255,255,0.02)", borderBottom: "1px solid rgba(216,186,122,0.16)" }}
          >
            <div
              className="inline-flex rounded overflow-hidden"
              style={{ border: "1px solid rgba(216,186,122,0.35)" }}
            >
              {(
                [
                  ["assistant", "客观助手"],
                  ["partner", "爱人视角"],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => {
                    setVoice(v);
                    kvSet(VOICE_KEY, v);
                  }}
                  className="px-2 py-0.5"
                  style={{
                    background: voice === v ? "#D8BA7A" : "transparent",
                    color: voice === v ? "#0B0E18" : "#EFE8DA",
                    fontWeight: voice === v ? 500 : 400,
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              value={selectedApiId}
              onChange={(e) => {
                setSelectedApiId(e.target.value);
                kvSet(API_KEY, e.target.value);
              }}
              className="rounded px-1.5 py-0.5 text-[11px] outline-none max-w-[200px]"
              style={{
                background: "rgba(255,255,255,0.05)",
                color: "#EFE8DA",
                border: "1px solid rgba(216,186,122,0.25)",
              }}
              title="选择记忆助手使用的模型"
            >
              <option value="" style={{ background: "#0D111E" }}>
                默认（{defaultApiCfg?.name || "记忆生成模型"}）
              </option>
              {apiConfigs.map((cfg) => (
                <option key={cfg.id} value={cfg.id} style={{ background: "#0D111E" }}>
                  {cfg.name} · {cfg.defaultModel}
                </option>
              ))}
            </select>
          </div>

          {/* Tabs */}
          <div
            className="px-3 py-1.5 flex items-center gap-1.5 shrink-0 text-xs"
            style={{ borderBottom: "1px solid rgba(216,186,122,0.18)" }}
          >
            {(
              [
                ["injected", "本轮已注入"],
                ["discuss", "查记忆与讨论"],
                ["lint", "矛盾审视"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setTab(k)}
                className="px-2.5 py-1 rounded text-xs"
                style={{
                  background: tab === k ? "rgba(216,186,122,0.2)" : "transparent",
                  color: tab === k ? "#E8D2A0" : "rgba(239,232,218,0.68)",
                  border: tab === k ? "1px solid rgba(216,186,122,0.5)" : "1px solid transparent",
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {notice && (
            <div
              className="px-3 py-1.5 text-[11px] flex items-center justify-between gap-2 shrink-0"
              style={{ background: "rgba(216,186,122,0.12)", color: "#E8D2A0" }}
            >
              <span className="break-words">{notice}</span>
              <button type="button" onClick={() => setNotice("")} className="shrink-0 opacity-75">
                收起
              </button>
            </div>
          )}

          {/* Body */}
          <div ref={chatScrollRef} className="flex-1 overflow-y-auto p-3 space-y-2.5 min-h-0">
            {/* TAB 1: Injected */}
            {tab === "injected" && (
              <>
                <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: "rgba(239,232,218,0.65)" }}>
                  <span>
                    {receipt
                      ? `${formatLocalDateTime(receipt.timestamp)} · 约 ${receipt.tokenEstimate.toLocaleString()} tok`
                      : "暂无主聊天回执（以下展示当前常驻项）"}
                  </span>
                  <button
                    type="button"
                    onClick={() => void loadInjected()}
                    className="px-1.5 py-0.5 rounded flex items-center gap-1"
                    style={{ border: "1px solid rgba(216,186,122,0.3)", color: "#EFE8DA" }}
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingInjected ? "animate-spin" : ""}`} />
                    <span>刷新</span>
                  </button>
                </div>

                {injectedGroups.length === 0 ? (
                  <div className="py-8 text-center text-xs" style={{ color: "rgba(239,232,218,0.55)" }}>
                    {loadingInjected ? "加载中..." : "当前没有可显示的已注入记忆条目。"}
                  </div>
                ) : (
                  injectedGroups.map((grp) => (
                    <div key={grp.label} className="space-y-1.5">
                      <div className="text-[11px] font-medium" style={{ color: "#D8BA7A" }}>
                        {grp.label}
                      </div>
                      {grp.items.map((item) => (
                        <ItemCard
                          key={`${item.kind}:${item.room || ""}:${item.id}`}
                          characterId={characterId}
                          item={item}
                          onMutated={(msg) => {
                            setNotice(msg);
                            void loadInjected();
                          }}
                          onAsk={handleAskAboutItem}
                        />
                      ))}
                    </div>
                  ))
                )}
              </>
            )}

            {/* TAB 2: Discuss */}
            {tab === "discuss" && (
              <>
                {messages.length === 0 && (
                  <div className="text-xs py-6 text-center space-y-1.5" style={{ color: "rgba(239,232,218,0.6)" }}>
                    <div>向记忆助手提问，它会同时查记忆宫殿和原始聊天记录。</div>
                    <div>例如：「查一下某件事当天的聊天记录和记忆，是不是漏记了原因？」</div>
                  </div>
                )}

                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={`space-y-1.5 ${m.role === "user" ? "pl-8" : "pr-4"}`}
                  >
                    <div
                      className="rounded-lg px-2.5 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words"
                      style={{
                        background:
                          m.role === "user"
                            ? "rgba(216,186,122,0.16)"
                            : m.isError
                              ? "rgba(224,125,95,0.14)"
                              : "rgba(255,255,255,0.05)",
                        border:
                          m.role === "user"
                            ? "1px solid rgba(216,186,122,0.4)"
                            : m.isError
                              ? "1px solid rgba(224,125,95,0.5)"
                              : "1px solid rgba(255,255,255,0.1)",
                        color: m.isError ? "#F2A58D" : undefined,
                      }}
                    >
                      <div className="text-[10px] mb-1 opacity-65">
                        {m.role === "user"
                          ? "你"
                          : m.isError
                            ? "记忆助手 · 执行出错"
                            : m.voice === "partner"
                              ? `${characterName}（爱人视角）`
                              : "记忆助手（客观）"}
                      </div>
                      {m.content}
                    </div>

                    {m.steps && m.steps.length > 0 && (
                      <details
                        className="rounded p-2 text-[11px]"
                        style={{ background: "rgba(216,186,122,0.06)", border: "1px solid rgba(216,186,122,0.22)" }}
                      >
                        <summary className="cursor-pointer font-medium" style={{ color: "#E8D2A0" }}>
                          查看检索过程（{m.steps.length} 步）
                        </summary>
                        {renderStepsList(m.steps)}
                      </details>
                    )}

                    {m.referencedItems && m.referencedItems.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px]" style={{ color: "rgba(239,232,218,0.55)" }}>
                          涉及的记忆条目（可直接原地修改）
                        </div>
                        {m.referencedItems.map((ref) => {
                          const item = refMap[`${ref.kind}:${ref.room || ""}:${ref.id}`];
                          if (!item) return null;
                          return (
                            <ItemCard
                              key={`${m.id}-${ref.kind}-${ref.id}`}
                              characterId={characterId}
                              item={item}
                              onMutated={async (msg) => {
                                setNotice(msg);
                                const updated = await resolveAssistantItems(characterId, [ref]);
                                if (updated[0]) {
                                  setRefMap((prev) => ({
                                    ...prev,
                                    [`${ref.kind}:${ref.room || ""}:${ref.id}`]: updated[0],
                                  }));
                                }
                              }}
                            />
                          );
                        })}
                      </div>
                    )}

                    {m.chatExcerpts && m.chatExcerpts.length > 0 && (
                      <details
                        className="rounded p-2 text-[11px]"
                        style={{ background: "rgba(144,191,227,0.08)", border: "1px solid rgba(144,191,227,0.28)" }}
                      >
                        <summary className="cursor-pointer font-medium" style={{ color: "#B8D9F3" }}>
                          核对到的原始聊天摘录（{m.chatExcerpts.length} 段）
                        </summary>
                        <div className="space-y-1.5 pt-1.5">
                          {m.chatExcerpts.map((ex, i) => (
                            <div key={`${m.id}-ex-${i}`} className="whitespace-pre-wrap break-words leading-snug">
                              <span style={{ color: "#D8BA7A" }}>[{ex.date || "历史"}] </span>
                              {ex.snippet}
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    {m.proposals && m.proposals.length > 0 && (
                      <div className="space-y-1.5">
                        {m.proposals.map((prop) => (
                          <ProposalCard
                            key={prop.id}
                            characterId={characterId}
                            proposal={prop}
                            onStatusChange={(st, nextText) =>
                              handleProposalStatus(m.id, prop.id, st, nextText)
                            }
                            onNotice={setNotice}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                ))}

                {sending && (
                  <div
                    className="rounded-lg px-2.5 py-2 text-xs space-y-1.5"
                    style={{
                      background: "rgba(216,186,122,0.08)",
                      border: "1px solid rgba(216,186,122,0.3)",
                      color: "#E8D2A0",
                    }}
                  >
                    <div>
                      {liveSteps.length > 0
                        ? `已完成 ${liveSteps.length} 步检索，正在继续思考回复…`
                        : "正在调用模型分析并决定要查哪些记忆…"}
                    </div>
                    {liveSteps.length > 0 && renderStepsList(liveSteps)}
                  </div>
                )}
              </>
            )}

            {/* TAB 3: Linter */}
            {tab === "lint" && (
              <div className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "rgba(239,232,218,0.7)" }}>
                    先查矛盾，再交给助手翻原始聊天核实原因
                  </span>
                  <button
                    type="button"
                    disabled={lintBusy || !characterId}
                    onClick={async () => {
                      setLintBusy(true);
                      setNotice("");
                      try {
                        const res = await runPalaceMemoryLinter(characterId, characterName);
                        if (!res.success) setNotice(res.error || "矛盾体检失败");
                        else {
                          setLintIssues(res.issues);
                          setNotice(
                            res.issues.length === 0
                              ? "当前未发现明显矛盾。"
                              : `检出 ${res.issues.length} 条疑似矛盾，建议先交助手核对原文。`,
                          );
                        }
                      } finally {
                        setLintBusy(false);
                      }
                    }}
                    className="px-2.5 py-1 rounded font-medium flex items-center gap-1 shrink-0"
                    style={{ background: "#D8BA7A", color: "#0B0E18" }}
                  >
                    <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.6} />
                    <span>{lintBusy ? "体检中..." : "开始体检"}</span>
                  </button>
                </div>

                {lintIssues.length === 0 ? (
                  <div className="py-8 text-center" style={{ color: "rgba(239,232,218,0.55)" }}>
                    点击右上角「开始体检」，或直接从记忆宫殿体检页把条目交过来核对。
                  </div>
                ) : (
                  lintIssues.map((issue) => (
                    <div
                      key={issue.id}
                      className="rounded p-2.5 space-y-2"
                      style={{
                        background: "rgba(255,255,255,0.04)",
                        border: "1px solid rgba(216,186,122,0.25)",
                      }}
                    >
                      <div className="space-y-1">
                        <div className="flex items-start gap-1.5">
                          <span
                            className="px-1.5 py-0.5 rounded text-[10px] shrink-0"
                            style={{
                              border: `1px solid ${issue.severity === "high" ? "rgba(224,125,95,0.6)" : "rgba(216,186,122,0.4)"}`,
                              color: issue.severity === "high" ? "#F2A58D" : "#E8D2A0",
                            }}
                          >
                            {issue.severity === "high" ? "高冲突" : "提醒"}
                          </span>
                          <span className="leading-snug">{issue.description}</span>
                        </div>
                        {issue.suggestion && (
                          <div className="text-[11px]" style={{ color: "rgba(239,232,218,0.6)" }}>
                            体检建议：{issue.suggestion}
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const prompt = buildLintPrompt(issue);
                            setTab("discuss");
                            void sendMessage(prompt);
                          }}
                          className="px-2 py-1 rounded text-[11px] font-medium flex items-center gap-1"
                          style={{ background: "#D8BA7A", color: "#0B0E18" }}
                        >
                          <MessageSquare className="w-3 h-3" strokeWidth={1.6} />
                          <span>交给助手查原文核对</span>
                        </button>
                        {issue.action !== "note_only" && (
                          <button
                            type="button"
                            disabled={lintFixBusyId === issue.id}
                            onClick={async () => {
                              setLintFixBusyId(issue.id);
                              try {
                                const ok = await applyPalaceLintFix(characterId, issue);
                                if (ok) {
                                  setLintIssues((prev) => prev.filter((x) => x.id !== issue.id));
                                  setNotice("已按体检建议执行修复。");
                                } else {
                                  setNotice("未找到可修复的目标条目。");
                                }
                              } finally {
                                setLintFixBusyId("");
                              }
                            }}
                            className="px-2 py-1 rounded text-[11px]"
                            style={{ border: "1px solid rgba(255,255,255,0.25)", color: "#EFE8DA" }}
                          >
                            {lintFixBusyId === issue.id ? "修复中..." : "一键修复"}
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Input Bar (only in discuss tab) */}
          {tab === "discuss" && (
            <div
              className="p-2.5 space-y-1.5 shrink-0"
              style={{ borderTop: "1px solid rgba(216,186,122,0.22)" }}
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    setIncludeLastInjection((prev) => {
                      const next = !prev;
                      kvSet(INCLUDE_INJ_KEY, next ? "1" : "0");
                      return next;
                    });
                  }}
                  className="px-2 py-0.5 rounded flex items-center gap-1"
                  style={{
                    background: includeLastInjection ? "rgba(216,186,122,0.22)" : "transparent",
                    color: includeLastInjection ? "#E8D2A0" : "rgba(239,232,218,0.6)",
                    border: includeLastInjection
                      ? "1px solid rgba(216,186,122,0.55)"
                      : "1px solid rgba(255,255,255,0.2)",
                  }}
                  title="开启后，发消息时自动把上一轮主聊天实际注入的记忆（完整原文）附带给记忆助手"
                >
                  <span>{includeLastInjection ? "✓ 附带本轮注入" : "附带本轮注入（关）"}</span>
                </button>
                <span style={{ color: "rgba(239,232,218,0.5)" }}>
                  {includeLastInjection ? "自动附带上一轮回执完整原文" : "仅核心记忆，按需调工具"}
                </span>
              </div>
              <div className="flex items-end gap-2">
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setMessages([]);
                      saveHistory(characterId, []);
                      setNotice("已清空本角色讨论记录。");
                    }}
                    className="p-2 rounded shrink-0"
                    style={{ border: "1px solid rgba(255,255,255,0.2)", color: "rgba(239,232,218,0.75)" }}
                    title="清空讨论"
                  >
                    <Trash2 className="w-3.5 h-3.5" strokeWidth={1.6} />
                  </button>
                )}
                <textarea
                  rows={2}
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void sendMessage();
                    }
                  }}
                  placeholder="输入疑问或要核对的记忆细节…"
                  className="flex-1 rounded px-2.5 py-1.5 text-xs outline-none resize-none"
                  style={{
                    background: "rgba(255,255,255,0.06)",
                    color: "#EFE8DA",
                    border: "1px solid rgba(216,186,122,0.3)",
                  }}
                />
                <button
                  type="button"
                  disabled={sending || !inputText.trim()}
                  onClick={() => void sendMessage()}
                  className="px-3 py-2 rounded text-xs font-medium flex items-center gap-1 shrink-0"
                  style={{
                    background: sending || !inputText.trim() ? "rgba(216,186,122,0.35)" : "#D8BA7A",
                    color: "#0B0E18",
                  }}
                >
                  <Send className="w-3.5 h-3.5" strokeWidth={1.8} />
                  <span>发送</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
