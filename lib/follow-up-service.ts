/**
 * Background follow-up service.
 * Runs independently of any React component — fires follow-ups
 * even when the user is not inside the chat room.
 * Messages are saved to storage; UI is notified via CustomEvent.
 */

import {
    loadChatSessions,
    loadChatMessages,
    pushChatMessage,
    loadAllFollowUpSchedules,
    saveFollowUpSchedule,
    clearFollowUpSchedule,
    updateMessageMediaStatus,
    updateMessageMediaData,
    createResponseBatchId,
    getLatestCharacterStateValues,
    isSessionStreamingEnabled,
    hydrateChatStorage,
    isChatStorageHydrated,
} from "./chat-storage";
import type { ChatMessage, StateValue } from "./chat-storage";
import type { MemoryContextBundle } from "./complex-memory/types";
import type { PalaceContextBundle } from "./memory-palace/types";
import {
    buildChatPromptMessages,
    buildNativeChatTools,
    generateChatCompletion,
    flattenCompletionResult,
    nativeToolSourceKey,
    stripOnlineThinkingTag,
    stripPresetTexts,
} from "./chat-engine";
import { extractThinkingTag } from "./chat-offline-storage";
import { buildProviderRequest, nativeToolProtocolForConfig, toLlmRequestMessages } from "./llm-provider-adapter";
import { getEnabledTools } from "./tool-storage";
import { PHONE_GUARDIAN_CAPABILITY_ID } from "./internal-capability-storage";
import { armFollowUpBailout, armIdleReconnectBailout, cancelBailoutKey, cancelBailoutPrefix, cancelFollowUpBailout, startBailoutHeartbeat } from "./push-bailout-client";
import { isWithinPushQuietHours } from "./push-client";
import {
    IDLE_RECONNECT_MAX_CONSECUTIVE,
    loadIdleReconnectRules,
    markIdleReconnectFired,
    resetIdleReconnectForSession,
    suppressIdleReconnectUntil,
    type IdleReconnectRule,
} from "./idle-reconnect-storage";
import { applyOutputRegex, serializeOutputRegexRulesForNative } from "./llm-prompt-assembler";
import { MacroEngine } from "./macro-engine";
import type { RegexConfig } from "./settings-types";
import { loadFollowUpConfig, loadApiConfigs, loadBindingConfig, loadPresets, loadRegexes, resolveBinding, resolveUserIdentity } from "./settings-storage";
import { parseAIResponse } from "./rich-message-parser";
import type { ParsedMessagePart } from "./rich-message-parser";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "./chat-status-region";
import { isKnownStickerLabel, STICKER_PACKS, findStickerByName } from "./sticker-data";
import { findCustomStickerByName, loadCustomStickers, resolveCustomStickerUrl } from "./custom-sticker-storage";
import { isMediaStoreRef, loadMediaBlob, storeMediaBase64 } from "./media-cache-storage";
import { kvGet, kvSet, hydrateKvDb } from "./kv-db";
import { GENERATION_LOCK_PREFIX } from "./runtime-diagnostics";
import { hydrateSettingsDb } from "./settings-db";
import { loadCharacters } from "./character-storage";
import { pushApiLog } from "./api-log-store";
import { awaitChatDbIdle } from "./chat-db";
import {
    appendCompanionLog,
    ackNativeDeliveredWakes,
    clearNativeMainChatTailTurnsBefore,
    clearNativePendingTurnsBefore,
    consumeNativeDeliveredWakes,
    peekNativeDeliveredWakes,
    getLastSharedProactiveAt,
    hasNativePendingDeliveredWakes,
    isFloatCompanionNativeAvailable,
    isNativeBackgroundGenerating,
    isNativeBackgroundTakingOver,
    isNativeKeepAliveServiceActive,
    loadCompanionRules,
    loadPetConfig,
    recordNativeMainChatTurn,
    releaseNativeProactiveSlot,
    showNativeBackgroundChatNotification,
    takeRealPhoneScreenshot,
    toPetBubbleItem,
    tryClaimNativeProactiveSlot,
    type PetBubbleItem,
} from "./float-companion";
import { createAbortError, isAbortError } from "./abort-utils";
import { bgSetInterval, bgSetTimeout } from "./bg-timer";
import { dispatchChatMessageNotice } from "./chat-notification-events";
import { settleShoppingPaymentRequest } from "./shopping-payment-request";
import {
    createPendingChatGeneratedImageData,
    generateAndApplyChatGeneratedImage,
    isPendingChatGeneratedImageMessage,
} from "./generated-image-retry";
import { isImageGenerationReady } from "./image-generation-service";
import {
    loadTimedWakeSchedules,
    removeTimedWakeSchedule,
    type TimedWakeSchedule,
} from "./timed-wake-storage";
import {
    getMenstrualPeriodCareEvent,
    hasMenstrualPeriodCareTriggered,
    loadMenstrualConfig,
    loadMenstrualRecords,
    saveMenstrualPeriodCareTrigger,
    type MenstrualPeriodCareEvent,
} from "./menstrual-storage";
import {
    buildInstantNoticeText,
    buildReminderContext,
    buildStateEndNoticeText,
    loadScheduleNotes,
    markScheduleNoteFired,
    sweepScheduleNotes,
    type ScheduleNote,
} from "./schedule-note-storage";

// ── Constants ──────────────────────────────────────────────
const MAX_FOLLOW_UPS = 10;
const POLL_INTERVAL_MS = 3000; // check every 3 s
const PERIOD_CARE_POLL_INTERVAL_MS = 60_000;
const BACKGROUND_MESSAGE_STAGGER_MS = 800;
const SCHEDULED_OUTBOX_GRACE_MS = 8000;

function resolveFollowUpSenderName(sessionId: string): string {
    const sess = loadChatSessions().find(s => s.id === sessionId);
    if (!sess) return "角色";
    if (sess.isGroup) return sess.groupName?.trim() || "群聊";
    const alias = sess.alias?.trim();
    if (alias) return alias;
    return loadCharacters().find(character => character.id === sess.contactId)?.name?.trim() || "角色";
}

function resolveTimedWakeElapsedMinutes(sched: TimedWakeSchedule, history: ChatMessage[], atMs: number): number {
    if (sched.source === "user") {
        const lastUser = [...history].reverse().find(message => message.role === "user");
        const lastUserAt = lastUser ? Date.parse(lastUser.createdAt) : sched.createdAt;
        return Math.max(1, Math.round((atMs - lastUserAt) / 60000));
    }
    return Math.max(1, Math.round((atMs - sched.createdAt) / 60000));
}

// ── Module state ───────────────────────────────────────────
let stopInterval: (() => void) | null = null;
let periodCareUpdateHandler: (() => void) | null = null;
const firingSet = new Set<string>(); // sessions currently mid-API-call
const cancelledWhileFiring = new Set<string>(); // cancelled during in-flight API call
const timedWakeFiringSet = new Set<string>();
const periodCareFiringSet = new Set<string>();
const backgroundReplyFiringSet = new Set<string>();
// 正在后台生成回复的会话（追问/定时唤醒/经期关心/统一后台回复）。
// 聊天室挂载时查询它：中途进入也能立刻显示「正在输入」，补上事件错过的缝
const backgroundGeneratingSessions = new Set<string>();
const cancelledBackgroundSessions = new Set<string>();
const backgroundAbortControllers = new Map<string, Set<AbortController>>();

function registerBackgroundAbortController(sessionId: string, controller: AbortController): () => void {
    let set = backgroundAbortControllers.get(sessionId);
    if (!set) {
        set = new Set();
        backgroundAbortControllers.set(sessionId, set);
    }
    set.add(controller);
    return () => {
        const current = backgroundAbortControllers.get(sessionId);
        if (!current) return;
        current.delete(controller);
        if (current.size === 0) backgroundAbortControllers.delete(sessionId);
    };
}

/** 该会话是否正有后台回复在生成（聊天室中途挂载时用来恢复输入中状态）。 */
export function isBackgroundReplyGenerating(sessionId: string): boolean {
    return backgroundGeneratingSessions.has(sessionId);
}

export function cancelBackgroundGeneration(sessionId: string): void {
    const hasInFlight =
        backgroundGeneratingSessions.has(sessionId)
        || firingSet.has(sessionId)
        || backgroundAbortControllers.has(sessionId);
    if (!hasInFlight) return;
    cancelledBackgroundSessions.add(sessionId);
    if (firingSet.has(sessionId)) cancelledWhileFiring.add(sessionId);
    const controllers = backgroundAbortControllers.get(sessionId);
    if (controllers) {
        for (const controller of controllers) {
            try { controller.abort(); } catch { /* ignore */ }
        }
    }
    cancelFollowUpBailout(sessionId);
}

function isBackgroundGenerationCancelled(sessionId: string): boolean {
    return cancelledBackgroundSessions.has(sessionId);
}
let lastPeriodCarePollAt = 0;
let scheduledOutboxGraceUntil = 0;
let scheduledOutboxVisibilityHandler: (() => void) | null = null;
let scheduledOutboxFocusHandler: (() => void) | null = null;
let scheduledOutboxPageShowHandler: (() => void) | null = null;

function extendScheduledOutboxGrace(): void {
    scheduledOutboxGraceUntil = Math.max(scheduledOutboxGraceUntil, Date.now() + SCHEDULED_OUTBOX_GRACE_MS);
}

// ── Public API ─────────────────────────────────────────────

export function startFollowUpService() {
    if (stopInterval) return; // already running
    console.log("[FollowUp] Service started, polling every", POLL_INTERVAL_MS, "ms");
    extendScheduledOutboxGrace();
    stopInterval = bgSetInterval(pollSchedules, POLL_INTERVAL_MS);
    if (typeof window !== "undefined") {
        periodCareUpdateHandler = () => {
            lastPeriodCarePollAt = 0;
            pollMenstrualPeriodCare(Date.now());
        };
        window.addEventListener("menstrual-period-care-updated", periodCareUpdateHandler);
        scheduledOutboxVisibilityHandler = () => {
            if (!document.hidden) extendScheduledOutboxGrace();
        };
        scheduledOutboxFocusHandler = extendScheduledOutboxGrace;
        scheduledOutboxPageShowHandler = extendScheduledOutboxGrace;
        document.addEventListener("visibilitychange", scheduledOutboxVisibilityHandler);
        window.addEventListener("focus", scheduledOutboxFocusHandler);
        window.addEventListener("pageshow", scheduledOutboxPageShowHandler);
    }
}

export function stopFollowUpService() {
    if (stopInterval) { stopInterval(); stopInterval = null; }
    if (typeof window !== "undefined" && periodCareUpdateHandler) {
        window.removeEventListener("menstrual-period-care-updated", periodCareUpdateHandler);
        periodCareUpdateHandler = null;
    }
    if (typeof window !== "undefined") {
        if (scheduledOutboxVisibilityHandler) {
            document.removeEventListener("visibilitychange", scheduledOutboxVisibilityHandler);
            scheduledOutboxVisibilityHandler = null;
        }
        if (scheduledOutboxFocusHandler) {
            window.removeEventListener("focus", scheduledOutboxFocusHandler);
            scheduledOutboxFocusHandler = null;
        }
        if (scheduledOutboxPageShowHandler) {
            window.removeEventListener("pageshow", scheduledOutboxPageShowHandler);
            scheduledOutboxPageShowHandler = null;
        }
    }
}

/** Schedule a follow-up for a session (called by ChatRoom after AI replies).
 *  Purely anxiety-driven: no anxiety field or below threshold → no follow-up. */
function isFollowUpDisabledForSession(sessionId: string): boolean {
    const disabled = new Set(loadFollowUpConfig().disabledCharacterIds ?? []);
    if (disabled.size === 0) return false;
    const session = loadChatSessions().find(s => s.id === sessionId);
    if (!session || session.isGroup) return false;
    return disabled.has(session.contactId);
}

export function scheduleFollowUp(sessionId: string, count: number, stateValues?: StateValue[]) {
    const config = loadFollowUpConfig();

    if (isFollowUpDisabledForSession(sessionId)) {
        console.log(`[FollowUp] Character disabled for proactive messages, not scheduling. session=${sessionId}`);
        clearFollowUpSchedule(sessionId);
        return;
    }

    if (!stateValues || stateValues.length === 0) {
        console.log(`[FollowUp] No state values, not scheduling.`);
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    const anxietyEntry = stateValues.find(sv => sv.name === config.anxietyFieldName);
    if (!anxietyEntry) {
        console.log(`[FollowUp] No "${config.anxietyFieldName}" field found, not scheduling.`);
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    if (anxietyEntry.value < config.anxietyThreshold) {
        console.log(`[FollowUp] Anxiety ${anxietyEntry.value} < threshold ${config.anxietyThreshold}, not scheduling.`);
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    // Linear interpolation: threshold → maxDelay, 100 → minDelay
    const range = 100 - config.anxietyThreshold;
    const t = range > 0 ? (anxietyEntry.value - config.anxietyThreshold) / range : 1;
    const delaySec = Math.round(config.anxietyMaxDelay + t * (config.anxietyMinDelay - config.anxietyMaxDelay));
    const fireAt = Date.now() + delaySec * 1000;
    console.log(`[FollowUp] Anxiety-driven: value=${anxietyEntry.value}, delay=${delaySec}s, session=${sessionId}, count=${count}`);
    saveFollowUpSchedule({ sessionId, fireAt, count, delaySec });
    // 离线推送兜底：把本轮追问的完整请求快照预约到服务端，App 被杀时由服务端接管
    void armFollowUpBailout(sessionId, count, delaySec, fireAt);
    if (typeof window !== "undefined") {
        window.setTimeout(() => { void syncTimedWakesToNative(); }, 50);
    }
}

export async function requestBackgroundChatReply(sessionId: string): Promise<{ ok: boolean; skipped?: string }> {
    if (backgroundReplyFiringSet.has(sessionId)) return { ok: false, skipped: "already_running" };
    const session = loadChatSessions().find(s => s.id === sessionId);
    if (!session) return { ok: false, skipped: "missing_session" };

    backgroundReplyFiringSet.add(sessionId);
    try {
        const latestMessages = loadChatMessages(session.id);
        backgroundGeneratingSessions.add(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));
        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            { appTags: session.isGroup ? undefined : ["chat", "text"] },
        );
        if (isBackgroundGenerationCancelled(session.id)) return { ok: false, skipped: "cancelled" };
        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        if (hasVisible) scheduleFollowUp(session.id, 0, stateValues);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
        return { ok: true };
    } catch (error: unknown) {
        if (isAbortError(error) || isBackgroundGenerationCancelled(sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId } }));
            return { ok: false, skipped: "cancelled" };
        }
        console.error("[BackgroundReply] Error:", error);
        const message = error instanceof Error ? error.message : String(error);
        pushChatMessage({
            sessionId,
            role: "system",
            content: `⚠️ 后台回复失败: ${message}`,
            // 报错仅用于界面提示，不进模型上下文
            mediaType: "tool_notice",
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId } }));
        return { ok: false };
    } finally {
        backgroundGeneratingSessions.delete(sessionId);
        cancelledBackgroundSessions.delete(sessionId);
        backgroundReplyFiringSet.delete(sessionId);
    }
}

/** 仅清理未发送的追问链及追问云兜底，不重置冷场重连计数（供 AI 主动消息合流时使用）。 */
export function cancelFollowUpChainOnly(sessionId: string) {
    clearFollowUpSchedule(sessionId);
    cancelFollowUpBailout(sessionId);
}

const IDLE_BAILOUT_REARM_DELAY_MS = 8_000;
const IDLE_BAILOUT_BUSY_RETRY_MS = 5_000;
const pendingIdleBailoutTimers = new Map<string, number>();
let idleBailoutFlushInstalled = false;

function getLatestIdleRuleForSession(sessionId: string): IdleReconnectRule | null {
    return loadIdleReconnectRules().find((item) => item.sessionId === sessionId) ?? null;
}

function flushPendingIdleBailouts(): void {
    if (pendingIdleBailoutTimers.size === 0) return;
    const sessionIds = Array.from(pendingIdleBailoutTimers.keys());
    for (const sessionId of sessionIds) {
        const timer = pendingIdleBailoutTimers.get(sessionId);
        if (timer !== undefined) {
            window.clearTimeout(timer);
            pendingIdleBailoutTimers.delete(sessionId);
        }
        const latestRule = getLatestIdleRuleForSession(sessionId);
        if (latestRule) {
            void armIdleReconnectBailout(latestRule);
        }
    }
}

function scheduleIdleBailoutRearm(sessionId: string, delayMs = IDLE_BAILOUT_REARM_DELAY_MS): void {
    if (typeof window === "undefined") return;
    if (!idleBailoutFlushInstalled) {
        idleBailoutFlushInstalled = true;
        window.addEventListener("pagehide", flushPendingIdleBailouts);
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") flushPendingIdleBailouts();
        });
    }
    const prev = pendingIdleBailoutTimers.get(sessionId);
    if (prev !== undefined) window.clearTimeout(prev);
    const timer = window.setTimeout(() => {
        pendingIdleBailoutTimers.delete(sessionId);
        const latestRule = getLatestIdleRuleForSession(sessionId);
        if (!latestRule) return;
        // 前台正在生成回复时继续让位，避免与当前轮抢占主线程
        if (isForegroundChatGenerating(sessionId) || backgroundGeneratingSessions.has(sessionId)) {
            scheduleIdleBailoutRearm(sessionId, IDLE_BAILOUT_BUSY_RETRY_MS);
            return;
        }
        void armIdleReconnectBailout(latestRule);
    }, delayMs);
    pendingIdleBailoutTimers.set(sessionId, timer);
}

/** Cancel any pending follow-up for a session (called when user sends a message). */
export function cancelFollowUp(sessionId: string) {
    clearFollowUpSchedule(sessionId);
    cancelFollowUpBailout(sessionId);
    // 用户发了消息：冷场重连计数立即清零，但把服务端备用快照重建（armIdleReconnectBailout，
    // 内部会完整跑一遍 buildChatPromptMessages）推迟到发送闲时再执行，避免在点按钮的
    // 第 0 毫秒冻结整屏与键盘收起动画；到期或切后台时重新读取最新规则，防止复活已删/已改规则。
    const idleRule = resetIdleReconnectForSession(sessionId);
    if (idleRule) {
        scheduleIdleBailoutRearm(sessionId);
    }
    // If an API call is already in-flight, mark it for cancellation
    if (firingSet.has(sessionId)) {
        cancelledWhileFiring.add(sessionId);
    }
}

// ── Internals ──────────────────────────────────────────────

function delay(ms: number): Promise<void> {
    // Worker 定时器：iOS 后台会冻结主线程 setTimeout，逐条弹出的间隔若用它，
    // 多气泡回复的保存流程会卡在后台直到回前台
    return new Promise<void>(resolve => { bgSetTimeout(resolve, ms); });
}

async function dispatchBackgroundMessagesOneByOne(sessionId: string, messages: ChatMessage[], immediate = false) {
    for (let index = 0; index < messages.length; index += 1) {
        if (index > 0 && !immediate) await delay(BACKGROUND_MESSAGE_STAGGER_MS);
        window.dispatchEvent(new CustomEvent("followup-message-saved", {
            detail: { sessionId, message: messages[index] },
        }));
    }
}

type BackgroundCompletionRound =
    | {
        kind?: "text";
        text: string;
        responseBatchId?: string;
        rawResponseText?: string;
        reasoningText?: string;
    }
    | {
        kind: "tool_notice";
        text: string;
    }
    | {
        kind: "tool_call";
        text: string;
        responseBatchId?: string;
        responseRoundId?: string;
        senderCharacterId?: string;
        senderName?: string;
    }
    | {
        kind: "tool_result";
        text: string;
        toolExecutionId?: string;
    }
    | {
        kind: "native_tool_assistant";
        rawResponseText?: string;
        reasoningText?: string;
        nativeToolCalls: NonNullable<ChatMessage["nativeToolCalls"]>;
        nativeToolOpenRouterReasoningDetails?: ChatMessage["nativeToolOpenRouterReasoningDetails"];
    }
    | {
        kind: "native_tool_result";
        content: string;
        toolExecutionId?: string;
        nativeToolResult: NonNullable<ChatMessage["nativeToolResult"]>;
    };

async function generateBackgroundCompletionRounds(
    session: Parameters<typeof generateChatCompletion>[0],
    messages: Parameters<typeof generateChatCompletion>[1],
    options: Parameters<typeof generateChatCompletion>[2],
): Promise<BackgroundCompletionRound[]> {
    if (isBackgroundGenerationCancelled(session.id) || cancelledWhileFiring.has(session.id)) {
        throw createAbortError("Background generation cancelled");
    }
    const controller = new AbortController();
    const unregister = registerBackgroundAbortController(session.id, controller);
    if (options?.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    const rounds: BackgroundCompletionRound[] = [];
    // 每轮 LLM 调用的思维链：onReasoning 先于该轮 onTextPart 触发，挂到该轮文本上
    let pendingReasoning: string | undefined;
    try {
        const result = await generateChatCompletion(
            session,
            messages,
            { ...options, signal: controller.signal },
            {
                onReasoning: (t) => { pendingReasoning = t; },
                onTextPart: (text, _senderInfo, meta) => {
                    if (!text.trim()) return;
                    const reasoningText = pendingReasoning;
                    pendingReasoning = undefined;
                    rounds.push({
                        kind: "text",
                        text,
                        responseBatchId: meta?.responseBatchId,
                        rawResponseText: meta?.rawResponseText ?? text,
                        reasoningText,
                    });
                },
                onToolNotice: (notice) => {
                    if (!notice.trim()) return;
                    rounds.push({ kind: "tool_notice", text: notice });
                },
                onToolAssistantTurn: (content, turnOpts) => {
                    if (!content.trim()) return;
                    rounds.push({
                        kind: "tool_call",
                        text: content,
                        responseBatchId: turnOpts?.responseBatchId,
                        responseRoundId: turnOpts?.responseRoundId,
                        senderCharacterId: turnOpts?.senderCharacterId,
                        senderName: turnOpts?.senderName,
                    });
                },
                onToolResult: (content, resOpts) => {
                    if (!content.trim()) return;
                    rounds.push({
                        kind: "tool_result",
                        text: content,
                        toolExecutionId: resOpts?.toolExecutionId,
                    });
                },
                onNativeToolAssistantTurn: (payload) => {
                    const reasoningText = payload.reasoning ?? pendingReasoning;
                    pendingReasoning = undefined;
                    if (payload.content.trim()) {
                        rounds.push({
                            kind: "text",
                            text: payload.content,
                            rawResponseText: payload.rawContent,
                            reasoningText,
                        });
                    }
                    rounds.push({
                        kind: "native_tool_assistant",
                        rawResponseText: payload.rawContent,
                        reasoningText,
                        nativeToolCalls: payload.toolCalls,
                        nativeToolOpenRouterReasoningDetails: payload.openRouterReasoningDetails,
                    });
                },
                onNativeToolResult: (payload) => {
                    rounds.push({
                        kind: "native_tool_result",
                        content: payload.content,
                        toolExecutionId: payload.toolExecutionId,
                        nativeToolResult: {
                            toolCallId: payload.toolCallId,
                            name: payload.name,
                            content: payload.content,
                        },
                    });
                },
            },
        );
        if (rounds.length === 0) {
            const fallback = flattenCompletionResult(result);
            if (fallback.trim()) rounds.push({ kind: "text", text: fallback, rawResponseText: fallback, reasoningText: pendingReasoning });
        }
        return rounds;
    } finally {
        unregister();
    }
}

async function saveBackgroundCompletionRounds(
    rounds: BackgroundCompletionRound[],
    sessionId: string,
    currentCount: number,
    followUpIndex: number | undefined,
    contextMessages: ChatMessage[],
    options?: { senderCharacterId?: string; senderName?: string; silent?: boolean; fromFloatPet?: boolean },
): Promise<{ hasVisible: boolean; newCount: number; stateValues: StateValue[] }> {
    let hasVisible = false;
    let newCount = currentCount;
    let stateValues: StateValue[] = [];
    for (const round of rounds) {
        if (round.kind === "tool_notice") {
            const msg = pushChatMessage({
                sessionId,
                role: "system",
                content: round.text,
                mediaType: "tool_notice",
            });
            if (!options?.silent) {
                await dispatchBackgroundMessagesOneByOne(sessionId, [msg], Boolean(options?.fromFloatPet));
            }
            continue;
        }
        if (round.kind === "tool_call") {
            pushChatMessage({
                sessionId,
                role: "assistant",
                content: round.text,
                mediaType: "tool_call",
                responseBatchId: round.responseBatchId,
                responseRoundId: round.responseRoundId,
                senderCharacterId: options?.senderCharacterId ?? round.senderCharacterId,
                senderName: options?.senderName ?? round.senderName,
            });
            continue;
        }
        if (round.kind === "tool_result") {
            pushChatMessage({
                sessionId,
                role: "tool",
                content: round.text,
                mediaType: "tool_result",
                toolExecutionId: round.toolExecutionId,
            });
            continue;
        }
        if (round.kind === "native_tool_assistant") {
            pushChatMessage({
                sessionId,
                role: "assistant",
                content: "",
                rawResponseText: round.rawResponseText,
                nativeToolCalls: round.nativeToolCalls,
                nativeToolReasoning: round.reasoningText,
                nativeToolOpenRouterReasoningDetails: round.nativeToolOpenRouterReasoningDetails,
            });
            continue;
        }
        if (round.kind === "native_tool_result") {
            pushChatMessage({
                sessionId,
                role: "tool",
                content: round.content,
                mediaType: "tool_result",
                toolExecutionId: round.toolExecutionId,
                nativeToolResult: round.nativeToolResult,
            });
            continue;
        }
        const result = await parseAndSaveResponse(
            round.text,
            sessionId,
            currentCount,
            followUpIndex,
            contextMessages,
            {
                ...options,
                responseBatchId: round.responseBatchId,
                rawResponseText: round.rawResponseText,
                reasoningText: round.reasoningText,
            },
        );
        if (result.hasVisible) {
            hasVisible = true;
            newCount = result.newCount;
        } else if (!hasVisible) {
            newCount = result.newCount;
        }
        if (result.stateValues.length > 0) {
            stateValues = result.stateValues;
        }
    }
    return { hasVisible, newCount, stateValues };
}

export function pollSchedules() {
    try {
        // 未水合完成前不要轮询：此时读到的是空/旧数据，会把原生队列里的消息当成"已处理"或误判会话状态
        if (!isChatStorageHydrated()) return;
        const pendingDelivered = hasNativePendingDeliveredWakes();
        const bgGenerating = isNativeBackgroundGenerating();
        if (isReconcilingNativeWakes || pendingDelivered || bgGenerating) {
            if (pendingDelivered && !bgGenerating) {
                void reconcileNativeDeliveredWakes();
            }
            return;
        }
        const now = Date.now();
        if (isNativeKeepAliveServiceActive() && ((typeof document !== "undefined" && document.hidden) || isNativeBackgroundTakingOver())) {
            pollMenstrualPeriodCare(now);
            return;
        }
        const schedules = loadAllFollowUpSchedules();
        for (const sched of schedules) {
            if (isFollowUpDisabledForSession(sched.sessionId)) {
                clearFollowUpSchedule(sched.sessionId);
                continue;
            }
            if (sched.fireAt > now) {
                const remainSec = Math.round((sched.fireAt - now) / 1000);
                if (remainSec % 10 === 0) console.log(`[FollowUp] Waiting: session=${sched.sessionId}, ${remainSec}s remaining`);
                continue;
            }
            if (now < scheduledOutboxGraceUntil) continue;
            if (firingSet.has(sched.sessionId)) continue; // already in-flight
            console.log(`[FollowUp] Firing now for session=${sched.sessionId}, count=${sched.count}`);
            fireFollowUp(sched); // intentionally not awaited — fire & forget
        }
        pollTimedWakeSchedules(now);
        pollScheduleNotes(now);
        pollMenstrualPeriodCare(now);
        pollIdleReconnect(now);
    } catch (e) {
        console.error("[FollowUp] pollSchedules error:", e);
    }
}

function pollTimedWakeSchedules(now: number) {
    if (isReconcilingNativeWakes) return;
    if (hasNativePendingDeliveredWakes()) {
        // 先等待原生已发送结果认领并清理对应本地计划，防止亮屏瞬间前端与原生重复触发
        void reconcileNativeDeliveredWakes().then(() => {
            const refreshedNow = Date.now();
            const schedules = loadTimedWakeSchedules();
            for (const sched of schedules) {
                if (sched.fireAt > refreshedNow) continue;
                if (timedWakeFiringSet.has(sched.id)) continue;
                if (refreshedNow < scheduledOutboxGraceUntil) continue;
                console.log(`[TimedWake] Firing now for session=${sched.sessionId}`);
                fireTimedWake(sched);
            }
        });
        return;
    }
    const schedules = loadTimedWakeSchedules();
    for (const sched of schedules) {
        if (sched.fireAt > now) continue;
        if (timedWakeFiringSet.has(sched.id)) continue;
        if (now < scheduledOutboxGraceUntil) continue;
        console.log(`[TimedWake] Firing now for session=${sched.sessionId}`);
        fireTimedWake(sched);
    }
}

const RECONCILED_NATIVE_IDS_KEY = "ai_phone_reconciled_native_ids_v1";

function loadReconciledNativeIdSet(): Set<string> {
    try {
        const raw = kvGet(RECONCILED_NATIVE_IDS_KEY);
        const arr = raw ? (JSON.parse(raw) as unknown[]) : [];
        return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
    } catch {
        return new Set();
    }
}

function saveReconciledNativeIdSet(set: Set<string>): void {
    try {
        kvSet(RECONCILED_NATIVE_IDS_KEY, JSON.stringify([...set].slice(-400)));
    } catch { /* ignore */ }
}

let reconcileNativeQueue: Promise<void> = Promise.resolve();

function resolveChatPresetAndRegexes(sessionId: string) {
    const sess = loadChatSessions().find(s => s.id === sessionId);
    const binding = loadBindingConfig();
    const presets = loadPresets();
    const rawContactId = sess?.contactId;
    const contactId = typeof rawContactId === "string" && rawContactId.startsWith("stardew:")
        ? rawContactId.slice("stardew:".length)
        : rawContactId;
    const slot = contactId ? resolveBinding(binding, contactId, "chat") : undefined;
    const preset = (slot?.presetId ? presets.find(p => p.id === slot.presetId) : undefined)
        ?? presets.find(p => p.builtIn)
        ?? presets[0];
    const allRegexes = loadRegexes();
    const regexes = (slot?.regexIds || [])
        .map(id => allRegexes.find(r => r.id === id))
        .filter((r): r is RegexConfig => Boolean(r));
    return { sess, contactId, preset, regexes };
}

function extractAndStripSessionThinking(
    rawText: string,
    sessionId: string,
    options?: { runOutputRegex?: boolean },
): { cleanedText: string; reasoningText?: string } {
    if (!rawText) return { cleanedText: "" };
    const { contactId, preset, regexes } = resolveChatPresetAndRegexes(sessionId);

    let text = rawText;
    if (options?.runOutputRegex && regexes.length > 0) {
        const char = contactId ? loadCharacters().find(c => c.id === contactId) : undefined;
        const userIdentity = contactId ? resolveUserIdentity(contactId, "chat") : undefined;
        const macroEngine = new MacroEngine(char?.name ?? "", userIdentity?.name?.trim() || "用户");
        text = applyOutputRegex(text, regexes, { macroEngine });
    }

    let reasoningText = "";
    const configuredTag = preset?.online_thinking_tag?.trim() || "thinking";
    if (preset?.online_thinking_enabled === true) {
        reasoningText = extractThinkingTag(text, configuredTag);
        text = stripOnlineThinkingTag(text, configuredTag);
        if (!/^(thinking|think|thought)$/i.test(configuredTag) && /<\s*\/?\s*(?:thinking|think|thought)\b/i.test(text)) {
            for (const fallbackTag of ["thinking", "think", "thought"]) {
                const extra = extractThinkingTag(text, fallbackTag);
                if (extra && !reasoningText) reasoningText = extra;
                text = stripOnlineThinkingTag(text, fallbackTag);
            }
        }
    } else if (/<\s*\/?\s*(?:thinking|think|thought)\b/i.test(text)) {
        // 即使未拿到预设开启标记，也自动剥离模型显式吐出的 <thinking>/<think>/<thought> 思维链块
        for (const fallbackTag of ["thinking", "think", "thought"]) {
            const extracted = extractThinkingTag(text, fallbackTag);
            if (extracted && !reasoningText) reasoningText = extracted;
            text = stripOnlineThinkingTag(text, fallbackTag);
        }
    }

    text = stripPresetTexts(text, preset);
    return {
        cleanedText: text.trim(),
        ...(reasoningText.trim() ? { reasoningText: reasoningText.trim() } : {}),
    };
}

function pushBackgroundErrorNotice(sessionId: string, label: string, detail: string): void {
    if (!sessionId) return;
    pushChatMessage({
        sessionId,
        role: "system",
        content: detail.startsWith("⚠️") ? detail : `⚠️ ${detail}`,
        mediaType: "tool_notice",
        mediaData: { label },
    });
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
    }
}

let isReconcilingNativeWakes = false;

export function isReconcilingNativeWakesActive(): boolean {
    return isReconcilingNativeWakes;
}

// 供「运行状态诊断」页读取/复位：合流状态卡住为 true 时，Web 端所有轮询都会停摆
if (typeof window !== "undefined") {
    window.__floatRuntimeProbeReconcile = () => isReconcilingNativeWakes;
    window.__floatResetReconcile = () => { isReconcilingNativeWakes = false; };
}

/** 认领并合并原生后台已发送的主动联系/日程提醒/沉溺提醒/桌宠直聊消息，按时间戳顺序幂等落库 */
export function reconcileNativeDeliveredWakes(): Promise<void> {
    const run = async (): Promise<boolean> => {
        // 必须先水合再消费原生队列：consumeNativeDeliveredWakes 会当场清空原生侧待投递消息，
        // 若此时聊天存储还是空的，这些消息就再也没机会落进聊天记录。
        await Promise.all([
            hydrateKvDb(),
            hydrateChatStorage(),
            hydrateSettingsDb(),
        ]).catch(() => undefined);
        if (!isChatStorageHydrated()) return false;
        // 新版安卓壳支持 peek + 确认落盘后 ack：避免刚切回 Float 就划掉后台导致桌宠消息丢在未落盘窗口。
        // 旧版壳无 peek 接口时自动回退原有的 consumeNativeDeliveredWakes。
        const peeked = peekNativeDeliveredWakes();
        const useAckProtocol = peeked.supported;
        const delivered = useAckProtocol ? peeked.items : consumeNativeDeliveredWakes();
        if (delivered.length === 0) return false;
        const ackKeys: string[] = [];

        let consumedAny = false;
        extendScheduledOutboxGrace();
        isReconcilingNativeWakes = true;
        try {
            delivered.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
            const seenIds = loadReconciledNativeIdSet();
            let mutated = false;
            let maxDeliveredAt = 0;

            for (const item of delivered) {
                consumedAny = true;
                if (item.schedId) ackKeys.push(item.schedId);
                else if (item.createdAt) ackKeys.push(`ts:${item.createdAt}`);
                if (typeof item.createdAt === "number" && item.createdAt > maxDeliveredAt) {
                    maxDeliveredAt = item.createdAt;
                }
                if (item.schedId && seenIds.has(item.schedId)) continue;
                if (item.schedId) {
                    seenIds.add(item.schedId);
                    mutated = true;
                }

                const kind = item.kind || "timed_wake";
                const ruleId = item.ruleId || item.schedId.replace(/^timedwake:/, "");

                if (item.errorText) {
                    const errBrief = item.errorText.slice(0, 200);
                    const rawReply = item.replyText || "";
                    if (rawReply.trim()) {
                        const charName = loadCharacters().find(c => c.id === item.characterId)?.name || "后台原生";
                        pushApiLog({
                            characterName: charName,
                            model: "native-background",
                            messages: [
                                { role: "system", content: `[安卓原生后台·${kind}] ${errBrief}` },
                            ],
                            rawResponse: rawReply,
                        });
                    }
                    appendCompanionLog("pet_chat", `后台主动联系失败（${kind}）：${errBrief}`);
                    if (item.sessionId) {
                        const noticeLabel = kind === "pet_error" ? "桌宠回复失败" : "后台回复失败";
                        const rawPreview = rawReply.replace(/\s+/g, " ").trim().slice(0, 80);
                        const detail = kind === "pet_error"
                            ? `刚才网络波动或模型报错（${errBrief}），这条桌宠消息未能成功回复，可以再试一次。`
                            : `后台主动消息异常（${kind}：${errBrief}${rawPreview ? `；原文预览：${rawPreview}` : ""}）。`;
                        pushBackgroundErrorNotice(item.sessionId, noticeLabel, detail);
                    }
                    if (kind === "timed_wake" && ruleId) {
                        removeTimedWakeSchedule(ruleId);
                        void cancelBailoutKey(`timedwake:${ruleId}`);
                    } else if (kind === "schedule_reminder" && ruleId) {
                        markScheduleNoteFired(ruleId, item.createdAt || Date.now());
                    }
                    continue;
                }

                if (kind === "timed_wake" && ruleId) {
                    removeTimedWakeSchedule(ruleId);
                    void cancelBailoutKey(`timedwake:${ruleId}`);
                } else if (kind === "schedule_reminder" && ruleId) {
                    markScheduleNoteFired(ruleId, item.createdAt || Date.now());
                } else if (kind === "follow_up" && item.sessionId) {
                    clearFollowUpSchedule(item.sessionId);
                    cancelFollowUpBailout(item.sessionId);
                } else if (kind === "idle_reconnect" && ruleId) {
                    markIdleReconnectFired(ruleId, item.createdAt || Date.now());
                    void cancelBailoutPrefix(`idle:${ruleId}:`);
                }

                if (!item.sessionId || !item.replyText) continue;

                if (kind === "pet_user") {
                    cancelFollowUp(item.sessionId);
                    let mediaRef: string | undefined;
                    if (item.screenshotDataUrl && item.screenshotDataUrl.startsWith("data:image/")) {
                        const b64 = item.screenshotDataUrl.split(";base64,")[1];
                        const mime = item.screenshotDataUrl.slice(5, item.screenshotDataUrl.indexOf(";"));
                        if (b64) {
                            try {
                                const stored = await storeMediaBase64(b64, mime || "image/jpeg");
                                mediaRef = stored.ref;
                            } catch { /* ignore media-store write error */ }
                        }
                    }
                    pushChatMessage({
                        sessionId: item.sessionId,
                        role: "user",
                        content: item.replyText,
                        ...(mediaRef ? {
                            mediaType: "image" as const,
                            mediaUrl: mediaRef,
                            mediaData: { label: "桌宠屏幕截图", petScreenCapture: true, fromFloatPet: true },
                        } : {
                            mediaData: { fromFloatPet: true },
                        }),
                        ...(item.createdAt ? { createdAt: new Date(item.createdAt).toISOString() } : {}),
                    });
                    if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: item.sessionId } }));
                    }
                    continue;
                }

                if (kind === "pet_tool_notice") {
                    pushChatMessage({
                        sessionId: item.sessionId,
                        role: "system",
                        content: item.replyText,
                        mediaType: "tool_notice",
                        ...(item.createdAt ? { createdAt: new Date(item.createdAt).toISOString() } : {}),
                    });
                    if (item.ruleId === "lock" || item.ruleId === "unlock" || item.ruleId === "call" || item.ruleId === "return" || item.ruleId === "peek" || item.ruleId === "usage" || item.ruleId === "steps" || item.ruleId === "alarm") {
                        appendCompanionLog(item.ruleId, item.replyText);
                    }
                    if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: item.sessionId } }));
                    }
                    continue;
                }

                if (kind === "timed_wake" || kind === "pet_proactive" || kind === "idle_reconnect" || kind === "schedule_reminder") {
                    // AI 主动发言只清理待发的旧追问，绝不重置“用户未回复时长/冷场连发计数”
                    cancelFollowUpChainOnly(item.sessionId);
                }
                if ((kind === "indulgence" || kind === "pet_proactive" || kind === "idle_reconnect")
                    && item.screenshotDataUrl
                    && item.screenshotDataUrl.startsWith("data:image/")) {
                    const b64 = item.screenshotDataUrl.split(";base64,")[1];
                    const mime = item.screenshotDataUrl.slice(5, item.screenshotDataUrl.indexOf(";"));
                    if (b64) {
                        try {
                            const stored = await storeMediaBase64(b64, mime || "image/jpeg");
                            const shotCaption = kind === "indulgence"
                                ? "（触发沉溺提醒，切回前瞥了一眼屏幕）"
                                : kind === "idle_reconnect"
                                    ? "（冷场主动联系前看了一眼屏幕）"
                                    : "（桌宠主动冒泡前看了一眼屏幕）";
                            pushChatMessage({
                                sessionId: item.sessionId,
                                role: "user",
                                content: shotCaption,
                                mediaType: "image",
                                mediaUrl: stored.ref,
                                mediaData: { label: "桌宠屏幕截图", petScreenCapture: true, fromFloatPet: true },
                                createdAt: new Date((item.createdAt || Date.now()) - 1).toISOString(),
                            });
                        } catch { /* ignore media-store write error */ }
                    }
                }
                const history = loadChatMessages(item.sessionId, 200);
                const { cleanedText, reasoningText } = extractAndStripSessionThinking(item.replyText, item.sessionId, {
                runOutputRegex: true,
            });
                const isFloatPetTurn = kind === "pet_assistant" || kind === "pet_proactive" || kind === "indulgence" || kind === "idle_reconnect";
                await parseAndSaveResponse(
                    cleanedText,
                    item.sessionId,
                    0,
                    undefined,
                    history,
                    {
                        silent: true,
                        fromFloatPet: isFloatPetTurn,
                        rawResponseText: cleanedText,
                        ...(reasoningText ? { reasoningText } : {}),
                        createdAt: item.createdAt ? new Date(item.createdAt).toISOString() : undefined,
                    },
                );
                if (kind !== "pet_assistant") {
                    const logType = kind === "indulgence" ? "timeout" : "pet_chat";
                    const prefix = kind === "indulgence"
                        ? "沉溺提醒"
                        : kind === "idle_reconnect"
                            ? "冷场主动"
                            : kind === "pet_proactive"
                                ? "桌宠主动"
                                : kind === "follow_up"
                                    ? "未回复追发"
                                    : kind === "schedule_reminder"
                                        ? "日程提醒"
                                        : "定时主动";
                    appendCompanionLog(logType, `${prefix}：「${item.replyText.slice(0, 24)}」`);
                }
                if (typeof window !== "undefined") {
                    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: item.sessionId } }));
                }
            }

            if (mutated) saveReconciledNativeIdSet(seenIds);
            // 等本批消息的 IndexedDB 写入真正落盘后再 ack 清空安卓原生队列
            await awaitChatDbIdle();
            if (useAckProtocol && ackKeys.length > 0) {
                ackNativeDeliveredWakes(ackKeys);
            }
            // 不要在这里立刻清 pendingNativeTurns：此时到新 bundle 落盘之间还有一个重建窗口，
            // 正好有人从桌宠发下一轮时会读到不含本轮回复的旧包。只登记清理水位，
            // 等新 bundle 成功写入后再按水位清理（见 runSyncTimedWakesToNativeOnce）。
            if (maxDeliveredAt > 0) {
                pendingNativeTurnsClearCutoff = Math.max(pendingNativeTurnsClearCutoff, maxDeliveredAt);
            }
        } finally {
            isReconcilingNativeWakes = false;
        }
        await syncPetHistoryToNative();
        return consumedAny;
    };

    const chained = reconcileNativeQueue.then(run, run);
    reconcileNativeQueue = chained.then(() => undefined, () => undefined);
    // 关键：原生合流并登记待清理水位后，在队列外触发 refresh（skipReconcile）。
    // pendingNativeTurns 由这次重建在新 bundle 成功落盘后按水位清理，避免出现「旧包还在、增量已清」的盲窗；
    // 同时彻底避免 reconcileNativeQueue 与 syncTimedWakesToNative 彼此互等死锁。
    return chained.then((consumed) => {
        if (consumed) {
            return syncTimedWakesToNative({ skipReconcile: true });
        }
    });
}

async function buildNativeRequestSpec(
    session: Parameters<typeof buildChatPromptMessages>[0],
    history: ChatMessage[],
    options?: Parameters<typeof buildChatPromptMessages>[2],
) {
    // 后台同步剧本绝不触发重排与联网下载，但允许秒读本地 media-store / 已缓存 GIF，避免底稿丢图
    // 同时跳过记忆电压回升（skipMemoryBoost），并复用同一轮内已算好的召回（syncRoundRecallMemo）
    const built = await buildChatPromptMessages(session, history, {
        ...options,
        skipMemoryRerank: true,
        skipRemoteVisionFetch: true,
        skipMemoryBoost: true,
        skipMemoryVectorRecall: true,
        ...(syncRoundRecallMemo ? { recallMemo: syncRoundRecallMemo } : {}),
    });
    const usesNativeTools = Boolean(built.toolsEnabled && nativeToolProtocolForConfig(built.config));
    const guardianTools = usesNativeTools
        ? getEnabledTools("chat").filter(t => t.source === "internal" && t.sourceId === PHONE_GUARDIAN_CAPABILITY_ID)
        : [];
    const guardianBundle = guardianTools.length > 0
        ? buildNativeChatTools(guardianTools, guardianTools.map(nativeToolSourceKey), {
            characterName: built.character.name,
            userName: built.userIdentity?.name ?? "用户",
        })
        : null;
    const payload = buildProviderRequest(
        built.config,
        built.preset,
        toLlmRequestMessages(built.llmMessages),
        {
            ...(guardianBundle?.definitions.length ? { tools: guardianBundle.definitions } : {}),
            splitBeforeMarker: "shortTermMemory-close",
        },
    );
    const streamEnabled = isSessionStreamingEnabled(session, true);
    const nativeMacroEngine = new MacroEngine(
        built.character.name || "",
        built.userIdentity?.name?.trim() || "用户",
    );
    const outputRegexRules = serializeOutputRegexRulesForNative(built.regexes, {
        macroEngine: nativeMacroEngine,
    });

    return {
        url: payload.url,
        headers: payload.headers,
        body: payload.body,
        providerKind: payload.providerKind,
        streamEnabled,
        ...(typeof payload.splitInsertIndex === "number" ? { pendingTurnsInsertIndex: payload.splitInsertIndex } : {}),
        ...(guardianBundle?.nameMap.size ? { toolNameMap: Object.fromEntries(guardianBundle.nameMap) } : {}),
        ...(built.preset?.online_thinking_enabled === true
            ? { onlineThinkingTag: built.preset.online_thinking_tag?.trim() || "thinking" }
            : {}),
        ...(built.preset?.strip_texts?.length ? { stripTexts: built.preset.strip_texts } : {}),
        ...(outputRegexRules.length ? { outputRegexRules } : {}),
    };
}

const yieldUiFrame = (): Promise<void> => new Promise((resolve) => {
    if (typeof document !== "undefined" && document.hidden) {
        resolve();
        return;
    }
    bgSetTimeout(resolve, 0);
});

/** 主聊天刚落库用户或 AI 消息时，立即向原生同步时间锚点与增量文本，防止切后台截断或低焦虑未重刷时拿旧快照重复答 */
export function notifyNativeMainChatMessageSaved(message?: ChatMessage | null): void {
    if (!isFloatCompanionNativeAvailable() || isReconcilingNativeWakes || !message?.sessionId) return;
    if (message.role !== "user" && message.role !== "assistant") return;
    if (
        message.mediaType === "tool_call"
        || message.mediaType === "tool_notice"
        || message.mediaType === "tool_result"
        || message.mediaType === "reading_discuss"
        || message.mediaType === "movie_discuss"
        || message.mediaType === "reading_note"
    ) {
        return;
    }
    const clean = (message.content || "").trim()
        || (message.mediaType === "sticker" ? `[表情包:${message.mediaData?.label || "表情"}]` : "")
        || (message.mediaType === "image" ? `[图片:${message.mediaData?.label || "图片"}]` : "");
    const ts = message.createdAt ? Date.parse(message.createdAt) : NaN;
    recordNativeMainChatTurn(
        message.sessionId,
        message.role,
        clean,
        Number.isFinite(ts) ? ts : Date.now(),
    );
}

let syncTimedWakesInFlight: Promise<void> | null = null;
let syncTimedWakesNeedsRerun = false;
let syncTimedWakesPendingSkipReconcile = false;
let lastSyncedBgBundleSig = "";
/** 已被合流吸收、等待新 nativeBgBundle 落盘后再清理的 pendingNativeTurns 时间水位 */
let pendingNativeTurnsClearCutoff = 0;
/** 当前这一轮原生包重建内共享的记忆召回缓存（syncTimedWakesToNative 串行执行，用完即弃） */
let syncRoundRecallMemo: Map<string, MemoryContextBundle | PalaceContextBundle> | null = null;

/** 将前端待触发的 TimedWake / FollowUp / IdleReconnect / 日程提醒 / 桌宠主动搭话 / 沉溺提醒模板同步给安卓原生后台（带互斥排队与让帧） */
export async function syncTimedWakesToNative(options?: { skipReconcile?: boolean }): Promise<void> {
    if (!isFloatCompanionNativeAvailable()) return;
    if (syncTimedWakesInFlight) {
        syncTimedWakesNeedsRerun = true;
        if (!options?.skipReconcile) syncTimedWakesPendingSkipReconcile = false;
        return syncTimedWakesInFlight;
    }

    syncTimedWakesPendingSkipReconcile = Boolean(options?.skipReconcile);
    syncTimedWakesInFlight = (async () => {
        do {
            syncTimedWakesNeedsRerun = false;
            const skipReconcile = syncTimedWakesPendingSkipReconcile;
            syncTimedWakesPendingSkipReconcile = false;
            await runSyncTimedWakesToNativeOnce({ skipReconcile });
        } while (syncTimedWakesNeedsRerun);
    })().finally(() => {
        syncTimedWakesInFlight = null;
    });

    return syncTimedWakesInFlight;
}

async function runSyncTimedWakesToNativeOnce(options?: { skipReconcile?: boolean }): Promise<void> {
    if (!isFloatCompanionNativeAvailable()) return;
    // 同一轮里同一会话会被多个模板复用（直聊/主动/沉溺…），共享召回结果可少跑几次向量请求
    syncRoundRecallMemo = new Map();
    try {
        // 先吸收原生后台尚未合流的对话与提醒，避免用未合流的旧历史重编译模板快照
        if (!options?.skipReconcile && !isReconcilingNativeWakes) {
            await reconcileNativeDeliveredWakes();
        }
        // 在读取任何会话历史之前先定格 bundleBuiltAt，确保编译期间新增的增量消息不会误清
        const bundleBuiltAt = Date.now();
        const chars = loadCharacters();
        const sessions = loadChatSessions();
        const charNameOf = (characterId: string) =>
            chars.find(ch => ch.id === characterId)?.name || "Char";

        type NativeTaskEntry = {
            id: string;
            kind: "timed_wake" | "follow_up" | "idle_reconnect" | "schedule_reminder";
            ruleId: string;
            sessionId: string;
            characterId: string;
            charName: string;
            fireAt: number;
            allowVision?: boolean;
            cooldownMs?: number;
            intervalMs?: number;
            bailoutTriggerKey?: string;
            requestSpec: Awaited<ReturnType<typeof buildNativeRequestSpec>>;
        };
        const petCfg = loadPetConfig();
        const tasks: NativeTaskEntry[] = [];
        const idleRuleIdsBySession: Record<string, string> = {};
        for (const r of loadIdleReconnectRules()) {
            if (r.sessionId && r.id) idleRuleIdsBySession[r.sessionId] = r.id;
        }

        // 1. TimedWake
        for (const s of loadTimedWakeSchedules()) {
            const sess = sessions.find(item => item.id === s.sessionId);
            if (!sess) continue;
            try {
                const msgs = loadChatMessages(s.sessionId, 200);
                const elapsedMin = Math.max(1, Math.round((s.fireAt - s.createdAt) / 60_000));
                const wakeTag = s.source === "user" ? "user_timed_wake" : "timed_wake";
                const spec = await buildNativeRequestSpec(sess, msgs, {
                    appTags: ["chat", "text", wakeTag],
                    timedWakeIntent: s.intent,
                    timedWakeElapsedMinutes: elapsedMin,
                });
                tasks.push({
                    id: `timedwake:${s.id}`,
                    kind: "timed_wake",
                    ruleId: s.id,
                    sessionId: s.sessionId,
                    characterId: s.characterId,
                    charName: charNameOf(s.characterId),
                    fireAt: s.fireAt,
                    bailoutTriggerKey: `timedwake:${s.id}`,
                    requestSpec: spec,
                });
                await yieldUiFrame();
            } catch (err) {
                console.warn("[FloatCompanion] build TimedWake spec failed:", err);
            }
        }

        // 2. FollowUp (read schedules once and reuse for IdleReconnect)
        const allFollowUpSchedules = loadAllFollowUpSchedules();
        for (const f of allFollowUpSchedules) {
            if (isFollowUpDisabledForSession(f.sessionId)) continue;
            const sess = sessions.find(item => item.id === f.sessionId);
            if (!sess) continue;
            try {
                const msgs = loadChatMessages(f.sessionId, 200);
                const count = f.count + 1;
                const spec = await buildNativeRequestSpec(sess, msgs, {
                    followUpCount: count,
                    followUpDelay: f.delaySec ?? 60,
                    appTags: ["chat", "text", "followup"],
                });
                tasks.push({
                    id: `followup:${f.sessionId}:${f.fireAt}`,
                    kind: "follow_up",
                    ruleId: f.sessionId,
                    sessionId: f.sessionId,
                    characterId: sess.contactId,
                    charName: charNameOf(sess.contactId),
                    fireAt: f.fireAt,
                    bailoutTriggerKey: `followup:${f.sessionId}:${count}`,
                    requestSpec: spec,
                });
                await yieldUiFrame();
            } catch (err) {
                console.warn("[FloatCompanion] build FollowUp spec failed:", err);
            }
        }

        // 3. IdleReconnect
        const followUpSessionIds = new Set(allFollowUpSchedules.map(item => item.sessionId));
        for (const rule of loadIdleReconnectRules()) {
            if (followUpSessionIds.has(rule.sessionId)) continue;
            const sess = sessions.find(item => item.id === rule.sessionId);
            if (!sess || sess.isGroup || sess.contactId !== rule.characterId) continue;
            const msgs = loadChatMessages(rule.sessionId, 200);
            const lastUser = [...msgs].reverse().find(m => m.role === "user");
            if (!lastUser) continue;
            const lastUserAt = new Date(lastUser.createdAt).getTime();
            const lastMsg = msgs[msgs.length - 1];
            const lastActivityAt = lastMsg?.createdAt ? new Date(lastMsg.createdAt).getTime() : lastUserAt;
            const idleAnchorAt = Number.isFinite(lastActivityAt) ? Math.max(lastUserAt, lastActivityAt) : lastUserAt;
            const effectiveConsecutive = rule.lastFiredAt && rule.lastFiredAt > lastUserAt ? rule.consecutiveCount : 0;
            if (effectiveConsecutive >= IDLE_RECONNECT_MAX_CONSECUTIVE) continue;

            const intervalMs = Math.max(1, rule.intervalMinutes) * 60_000;
            const nextDueAt = Math.max(
                idleAnchorAt + intervalMs,
                rule.lastFiredAt ? rule.lastFiredAt + intervalMs : 0,
                rule.suppressedUntil ?? 0,
            );
            try {
                const spec = await buildNativeRequestSpec(sess, msgs, {
                    appTags: ["chat", "text", "idle_wake"],
                    floatPetMode: true,
                    timedWakeElapsedMinutes: Math.max(1, rule.intervalMinutes),
                });
                tasks.push({
                    id: `idle:${rule.id}:${nextDueAt}`,
                    kind: "idle_reconnect",
                    ruleId: rule.id,
                    sessionId: rule.sessionId,
                    characterId: rule.characterId,
                    charName: charNameOf(rule.characterId),
                    fireAt: nextDueAt,
                    allowVision: Boolean(petCfg.allowVision),
                    cooldownMs: resolveIdleSharedCooldownMs(intervalMs),
                    intervalMs,
                    bailoutTriggerKey: `idle:${rule.id}:${effectiveConsecutive}`,
                    requestSpec: spec,
                });
                await yieldUiFrame();
            } catch (err) {
                console.warn("[FloatCompanion] build IdleReconnect spec failed:", err);
            }
        }

        // 3.5 ScheduleNote Reminders（本地前后台统一接管，不再走云端兜底）
        for (const note of loadScheduleNotes()) {
            if (note.done || note.firedAt || note.kind !== "reminder") continue;
            const atMs = new Date(note.at).getTime();
            if (!Number.isFinite(atMs)) continue;
            const sess = sessions.find(s => s.id === note.sessionId && s.contactId === note.characterId)
                || sessions.find(s => !s.isGroup && s.contactId === note.characterId);
            if (!sess || sess.isGroup) continue;
            try {
                const msgs = loadChatMessages(sess.id, 200);
                const ownerName = resolveNoteOwnerName(sess);
                const fireDate = new Date(Math.max(Date.now(), atMs));
                const spec = await buildNativeRequestSpec(sess, msgs, {
                    appTags: ["chat", "text", "schedule_reminder"],
                    scheduleReminderContext: buildReminderContext(note, fireDate, ownerName),
                });
                tasks.push({
                    id: `snote:${note.id}`,
                    kind: "schedule_reminder",
                    ruleId: note.id,
                    sessionId: sess.id,
                    characterId: note.characterId,
                    charName: charNameOf(note.characterId),
                    fireAt: atMs,
                    bailoutTriggerKey: `snote:${note.id}`,
                    requestSpec: spec,
                });
                await yieldUiFrame();
            } catch (err) {
                console.warn("[FloatCompanion] build ScheduleReminder spec failed:", err);
            }
        }

        // 4. 桌宠后台定时主动发起聊天 & 桌宠后台直聊模板 & 沉溺超时模板（分别匹配对应预设作用域）
        const petSess = resolvePetTargetSession();
        let petProactive: Record<string, unknown> | undefined;
        let petDirectChat: Record<string, unknown> | undefined;
        let indulgenceSpec: Record<string, unknown> | undefined;
        let petStickers: Record<string, { imageUrl?: string; emoji?: string }> | undefined;
        const needIndulgenceSpec = Boolean((loadCompanionRules().indulgenceApps?.length ?? 0) > 0);
        if (petSess && (petCfg.enabled || needIndulgenceSpec)) {
            try {
                const petMsgs = loadChatMessages(petSess.id, 200);
                const lastMsg = petMsgs[petMsgs.length - 1];
                const lastChatActivityAt = lastMsg?.createdAt ? new Date(lastMsg.createdAt).getTime() : Date.now();
                const needProactiveSpec = Boolean(petCfg.enabled && petCfg.proactiveEnabled !== false);
                const petDirectSpec = petCfg.enabled
                    ? await buildNativeRequestSpec(petSess, petMsgs, {
                        appTags: ["chat", "text"],
                        floatPetMode: true,
                    })
                    : null;
                if (petCfg.enabled) await yieldUiFrame();
                // 桌宠主动搭话关闭时跳过编译，减少每次后台同步的主线程开销
                const petProactiveSpec = needProactiveSpec
                    ? await buildNativeRequestSpec(petSess, petMsgs, {
                        appTags: ["chat", "text", "pet_proactive"],
                        floatPetMode: true,
                    })
                    : null;
                if (needProactiveSpec) await yieldUiFrame();
                const indulgenceRequestSpec = needIndulgenceSpec
                    ? await buildNativeRequestSpec(petSess, petMsgs, {
                        appTags: ["chat", "text", "indulgence_wake"],
                        floatPetMode: true,
                    })
                    : null;
                if (needIndulgenceSpec) await yieldUiFrame();
                const cName = charNameOf(petSess.contactId);
                const uName = resolveUserIdentity(petSess.contactId, "chat")?.name?.trim() || "你";
                if (petProactiveSpec) {
                    petProactive = {
                        enabled: true,
                        intervalMinutes: Math.max(1, petCfg.proactiveIntervalMinutes || 10),
                        lastChatActivityAt: Number.isFinite(lastChatActivityAt) ? lastChatActivityAt : Date.now(),
                        sessionId: petSess.id,
                        characterId: petSess.contactId,
                        charName: cName,
                        userName: uName,
                        allowVision: Boolean(petCfg.allowVision),
                        requestSpec: petProactiveSpec,
                    };
                }
                if (petDirectSpec) {
                    petDirectChat = {
                        sessionId: petSess.id,
                        characterId: petSess.contactId,
                        charName: cName,
                        userName: uName,
                        allowVision: Boolean(petCfg.allowVision),
                        requestSpec: petDirectSpec,
                    };
                }
                if (indulgenceRequestSpec) {
                    indulgenceSpec = {
                        sessionId: petSess.id,
                        characterId: petSess.contactId,
                        charName: cName,
                        userName: uName,
                        allowVision: Boolean(petCfg.allowVision),
                        requestSpec: indulgenceRequestSpec,
                    };
                }
                if (petCfg.enabled || needIndulgenceSpec) {
                    petStickers = await buildPetStickersMap(petSess.contactId);
                }
            } catch (err) {
                console.warn("[FloatCompanion] build PetProactive spec failed:", err);
            }
        }

        // 只做一次 JSON.stringify：去掉外层开头的 "{" 后直接拼 builtAt 落盘，省掉整份大包双倍序列化
        const bundleSig = JSON.stringify({
            tasks,
            idleRuleIdsBySession,
            ...(petProactive ? { petProactive } : {}),
            ...(petDirectChat ? { petDirectChat } : {}),
            ...(indulgenceSpec ? { indulgenceSpec } : {}),
            ...(petStickers ? { petStickers } : {}),
        });
        if (bundleSig !== lastSyncedBgBundleSig) {
            lastSyncedBgBundleSig = bundleSig;
            // 清空旧格式队列避免重复触发，由统一 nativeBgBundle 接管
            window.FloatCompanion!.saveNativeTimedWakesJson("[]");
            const payloadWithBuiltAt =
                bundleSig.length > 2
                    ? `{"builtAt":${bundleBuiltAt},${bundleSig.slice(1)}`
                    : `{"builtAt":${bundleBuiltAt}}`;
            window.FloatCompanion!.saveNativeBgBundleJson(payloadWithBuiltAt);
            clearNativeMainChatTailTurnsBefore(bundleBuiltAt);
            // 新包已落盘，此时清掉已被主聊天吸收的原生增量才安全；
            // 上限取 bundleBuiltAt：重编期间新产生的增量（createdAt >= bundleBuiltAt）必须留到下一轮。
            if (pendingNativeTurnsClearCutoff > 0 && !isReconcilingNativeWakes) {
                clearNativePendingTurnsBefore(Math.min(bundleBuiltAt, pendingNativeTurnsClearCutoff));
                pendingNativeTurnsClearCutoff = 0;
            }
        }

        // 保留旧 LLM 配置同步（兜底用）
        const apiConfigs = loadApiConfigs();
        const binding = loadBindingConfig();
        const activeCharId = petSess?.contactId || loadPetConfig().charId;
        const slot = activeCharId ? resolveBinding(binding, activeCharId, "chat") : undefined;
        const cfg = (slot?.apiConfigId ? apiConfigs.find(a => a.id === slot.apiConfigId) : undefined) || apiConfigs[0];
        if (cfg && cfg.baseUrl && cfg.defaultModel) {
            window.FloatCompanion!.saveLlmConfigJson(JSON.stringify({
                apiUrl: cfg.baseUrl,
                apiKey: cfg.apiKey || "",
                model: cfg.defaultModel,
            }));
        }
    } catch (e) {
        console.warn("[FloatCompanion] syncTimedWakesToNative failed:", e);
    } finally {
        syncRoundRecallMemo = null;
    }
}

export const syncNativeBackgroundTasks = syncTimedWakesToNative;

// ── 日程便签 ──────────────────────────────────────────────
// 到点后：瞬间/未来事件写一条一次性系统提示进聊天记录并归档；状态事件写「已结束」提示；
// 提醒事件走主动联系管线，让角色真的发一条关于这件事的消息。

const scheduleReminderFiringSet = new Set<string>();

/** 便签记的是「对方（user）」的日程：取会话里用户的显示名，用于在提示里标明归属。 */
function resolveNoteOwnerName(session: { contactId: string }): string {
    try {
        return resolveUserIdentity(session.contactId, "chat")?.name?.trim() || "对方";
    } catch {
        return "对方";
    }
}

function pollScheduleNotes(now: number) {
    const sweep = sweepScheduleNotes(new Date(now));
    const hasWork = sweep.instantNotices.length > 0 || sweep.stateNotices.length > 0 || sweep.reminders.length > 0;
    if (!hasWork) return;

    const sessions = loadChatSessions();
    // 便签记得的会话可能已被删除/替换，退回该角色的最新单聊会话
    const resolveSession = (note: ScheduleNote) => {
        const byId = sessions.find(s => s.id === note.sessionId);
        if (byId && byId.contactId === note.characterId) return byId;
        return sessions.find(s => !s.isGroup && s.contactId === note.characterId);
    };

    const instantIds = new Set(sweep.instantNotices.map(note => note.id));
    for (const note of [...sweep.instantNotices, ...sweep.stateNotices]) {
        const session = resolveSession(note);
        if (!session) continue;
        const ownerName = resolveNoteOwnerName(session);
        pushChatMessage({
            sessionId: session.id,
            role: "system",
            content: instantIds.has(note.id)
                ? buildInstantNoticeText(note, new Date(now), ownerName)
                : buildStateEndNoticeText(note, new Date(now), ownerName),
        });
    }

    for (const note of sweep.reminders) {
        if (scheduleReminderFiringSet.has(note.id)) continue;
        const session = resolveSession(note);
        if (!session || session.isGroup) continue;
        if (now < scheduledOutboxGraceUntil) continue;
        console.log(`[ScheduleNote] Firing reminder for session=${session.id}, title=${note.title}`);
        void fireScheduleReminder(note, session.id);
    }
}

function isForegroundChatGenerating(sessionId: string): boolean {
    try {
        const raw = kvGet(GENERATION_LOCK_PREFIX + sessionId);
        if (!raw) return false;
        const parsed = JSON.parse(raw) as { startedAt?: number };
        const startedAt = Number(parsed?.startedAt) || 0;
        return startedAt > 0 && Date.now() - startedAt < 5 * 60 * 1000;
    } catch {
        return false;
    }
}

async function fireScheduleReminder(note: ScheduleNote, sessionId: string) {
    scheduleReminderFiringSet.add(note.id);
    cancelBailoutKey(`snote:${note.id}`);
    let claimed = false;
    let succeeded = false;
    try {
        for (let attempt = 0; attempt < 30; attempt++) {
            if (isForegroundChatGenerating(sessionId) || backgroundGeneratingSessions.has(sessionId)) {
                await delay(2000);
                continue;
            }
            if (tryClaimNativeProactiveSlot(sessionId, "webview_schedule_reminder", 0)) {
                claimed = true;
                break;
            }
            await delay(2000);
        }
        if (!claimed) {
            console.warn(`[ScheduleNote] Skipped concurrent reminder after wait timeout: session=${sessionId}, title=${note.title}`);
            return;
        }
        const session = loadChatSessions().find(s => s.id === sessionId);
        if (!session) return;

        const latestMessages = loadChatMessages(session.id);
        backgroundGeneratingSessions.add(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        const rounds = await generateBackgroundCompletionRounds(session, latestMessages, {
            appTags: ["chat", "text", "schedule_reminder"],
            scheduleReminderContext: buildReminderContext(note, new Date(), resolveNoteOwnerName(session)),
        });

        if (isBackgroundGenerationCancelled(session.id)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        succeeded = true;

        if (hasVisible) scheduleFollowUp(session.id, 0, stateValues);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
    } catch (error: unknown) {
        if (isAbortError(error) || isBackgroundGenerationCancelled(sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId } }));
            return;
        }
        console.error("[ScheduleNote] reminder failed:", error);
        const message = error instanceof Error ? error.message : String(error);
        pushChatMessage({
            sessionId,
            role: "system",
            content: `⚠️ 日程提醒失败: ${message}`,
            // 报错仅用于界面提示，不进模型上下文
            mediaType: "tool_notice",
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId } }));
    } finally {
        if (claimed) releaseNativeProactiveSlot(sessionId, "webview_schedule_reminder", succeeded);
        backgroundGeneratingSessions.delete(sessionId);
        cancelledBackgroundSessions.delete(sessionId);
        scheduleReminderFiringSet.delete(note.id);
    }
}

function pollMenstrualPeriodCare(now: number) {
    if (now - lastPeriodCarePollAt < PERIOD_CARE_POLL_INTERVAL_MS) return;
    lastPeriodCarePollAt = now;

    const config = loadMenstrualConfig();
    if (!config.periodCareEnabled || config.periodCareCharacterIds.length === 0) return;

    const records = loadMenstrualRecords();
    const event = getMenstrualPeriodCareEvent(records, config);
    if (!event) return;

    const selectedIds = new Set(config.periodCareCharacterIds);
    const sessions = loadChatSessions()
        .filter(session => !session.isGroup && selectedIds.has(session.contactId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const latestSessionByCharacter = new Map<string, (typeof sessions)[number]>();
    for (const session of sessions) {
        if (!latestSessionByCharacter.has(session.contactId)) {
            latestSessionByCharacter.set(session.contactId, session);
        }
    }

    for (const characterId of selectedIds) {
        if (hasMenstrualPeriodCareTriggered(characterId, event.cycleKey)) continue;
        const session = latestSessionByCharacter.get(characterId);
        if (!session) continue;
        const firingKey = `${characterId}:${event.cycleKey}`;
        if (periodCareFiringSet.has(firingKey)) continue;
        console.log(`[PeriodCare] Firing now for session=${session.id}, cycle=${event.cycleKey}`);
        fireMenstrualPeriodCare({
            sessionId: session.id,
            characterId,
            event,
        });
    }
}

async function fireFollowUp(sched: { sessionId: string; count: number; delaySec?: number }) {
    if (sched.count >= MAX_FOLLOW_UPS) {
        clearFollowUpSchedule(sched.sessionId);
        return;
    }

    // 防御性检查：角色被禁用主动消息时（例如调度轮询时刚好切换了设置），不再触发
    if (isFollowUpDisabledForSession(sched.sessionId)) {
        clearFollowUpSchedule(sched.sessionId);
        return;
    }

    if (!tryClaimNativeProactiveSlot(sched.sessionId, "webview_follow_up", 0)) return;
    firingSet.add(sched.sessionId);
    clearFollowUpSchedule(sched.sessionId); // clear before firing
    let succeeded = false;

    try {
        const sessions = loadChatSessions();
        const session = sessions.find(s => s.id === sched.sessionId);
        if (!session) return;

        const latestMessages = loadChatMessages(session.id);

        const count = sched.count + 1;

        // Find the last user message timestamp to calculate silence duration
        const lastUserMsg = [...latestMessages].reverse().find(m => m.role === "user");
        const lastUserTime = lastUserMsg ? new Date(lastUserMsg.createdAt).getTime() : Date.now();

        // Build message list with follow-up round markers so AI knows its history
        const annotatedMessages: ChatMessage[] = [];
        let currentRound = 0;
        for (const msg of latestMessages) {
            // When we encounter a new follow-up round, insert a marker
            if (msg.role === "assistant" && msg.followUpIndex && msg.followUpIndex > currentRound) {
                currentRound = msg.followUpIndex;
                const markerTime = new Date(msg.createdAt).getTime();
                const silenceSec = Math.round((markerTime - lastUserTime) / 1000);
                annotatedMessages.push({
                    id: `_marker_${currentRound}_${Date.now()}`,
                    sessionId: session.id,
                    role: "user",
                    content: `[对方没有回复你的消息，距上次回复已过约${silenceSec}秒]`,
                    status: "sent",
                    createdAt: msg.createdAt,
                });
            }
            annotatedMessages.push(msg);
        }

        const nowMs = Date.now();
        const finalSilenceSec = Math.round((nowMs - lastUserTime) / 1000);
        const messagesWithHint: ChatMessage[] = [
            ...annotatedMessages,
            {
                id: `_silence_${nowMs}`,
                sessionId: session.id,
                role: "system",
                content: `[对方没有回复你的消息，距上次回复已过约${finalSilenceSec}秒]`,
                status: "sent",
                createdAt: new Date().toISOString(),
            },
        ];

        // Notify UI that follow-up generation is starting (typing indicator)
        console.log("[FollowUp] Dispatching followup-started for session:", session.id);
        backgroundGeneratingSessions.add(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        // 本地生成期间给本轮兜底预约续命：慢生成不会被服务端误判为"客户端已死"
        const stopBailoutHeartbeat = startBailoutHeartbeat(`followup:${session.id}:${count}`);
        let rounds: BackgroundCompletionRound[];
        try {
            rounds = await generateBackgroundCompletionRounds(
                session,
                messagesWithHint,
                { followUpCount: count, followUpDelay: sched.delaySec ?? 60, appTags: ["chat", "text", "followup"] },
            );
        } finally {
            stopBailoutHeartbeat();
        }

        // User sent a message while we were waiting for the API — discard result
        if (cancelledWhileFiring.has(sched.sessionId) || isBackgroundGenerationCancelled(sched.sessionId)) {
            console.log(`[FollowUp] Cancelled during API call, discarding result for session=${sched.sessionId}`);
            cancelledWhileFiring.delete(sched.sessionId);
            return;
        }

        const { hasVisible, newCount, stateValues } = await saveBackgroundCompletionRounds(rounds, session.id, sched.count, count, latestMessages);
        succeeded = true;
        console.log(`[FollowUp] Result: hasVisible=${hasVisible}, newCount=${newCount}`);

        // 本地已完成这一轮，撤销服务端对应的兜底预约（只撤本轮的精确键，
        // 不用前缀删，避免误删 scheduleFollowUp 马上要挂的下一轮）
        cancelFollowUpBailout(session.id, count);

        if (hasVisible && newCount < MAX_FOLLOW_UPS) {
            scheduleFollowUp(session.id, newCount, stateValues);
        }

        // Notify any mounted UI
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));

    } catch (error: unknown) {
        if (isAbortError(error) || cancelledWhileFiring.has(sched.sessionId) || isBackgroundGenerationCancelled(sched.sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
            return;
        }
        console.error(`[FollowUp] Error:`, error);
        const message = error instanceof Error ? error.message : String(error);
        pushChatMessage({
            sessionId: sched.sessionId,
            role: "system",
            content: `⚠️ 追发失败: ${message}`,
            // 报错仅用于界面提示，不进模型上下文
            mediaType: "tool_notice",
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
    } finally {
        releaseNativeProactiveSlot(sched.sessionId, "webview_follow_up", succeeded);
        backgroundGeneratingSessions.delete(sched.sessionId);
        cancelledBackgroundSessions.delete(sched.sessionId);
        firingSet.delete(sched.sessionId);
        cancelledWhileFiring.delete(sched.sessionId);
    }
}

// ── 冷场重连：用户长时间没消息 → 角色主动发一次（连发上限内可重复） ──

const idleReconnectFiringSet = new Set<string>();
let lastIdleReconnectPollAt = 0;
const IDLE_RECONNECT_POLL_INTERVAL_MS = 15_000;

/** 与原生桌宠主动搭话共用冷却窗口：至少 60 秒，不超过冷场间隔本身或桌宠间隔的一半（防止长间隔规则永远饿死） */
function resolveIdleSharedCooldownMs(intervalMs: number): number {
    const petCfg = loadPetConfig();
    const petIntervalMs = petCfg.enabled && petCfg.proactiveEnabled !== false
        ? Math.max(60_000, (petCfg.proactiveIntervalMinutes || 10) * 60_000)
        : 10 * 60_000;
    const sharedWindow = Math.max(60_000, Math.floor(petIntervalMs * 0.5));
    return Math.min(intervalMs, sharedWindow);
}

function pollIdleReconnect(now: number) {
    if (now - lastIdleReconnectPollAt < IDLE_RECONNECT_POLL_INTERVAL_MS) return;
    lastIdleReconnectPollAt = now;

    const rules = loadIdleReconnectRules();
    if (rules.length === 0) return;
    const followUpSessionIds = new Set(loadAllFollowUpSchedules().map(sched => sched.sessionId));

    for (const rule of rules) {
        if (idleReconnectFiringSet.has(rule.id)) continue;
        if (firingSet.has(rule.sessionId)) continue;
        // 追问链正在管这个会话时不叠加打扰
        if (followUpSessionIds.has(rule.sessionId)) continue;

        let messages = loadChatMessages(rule.sessionId, 80);
        let lastUser = [...messages].reverse().find(m => m.role === "user");
        if (!lastUser && messages.length === 80) {
            messages = loadChatMessages(rule.sessionId);
            lastUser = [...messages].reverse().find(m => m.role === "user");
        }
        if (!lastUser) continue;
        const lastUserAt = new Date(lastUser.createdAt).getTime();
        const lastMsg = messages[messages.length - 1];
        const lastActivityAt = lastMsg?.createdAt ? new Date(lastMsg.createdAt).getTime() : lastUserAt;
        const idleAnchorAt = Number.isFinite(lastActivityAt) ? Math.max(lastUserAt, lastActivityAt) : lastUserAt;

        const effectiveConsecutive = rule.lastFiredAt && rule.lastFiredAt > lastUserAt ? rule.consecutiveCount : 0;
        if (effectiveConsecutive >= IDLE_RECONNECT_MAX_CONSECUTIVE) continue;

        const intervalMs = Math.max(1, rule.intervalMinutes) * 60_000;
        const sharedCooldownMs = resolveIdleSharedCooldownMs(intervalMs);
        const lastSharedAt = getLastSharedProactiveAt(rule.sessionId);
        const nextDueAt = Math.max(
            idleAnchorAt + intervalMs,
            rule.lastFiredAt ? rule.lastFiredAt + intervalMs : 0,
            lastSharedAt > 0 ? lastSharedAt + sharedCooldownMs : 0,
            rule.suppressedUntil ?? 0,
        );
        if (now < nextDueAt) continue;
        if (now < scheduledOutboxGraceUntil) continue;
        if (isWithinPushQuietHours(now)) continue; // 安静时段本地也不打扰，出时段后自然触发

        console.log(`[IdleReconnect] Firing for session=${rule.sessionId}, idle=${Math.round((now - lastUserAt) / 60000)}min`);
        void fireIdleReconnect(rule, lastUserAt);
    }
}

async function fireIdleReconnect(rule: IdleReconnectRule, lastUserAt: number) {
    const intervalMs = Math.max(1, rule.intervalMinutes) * 60_000;
    const sharedCooldownMs = resolveIdleSharedCooldownMs(intervalMs);
    if (!tryClaimNativeProactiveSlot(rule.sessionId, "webview_idle_reconnect", sharedCooldownMs)) return;

    idleReconnectFiringSet.add(rule.id);
    let succeeded = false;
    try {
        const session = loadChatSessions().find(s => s.id === rule.sessionId);
        if (!session || session.isGroup || session.contactId !== rule.characterId) return;

        // 本地接手当前这次生成，先撤销服务端同规则排队任务；生成成功后才记连发次数。
        void cancelBailoutPrefix(`idle:${rule.id}:`);

        const latestMessages = loadChatMessages(session.id);
        const elapsedMinutes = Math.max(1, Math.round((Date.now() - lastUserAt) / 60000));

        backgroundGeneratingSessions.add(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            {
                appTags: ["chat", "text", "idle_wake"],
                timedWakeElapsedMinutes: elapsedMinutes,
            },
        );

        if (isBackgroundGenerationCancelled(session.id)) {
            const suppressed = suppressIdleReconnectUntil(rule.id, Date.now() + intervalMs);
            if (suppressed) void armIdleReconnectBailout(suppressed);
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        succeeded = true;
        markIdleReconnectFired(rule.id, Date.now());
        if (hasVisible) scheduleFollowUp(session.id, 0, stateValues);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));

        // 下一发（连发上限内）重新挂到服务端
        const refreshed = loadIdleReconnectRules().find(item => item.id === rule.id);
        if (refreshed) void armIdleReconnectBailout(refreshed);
    } catch (error: unknown) {
        if (isAbortError(error) || isBackgroundGenerationCancelled(rule.sessionId)) {
            const suppressed = suppressIdleReconnectUntil(rule.id, Date.now() + intervalMs);
            if (suppressed) void armIdleReconnectBailout(suppressed);
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: rule.sessionId } }));
            return;
        }
        console.error("[IdleReconnect] Error:", error);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: rule.sessionId } }));
    } finally {
        releaseNativeProactiveSlot(rule.sessionId, "webview_idle_reconnect", succeeded);
        backgroundGeneratingSessions.delete(rule.sessionId);
        cancelledBackgroundSessions.delete(rule.sessionId);
        idleReconnectFiringSet.delete(rule.id);
    }
}

async function fireTimedWake(sched: TimedWakeSchedule) {
    if (!tryClaimNativeProactiveSlot(sched.sessionId, "webview_timed_wake", 0)) return;
    timedWakeFiringSet.add(sched.id);
    removeTimedWakeSchedule(sched.id);
    // 本地接手触发：撤销服务端兜底预约（生成中被杀由发送保险单接管）
    cancelBailoutKey(`timedwake:${sched.id}`);
    let succeeded = false;

    try {
        const sessions = loadChatSessions();
        const session = sessions.find(s => s.id === sched.sessionId);
        if (!session || session.contactId !== sched.characterId) return;

        const latestMessages = loadChatMessages(session.id);
        const elapsedMinutes = resolveTimedWakeElapsedMinutes(sched, latestMessages, Date.now());

        console.log("[TimedWake] Dispatching followup-started for session:", session.id);
        backgroundGeneratingSessions.add(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        // 用户创建的定时只提供沉默时长语境；角色工具约的保留"你当时想着"视角。
        const wakeTag = sched.source === "user" ? "user_timed_wake" : "timed_wake";
        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            {
                appTags: ["chat", "text", wakeTag],
                timedWakeElapsedMinutes: elapsedMinutes,
                timedWakeIntent: sched.intent,
            },
        );

        if (isBackgroundGenerationCancelled(session.id)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        succeeded = true;
        console.log(`[TimedWake] Result: hasVisible=${hasVisible}`);

        if (hasVisible) {
            scheduleFollowUp(session.id, 0, stateValues);
        }

        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
    } catch (error: unknown) {
        if (isAbortError(error) || isBackgroundGenerationCancelled(sched.sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
            return;
        }
        console.error("[TimedWake] Error:", error);
        const failureLabel = sched.source === "user" ? "定时主动消息" : "稍后主动联系";
        const message = error instanceof Error ? error.message : String(error);
        pushChatMessage({
            sessionId: sched.sessionId,
            role: "system",
            content: `⚠️ ${failureLabel}失败: ${message}`,
            // 报错仅用于界面提示，不进模型上下文
            mediaType: "tool_notice",
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
    } finally {
        releaseNativeProactiveSlot(sched.sessionId, "webview_timed_wake", succeeded);
        backgroundGeneratingSessions.delete(sched.sessionId);
        cancelledBackgroundSessions.delete(sched.sessionId);
        timedWakeFiringSet.delete(sched.id);
    }
}

async function fireMenstrualPeriodCare(input: {
    sessionId: string;
    characterId: string;
    event: MenstrualPeriodCareEvent;
}) {
    const firingKey = `${input.characterId}:${input.event.cycleKey}`;
    periodCareFiringSet.add(firingKey);

    try {
        const sessions = loadChatSessions();
        const session = sessions.find(s => s.id === input.sessionId);
        if (!session || session.isGroup || session.contactId !== input.characterId) return;
        if (hasMenstrualPeriodCareTriggered(input.characterId, input.event.cycleKey)) return;

        const latestMessages = loadChatMessages(session.id);

        console.log("[PeriodCare] Dispatching followup-started for session:", session.id);
        backgroundGeneratingSessions.add(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            {
                appTags: ["chat", "text", "period_care"],
                periodCareContext: input.event.context,
            },
        );

        if (isBackgroundGenerationCancelled(session.id)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        saveMenstrualPeriodCareTrigger({
            characterId: input.characterId,
            sessionId: session.id,
            cycleKey: input.event.cycleKey,
        });
        cancelBailoutKey(`periodcare:${input.characterId}:${input.event.cycleKey}`);
        console.log(`[PeriodCare] Result: hasVisible=${hasVisible}`);

        if (hasVisible) {
            scheduleFollowUp(session.id, 0, stateValues);
        }

        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
    } catch (error: unknown) {
        if (isAbortError(error) || isBackgroundGenerationCancelled(input.sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: input.sessionId } }));
            return;
        }
        console.error("[PeriodCare] Error:", error);
        const message = error instanceof Error ? error.message : String(error);
        pushChatMessage({
            sessionId: input.sessionId,
            role: "system",
            content: `⚠️ 经期关心失败: ${message}`,
            // 报错仅用于界面提示，不进模型上下文
            mediaType: "tool_notice",
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: input.sessionId } }));
    } finally {
        backgroundGeneratingSessions.delete(input.sessionId);
        cancelledBackgroundSessions.delete(input.sessionId);
        periodCareFiringSet.delete(firingKey);
    }
}

// ── AI media action handler for follow-up context ──
// （现实桥的后台生成也复用它：收红包/收转账/收代付在后台同样真执行）

export function handleFollowUpMediaAction(
    actionType: string,
    sessionId: string,
    contextMessages: ChatMessage[],
) {
    const targetMediaType = actionType.includes("payment_request")
        ? "payment_request"
        : actionType.includes("red_packet") ? "red_packet" : "transfer";
    const targetMsg = [...contextMessages].reverse().find(
        m => m.role === "user" && m.mediaType === targetMediaType && m.mediaData?.status === "pending"
    );
    if (!targetMsg) return;

    const charName = resolveFollowUpSenderName(sessionId);
    const userName = "你";
    const responseBatchId = createResponseBatchId();

    let newStatus: "opened" | "received" | "declined" | "paid";
    let sysText: string;
    let rawResponseText: string;
    if (actionType === "accept_red_packet") {
        newStatus = "opened";
        sysText = `${charName}领取了${userName}的红包`;
        rawResponseText = `[${charName}领取了${userName}的红包]`;
    } else if (actionType === "decline_red_packet") {
        newStatus = "declined";
        sysText = `${charName}退回了${userName}的红包`;
        rawResponseText = `[${charName}退回了${userName}的红包]`;
    } else if (actionType === "accept_transfer") {
        newStatus = "received";
        sysText = `${charName}已收款`;
        rawResponseText = `[${charName}领取了${userName}的转账]`;
    } else if (actionType === "accept_payment_request") {
        newStatus = "paid";
        sysText = `${charName}接受了${userName}的代付请求`;
        rawResponseText = `[${charName}接受了${userName}的代付]`;
        settleShoppingPaymentRequest({
            orderId: targetMsg.mediaData?.shoppingOrderId,
            requestId: targetMsg.mediaData?.paymentRequestId,
            accepted: true,
            payerCharacterName: charName,
        });
    } else if (actionType === "decline_payment_request") {
        newStatus = "declined";
        sysText = `${charName}拒绝了${userName}的代付请求`;
        rawResponseText = `[${charName}拒绝了${userName}的代付]`;
        settleShoppingPaymentRequest({
            orderId: targetMsg.mediaData?.shoppingOrderId,
            requestId: targetMsg.mediaData?.paymentRequestId,
            accepted: false,
            payerCharacterName: charName,
        });
    } else {
        newStatus = "declined";
        sysText = `${charName}退回了${userName}的转账`;
        rawResponseText = `[${charName}退回了${userName}的转账]`;
    }

    if (targetMediaType === "payment_request") {
        updateMessageMediaData(targetMsg.id, {
            ...targetMsg.mediaData,
            status: newStatus,
            paymentResolvedAt: new Date().toISOString(),
            paymentPayerName: charName,
        });
    } else {
        updateMessageMediaStatus(targetMsg.id, newStatus as "opened" | "received" | "declined");
    }
    pushChatMessage({
        sessionId,
        role: "system",
        content: sysText,
        responseBatchId,
        rawResponseText,
    });
}

// ── Response parser (uses shared parseAIResponse) ──

function buildGeneratedFollowUpImageMessage(
    part: ParsedMessagePart,
): Pick<ChatMessage, "content" | "mediaType" | "mediaUrl" | "mediaData"> {
    const base = {
        content: part.content,
        mediaType: part.mediaType,
        mediaData: part.mediaData,
    };
    if (part.mediaType !== "image") return base;

    const description = part.mediaData?.label?.trim();
    if (!description) return base;

    // 生图不可用时不落 pending，直接按文字卡显示
    if (!isImageGenerationReady()) return base;

    return {
        ...base,
        mediaData: createPendingChatGeneratedImageData(part.mediaData, description),
    };
}

function canCarryFollowUpPanel(part: ParsedMessagePart): boolean {
    return part.mediaType !== "poke" && part.mediaType !== "group_admin_notice";
}

// 后台保存 AI 回复的统一实现：分条、状态栏/独白、拍一拍、来电、收红包类动作、
// 生图占位、横幅+系统弹窗、逐条弹出。追问/定时唤醒/经期关心/自定义APP/现实桥/
// 朋友圈动作标签都走这里；聊天室前台有自己的原生实现。
// options.senderCharacterId/senderName：群聊消息的发言角色（单聊不传）。
// options.silent：静默落账（离线推送回端合并用）——立即写入全部消息、立即派发事件，
// 不弹横幅/系统通知（推送在设备上已经弹过一遍了）。
export async function parseAndSaveResponse(
    rawText: string,
    sessionId: string,
    currentCount: number,
    followUpIndex: number | undefined,
    contextMessages: ChatMessage[],
    options?: {
        senderCharacterId?: string;
        senderName?: string;
        silent?: boolean;
        fromFloatPet?: boolean;
        responseBatchId?: string;
        /** 离线回端时沿用云端生成时间，避免多轮补账被“当前时间”打乱因果顺序。 */
        createdAt?: string;
        rawResponseText?: string;
        reasoningText?: string;
        /** 这轮回复实际触发过的快捷动作标记：按 insertAt 在原始位置落一对
         *  tool_call（标记原文，组装器原样进上下文、气泡隐藏）+ tool_notice
         *  （可见灰条），与小手机内直接调用快捷动作的显示一致 */
        shortcutMarker?: { text: string; insertAt: number; name: string };
    },
): Promise<{ hasVisible: boolean; newCount: number; stateValues: StateValue[] }> {
    const responseBatchId = options?.responseBatchId || createResponseBatchId();
    const fallbackThinking = !options?.reasoningText
        ? extractAndStripSessionThinking(rawText, sessionId)
        : null;
    const effectiveRawText = fallbackThinking ? fallbackThinking.cleanedText : rawText;
    const rawResponseText = options?.rawResponseText ?? effectiveRawText;
    const reasoningText = options?.reasoningText ?? fallbackThinking?.reasoningText;
    void contextMessages;
    const sessions = loadChatSessions();
    const sess = sessions.find(s => s.id === sessionId);
    const previousState = sess && !sess.isGroup ? getLatestCharacterStateValues(sess.contactId) : [];

    const { parts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(effectiveRawText, previousState);

    // 自定义状态栏渲染戳：追发/屏幕速聊/离线回传落库的消息此前从不盖
    // statusRegionMode，custom 模式下 [状态栏] 原文被当 markdown 渲染成一坨
    // "掉格式"（只有正常聊天路径盖了戳）。与 chat-room 一致：按当前会话配置盖。
    const statusRegionMode = statusPanel && isCustomStatusRegionActive(getStatusRegionConfig(sessionId))
        ? ("custom" as const)
        : undefined;

    // Detect call triggers and AI media actions, filter them out (not stored as messages)
    let triggerCall: "voice" | "video" | undefined;
    const charName = resolveFollowUpSenderName(sessionId);

    // 快捷动作配对消息：tool_call 存标记原文（组装器不跳过，历史上下文与模型当初
    // 的输出一致），tool_notice 是用户可见的灰条。按 insertAt 用游标扫描把配对
    // 插回标记原来所在的分条位置，不挪到末尾；找不到对应位置时兜底放在最后。
    const shortcutMarker = options?.shortcutMarker;
    const findShortcutMarkerPartIdx = (parts: ParsedMessagePart[]): number => {
        if (!shortcutMarker) return -1;
        let cursor = 0;
        for (let i = 0; i < parts.length; i++) {
            const probe = (parts[i].content || "").trim();
            const at = probe ? rawText.indexOf(probe, cursor) : -1;
            if (at >= 0) {
                if (at >= shortcutMarker.insertAt) return i;
                cursor = at + probe.length;
            }
        }
        return parts.length;
    };

    const filteredParts: ParsedMessagePart[] = [];
    for (const p of parts) {
        if (p.mediaType === "voice_call") { triggerCall = "voice"; continue; }
        if (p.mediaType === "video_call") { triggerCall = "video"; continue; }
        // 「丢弃角色输出的无效表情包」开关（主动消息路径）
        if (p.mediaType === "sticker" && sess?.discardInvalidStickers === true) {
            const senderIds = sess.isGroup ? (sess.participantIds ?? []) : [sess.contactId];
            if (!isKnownStickerLabel(p.mediaData?.label || "", senderIds)) continue;
        }
        if (p.mediaType === "accept_red_packet" || p.mediaType === "decline_red_packet"
            || p.mediaType === "accept_transfer" || p.mediaType === "decline_transfer"
            || p.mediaType === "accept_payment_request" || p.mediaType === "decline_payment_request") {
            handleFollowUpMediaAction(p.mediaType, sessionId, contextMessages);
            continue;
        }
        if (p.mediaType === "poke") {
            const pokeSender = (p.mediaData?.pokeSender === "我" ? charName : p.mediaData?.pokeSender) || charName;
            const pokeTarget = p.mediaData?.pokeTarget || "你";
            filteredParts.push({
                content: `${pokeSender} 拍了拍 ${pokeTarget}`,
                mediaType: "poke",
                mediaData: { pokeSender, pokeTarget },
            });
            continue;
        }
        filteredParts.push(p);
    }

    // Save call trigger as system message (persists even when user is not in chat room)
    if (triggerCall) {
        const callLabel = triggerCall === "voice" ? "语音通话" : "视频通话";
        pushChatMessage({
            sessionId,
            role: "system",
            content: `[我发起了${callLabel}]`,
            createdAt: options?.createdAt,
            responseBatchId: createResponseBatchId(),
            rawResponseText: `[我发起了${callLabel}]`,
        });
    }

    if (filteredParts.length === 0) {
        if (statusPanel || innerMonologue || reasoningText) {
            pushChatMessage({
                sessionId,
                role: "assistant",
                content: "",
                createdAt: options?.createdAt,
                responseBatchId,
                rawResponseText,
                statusPanel,
                statusRegionMode,
                innerMonologue,
                reasoningText,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
                ...(followUpIndex ? { followUpIndex } : {}),
            });
        }
        if (shortcutMarker) {
            const baseMs = options?.createdAt ? Date.parse(options.createdAt) : NaN;
            pushChatMessage({
                sessionId,
                role: "assistant",
                content: shortcutMarker.text,
                createdAt: Number.isFinite(baseMs) ? new Date(baseMs + 1).toISOString() : undefined,
                mediaType: "tool_call",
                responseBatchId,
                senderCharacterId: options?.senderCharacterId,
                senderName: options?.senderName,
            });
            pushChatMessage({
                sessionId,
                role: "system",
                content: `发出快捷动作「${shortcutMarker.name}」`,
                createdAt: Number.isFinite(baseMs) ? new Date(baseMs + 2).toISOString() : undefined,
                mediaType: "tool_notice",
            });
        }
        // Emit call trigger event for chat-room to pick up
        if (triggerCall && typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("ai-call-trigger", { detail: { sessionId, type: triggerCall } }));
        }
        return { hasVisible: false, newCount: MAX_FOLLOW_UPS, stateValues };
    }

    const savedMessages: ChatMessage[] = [];
    const imageReplacementTasks: Promise<unknown>[] = [];
    let metaIdx = filteredParts.findIndex(canCarryFollowUpPanel);
    if (metaIdx === -1 && (statusPanel || innerMonologue || reasoningText || stateValues.length > 0)) {
        filteredParts.push({ content: "" });
        metaIdx = filteredParts.length - 1;
    }
    const markerPartIdx = findShortcutMarkerPartIdx(filteredParts);
    // 时间戳按落库顺序递增（配对消息插在中间时也保持因果顺序）
    let timeSeq = 0;
    const nextCreatedAt = (): string | undefined => {
        const sourceCreatedAt = options?.createdAt ? Date.parse(options.createdAt) : NaN;
        const seq = timeSeq++;
        return Number.isFinite(sourceCreatedAt) ? new Date(sourceCreatedAt + seq).toISOString() : undefined;
    };
    const saveShortcutMarkerPair = () => {
        if (!shortcutMarker) return;
        savedMessages.push(pushChatMessage({
            sessionId,
            role: "assistant",
            content: shortcutMarker.text,
            createdAt: nextCreatedAt(),
            mediaType: "tool_call",
            responseBatchId,
            senderCharacterId: options?.senderCharacterId,
            senderName: options?.senderName,
        }));
        savedMessages.push(pushChatMessage({
            sessionId,
            role: "system",
            content: `发出快捷动作「${shortcutMarker.name}」`,
            createdAt: nextCreatedAt(),
            mediaType: "tool_notice",
        }));
    };
    for (let i = 0; i < filteredParts.length; i++) {
        if (i === markerPartIdx) saveShortcutMarkerPair();
        const generatedPart = buildGeneratedFollowUpImageMessage(filteredParts[i]);
        const createdAt = nextCreatedAt();
        const saved = pushChatMessage({
            sessionId,
            role: "assistant",
            content: generatedPart.content,
            createdAt,
            mediaType: generatedPart.mediaType,
            mediaUrl: generatedPart.mediaUrl,
            mediaData: options?.fromFloatPet
                ? { ...(generatedPart.mediaData || {}), fromFloatPet: true }
                : generatedPart.mediaData,
            responseBatchId,
            rawResponseText,
            statusPanel: i === metaIdx && statusPanel ? statusPanel : undefined,
            statusRegionMode: i === metaIdx && statusPanel ? statusRegionMode : undefined,
            innerMonologue: i === metaIdx && innerMonologue ? innerMonologue : undefined,
            reasoningText: i === metaIdx ? reasoningText : undefined,
            stateValues: i === metaIdx && stateValues.length > 0 ? stateValues : undefined,
            freshStateValues: i === metaIdx ? freshStateValues : undefined,
            senderCharacterId: options?.senderCharacterId,
            senderName: options?.senderName,
            ...(followUpIndex ? { followUpIndex } : {}),
        });
        if (isPendingChatGeneratedImageMessage(saved)) {
            imageReplacementTasks.push(
                generateAndApplyChatGeneratedImage(saved, sess?.contactId)
                    .catch(error => {
                        console.warn("[FollowUp] Image generation failed:", error);
                        return null;
                    }),
            );
        }
        savedMessages.push(saved);
    }
    if (markerPartIdx >= filteredParts.length) saveShortcutMarkerPair();

    await dispatchBackgroundMessagesOneByOne(sessionId, savedMessages, options?.silent === true);
    if (savedMessages.length > 0 && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
    }
    if (imageReplacementTasks.length > 0) {
        await Promise.allSettled(imageReplacementTasks);
    }

    // 与聊天室前台切后台时同节奏的双通道提醒：横幅 + 系统弹窗成对、
    // 按 800ms 逐条发（与气泡逐条弹出同拍；Worker 定时器保证后台锁屏也按节奏到达）
    // 静默模式（回端合并）不再重复提醒——系统推送已经弹过了
    if (filteredParts.length > 0 && options?.silent !== true) {
        const isGroup = sess?.isGroup === true;
        const avatar = isGroup
            ? (options?.senderCharacterId
                ? loadCharacters().find(c => c.id === options.senderCharacterId)?.avatar || null
                : null)
            : (sess ? loadCharacters().find(c => c.id === sess.contactId)?.avatar || null : null);
        const bodyPrefix = isGroup && options?.senderName ? `${options.senderName}: ` : "";
        const partBody = (part: ParsedMessagePart) => bodyPrefix + ((part.content || "").trim()
            || (part.mediaType === "image" && part.mediaData?.label ? `发了一张照片: ${part.mediaData.label}` : "发来一条消息"));
        if (typeof document !== "undefined" && document.hidden) {
            showNativeBackgroundChatNotification(charName, partBody(filteredParts[0]).slice(0, 80));
        }
        const { sendBrowserNotification } = await import("./browser-notification");
        filteredParts.forEach((part, index) => {
            bgSetTimeout(() => {
                dispatchChatMessageNotice({
                    sessionId,
                    senderName: charName,
                    body: partBody(part).slice(0, 80),
                    avatar,
                    ...(isGroup ? { isGroup: true } : {}),
                });
                sendBrowserNotification(charName, { body: partBody(part).slice(0, 60), icon: avatar || undefined });
            }, index * BACKGROUND_MESSAGE_STAGGER_MS);
        });
    }

    // Emit call trigger event for chat-room to pick up
    if (triggerCall && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("ai-call-trigger", { detail: { sessionId, type: triggerCall } }));
    }

    return { hasVisible: true, newCount: currentCount + 1, stateValues };
}

function resolvePetTargetSession() {
    const sessions = loadChatSessions().filter(s => !s.isGroup);
    if (sessions.length === 0) return null;
    const cfg = loadPetConfig();
    if (cfg.charId) {
        const matched = sessions.find(s => s.contactId === cfg.charId);
        if (matched) return matched;
    }
    return sessions.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))[0];
}

let petDirectChatQueue: Promise<void> = Promise.resolve();

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(blob);
    });
}

const MAX_PET_IMAGE_CACHE = 32;
const petImageDataUrlCache = new Map<string, string>();
let lastSyncedPetHistorySig = "";

async function resolvePetImageUrl(rawUrl: string): Promise<string> {
    const u = (rawUrl || "").trim();
    if (!u) return "";
    if (isMediaStoreRef(u)) {
        const cached = petImageDataUrlCache.get(u);
        if (cached) {
            petImageDataUrlCache.delete(u);
            petImageDataUrlCache.set(u, cached);
            return cached;
        }
        try {
            const entry = await loadMediaBlob(u);
            if (entry?.blob && entry.blob.size <= 3.5 * 1024 * 1024) {
                const dataUrl = await blobToDataUrl(entry.blob);
                petImageDataUrlCache.set(u, dataUrl);
                while (petImageDataUrlCache.size > MAX_PET_IMAGE_CACHE) {
                    const oldest = petImageDataUrlCache.keys().next().value;
                    if (oldest === undefined) break;
                    petImageDataUrlCache.delete(oldest);
                }
                return dataUrl;
            }
        } catch {
            return "";
        }
        return "";
    }
    if (u.startsWith("/") && typeof window !== "undefined") {
        return `${window.location.origin}${u}`;
    }
    return u;
}

async function buildMessageBubbleForPet(msg: ChatMessage, characterId?: string): Promise<PetBubbleItem | null> {
    const isUser = msg.role === "user";
    if (msg.mediaType === "sticker") {
        const directUrl = (msg.mediaData?.stickerUrl || msg.mediaUrl || "").trim();
        let resolvedUrl = directUrl ? await resolvePetImageUrl(directUrl) : "";
        if (!resolvedUrl && msg.mediaData?.stickerAssetId) {
            const assetData = await resolveCustomStickerUrl(msg.mediaData.stickerAssetId).catch(() => null);
            if (assetData) resolvedUrl = assetData;
        }
        let emoji = "";
        const label = (msg.mediaData?.label || "").trim();

        if (!resolvedUrl && label) {
            if (characterId) {
                const custom = findCustomStickerByName(characterId, label);
                if (custom?.externalUrl) {
                    resolvedUrl = await resolvePetImageUrl(custom.externalUrl);
                } else if (custom?.assetId) {
                    const assetData = await resolveCustomStickerUrl(custom.assetId).catch(() => null);
                    if (assetData) resolvedUrl = assetData;
                }
            }
            if (!resolvedUrl) {
                const builtin = findStickerByName(label);
                if (builtin?.stickerUrl) {
                    resolvedUrl = await resolvePetImageUrl(builtin.stickerUrl);
                } else if (builtin?.emoji) {
                    emoji = builtin.emoji;
                }
            }
        }
        if (resolvedUrl) return toPetBubbleItem(isUser, "", resolvedUrl);
        if (emoji) return toPetBubbleItem(isUser, "", undefined, emoji);
        return toPetBubbleItem(isUser, label ? `[${label}]` : "[表情]");
    }

    if (msg.mediaType === "image") {
        if (msg.mediaData?.petScreenCapture) {
            const text = (msg.content || "").trim();
            return toPetBubbleItem(isUser, text ? `${text} · 📷` : "[桌宠屏幕截图]");
        }
        const imgUrl = msg.mediaUrl ? await resolvePetImageUrl(msg.mediaUrl) : "";
        const caption = (msg.content || "").trim() || (imgUrl ? "" : `[照片${msg.mediaData?.label ? `: ${msg.mediaData.label}` : ""}]`);
        return toPetBubbleItem(isUser, caption, imgUrl || undefined);
    }

    const text = (msg.content || "").trim() || (msg.mediaData?.label ? `[${msg.mediaData.label}]` : "");
    return toPetBubbleItem(isUser, text);
}

let cachedPetStickersSig = "";
let cachedPetStickersMap: Record<string, { imageUrl?: string; emoji?: string }> | null = null;

/** 构造给原生后台拆条器使用的表情包映射表（带签名缓存 + 内置 Emoji），避免每次同步重复读取 IndexedDB */
async function buildPetStickersMap(characterId?: string): Promise<Record<string, { imageUrl?: string; emoji?: string }>> {
    const customList = characterId ? loadCustomStickers(characterId) : [];
    const originKey = typeof window !== "undefined" ? window.location.origin : "";
    const sig = `${characterId || ""}|${originKey}|${customList.map(item => `${item.id}:${item.name}:${item.externalUrl || item.assetId || ""}`).join(",")}`;
    if (cachedPetStickersMap && cachedPetStickersSig === sig) {
        return cachedPetStickersMap;
    }

    const map: Record<string, { imageUrl?: string; emoji?: string }> = {};
    for (const pack of STICKER_PACKS) {
        for (const s of pack.stickers) {
            const url = s.stickerUrl ? await resolvePetImageUrl(s.stickerUrl) : "";
            map[s.name] = url ? { imageUrl: url } : { emoji: s.emoji };
        }
    }
    if (!characterId) {
        cachedPetStickersSig = sig;
        cachedPetStickersMap = map;
        return map;
    }

    let totalDataBytes = 0;
    const MAX_STICKER_BUNDLE_BYTES = 1.5 * 1024 * 1024;
    for (const item of customList) {
        const name = (item.name || "").trim();
        if (!name) continue;
        if (item.externalUrl) {
            const abs = await resolvePetImageUrl(item.externalUrl);
            if (abs) map[name] = { imageUrl: abs };
            continue;
        }
        if (item.assetId && totalDataBytes < MAX_STICKER_BUNDLE_BYTES) {
            const dataUrl = await resolveCustomStickerUrl(item.assetId).catch(() => null);
            if (dataUrl && dataUrl.length <= 400_000) {
                totalDataBytes += dataUrl.length;
                map[name] = { imageUrl: dataUrl };
            }
        }
    }
    cachedPetStickersSig = sig;
    cachedPetStickersMap = map;
    return map;
}

let petHistorySyncSeq = 0;

/** 将主聊天室最近几条干净消息同步到桌宠原生气泡，保持两端一致（含表情包真图/Emoji解析） */
export async function syncPetHistoryToNative(): Promise<void> {
    if (!isFloatCompanionNativeAvailable() || isReconcilingNativeWakes) return;
    const session = resolvePetTargetSession();
    if (!session) return;
    const mySeq = ++petHistorySyncSeq;
    try {
        const recent = loadChatMessages(session.id, 60)
            .filter(m =>
                (m.role === "user" || m.role === "assistant")
                && m.mediaType !== "tool_call"
                && m.mediaType !== "tool_notice"
            )
            .slice(-16);
        const sig = `${session.id}|${recent.map(m => `${m.id}:${m.content?.length ?? 0}:${m.mediaUrl || ""}`).join(",")}`;
        if (sig === lastSyncedPetHistorySig) return;
        const bubbles: PetBubbleItem[] = [];
        for (const msg of recent) {
            const item = await buildMessageBubbleForPet(msg, session.contactId);
            if (mySeq !== petHistorySyncSeq) return;
            if (item) bubbles.push(item);
        }
        if (mySeq !== petHistorySyncSeq) return;
        lastSyncedPetHistorySig = sig;
        window.FloatCompanion?.syncPetHistoryJson(JSON.stringify(bubbles));
    } catch (e) {
        console.warn("[FloatPet] syncPetHistoryToNative failed:", e);
    }
}

/** 退出 Float 前台后，用户在桌宠悬浮直聊窗发消息时调用：存入主聊天室并生成回复推回桌宠 */
export function handleFloatPetDirectChat(userText: string, includeScreen: boolean): Promise<void> {
    const run = async () => {
        const trimmed = userText.trim();
        if (!trimmed) return;
        const session = resolvePetTargetSession();
        if (!session) {
            window.FloatCompanion?.sendPetReplyBubblesJson(JSON.stringify([
                { isUser: false, original: "请先在 Float 小手机里开启至少一个角色聊天哦~" },
            ]));
            return;
        }

        try {
            // 先吸收切出期间原生桌宠积累的对话，确保网页端接管续聊时上下文完整
            if (!isReconcilingNativeWakes) {
                await reconcileNativeDeliveredWakes();
            }
            // 取消当前会话未触发的主动追发/静默重连，防止回消息同时“打架”
            cancelFollowUp(session.id);

            const cfg = loadPetConfig();
            let imageDataUrl: string | undefined;
            let savedScreenRef: string | undefined;
            if (includeScreen && cfg.allowVision) {
                const shot = await takeRealPhoneScreenshot();
                if (shot.ok && shot.dataUrl) {
                    imageDataUrl = shot.dataUrl;
                    if (shot.dataUrl.startsWith("data:image/")) {
                        const b64 = shot.dataUrl.split(";base64,")[1];
                        const mime = shot.dataUrl.slice(5, shot.dataUrl.indexOf(";"));
                        if (b64) {
                            try {
                                const stored = await storeMediaBase64(b64, mime || "image/jpeg");
                                savedScreenRef = stored.ref;
                            } catch { /* fallback to attachedImages */ }
                        }
                    }
                }
            }

            // 桌宠直聊截屏与用户消息强绑定落库：主聊天展示折叠卡片、多轮对话与记忆总结都能精准对应画面
            const userMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: trimmed,
                ...(savedScreenRef ? {
                    mediaType: "image" as const,
                    mediaUrl: savedScreenRef,
                    mediaData: { label: "桌宠屏幕截图", petScreenCapture: true, fromFloatPet: true },
                } : {
                    mediaData: { fromFloatPet: true },
                }),
            });
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("followup-message-saved", {
                    detail: { sessionId: session.id, message: userMsg },
                }));
            }
            await syncPetHistoryToNative();

            appendCompanionLog("pet_chat", `桌宠直聊：「${trimmed.slice(0, 24)}」`);
            const latestMessages = loadChatMessages(session.id);
            const beforeIds = new Set(latestMessages.slice(-60).map(m => m.id));

            const rounds = await generateBackgroundCompletionRounds(session, latestMessages, {
                appTags: ["chat", "text"],
                floatPetMode: true,
                ...(!savedScreenRef && imageDataUrl ? {
                    attachedImages: [imageDataUrl],
                    attachedImageLabel: "桌宠屏幕截图",
                } : {}),
            });

            const { hasVisible } = await saveBackgroundCompletionRounds(
                rounds,
                session.id,
                latestMessages.length,
                undefined,
                latestMessages,
                { silent: true, fromFloatPet: true },
            );

            // 先从主聊天存储全量对齐桌宠历史，再派发冒泡（面板已展开时不重复追加气泡）
            await syncPetHistoryToNative();
            void syncTimedWakesToNative();
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("chat-messages-updated", {
                    detail: { sessionId: session.id },
                }));
            }

            // 读取实际落库的助手消息，拆分为独立气泡与双语/表情包结构推回桌宠
            const afterMessages = loadChatMessages(session.id, 60);
            const addedAssistant = afterMessages.filter(m =>
                !beforeIds.has(m.id)
                && m.role === "assistant"
                && m.mediaType !== "tool_call"
                && m.mediaType !== "tool_notice"
            );
            const bubbles: PetBubbleItem[] = [];
            for (const msg of addedAssistant) {
                const item = await buildMessageBubbleForPet(msg, session.contactId);
                if (item) bubbles.push(item);
            }

            if (bubbles.length > 0) {
                window.FloatCompanion?.sendPetReplyBubblesJson(JSON.stringify(bubbles));
            } else if (!hasVisible) {
                const emptyTip = "刚才模型返回了空内容，这条消息没能生成有效回复，请再试一次。";
                pushBackgroundErrorNotice(session.id, "桌宠回复失败", emptyTip);
                window.FloatCompanion?.sendPetReplyBubblesJson(JSON.stringify([
                    { isUser: false, original: `（${emptyTip}）` },
                ]));
            }
        } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const shortMsg = rawMsg.trim().slice(0, 100) || "网络或接口异常";
            console.error("[FloatPet] direct chat failed:", err);
            appendCompanionLog("pet_chat", `桌宠直聊失败：${shortMsg}`);
            pushBackgroundErrorNotice(
                session.id,
                "桌宠回复失败",
                `刚才网络波动或模型接口报错（${shortMsg}），消息没能发回来，可以检查网络后重试。`,
            );
            window.FloatCompanion?.sendPetReplyBubblesJson(JSON.stringify([
                { isUser: false, original: `刚才网络或模型开小差了（${shortMsg}），再试一次吧~` },
            ]));
        }
    };

    petDirectChatQueue = petDirectChatQueue.then(run, run);
    return petDirectChatQueue;
}

/** 沉溺应用停留超时，由原生心跳踢醒 AI 组织一句温柔提醒并冒泡 */
export async function handleFloatIndulgenceTimeout(appLabel: string, stayMinutes: number): Promise<void> {
    const session = resolvePetTargetSession();
    if (!session) return;
    try {
        // 先合流安卓原生桌宠增量对话，避免网页端敲门召回漏掉桌宠小窗刚聊过的内容
        if (!isReconcilingNativeWakes) {
            await reconcileNativeDeliveredWakes();
        }
        appendCompanionLog("timeout", `在「${appLabel}」停留 ${stayMinutes} 分钟，触发桌宠提醒`);
        const latestMessages = loadChatMessages(session.id);
        const beforeIds = new Set(latestMessages.slice(-60).map(m => m.id));
        const userName = resolveUserIdentity(session.contactId, "chat")?.name?.trim() || "你";
        const rounds = await generateBackgroundCompletionRounds(session, latestMessages, {
            appTags: ["chat", "text", "indulgence_wake"],
            floatPetMode: true,
            timedWakeElapsedMinutes: stayMinutes,
            timedWakeIntent: `${userName}已经在「${appLabel}」连续停留了 ${stayMinutes} 分钟，请结合人设温柔自然地提醒或关心一下（简短 1-2 句即可）。`,
        });
        await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            latestMessages.length,
            undefined,
            latestMessages,
            { silent: true, fromFloatPet: true },
        );
        const addedAssistant = loadChatMessages(session.id, 60).filter(m =>
            !beforeIds.has(m.id)
            && m.role === "assistant"
            && m.mediaType !== "tool_call"
            && m.mediaType !== "tool_notice"
        );
        const bubbles: PetBubbleItem[] = [];
        for (const msg of addedAssistant) {
            const item = await buildMessageBubbleForPet(msg, session.contactId);
            if (item) bubbles.push(item);
        }
        if (bubbles.length > 0) {
            window.FloatCompanion?.sendPetReplyBubblesJson(JSON.stringify(bubbles));
        }
    } catch (err) {
        console.warn("[FloatPet] indulgence timeout reply failed:", err);
    }
}
