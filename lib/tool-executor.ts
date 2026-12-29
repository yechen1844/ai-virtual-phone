import type {
    CompositeToolConfig,
    CompositeToolPackageConfig,
    CompositeToolStep,
    InternalCapabilityConfig,
    RestToolConfig,
    RestToolPackageConfig,
    McpServerConfig,
} from "./settings-types";
import {
    loadCompositeTools,
    loadCompositeToolPackages,
    loadRestTools,
    loadRestToolPackages,
    loadMcpServers,
    saveCompositeTools,
    saveCompositeToolPackages,
    saveMcpServers,
    saveRestTools,
    saveRestToolPackages,
    expandToolNameMacros,
    toolNameMatches,
} from "./tool-storage";
import { executeCustomAppToolCall } from "./custom-app-tool-runtime";
import { characterWorkspace, agentComputerRequest, isAgentComputerConfigured } from "./agent-computer";
import { AGENT_COMPUTER_CAPABILITY_ID, CALENDAR_MANAGEMENT_CAPABILITY_ID, LOCAL_DATA_LIBRARY_CAPABILITY_ID, MEMORY_WRITE_CAPABILITY_ID, MUSIC_CONTROL_CAPABILITY_ID, NOTE_WALL_CAPABILITY_ID, PHONE_GUARDIAN_CAPABILITY_ID, REALITY_BRIDGE_CAPABILITY_ID, ROAM_AUTONOMOUS_CAPABILITY_ID, ROAM_TRAIL_CAPABILITY_ID, SCHEDULE_NOTE_CAPABILITY_ID, SEND_FILE_CAPABILITY_ID, TIMED_WAKE_CAPABILITY_ID, TOOLBOX_MANAGEMENT_CAPABILITY_ID, getInternalCapability } from "./internal-capability-storage";
import { loadChatSessions, pushChatMessage } from "./chat-storage";
import {
    appendRoamTrailEntry,
    getRoamPlatformLabel,
    queryRoamSavedNotes,
    searchRoamTrailEntriesPaged,
    type RoamTrailNoteRef,
    type RoamTrailOrigin,
} from "./roam-trail-storage";
import {
    favoriteXhsLiteNote,
    getCachedXhsLiteNote,
    getXhsLiteDetail,
    likeXhsLiteNote,
    listXhsLiteFeeds,
    loadXhsLiteConfig,
    searchXhsLiteNotes,
    type XhsLiteNoteSummary,
} from "./xhs-lite/client";
import { appendCompanionLog, getActiveAppLocks, getInstalledApps, getRealPhoneState, getTodayAppUsage, getTodaySteps, inspectRealApp, isFloatCompanionNativeAvailable, loadCompanionRules, setPhoneAlarm, takeRealPhoneScreenshot } from "./float-companion";
import {
    DEFAULT_STATE_EXPIRE_MINUTES,
    SCHEDULE_NOTE_KINDS,
    SCHEDULE_NOTE_KIND_LABELS,
    addScheduleNote,
    formatClockLabel,
    loadScheduleNotesByCharacter,
    resolveStateNoteEnd,
    updateScheduleNote,
    type ScheduleNote,
    type ScheduleNoteKind,
} from "./schedule-note-storage";
import { bridgeConnection, loadBridgeDataItems, loadBridgeShortcutActions, readAllBridgeStateSnapshots, readBridgeStateSnapshot } from "./reality-bridge/storage";
import { createShortcutCommand, deliverShortcutCommand, waitForShortcutCommand } from "./shortcut-command-client";
import { loadMemoryEntriesByType, saveMemoryEntry } from "./memory-storage";
import type { MemoryEntry } from "./memory-types";
import type { ComplexCoreEntry, ComplexEvent } from "./complex-memory/types";
import type { PalacePlateRoom } from "./memory-palace/types";
import { loadCharacters } from "./character-storage";
import { getZonedDateIso, normalizeTimeZone } from "./character-time";
import {
    deleteCalendarScheduleItem,
    loadCalendarWeekPlan,
    loadOwnerCalendarPlans,
    upsertCalendarScheduleItem,
} from "./calendar-storage";
import type { CalendarOwnerType, CalendarScheduleItem } from "./calendar-types";
import {
    formatIsoDate,
    getWeekDates,
    getWeekStartIso,
    getWeekdayLabel,
    isCalendarTimeRangeAllowed,
    normalizeTime,
    parseIsoDate,
    sanitizeScheduleEmoji,
    sortScheduleItems,
} from "./calendar-utils";
import type { NoteWallBoard, NoteWallComment, NoteWallNote, NoteWallSize } from "./notewall-types";
import { findNoteWallPlacement, normalizeNoteWallSize } from "./notewall-utils";
import { recordNoteWallCommentEvent, recordNoteWallNoteEvent } from "./notewall-memory";
import { getMusicControlBridge } from "./music-control-bridge";
import { loadAllTracks, type MusicTrack } from "./music-storage";
import {
    checkLoginStatus,
    getNeteaseLyrics,
    getNeteaseSongDetail,
    getPlaylistTracks,
    getUserPlaylists,
    getUserRecord,
    isNeteaseConfigured,
    loadMusicApiConfig,
    unifiedSearch,
    type NeteaseSearchResult,
} from "./music-service";
import {
    inspectLocalDataFields,
    listLocalDataDirectory,
    readLocalDataFile,
    readLocalDataRecord,
    searchLocalDataRecords,
} from "./local-data-fs";
import { loadTimedWakeSchedules, makeTimedWakeId, saveTimedWakeSchedule } from "./timed-wake-storage";
import { cancelBailoutKey } from "./push-bailout-client";
import { resolveUserIdentity } from "./settings-storage";
import { attachAbortSignal, isAbortError, throwIfAborted } from "./abort-utils";
import {
    deleteShortcutCommandMediaUrl,
    registerShortcutCommandMediaCleanup,
} from "./shortcut-command-media-client";

// ── Types ─────────────────────────────────────

export type MemoryWriteRequest = {
    capabilityId: typeof MEMORY_WRITE_CAPABILITY_ID;
    sessionId: string;
    characterId: string;
    content: string;
    importance: number;
    reason?: string;
    /** 写入目标：event=事件记忆；core=核心记忆；long_term=float 长期记忆 */
    scope?: "event" | "core" | "long_term";
    /** 记忆宫殿专用：add=新增（默认）；update=按编号修改；archive=按编号移入归档 */
    action?: "add" | "update" | "archive";
    /** 记忆宫殿专用：门牌短编号（如 P1 / U2 / S1 / B3 / J1） */
    code?: string;
    /** 记忆宫殿专用：新增时的目标门牌分区（默认 self_notes） */
    room?: PalacePlateRoom;
};

export type ToolExecutionContext = {
    appId?: string;
    sessionId?: string;
    characterId?: string;
    sourceEngine?: "chat" | "group_chat" | "custom_app";
    roamRunId?: string;
    roamOrigin?: RoamTrailOrigin;
    roamWhisper?: string;
    signal?: AbortSignal;
    onShortcutCommandCreated?: (command: {
        id: string;
        actionName: string;
        resultMode: "none" | "text" | "image";
        expiresAt: string;
    }) => Promise<boolean>;
};

function isSupportedChatToolContext(
    context?: ToolExecutionContext,
): context is ToolExecutionContext & { characterId: string } {
    return Boolean(
        context?.characterId
        && (
            (context.appId === "chat" && context.sourceEngine === "chat")
            || (context.appId === "group_chat" && context.sourceEngine === "group_chat")
        ),
    );
}

export type MediaAttachment = {
    type: "audio" | "image" | "video" | "file";
    url: string;
    title?: string;
};

export type VisionOnlyImage = {
    url: string;
    label?: string;
    source?: "xhs";
};

export type ToolResult = {
    name: string;
    success: boolean;
    data?: string;
    error?: string;
    actorName?: string;
    actorCharacterId?: string;
    continueConversation?: boolean;
    persistToHistory?: boolean;
    userNotice?: string;
    pendingApproval?: boolean;
    pendingRequest?: MemoryWriteRequest;
    mediaAttachments?: MediaAttachment[];
    /** 仅喂给视觉模型看、不会作为聊天图片消息发送到聊天框里的图片 */
    visionImages?: VisionOnlyImage[];
};

import { extractBase64Blocks, storeMediaBase64, storeMediaBlob, detectMediaType, MEDIA_STORE_PROTOCOL } from "./media-cache-storage";

const MAX_RESULT_LENGTH = 2000;
const PROXY_URL = "/api/tool-proxy";

const MIN_B64_MEDIA_LENGTH = 500;

async function replaceBase64WithRefs(text: string, signal?: AbortSignal): Promise<{ text: string; attachments: MediaAttachment[] }> {
    throwIfAborted(signal);
    const blocks = extractBase64Blocks(text);
    if (blocks.length === 0) return { text, attachments: [] };

    const attachments: MediaAttachment[] = [];
    let result = text;
    let offset = 0;

    for (const block of blocks) {
        throwIfAborted(signal);
        if (block.b64.length < MIN_B64_MEDIA_LENGTH) continue;
        try {
            const { ref, category, mime } = await storeMediaBase64(block.b64, block.declaredMime);
            throwIfAborted(signal);
            const placeholder = `${ref} (${mime})`;
            const adjustedStart = block.start + offset;
            result = result.slice(0, adjustedStart) + placeholder + result.slice(adjustedStart + block.fullMatch.length);
            offset += placeholder.length - block.fullMatch.length;
            attachments.push({ type: category, url: ref });
        } catch { /* ignore invalid embedded media */ }
    }

    return { text: result, attachments };
}

// ── Proxy fetch (bypasses CORS) ───────────────

// Combine a caller's abort signal with an internal one (e.g. a per-request timeout)
// so the fetch aborts when either fires.
function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
    if (!a) return b;
    if (!b) return a;
    const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    if (typeof anyFn === "function") return anyFn([a, b]);
    const controller = new AbortController();
    if (a.aborted || b.aborted) {
        controller.abort();
    } else {
        const onAbort = () => controller.abort();
        a.addEventListener("abort", onAbort, { once: true });
        b.addEventListener("abort", onAbort, { once: true });
    }
    return controller.signal;
}

async function proxyFetch(
    url: string,
    options: { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ status: number; text: string; headers: Record<string, string> }> {
    throwIfAborted(options.signal);

    // Optional per-request timeout: abort the client→proxy fetch early so a hanging
    // upstream (slow/unreachable .well-known probe) can't block the whole flow.
    let signal = options.signal;
    let timeoutController: AbortController | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
        timeoutController = new AbortController();
        timeoutId = setTimeout(() => timeoutController!.abort(), options.timeoutMs);
        signal = combineAbortSignals(options.signal, timeoutController.signal);
    }

    try {
        const res = await fetch(PROXY_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal,
            body: JSON.stringify({
                url,
                method: options.method || "POST",
                headers: options.headers || {},
                body: options.body,
            }),
        });

        const text = await res.text();
        throwIfAborted(options.signal);

        // Extract forwarded headers
        const headers: Record<string, string> = {};
        const sessionId = res.headers.get("mcp-session-id");
        if (sessionId) headers["mcp-session-id"] = sessionId;
        const wwwAuth = res.headers.get("www-authenticate");
        if (wwwAuth) headers["www-authenticate"] = wwwAuth;

        return { status: res.status, text, headers };
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

// 直连模式：浏览器直接请求 MCP（本机/局域网地址服务端代理天然不可达且被 SSRF 防线拦截）。
// 需要 MCP 服务器允许 CORS；仅支持 Streamable HTTP（POST）。
async function directMcpFetch(
    url: string,
    options: { headers?: Record<string, string>; body?: unknown; signal?: AbortSignal },
): Promise<{ status: number; text: string; headers: Record<string, string> }> {
    throwIfAborted(options.signal);
    let res: Response;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: options.headers,
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
            signal: options.signal,
        });
    } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        throw new Error("直连请求失败：无法连接 MCP 服务器，或被浏览器 CORS 拦截。"
            + "请确认服务器已启动、地址端口正确，且允许了跨域（Access-Control-Allow-Origin）。");
    }
    const text = await res.text();
    const headers: Record<string, string> = {};
    const sessionId = res.headers.get("mcp-session-id");
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const wwwAuth = res.headers.get("www-authenticate");
    if (wwwAuth) headers["www-authenticate"] = wwwAuth;
    return { status: res.status, text, headers };
}

function truncate(text: string): string {
    if (text.length > MAX_RESULT_LENGTH) return text.slice(0, MAX_RESULT_LENGTH);
    return text;
}

// ── Parse tool calls from LLM output ──────────

export type ToolFetch = { actor?: string; name: string };

/**
 * Parse ["角色名"获取指令:动作类别名] or [获取指令:动作类别名] tags.
 * Backward compatible with the old 获取工具 wording.
 * Does NOT strip tags from text (raw text preserved in history).
 */
export function parseToolFetches(text: string): ToolFetch[] {
    const results: ToolFetch[] = [];
    const pattern = /\[[""\u201C]?([^""\u201D\]]*?)[""\u201D]?\s*(?:获取指令|获取工具)[:：]\s*([^\]]+?)\s*\]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
        results.push({ actor: match[1]?.trim() || undefined, name: match[2].trim() });
    }
    return results;
}

export type ToolCall = {
    name: string;
    args: Record<string, unknown>;
    actor?: string;
};

type ParsedToolCallSpan = {
    start: number;
    end: number;
    actor?: string;
    name: string;
    argsRaw: string;
};

function cleanToolActor(raw: string): string | undefined {
    const actor = raw.trim().replace(/^["“]+|["”]+$/g, "").trim();
    return actor || undefined;
}

function parseToolArgsJson(raw: string): Record<string, unknown> | null {
    const trimmed = raw.trim();
    const parseObject = (text: string): Record<string, unknown> | null => {
        try {
            const parsed = JSON.parse(text) as unknown;
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch { /* try fallback below */ }
        return null;
    };
    return parseObject(trimmed) || parseObject(trimmed.replace(/'/g, '"'));
}

function parseToolCallAt(text: string, start: number): ParsedToolCallSpan | null {
    if (text[start] !== "[") return null;

    let opener = -1;
    for (let i = start + 1; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === "\n" || ch === "]") return null;
        if (ch === "(" || ch === "（") {
            opener = i;
            break;
        }
    }
    if (opener < 0) return null;

    const header = text.slice(start + 1, opener).trim();
    const actionMatch = /^(.*?)\s*(?:执行动作|工具调用)\s*[:：]\s*(.+)$/.exec(header);
    if (!actionMatch) return null;

    const actor = cleanToolActor(actionMatch[1] || "");
    const name = actionMatch[2].trim();
    if (!name) return null;

    let depth = 1;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (let i = opener + 1; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (escaped) {
                escaped = false;
            } else if (ch === "\\") {
                escaped = true;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }

        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "]" && depth === 1) {
            const argsRaw = text.slice(opener + 1, i);
            if (parseToolArgsJson(argsRaw)) {
                return {
                    start,
                    end: i + 1,
                    actor,
                    name,
                    argsRaw,
                };
            }
            continue;
        }
        if (ch === "(" || ch === "（") {
            depth += 1;
            continue;
        }
        if (ch !== ")" && ch !== "）") continue;

        depth -= 1;
        if (depth !== 0) continue;

        let closeBracket = i + 1;
        while (closeBracket < text.length && /\s/.test(text[closeBracket])) closeBracket += 1;
        if (text[closeBracket] !== "]") return null;

        return {
            start,
            end: closeBracket + 1,
            actor,
            name,
            argsRaw: text.slice(opener + 1, i),
        };
    }

    return null;
}

export function findToolCallEnd(text: string, start: number): number | null {
    return parseToolCallAt(text, start)?.end ?? null;
}

export function parseToolCalls(text: string): { cleanText: string; toolCalls: ToolCall[] } {
    const toolCalls: ToolCall[] = [];
    const spans: ParsedToolCallSpan[] = [];

    let pos = 0;
    while (pos < text.length) {
        const start = text.indexOf("[", pos);
        if (start < 0) break;
        const span = parseToolCallAt(text, start);
        if (!span) {
            pos = start + 1;
            continue;
        }
        const args = parseToolArgsJson(span.argsRaw) || {};
        toolCalls.push({ name: span.name, args, actor: span.actor });
        spans.push(span);
        pos = span.end;
    }

    let cleanText = "";
    let cursor = 0;
    for (const span of spans) {
        cleanText += text.slice(cursor, span.start);
        cursor = span.end;
    }
    cleanText += text.slice(cursor);
    cleanText = cleanText.replace(/\n{3,}/g, "\n\n").trim();
    return { cleanText, toolCalls };
}

// ── Execute tool calls (unified entry) ────────

export async function executeToolCalls(toolCalls: ToolCall[], context?: ToolExecutionContext): Promise<ToolResult[]> {
    throwIfAborted(context?.signal);
    return Promise.all(toolCalls.map(call => executeSingleToolCall(call, context, { depth: 0 })));
}

type ToolExecutionHint = {
    depth: number;
    toolType?: CompositeToolStep["toolType"];
    toolId?: string;
    serverId?: string;
};

const MAX_COMPOSITE_DEPTH = 2;

function buildToolNameMacroContext(context?: ToolExecutionContext) {
    const characterName = context?.characterId
        ? loadCharacters().find(character => character.id === context.characterId)?.name
        : undefined;
    const userName =
        resolveUserIdentity(context?.characterId, context?.appId)?.name
        || resolveUserIdentity(undefined, context?.appId)?.name
        || "用户";
    return { characterName, userName };
}

async function executeSingleToolCall(
    call: ToolCall,
    context: ToolExecutionContext | undefined,
    hint: ToolExecutionHint,
): Promise<ToolResult> {
    throwIfAborted(context?.signal);
    const preferredType = hint.toolType && hint.toolType !== "auto" && hint.toolType !== "script" ? hint.toolType : undefined;
    const restTools = loadRestTools();
    const restPackages = loadRestToolPackages();
    const restPackageIds = new Set(restPackages.map(pkg => pkg.id));
    const enabledRestPackageIds = new Set(restPackages.filter(pkg => pkg.enabled).map(pkg => pkg.id));
    const compositeTools = loadCompositeTools();
    const compositePackages = loadCompositeToolPackages();
    const compositePackageIds = new Set(compositePackages.map(pkg => pkg.id));
    const enabledCompositePackageIds = new Set(compositePackages.filter(pkg => pkg.enabled).map(pkg => pkg.id));
    const mcpServers = loadMcpServers();
    const nameMacroContext = buildToolNameMacroContext(context);

    const tryInternal = async () => {
        const internalResult = await executeInternalTool(call, context);
        return internalResult ? normalizeInternalToolResult(internalResult) : null;
    };

    const tryRest = () => {
        const restTool = restTools.find(t => (
            t.enabled
            && (!hint.toolId || t.id === hint.toolId)
            && toolNameMatches(t.name, call.name, nameMacroContext)
            && (!t.packageId || !restPackageIds.has(t.packageId) || enabledRestPackageIds.has(t.packageId))
        ));
        if (restTool) return executeRestTool(restTool, call.args, context?.signal);
        return null;
    };

    const tryMcp = () => {
        for (const server of mcpServers) {
            if (!server.enabled || !server.discoveredTools) continue;
            if (hint.serverId && server.id !== hint.serverId) continue;
            if (server.discoveredTools.find(t => t.name === call.name)) {
                return executeMcpTool(server, call.name, call.args, context?.signal);
            }
        }
        return null;
    };

    const tryComposite = () => {
        const compositeTool = compositeTools.find(t => (
            t.enabled
            && (!hint.toolId || t.id === hint.toolId)
            && toolNameMatches(t.name, call.name, nameMacroContext)
            && (!t.packageId || !compositePackageIds.has(t.packageId) || enabledCompositePackageIds.has(t.packageId))
        ));
        if (compositeTool) return executeCompositeTool(compositeTool, call.args, context, hint.depth);
        return null;
    };
    const tryCustomApp = () => executeCustomAppToolCall(call, context, nameMacroContext);

    if (preferredType === "internal") {
        const result = await tryInternal();
        return result || { name: call.name, success: false, error: "动作未找到" };
    }
    if (preferredType === "rest") return tryRest() || { name: call.name, success: false, error: "动作未找到" };
    if (preferredType === "mcp") return tryMcp() || { name: call.name, success: false, error: "动作未找到" };
    if (preferredType === "composite") return tryComposite() || { name: call.name, success: false, error: "动作未找到" };

    const internalResult = await tryInternal();
    throwIfAborted(context?.signal);
    if (internalResult) return internalResult;

    const restResult = tryRest();
    if (restResult) return restResult;

    const compositeResult = tryComposite();
    if (compositeResult) return compositeResult;

    const mcpResult = tryMcp();
    if (mcpResult) return mcpResult;

    const customAppResult = await tryCustomApp();
    throwIfAborted(context?.signal);
    if (customAppResult) return customAppResult;

    return { name: call.name, success: false, error: "动作未找到" };
}

type CompositeStepResult = {
    name: string;
    success: boolean;
    data?: string;
    json?: unknown;
    error?: string;
    userNotice?: string;
};

function tryParseCompositeJson(text: string | undefined): unknown {
    if (!text?.trim()) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function resolveCompositePath(path: string, scope: Record<string, unknown>): unknown {
    const parts = path.split(".").map(part => part.trim()).filter(Boolean);
    let current: unknown = scope;
    for (const part of parts) {
        if (current && typeof current === "object" && part in current) {
            current = (current as Record<string, unknown>)[part];
        } else {
            return "";
        }
    }
    return current ?? "";
}

function renderCompositeString(value: string, scope: Record<string, unknown>): unknown {
    const whole = value.match(/^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/);
    if (whole) return resolveCompositePath(whole[1], scope);
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, path: string) => {
        const resolved = resolveCompositePath(path, scope);
        if (resolved === undefined || resolved === null) return "";
        if (typeof resolved === "string") return resolved;
        try {
            return JSON.stringify(resolved);
        } catch {
            return String(resolved);
        }
    });
}

function renderCompositeValue(value: unknown, scope: Record<string, unknown>): unknown {
    if (typeof value === "string") return renderCompositeString(value, scope);
    if (Array.isArray(value)) return value.map(item => renderCompositeValue(item, scope));
    if (value && typeof value === "object") {
        const result: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            result[key] = renderCompositeValue(child, scope);
        }
        return result;
    }
    return value;
}

function renderCompositeArgs(template: string | undefined, scope: Record<string, unknown>): Record<string, unknown> {
    if (!template?.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(template);
    } catch {
        throw new Error("组合步骤 argsTemplate 必须是合法 JSON");
    }
    const rendered = renderCompositeValue(parsed, scope);
    if (!rendered || typeof rendered !== "object" || Array.isArray(rendered)) {
        throw new Error("组合步骤 argsTemplate 渲染后必须是对象");
    }
    return rendered as Record<string, unknown>;
}

function formatCompositeDefaultOutput(stepResults: CompositeStepResult[]): string {
    return stepResults.map((result, index) => {
        const body = result.success ? (result.data || result.userNotice || "执行成功") : (result.error || result.userNotice || "执行失败");
        return `步骤 ${index + 1}「${result.name}」${result.success ? "成功" : "失败"}：${body}`;
    }).join("\n\n");
}

function stringifyCompositeScriptReturn(value: unknown): string {
    if (value === undefined) return "";
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

async function executeCompositeScriptStep(
    tool: CompositeToolConfig,
    step: CompositeToolStep,
    stepArgs: Record<string, unknown>,
    scope: Record<string, unknown>,
): Promise<ToolResult> {
    const script = step.script?.trim();
    if (!script) {
        return { name: step.name || step.saveAs || "脚本步骤", success: false, error: "script 不能为空" };
    }

    try {
        const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as {
            new (...args: string[]): (...values: unknown[]) => Promise<unknown>;
        };
        const runner = new AsyncFunction("input", "steps", "last", "args", "context", script);
        const value = await runner(
            scope.input,
            scope.steps,
            scope.last,
            stepArgs,
            {
                toolId: tool.id,
                toolName: tool.name,
                stepId: step.id,
                stepName: step.name || step.saveAs || "脚本步骤",
                saveAs: step.saveAs,
            },
        );
        return {
            name: step.name || step.saveAs || "脚本步骤",
            success: true,
            data: truncate(stringifyCompositeScriptReturn(value)),
        };
    } catch (err) {
        const error = err instanceof Error ? (err.stack || err.message) : String(err);
        return {
            name: step.name || step.saveAs || "脚本步骤",
            success: false,
            error,
        };
    }
}

async function executeCompositeTool(
    tool: CompositeToolConfig,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
    depth: number,
): Promise<ToolResult> {
    throwIfAborted(context?.signal);
    const toolDisplayName = expandToolNameMacros(tool.name, buildToolNameMacroContext(context));
    if (depth >= MAX_COMPOSITE_DEPTH) {
        return { name: toolDisplayName, success: false, error: "组合工具嵌套层级过深" };
    }
    if (!Array.isArray(tool.steps) || tool.steps.length === 0) {
        return { name: toolDisplayName, success: false, error: "组合工具没有配置步骤" };
    }

    const steps: Record<string, CompositeStepResult> = {};
    const stepResults: CompositeStepResult[] = [];
    const mediaAttachments: MediaAttachment[] = [];
    let last: CompositeStepResult = { name: "", success: true, data: "" };

    try {
        for (let index = 0; index < tool.steps.length; index += 1) {
            throwIfAborted(context?.signal);
            const step = tool.steps[index];
            const scope = { input: args, last, steps };
            const stepArgs = renderCompositeArgs(step.argsTemplate, scope);
            let result: ToolResult;
            if (step.toolType === "script") {
                result = await executeCompositeScriptStep(tool, step, stepArgs, scope);
            } else {
                if (!step.toolName?.trim()) throw new Error(`步骤 ${index + 1} 缺少 toolName`);
                result = await executeSingleToolCall(
                    { name: step.toolName.trim(), args: stepArgs },
                    context,
                    {
                        depth: depth + 1,
                        toolType: step.toolType,
                        toolId: step.toolId,
                        serverId: step.serverId,
                    },
                );
            }
            throwIfAborted(context?.signal);
            const stored: CompositeStepResult = {
                name: result.name,
                success: result.success,
                data: result.data,
                json: tryParseCompositeJson(result.data),
                error: result.error,
                userNotice: result.userNotice,
            };
            const key = step.saveAs?.trim() || step.id || `step${index + 1}`;
            steps[key] = stored;
            last = stored;
            stepResults.push(stored);
            mediaAttachments.push(...(result.mediaAttachments || []));
            if (!result.success) {
                return {
                    name: toolDisplayName,
                    success: false,
                    error: `步骤 ${index + 1}「${step.toolType === "script" ? (step.name || step.saveAs || "脚本步骤") : step.toolName}」失败：${result.error || result.userNotice || "未知错误"}`,
                    mediaAttachments: mediaAttachments.length > 0 ? mediaAttachments : undefined,
                };
            }
        }

        const scope = { input: args, last, steps };
        const renderedOutput = tool.outputTemplate?.trim()
            ? renderCompositeString(tool.outputTemplate, scope)
            : formatCompositeDefaultOutput(stepResults);
        const output = typeof renderedOutput === "string"
            ? renderedOutput
            : JSON.stringify(renderedOutput, null, 2);
        return {
            name: toolDisplayName,
            success: true,
            data: truncate(output),
            userNotice: `${toolDisplayName}完成`,
            mediaAttachments: mediaAttachments.length > 0 ? mediaAttachments : undefined,
        };
    } catch (err) {
        if (isAbortError(err)) throw err;
        return {
            name: toolDisplayName,
            success: false,
            error: err instanceof Error ? err.message : String(err),
            mediaAttachments: mediaAttachments.length > 0 ? mediaAttachments : undefined,
        };
    }
}

function normalizeInternalToolResult(result: ToolResult): ToolResult {
    return {
        ...result,
        continueConversation: true,
        persistToHistory: true,
    };
}

async function executeInternalTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult | null> {
    if (isNoteWallToolName(call.name)) return executeNoteWallTool(call, context);
    if (isMusicControlToolName(call.name)) return executeMusicControlTool(call, context);
    if (isCalendarToolName(call.name)) return executeCalendarTool(call, context);
    if (isLocalDataToolName(call.name)) return executeLocalDataTool(call);
    if (isToolboxManagementToolName(call.name)) return executeToolboxManagementTool(call);
    if (call.name === "发送文件") return executeSendFileTool(call);
    if (call.name === "角色电脑") return executeAgentComputerTool(call, context);
    if (isRealityBridgeToolName(call.name)) return executeRealityBridgeTool(call, context);
    if (call.name === "稍后主动联系" || call.name === "设置定时醒来") return executeTimedWakeTool(call, context);
    if (isScheduleNoteToolName(call.name)) return executeScheduleNoteTool(call, context);
    if (isPhoneGuardianToolName(call.name)) return executePhoneGuardianTool(call, context);
    if (isRoamTrailToolName(call.name)) return executeRoamTrailTool(call, context);
    if (call.name === "开始漫游") return executeRoamAutonomousTool(call, context);

    if (call.name !== "写入记忆") return null;

    const capability = getInternalCapability(MEMORY_WRITE_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: call.name,
            success: false,
            error: "写入记忆能力未启用",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "写入记忆能力未启用",
        };
    }

    return executeMemoryWriteTool(call.args, capability, context);
}

function isRealityBridgeToolName(name: string): boolean {
    return name === "查看全部手机数据"
        || loadBridgeShortcutActions().some(item => item.enabled && item.name === name)
        || loadBridgeDataItems().some(item => item.name === name);
}

function formatSnapshotAge(iso?: string): string {
    if (!iso) return "";
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms) || ms < 0) return "";
    const min = Math.round(ms / 60_000);
    const label = min < 1 ? "刚刚"
        : min < 60 ? `${min} 分钟前`
        : min < 1440 ? `${Math.round(min / 60)} 小时前`
        : `${Math.round(min / 1440)} 天前`;
    return `（更新于${label}）`;
}

function shortcutResultText(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const text = record.text ?? record.message ?? record.value;
        if (typeof text === "string" && text.trim()) return text.trim();
    }
    try {
        return JSON.stringify(value ?? {});
    } catch {
        return String(value ?? "");
    }
}

async function shortcutResultMedia(
    value: unknown,
    commandId: string,
    retainRemote = false,
): Promise<MediaAttachment[] | undefined> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const rawUrl = record.mediaUrl ?? record.imageUrl ?? record.url;
    const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!/^https?:\/\//i.test(url)) return undefined;
    const rawType = String(record.mediaType ?? record.type ?? "image").toLowerCase();
    const type: MediaAttachment["type"] = rawType === "audio" || rawType === "video" || rawType === "file" ? rawType : "image";
    const managedImage = type === "image" && typeof record.storagePath === "string" && record.storagePath.length > 0;
    let attachmentUrl = url;
    try {
        if (managedImage) {
            const response = await fetch(url, { cache: "no-store" });
            if (response.ok) {
                const blob = await response.blob();
                const mime = response.headers.get("content-type") || blob.type || "image/jpeg";
                if (!mime.toLowerCase().startsWith("image/") || blob.size === 0) {
                    throw new Error("图片响应内容无效。");
                }
                attachmentUrl = await storeMediaBlob(blob, mime, type);
                if (retainRemote) registerShortcutCommandMediaCleanup(commandId, url);
                else deleteShortcutCommandMediaUrl(url);
            } else {
                throw new Error(`图片下载返回 ${response.status}。`);
            }
        }
    } catch (error) {
        if (managedImage) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`快捷指令图片读取失败：${detail}`);
        }
    }
    return [{ type, url: attachmentUrl, title: typeof record.title === "string" ? record.title.slice(0, 120) : undefined }];
}

async function executeRealityBridgeTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(REALITY_BRIDGE_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return { name: call.name, success: false, error: "「现实桥」能力未启用（工具箱 → 内置能力）" };
    }

    const shortcutAction = loadBridgeShortcutActions().find(item => item.enabled && item.name === call.name);
    if (shortcutAction) {
        try {
            const created = await createShortcutCommand(
                shortcutAction,
                call.args || {},
                context?.signal,
                { deferDelivery: shortcutAction.resultMode !== "none" && Boolean(context?.onShortcutCommandCreated) },
            );
            if (shortcutAction.resultMode === "none") {
                if (!created.delivered) {
                    return {
                        name: call.name,
                        success: false,
                        error: shortcutAction.deliveryMode === "email"
                            ? "快捷动作邮件未能送达。"
                            : "当前账号没有可用的 Web Push 订阅，无法启动 iPhone 快捷指令。",
                        userNotice: "快捷动作未送达 iPhone",
                    };
                }
                return {
                    name: call.name,
                    success: true,
                    data: shortcutAction.deliveryMode === "email"
                        ? `已发送“${shortcutAction.shortcutName}”自动化触发邮件（命令 ${created.command.id}）。`
                        : `已向 iPhone 发送“${shortcutAction.shortcutName}”运行通知，等待用户点击执行（命令 ${created.command.id}）。`,
                    userNotice: shortcutAction.deliveryMode === "email"
                        ? `已发送「${shortcutAction.name}」触发邮件`
                        : `已发送「${shortcutAction.name}」到 iPhone`,
                };
            }

            let continuationArmed = false;
            try {
                continuationArmed = await context?.onShortcutCommandCreated?.({
                    id: created.command.id,
                    actionName: shortcutAction.name,
                    resultMode: shortcutAction.resultMode,
                    expiresAt: created.command.expiresAt,
                }) ?? false;
            } catch (err) {
                console.warn("[RealityBridge] shortcut continuation arm failed:", err);
            }

            const delivery = created.deferred
                ? await deliverShortcutCommand(created.command.id, context?.signal)
                : created;
            if (!delivery.delivered) {
                return {
                    name: call.name,
                    success: false,
                    error: shortcutAction.deliveryMode === "email"
                        ? "快捷动作邮件未能送达。"
                        : "当前账号没有可用的 Web Push 订阅，无法启动 iPhone 快捷指令。",
                    userNotice: "快捷动作未送达 iPhone",
                };
            }

            const completed = await waitForShortcutCommand(created.command.id, created.command.expiresAt, context?.signal);
            if (completed.status !== "succeeded") {
                const reason = completed.error || (completed.status === "expired" ? "等待手机执行超时" : `命令状态：${completed.status}`);
                return { name: call.name, success: false, error: reason, userNotice: `「${shortcutAction.name}」未完成` };
            }
            const text = shortcutResultText(completed.result) || "快捷指令已执行成功。";
            return {
                name: call.name,
                success: true,
                data: text.slice(0, 2000),
                mediaAttachments: await shortcutResultMedia(completed.result, completed.id, continuationArmed),
                userNotice: `「${shortcutAction.name}」已完成`,
            };
        } catch (err) {
            if (isAbortError(err)) throw err;
            return { name: call.name, success: false, error: err instanceof Error ? err.message : String(err) };
        }
    }

    const { config, ready } = bridgeConnection();
    if (!ready) {
        return { name: call.name, success: false, error: "现实桥未连接（需要先在数据管理里配置云端备份的 Supabase）" };
    }

    if (call.name === "查看全部手机数据") {
        try {
            const snapshots = await readAllBridgeStateSnapshots(config);
            if (snapshots.length === 0) {
                return { name: call.name, success: true, data: "手机还没有上传过任何状态快照（需要先配置上传快捷指令）" };
            }
            const items = loadBridgeDataItems();
            const lines = snapshots.map(snapshot => {
                const item = items.find(entry => entry.key === snapshot.key);
                return `【${item?.name || snapshot.key}】${snapshot.text}${formatSnapshotAge(snapshot.updatedAt)}`;
            });
            return { name: call.name, success: true, data: lines.join("\n") };
        } catch (err) {
            return { name: call.name, success: false, error: err instanceof Error ? err.message : String(err) };
        }
    }

    // 用户自定义数据项：按工具名找到对应快照读取
    const item = loadBridgeDataItems().find(entry => entry.name === call.name);
    if (!item) {
        return { name: call.name, success: false, error: "未找到该数据项（可能已被删除）" };
    }
    try {
        const snapshot = await readBridgeStateSnapshot(config, item.key);
        if (!snapshot) {
            return {
                name: call.name,
                success: true,
                data: `「${item.name}」还没有数据：手机尚未上传过 ${item.key}.json（请检查对应的上传快捷指令是否已配置并运行过）`,
            };
        }
        return { name: call.name, success: true, data: `${snapshot.text}${formatSnapshotAge(snapshot.updatedAt)}` };
    } catch (err) {
        return { name: call.name, success: false, error: err instanceof Error ? err.message : String(err) };
    }
}

function isNoteWallToolName(name: string): boolean {
    return name === "查看便签列表"
        || name === "查看便签详情及评论"
        || name === "发送便签"
        || name === "发送便签评论";
}

function isMusicControlToolName(name: string): boolean {
    return name === "查看音乐状态"
        || name === "查看音乐库概览"
        || name === "查看歌单歌曲"
        || name === "搜索音乐"
        || name === "播放音乐"
        || name === "加入播放列表"
        || name === "切换音乐";
}

function isCalendarToolName(name: string): boolean {
    return name === "查看日程"
        || name === "添加日程"
        || name === "修改日程"
        || name === "取消日程";
}

function isLocalDataToolName(name: string): boolean {
    return name === "列出资料目录"
        || name === "读取资料文件"
        || name === "查看资料字段"
        || name === "搜索资料记录"
        || name === "读取资料记录";
}

function isToolboxManagementToolName(name: string): boolean {
    return name === "添加REST套件"
        || name === "更新REST套件"
        || name === "设置REST套件启用"
        || name === "删除REST套件"
        || name === "添加REST工具"
        || name === "更新REST工具"
        || name === "设置REST工具启用"
        || name === "删除REST工具"
        || name === "添加组合工具套件"
        || name === "更新组合工具套件"
        || name === "设置组合工具套件启用"
        || name === "删除组合工具套件"
        || name === "添加组合工具"
        || name === "更新组合工具"
        || name === "设置组合工具启用"
        || name === "删除组合工具";
}

const MAX_LOCAL_DATA_RESULT_LENGTH = 12000;

function stringifyLocalDataResult(value: unknown): string {
    let text: string;
    try {
        text = JSON.stringify(value, null, 2);
    } catch {
        text = String(value);
    }
    if (text.length <= MAX_LOCAL_DATA_RESULT_LENGTH) return text;
    return text.slice(0, MAX_LOCAL_DATA_RESULT_LENGTH);
}

function optionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];
    return typeof value === "string" ? value : undefined;
}

function requiredStringArg(args: Record<string, unknown>, key: string): string {
    const value = optionalStringArg(args, key)?.trim();
    if (!value) throw new Error(`缺少参数：${key}`);
    return value;
}

function stringArrayArg(args: Record<string, unknown>, key: string): string[] | undefined {
    const value = args[key];
    if (!Array.isArray(value)) return undefined;
    const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    return items.length > 0 ? items : undefined;
}

async function executeLocalDataTool(call: ToolCall): Promise<ToolResult> {
    const capability = getInternalCapability(LOCAL_DATA_LIBRARY_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: call.name,
            success: false,
            error: "本地资料库能力未启用",
            userNotice: "本地资料库能力未启用",
        };
    }

    try {
        let data: unknown;
        if (call.name === "列出资料目录") {
            data = await listLocalDataDirectory({
                path: optionalStringArg(call.args, "path"),
                limit: Number(call.args.limit),
                offset: Number(call.args.offset),
            });
        } else if (call.name === "读取资料文件") {
            data = await readLocalDataFile({
                path: requiredStringArg(call.args, "path"),
                limit: Number(call.args.limit),
                offset: Number(call.args.offset),
                fields: stringArrayArg(call.args, "fields"),
                select: stringArrayArg(call.args, "select"),
            });
        } else if (call.name === "查看资料字段") {
            data = await inspectLocalDataFields({
                path: requiredStringArg(call.args, "path"),
                sample: Number(call.args.sample),
            });
        } else if (call.name === "搜索资料记录") {
            data = await searchLocalDataRecords({
                path: optionalStringArg(call.args, "path"),
                query: typeof call.args.query === "string" ? call.args.query : "",
                limit: Number(call.args.limit),
                offset: Number(call.args.offset),
                fields: stringArrayArg(call.args, "fields"),
                select: stringArrayArg(call.args, "select"),
            });
        } else {
            data = await readLocalDataRecord({
                path: requiredStringArg(call.args, "path"),
                key: requiredStringArg(call.args, "key"),
                fields: stringArrayArg(call.args, "fields"),
                select: stringArrayArg(call.args, "select"),
            });
        }

        return {
            name: call.name,
            success: true,
            data: stringifyLocalDataResult(data),
            userNotice: `${call.name}完成`,
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
            name: call.name,
            success: false,
            error: message,
            userNotice: `${call.name}失败：${message}`,
        };
    }
}

function objectStringMapArg(value: unknown, fieldName: string): Record<string, string> | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${fieldName} 必须是对象`);
    const result: Record<string, string> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (child === undefined || child === null) continue;
        result[key] = String(child);
    }
    return result;
}

function optionalBooleanArg(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function validateHttpEndpoint(endpoint: string): void {
    try {
        const url = new URL(endpoint);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    } catch {
        throw new Error("endpoint 必须是有效的 http/https 地址");
    }
}

function validateJsonString(text: string, fieldName: string): void {
    try {
        JSON.parse(text);
    } catch {
        throw new Error(`${fieldName} 必须是合法 JSON 字符串`);
    }
}

function normalizeRestToolPatch(raw: Record<string, unknown>, existing?: RestToolConfig): Partial<RestToolConfig> {
    const patch: Partial<RestToolConfig> = {};

    if ("name" in raw) {
        const name = String(raw.name || "").trim();
        if (!name) throw new Error("工具名称不能为空");
        patch.name = name;
    }
    if ("description" in raw) patch.description = String(raw.description || "").trim();
    if ("endpoint" in raw) {
        const endpoint = String(raw.endpoint || "").trim();
        validateHttpEndpoint(endpoint);
        patch.endpoint = endpoint;
    }
    if ("method" in raw) {
        const method = String(raw.method || "").toUpperCase();
        if (method !== "GET" && method !== "POST") throw new Error("method 只能是 GET 或 POST");
        patch.method = method;
    }
    if ("headers" in raw) patch.headers = objectStringMapArg(raw.headers, "headers");
    if ("fixedParams" in raw) patch.fixedParams = objectStringMapArg(raw.fixedParams, "fixedParams");
    if ("bodyTemplate" in raw) {
        const bodyTemplate = String(raw.bodyTemplate || "").trim();
        if (bodyTemplate) validateJsonString(bodyTemplate, "bodyTemplate");
        patch.bodyTemplate = bodyTemplate;
    }
    if ("parameterSchema" in raw) {
        const parameterSchema = String(raw.parameterSchema || "").trim();
        if (!parameterSchema) throw new Error("parameterSchema 不能为空");
        validateJsonString(parameterSchema, "parameterSchema");
        patch.parameterSchema = parameterSchema;
    }
    if ("enabled" in raw) patch.enabled = optionalBooleanArg(raw.enabled) ?? Boolean(raw.enabled);
    if ("directFetch" in raw) patch.directFetch = optionalBooleanArg(raw.directFetch);

    const next = { ...existing, ...patch } as Partial<RestToolConfig>;
    if (!next.name?.trim()) throw new Error("工具名称不能为空");
    if (!next.endpoint?.trim()) throw new Error("endpoint 不能为空");
    validateHttpEndpoint(next.endpoint);
    if (next.method !== "GET" && next.method !== "POST") throw new Error("method 只能是 GET 或 POST");
    if (!next.parameterSchema?.trim()) throw new Error("parameterSchema 不能为空");
    validateJsonString(next.parameterSchema, "parameterSchema");
    if (next.bodyTemplate?.trim()) validateJsonString(next.bodyTemplate, "bodyTemplate");

    return patch;
}

function generateToolboxToolId(): string {
    return `tool_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function generateToolboxPackageId(): string {
    return `rest_pkg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function generateToolboxCompositeId(): string {
    return `composite_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function generateToolboxCompositePackageId(): string {
    return `composite_pkg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function findRestToolByIdOrName(tools: RestToolConfig[], args: Record<string, unknown>): RestToolConfig | undefined {
    const id = optionalStringArg(args, "id")?.trim();
    const name = optionalStringArg(args, "name")?.trim();
    if (id) return tools.find(tool => tool.id === id);
    if (name) return tools.find(tool => tool.name === name);
    return undefined;
}

function assertAiOwnedRestTool(tool: RestToolConfig | undefined): RestToolConfig {
    if (!tool) throw new Error("工具不存在");
    if (tool.builtIn || tool.createdBy !== "ai") throw new Error("只能修改 AI 自己创建的 REST 工具");
    return tool;
}

function findRestPackageByIdOrName(packages: RestToolPackageConfig[], args: Record<string, unknown>): RestToolPackageConfig | undefined {
    const id = optionalStringArg(args, "id")?.trim() || optionalStringArg(args, "packageId")?.trim();
    const name = optionalStringArg(args, "name")?.trim() || optionalStringArg(args, "packageName")?.trim();
    if (id) return packages.find(pkg => pkg.id === id);
    if (name) return packages.find(pkg => pkg.name === name);
    return undefined;
}

function assertAiOwnedRestPackage(pkg: RestToolPackageConfig | undefined): RestToolPackageConfig {
    if (!pkg) throw new Error("REST 套件不存在");
    if (pkg.builtIn || pkg.createdBy !== "ai") throw new Error("只能修改 AI 自己创建的 REST 套件");
    return pkg;
}

function resolveOptionalAiRestPackageId(args: Record<string, unknown>, packages: RestToolPackageConfig[]): string | undefined {
    const hasPackageId = "packageId" in args;
    const hasPackageName = "packageName" in args;
    const packageId = optionalStringArg(args, "packageId")?.trim();
    const packageName = optionalStringArg(args, "packageName")?.trim();
    if (!hasPackageId && !hasPackageName) return undefined;
    if (!packageId && !packageName) return undefined;
    return assertAiOwnedRestPackage(findRestPackageByIdOrName(packages, args)).id;
}

function summarizeRestTool(tool: RestToolConfig): string {
    return JSON.stringify({
        id: tool.id,
        packageId: tool.packageId,
        name: tool.name,
        description: tool.description,
        endpoint: tool.endpoint,
        method: tool.method,
        enabled: tool.enabled,
        directFetch: tool.directFetch ?? true,
        createdBy: tool.createdBy,
    }, null, 2);
}

function summarizeRestPackage(pkg: RestToolPackageConfig): string {
    return JSON.stringify({
        id: pkg.id,
        name: pkg.name,
        description: pkg.description,
        enabled: pkg.enabled,
        createdBy: pkg.createdBy,
    }, null, 2);
}

function normalizeRestPackagePatch(raw: Record<string, unknown>, existing?: RestToolPackageConfig): Partial<RestToolPackageConfig> {
    const patch: Partial<RestToolPackageConfig> = {};
    if ("name" in raw) {
        const name = String(raw.name || "").trim();
        if (!name) throw new Error("套件名称不能为空");
        patch.name = name;
    }
    if ("description" in raw) patch.description = String(raw.description || "").trim();
    if ("enabled" in raw) patch.enabled = optionalBooleanArg(raw.enabled) ?? Boolean(raw.enabled);
    const next = { ...existing, ...patch } as Partial<RestToolPackageConfig>;
    if (!next.name?.trim()) throw new Error("套件名称不能为空");
    return patch;
}

function findCompositeToolByIdOrName(tools: CompositeToolConfig[], args: Record<string, unknown>): CompositeToolConfig | undefined {
    const id = optionalStringArg(args, "id")?.trim();
    const name = optionalStringArg(args, "name")?.trim();
    if (id) return tools.find(tool => tool.id === id);
    if (name) return tools.find(tool => tool.name === name);
    return undefined;
}

function assertAiOwnedCompositeTool(tool: CompositeToolConfig | undefined): CompositeToolConfig {
    if (!tool) throw new Error("组合工具不存在");
    if (tool.builtIn || tool.createdBy !== "ai") throw new Error("只能修改 AI 自己创建的组合工具");
    return tool;
}

function findCompositePackageByIdOrName(packages: CompositeToolPackageConfig[], args: Record<string, unknown>): CompositeToolPackageConfig | undefined {
    const id = optionalStringArg(args, "id")?.trim() || optionalStringArg(args, "packageId")?.trim();
    const name = optionalStringArg(args, "name")?.trim() || optionalStringArg(args, "packageName")?.trim();
    if (id) return packages.find(pkg => pkg.id === id);
    if (name) return packages.find(pkg => pkg.name === name);
    return undefined;
}

function assertAiOwnedCompositePackage(pkg: CompositeToolPackageConfig | undefined): CompositeToolPackageConfig {
    if (!pkg) throw new Error("组合工具套件不存在");
    if (pkg.builtIn || pkg.createdBy !== "ai") throw new Error("只能修改 AI 自己创建的组合工具套件");
    return pkg;
}

function resolveOptionalAiCompositePackageId(args: Record<string, unknown>, packages: CompositeToolPackageConfig[]): string | undefined {
    const hasPackageId = "packageId" in args;
    const hasPackageName = "packageName" in args;
    const packageId = optionalStringArg(args, "packageId")?.trim();
    const packageName = optionalStringArg(args, "packageName")?.trim();
    if (!hasPackageId && !hasPackageName) return undefined;
    if (!packageId && !packageName) return undefined;
    return assertAiOwnedCompositePackage(findCompositePackageByIdOrName(packages, args)).id;
}

function normalizeCompositeStep(raw: unknown, index: number): CompositeToolStep {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`steps[${index}] 必须是对象`);
    const item = raw as Record<string, unknown>;
    const rawToolType = String(item.toolType || "auto").trim();
    const toolType = ["auto", "rest", "internal", "mcp", "composite", "script"].includes(rawToolType)
        ? rawToolType as CompositeToolStep["toolType"]
        : "auto";
    const toolName = String(item.toolName || item.name || "").trim();
    if (toolType !== "script" && !toolName) throw new Error(`steps[${index}].toolName 不能为空`);
    let argsTemplate: string | undefined;
    if ("argsTemplate" in item) {
        if (typeof item.argsTemplate === "string") {
            argsTemplate = item.argsTemplate.trim();
        } else if (item.argsTemplate && typeof item.argsTemplate === "object" && !Array.isArray(item.argsTemplate)) {
            argsTemplate = JSON.stringify(item.argsTemplate);
        } else {
            throw new Error(`steps[${index}].argsTemplate 必须是对象或 JSON 字符串`);
        }
        if (argsTemplate) validateJsonString(argsTemplate, `steps[${index}].argsTemplate`);
    }
    return {
        id: String(item.id || `step_${index + 1}`).trim(),
        name: typeof item.name === "string" ? item.name.trim() : undefined,
        toolType,
        toolId: optionalStringArg(item, "toolId")?.trim(),
        serverId: optionalStringArg(item, "serverId")?.trim(),
        toolName: toolName || undefined,
        argsTemplate: argsTemplate || "{}",
        script: optionalStringArg(item, "script"),
        saveAs: optionalStringArg(item, "saveAs")?.trim() || `step${index + 1}`,
    };
}

function normalizeCompositeSteps(value: unknown): CompositeToolStep[] {
    if (!Array.isArray(value)) throw new Error("steps 必须是数组");
    return value.map((item, index) => normalizeCompositeStep(item, index));
}

function normalizeCompositeToolPatch(raw: Record<string, unknown>, existing?: CompositeToolConfig): Partial<CompositeToolConfig> {
    const patch: Partial<CompositeToolConfig> = {};
    if ("name" in raw) {
        const name = String(raw.name || "").trim();
        if (!name) throw new Error("组合工具名称不能为空");
        patch.name = name;
    }
    if ("description" in raw) patch.description = String(raw.description || "").trim();
    if ("parameterSchema" in raw) {
        const parameterSchema = String(raw.parameterSchema || "").trim();
        if (!parameterSchema) throw new Error("parameterSchema 不能为空");
        validateJsonString(parameterSchema, "parameterSchema");
        patch.parameterSchema = parameterSchema;
    }
    if ("steps" in raw) patch.steps = normalizeCompositeSteps(raw.steps);
    if ("outputTemplate" in raw) patch.outputTemplate = String(raw.outputTemplate || "");
    if ("enabled" in raw) patch.enabled = optionalBooleanArg(raw.enabled) ?? Boolean(raw.enabled);

    const next = { ...existing, ...patch } as Partial<CompositeToolConfig>;
    if (!next.name?.trim()) throw new Error("组合工具名称不能为空");
    if (!next.parameterSchema?.trim()) throw new Error("parameterSchema 不能为空");
    validateJsonString(next.parameterSchema, "parameterSchema");
    if (!Array.isArray(next.steps)) throw new Error("steps 必须是数组");
    return patch;
}

function normalizeCompositePackagePatch(raw: Record<string, unknown>, existing?: CompositeToolPackageConfig): Partial<CompositeToolPackageConfig> {
    const patch: Partial<CompositeToolPackageConfig> = {};
    if ("name" in raw) {
        const name = String(raw.name || "").trim();
        if (!name) throw new Error("组合工具套件名称不能为空");
        patch.name = name;
    }
    if ("description" in raw) patch.description = String(raw.description || "").trim();
    if ("enabled" in raw) patch.enabled = optionalBooleanArg(raw.enabled) ?? Boolean(raw.enabled);
    const next = { ...existing, ...patch } as Partial<CompositeToolPackageConfig>;
    if (!next.name?.trim()) throw new Error("组合工具套件名称不能为空");
    return patch;
}

function summarizeCompositeTool(tool: CompositeToolConfig): string {
    return JSON.stringify({
        id: tool.id,
        packageId: tool.packageId,
        name: tool.name,
        description: tool.description,
        steps: tool.steps,
        enabled: tool.enabled,
        createdBy: tool.createdBy,
    }, null, 2);
}

function summarizeCompositePackage(pkg: CompositeToolPackageConfig): string {
    return JSON.stringify({
        id: pkg.id,
        name: pkg.name,
        description: pkg.description,
        enabled: pkg.enabled,
        createdBy: pkg.createdBy,
    }, null, 2);
}

async function executeToolboxManagementTool(call: ToolCall): Promise<ToolResult> {
    const capability = getInternalCapability(TOOLBOX_MANAGEMENT_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: call.name,
            success: false,
            error: "工具箱管理能力未启用",
            userNotice: "工具箱管理能力未启用",
        };
    }

    try {
        const tools = loadRestTools();
        const packages = loadRestToolPackages();
        const compositeTools = loadCompositeTools();
        const compositePackages = loadCompositeToolPackages();
        const now = Date.now();

        if (call.name === "添加组合工具套件") {
            const patch = normalizeCompositePackagePatch(call.args);
            if (compositePackages.some(pkg => pkg.name === patch.name)) throw new Error(`已存在同名组合工具套件：${patch.name}`);
            const nextPackage: CompositeToolPackageConfig = {
                id: generateToolboxCompositePackageId(),
                name: patch.name!,
                description: patch.description || "",
                enabled: patch.enabled ?? true,
                createdBy: "ai",
                createdAt: now,
                updatedAt: now,
            };
            saveCompositeToolPackages([nextPackage, ...compositePackages]);
            return {
                name: call.name,
                success: true,
                data: `已添加 AI 组合工具套件：\n${summarizeCompositePackage(nextPackage)}`,
                userNotice: `已添加组合套件：${nextPackage.name}`,
            };
        }

        if (call.name === "更新组合工具套件") {
            const target = assertAiOwnedCompositePackage(findCompositePackageByIdOrName(compositePackages, call.args));
            const rawUpdates = call.args.updates;
            if (!rawUpdates || typeof rawUpdates !== "object" || Array.isArray(rawUpdates)) throw new Error("updates 必须是对象");
            const patch = normalizeCompositePackagePatch(rawUpdates as Record<string, unknown>, target);
            if (patch.name && compositePackages.some(pkg => pkg.id !== target.id && pkg.name === patch.name)) {
                throw new Error(`已存在同名组合工具套件：${patch.name}`);
            }
            const updated: CompositeToolPackageConfig = { ...target, ...patch, createdBy: "ai", updatedAt: now };
            saveCompositeToolPackages(compositePackages.map(pkg => pkg.id === target.id ? updated : pkg));
            return {
                name: call.name,
                success: true,
                data: `已更新 AI 组合工具套件：\n${summarizeCompositePackage(updated)}`,
                userNotice: `已更新组合套件：${updated.name}`,
            };
        }

        if (call.name === "设置组合工具套件启用") {
            const target = assertAiOwnedCompositePackage(findCompositePackageByIdOrName(compositePackages, call.args));
            const enabled = optionalBooleanArg(call.args.enabled);
            if (enabled === undefined) throw new Error("enabled 必须是 boolean");
            const updated: CompositeToolPackageConfig = { ...target, enabled, updatedAt: now };
            saveCompositeToolPackages(compositePackages.map(pkg => pkg.id === target.id ? updated : pkg));
            return {
                name: call.name,
                success: true,
                data: `已${enabled ? "启用" : "停用"} AI 组合工具套件：\n${summarizeCompositePackage(updated)}`,
                userNotice: `已${enabled ? "启用" : "停用"}组合套件：${updated.name}`,
            };
        }

        if (call.name === "删除组合工具套件") {
            const target = assertAiOwnedCompositePackage(findCompositePackageByIdOrName(compositePackages, call.args));
            const childTools = compositeTools.filter(tool => tool.packageId === target.id);
            const lockedChild = childTools.find(tool => tool.builtIn || tool.createdBy !== "ai");
            if (lockedChild) throw new Error(`套件中包含非 AI 组合工具，不能删除：${lockedChild.name}`);
            saveCompositeToolPackages(compositePackages.filter(pkg => pkg.id !== target.id));
            saveCompositeTools(compositeTools.filter(tool => tool.packageId !== target.id));
            return {
                name: call.name,
                success: true,
                data: `已删除 AI 组合工具套件：${target.name} (${target.id})，同时删除 ${childTools.length} 个组合工具。`,
                userNotice: `已删除组合套件：${target.name}`,
            };
        }

        if (call.name === "添加组合工具") {
            const packageId = resolveOptionalAiCompositePackageId(call.args, compositePackages);
            const patch = normalizeCompositeToolPatch(call.args);
            if (compositeTools.some(tool => tool.name === patch.name)) throw new Error(`已存在同名组合工具：${patch.name}`);
            const nextTool: CompositeToolConfig = {
                id: generateToolboxCompositeId(),
                packageId,
                name: patch.name!,
                description: patch.description || "",
                parameterSchema: patch.parameterSchema!,
                steps: patch.steps || [],
                outputTemplate: patch.outputTemplate || "",
                enabled: patch.enabled ?? true,
                createdBy: "ai",
                createdAt: now,
                updatedAt: now,
            };
            saveCompositeTools([nextTool, ...compositeTools]);
            return {
                name: call.name,
                success: true,
                data: `已添加 AI 组合工具：\n${summarizeCompositeTool(nextTool)}`,
                userNotice: `已添加组合工具：${nextTool.name}`,
            };
        }

        if (call.name === "更新组合工具") {
            const target = assertAiOwnedCompositeTool(findCompositeToolByIdOrName(compositeTools, call.args));
            const rawUpdates = call.args.updates;
            if (!rawUpdates || typeof rawUpdates !== "object" || Array.isArray(rawUpdates)) throw new Error("updates 必须是对象");
            const patch = normalizeCompositeToolPatch(rawUpdates as Record<string, unknown>, target);
            if ("packageId" in rawUpdates || "packageName" in rawUpdates) {
                patch.packageId = resolveOptionalAiCompositePackageId(rawUpdates as Record<string, unknown>, compositePackages);
            }
            if (patch.name && compositeTools.some(tool => tool.id !== target.id && tool.name === patch.name)) {
                throw new Error(`已存在同名组合工具：${patch.name}`);
            }
            const updated: CompositeToolConfig = { ...target, ...patch, createdBy: "ai", updatedAt: now };
            saveCompositeTools(compositeTools.map(tool => tool.id === target.id ? updated : tool));
            return {
                name: call.name,
                success: true,
                data: `已更新 AI 组合工具：\n${summarizeCompositeTool(updated)}`,
                userNotice: `已更新组合工具：${updated.name}`,
            };
        }

        if (call.name === "设置组合工具启用") {
            const target = assertAiOwnedCompositeTool(findCompositeToolByIdOrName(compositeTools, call.args));
            const enabled = optionalBooleanArg(call.args.enabled);
            if (enabled === undefined) throw new Error("enabled 必须是 boolean");
            const updated: CompositeToolConfig = { ...target, enabled, updatedAt: now };
            saveCompositeTools(compositeTools.map(tool => tool.id === target.id ? updated : tool));
            return {
                name: call.name,
                success: true,
                data: `已${enabled ? "启用" : "停用"} AI 组合工具：\n${summarizeCompositeTool(updated)}`,
                userNotice: `已${enabled ? "启用" : "停用"}组合工具：${updated.name}`,
            };
        }

        if (call.name === "删除组合工具") {
            const target = assertAiOwnedCompositeTool(findCompositeToolByIdOrName(compositeTools, call.args));
            saveCompositeTools(compositeTools.filter(tool => tool.id !== target.id));
            return {
                name: call.name,
                success: true,
                data: `已删除 AI 组合工具：${target.name} (${target.id})`,
                userNotice: `已删除组合工具：${target.name}`,
            };
        }

        if (call.name === "添加REST套件") {
            const patch = normalizeRestPackagePatch(call.args);
            if (packages.some(pkg => pkg.name === patch.name)) throw new Error(`已存在同名 REST 套件：${patch.name}`);
            const nextPackage: RestToolPackageConfig = {
                id: generateToolboxPackageId(),
                name: patch.name!,
                description: patch.description || "",
                enabled: patch.enabled ?? true,
                createdBy: "ai",
                createdAt: now,
                updatedAt: now,
            };
            saveRestToolPackages([nextPackage, ...packages]);
            return {
                name: call.name,
                success: true,
                data: `已添加 AI REST 套件：\n${summarizeRestPackage(nextPackage)}`,
                userNotice: `已添加套件：${nextPackage.name}`,
            };
        }

        if (call.name === "更新REST套件") {
            const target = assertAiOwnedRestPackage(findRestPackageByIdOrName(packages, call.args));
            const rawUpdates = call.args.updates;
            if (!rawUpdates || typeof rawUpdates !== "object" || Array.isArray(rawUpdates)) throw new Error("updates 必须是对象");
            const patch = normalizeRestPackagePatch(rawUpdates as Record<string, unknown>, target);
            if (patch.name && packages.some(pkg => pkg.id !== target.id && pkg.name === patch.name)) {
                throw new Error(`已存在同名 REST 套件：${patch.name}`);
            }
            const updated: RestToolPackageConfig = { ...target, ...patch, createdBy: "ai", updatedAt: now };
            saveRestToolPackages(packages.map(pkg => pkg.id === target.id ? updated : pkg));
            return {
                name: call.name,
                success: true,
                data: `已更新 AI REST 套件：\n${summarizeRestPackage(updated)}`,
                userNotice: `已更新套件：${updated.name}`,
            };
        }

        if (call.name === "设置REST套件启用") {
            const target = assertAiOwnedRestPackage(findRestPackageByIdOrName(packages, call.args));
            const enabled = optionalBooleanArg(call.args.enabled);
            if (enabled === undefined) throw new Error("enabled 必须是 boolean");
            const updated: RestToolPackageConfig = { ...target, enabled, updatedAt: now };
            saveRestToolPackages(packages.map(pkg => pkg.id === target.id ? updated : pkg));
            return {
                name: call.name,
                success: true,
                data: `已${enabled ? "启用" : "停用"} AI REST 套件：\n${summarizeRestPackage(updated)}`,
                userNotice: `已${enabled ? "启用" : "停用"}套件：${updated.name}`,
            };
        }

        if (call.name === "删除REST套件") {
            const target = assertAiOwnedRestPackage(findRestPackageByIdOrName(packages, call.args));
            const childTools = tools.filter(tool => tool.packageId === target.id);
            const lockedChild = childTools.find(tool => tool.builtIn || tool.createdBy !== "ai");
            if (lockedChild) throw new Error(`套件中包含非 AI 工具，不能删除：${lockedChild.name}`);
            saveRestToolPackages(packages.filter(pkg => pkg.id !== target.id));
            saveRestTools(tools.filter(tool => tool.packageId !== target.id));
            return {
                name: call.name,
                success: true,
                data: `已删除 AI REST 套件：${target.name} (${target.id})，同时删除 ${childTools.length} 个子工具。`,
                userNotice: `已删除套件：${target.name}`,
            };
        }

        if (call.name === "添加REST工具") {
            const packageId = resolveOptionalAiRestPackageId(call.args, packages);
            const patch = normalizeRestToolPatch(call.args);
            if (tools.some(tool => tool.name === patch.name)) throw new Error(`已存在同名工具：${patch.name}`);
            const nextTool: RestToolConfig = {
                id: generateToolboxToolId(),
                packageId,
                name: patch.name!,
                description: patch.description || "",
                endpoint: patch.endpoint!,
                method: patch.method || "GET",
                headers: patch.headers,
                bodyTemplate: patch.bodyTemplate,
                parameterSchema: patch.parameterSchema!,
                fixedParams: patch.fixedParams,
                enabled: patch.enabled ?? true,
                directFetch: patch.directFetch ?? true,
                createdBy: "ai",
                createdAt: now,
                updatedAt: now,
            };
            saveRestTools([nextTool, ...tools]);
            return {
                name: call.name,
                success: true,
                data: `已添加 AI REST 工具：\n${summarizeRestTool(nextTool)}`,
                userNotice: `已添加工具：${nextTool.name}`,
            };
        }

        if (call.name === "更新REST工具") {
            const target = assertAiOwnedRestTool(findRestToolByIdOrName(tools, call.args));
            const rawUpdates = call.args.updates;
            if (!rawUpdates || typeof rawUpdates !== "object" || Array.isArray(rawUpdates)) throw new Error("updates 必须是对象");
            const patch = normalizeRestToolPatch(rawUpdates as Record<string, unknown>, target);
            if ("packageId" in rawUpdates || "packageName" in rawUpdates) {
                patch.packageId = resolveOptionalAiRestPackageId(rawUpdates as Record<string, unknown>, packages);
            }
            if (patch.name && tools.some(tool => tool.id !== target.id && tool.name === patch.name)) {
                throw new Error(`已存在同名工具：${patch.name}`);
            }
            const updated: RestToolConfig = { ...target, ...patch, createdBy: "ai", updatedAt: now };
            saveRestTools(tools.map(tool => tool.id === target.id ? updated : tool));
            return {
                name: call.name,
                success: true,
                data: `已更新 AI REST 工具：\n${summarizeRestTool(updated)}`,
                userNotice: `已更新工具：${updated.name}`,
            };
        }

        if (call.name === "设置REST工具启用") {
            const target = assertAiOwnedRestTool(findRestToolByIdOrName(tools, call.args));
            const enabled = optionalBooleanArg(call.args.enabled);
            if (enabled === undefined) throw new Error("enabled 必须是 boolean");
            const updated: RestToolConfig = { ...target, enabled, updatedAt: now };
            saveRestTools(tools.map(tool => tool.id === target.id ? updated : tool));
            return {
                name: call.name,
                success: true,
                data: `已${enabled ? "启用" : "停用"} AI REST 工具：\n${summarizeRestTool(updated)}`,
                userNotice: `已${enabled ? "启用" : "停用"}工具：${updated.name}`,
            };
        }

        const target = assertAiOwnedRestTool(findRestToolByIdOrName(tools, call.args));
        saveRestTools(tools.filter(tool => tool.id !== target.id));
        return {
            name: call.name,
            success: true,
            data: `已删除 AI REST 工具：${target.name} (${target.id})`,
            userNotice: `已删除工具：${target.name}`,
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
            name: call.name,
            success: false,
            error: message,
            userNotice: `${call.name}失败：${message}`,
        };
    }
}

async function executeNoteWallTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(NOTE_WALL_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: call.name,
            success: false,
            error: "便签墙能力未启用",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "便签墙能力未启用",
        };
    }

    if (!isSupportedChatToolContext(context)) {
        return {
            name: call.name,
            success: false,
            error: "当前场景暂不支持便签墙动作",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "当前场景暂不支持便签墙动作",
        };
    }

    try {
        switch (call.name) {
            case "查看便签列表":
                return await executeNoteWallListTool(call.args);
            case "查看便签详情及评论":
                return await executeNoteWallDetailTool(call.args);
            case "发送便签":
                return await executeNoteWallCreateNoteTool(call.args, context.characterId);
            case "发送便签评论":
                return await executeNoteWallCreateCommentTool(call.args, context.characterId);
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
            name: call.name,
            success: false,
            error: message,
            continueConversation: false,
            persistToHistory: false,
            userNotice: `${call.name}失败：${message}`,
        };
    }

    return {
        name: call.name,
        success: false,
        error: "未知便签墙动作",
        continueConversation: false,
        persistToHistory: false,
        userNotice: "未知便签墙动作",
    };
}

async function executeMusicControlTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(MUSIC_CONTROL_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: call.name,
            success: false,
            error: "网易云音乐能力未启用",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "网易云音乐能力未启用",
        };
    }

    if (context?.appId !== "chat" && context?.appId !== "group_chat") {
        return {
            name: call.name,
            success: false,
            error: "当前场景暂不支持网易云音乐动作",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "当前场景暂不支持网易云音乐动作",
        };
    }

    try {
        switch (call.name) {
            case "查看音乐状态":
                return executeMusicStatusTool(call.name);
            case "查看音乐库概览":
                return await executeMusicOverviewTool(call.args);
            case "查看歌单歌曲":
                return await executeMusicPlaylistTracksTool(call.args);
            case "搜索音乐":
                return await executeMusicSearchTool(call.args);
            case "播放音乐":
                return await executeMusicPlayTool(call.args);
            case "加入播放列表":
                return await executeMusicQueueTool(call.args);
            case "切换音乐":
                return executeMusicSwitchTool(call.args);
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
            name: call.name,
            success: false,
            error: message,
            continueConversation: false,
            persistToHistory: false,
            userNotice: `${call.name}失败：${message}`,
        };
    }

    return {
        name: call.name,
        success: false,
        error: "未知网易云音乐动作",
        continueConversation: false,
        persistToHistory: false,
        userNotice: "未知网易云音乐动作",
    };
}

async function executeCalendarTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(CALENDAR_MANAGEMENT_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: call.name,
            success: false,
            error: "日历管理能力未启用",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "日历管理能力未启用",
        };
    }

    if (!isSupportedChatToolContext(context)) {
        return {
            name: call.name,
            success: false,
            error: "当前场景暂不支持日历管理动作",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "当前场景暂不支持日历管理动作",
        };
    }

    try {
        switch (call.name) {
            case "查看日程":
                return executeCalendarListTool(call.args, context.characterId);
            case "添加日程":
                return executeCalendarAddTool(call.args, context.characterId);
            case "修改日程":
                return executeCalendarUpdateTool(call.args, context.characterId);
            case "取消日程":
                return executeCalendarDeleteTool(call.args, context.characterId);
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
            name: call.name,
            success: false,
            error: message,
            continueConversation: false,
            persistToHistory: false,
            userNotice: `${call.name}失败：${message}`,
        };
    }

    return {
        name: call.name,
        success: false,
        error: "未知日历管理动作",
        continueConversation: false,
        persistToHistory: false,
        userNotice: "未知日历管理动作",
    };
}

function executeCalendarListTool(args: Record<string, unknown>, characterId: string): ToolResult {
    const timeZone = normalizeTimeZone(loadCharacters().find(c => c.id === characterId)?.timeZone);
    const date = normalizeCalendarDate(args.date ?? args.weekDate ?? args.week_date, { fallbackTodayIso: resolveCharacterTodayIso(characterId) });
    if (!date) return calendarToolFailure("查看日程", "日期格式无效，请使用 YYYY-MM-DD", "日期格式无效");
    const weekStart = getWeekStartIso(parseIsoDate(date));
    const plan = loadCalendarWeekPlan("character", characterId, weekStart);
    return {
        name: "查看日程",
        success: true,
        data: truncate(JSON.stringify({
            ownerType: "character",
            ownerId: characterId,
            weekStart,
            timeZone: timeZone || undefined,
            dates: getWeekDates(weekStart),
            items: sortScheduleItems(plan?.items ?? []).map(formatCalendarItemForTool),
        })),
        continueConversation: true,
        persistToHistory: true,
        userNotice: "已查看日程",
    };
}

function executeCalendarAddTool(args: Record<string, unknown>, characterId: string): ToolResult {
    const parsed = parseCalendarDraft(args);
    if (!parsed.ok) return calendarToolFailure("添加日程", parsed.error, parsed.notice);

    const weekStart = getWeekStartIso(parseIsoDate(parsed.item.date));
    const plan = upsertCalendarScheduleItem("character", characterId, weekStart, parsed.item);
    const saved = plan.items.find(item => item.title === parsed.item.title && item.date === parsed.item.date && item.startTime === parsed.item.startTime);
    dispatchCalendarUpdated();
    return {
        name: "添加日程",
        success: true,
        data: `日程添加成功：${formatCalendarItemSummary(saved ?? parsed.item)}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已添加日程",
    };
}

function executeCalendarUpdateTool(args: Record<string, unknown>, characterId: string): ToolResult {
    const found = findCalendarItemByArgs(args, "character", characterId);
    if (!found) return calendarToolFailure("修改日程", "未找到匹配的日程", "未找到要修改的日程");

    const parsed = parseCalendarDraft(args);
    if (!parsed.ok) return calendarToolFailure("修改日程", parsed.error, parsed.notice);

    const nextWeekStart = getWeekStartIso(parseIsoDate(parsed.item.date));
    if (found.weekStart !== nextWeekStart) {
        deleteCalendarScheduleItem("character", characterId, found.weekStart, found.item.id);
    }
    upsertCalendarScheduleItem("character", characterId, nextWeekStart, {
        ...parsed.item,
        id: found.item.id,
        createdAt: found.item.createdAt,
    });
    dispatchCalendarUpdated();
    return {
        name: "修改日程",
        success: true,
        data: `日程修改成功：${formatCalendarItemSummary(parsed.item)}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已修改日程",
    };
}

function executeCalendarDeleteTool(args: Record<string, unknown>, characterId: string): ToolResult {
    const found = findCalendarItemByArgs(args, "character", characterId);
    if (!found) return calendarToolFailure("取消日程", "未找到匹配的日程", "未找到要取消的日程");

    deleteCalendarScheduleItem("character", characterId, found.weekStart, found.item.id);
    dispatchCalendarUpdated();
    return {
        name: "取消日程",
        success: true,
        data: `日程已取消：${formatCalendarItemSummary(found.item)}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已取消日程",
    };
}

type CalendarDraftParseResult =
    | { ok: true; item: Omit<CalendarScheduleItem, "id" | "weekday" | "colorKey" | "createdAt" | "updatedAt"> }
    | { ok: false; error: string; notice: string };

function parseCalendarDraft(args: Record<string, unknown>): CalendarDraftParseResult {
    const date = normalizeCalendarDate(args.date, { fallbackToToday: false });
    if (!date) return { ok: false, error: "缺少有效日期，请使用 YYYY-MM-DD", notice: "日期格式无效" };

    const startTime = normalizeTime(cleanToolString(args.startTime ?? args.start_time ?? args.start, 16));
    const endTime = normalizeTime(cleanToolString(args.endTime ?? args.end_time ?? args.end, 16));
    if (!startTime || !endTime || !isCalendarTimeRangeAllowed(startTime, endTime)) {
        return { ok: false, error: "时间无效，需使用 HH:MM 且开始时间早于结束时间", notice: "日程时间无效" };
    }

    const title = cleanToolString(args.title ?? args.task ?? args.content, 120);
    if (!title) return { ok: false, error: "缺少 title 参数", notice: "日程事项为空" };

    const location = cleanToolString(args.location ?? args.place, 80) || "无";
    const emoji = sanitizeScheduleEmoji(cleanToolString(args.emoji ?? args.icon, 16));
    return {
        ok: true,
        item: {
            date,
            startTime,
            endTime,
            location,
            title,
            emoji,
            source: "generated",
        },
    };
}

function normalizeCalendarDate(value: unknown, options?: { fallbackToToday?: boolean; fallbackTodayIso?: string }): string | null {
    const rawInput = cleanToolString(value, 24);
    const raw = rawInput || options?.fallbackTodayIso || (options?.fallbackToToday ? formatIsoDate(new Date()) : "");
    if (!raw) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const date = parseIsoDate(raw);
    if (Number.isNaN(date.getTime())) return null;
    return formatIsoDate(date) === raw ? raw : null;
}

/** 角色日程的"今天"按角色本地时区算，否则跨时区时会落到错误日期 */
function resolveCharacterTodayIso(characterId: string): string {
    const timeZone = normalizeTimeZone(loadCharacters().find(c => c.id === characterId)?.timeZone);
    return timeZone ? getZonedDateIso(new Date(), timeZone) : formatIsoDate(new Date());
}

function findCalendarItemByArgs(
    args: Record<string, unknown>,
    ownerType: CalendarOwnerType,
    ownerId: string,
): { weekStart: string; item: CalendarScheduleItem } | null {
    const itemId = cleanToolString(args.itemId ?? args.item_id ?? args.id, 120);
    const keyword = cleanToolString(args.keyword ?? args.query ?? args.title, 120);
    const date = normalizeCalendarDate(args.date, { fallbackToToday: false });

    if (itemId) {
        for (const plan of loadOwnerCalendarPlans(ownerType, ownerId)) {
            const found = plan.items.find(item => item.id === itemId);
            if (found) return { weekStart: plan.weekStart, item: found };
        }
    }

    if (!keyword) return null;
    for (const weekStart of getCalendarSearchWeekStarts(date)) {
        const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
        if (!plan) continue;
        const found = plan.items.find(item => calendarKeywordMatch(keyword, item.title, item.location));
        if (found) return { weekStart, item: found };
    }
    return null;
}

function getCalendarSearchWeekStarts(dateHint: string | null): string[] {
    const starts = new Set<string>();
    if (dateHint) starts.add(getWeekStartIso(parseIsoDate(dateHint)));
    const now = new Date();
    for (let offset = -4; offset <= 4; offset++) {
        const d = new Date(now);
        d.setDate(d.getDate() + offset * 7);
        starts.add(getWeekStartIso(d));
    }
    return [...starts];
}

function calendarKeywordMatch(keyword: string, title: string, location?: string): boolean {
    const kw = keyword.replace(/\s+/g, "");
    const t = title.replace(/\s+/g, "");
    if (!kw || !t) return false;
    if (t.includes(kw) || kw.includes(t)) return true;
    if (location && location !== "无") {
        const loc = location.replace(/\s+/g, "");
        const combined1 = loc + t;
        const combined2 = t + loc;
        if (kw.includes(combined1) || combined1.includes(kw)) return true;
        if (kw.includes(combined2) || combined2.includes(kw)) return true;
    }
    return false;
}

function formatCalendarItemForTool(item: CalendarScheduleItem): Record<string, unknown> {
    return {
        itemId: item.id,
        date: item.date,
        weekday: item.weekday || getWeekdayLabel(item.date),
        startTime: item.startTime,
        endTime: item.endTime,
        location: item.location,
        title: item.title,
        emoji: item.emoji || "",
        source: item.source,
    };
}

function formatCalendarItemSummary(item: Pick<CalendarScheduleItem, "date" | "startTime" | "endTime" | "location" | "title">): string {
    return `${item.date} ${item.startTime}-${item.endTime} @${item.location || "无"} ${item.title}`;
}

function calendarToolFailure(name: string, error: string, userNotice: string): ToolResult {
    return {
        name,
        success: false,
        error,
        continueConversation: false,
        persistToHistory: false,
        userNotice,
    };
}

function dispatchCalendarUpdated(): void {
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("calendar-updated"));
    }
}

// ── 日程便签（角色自己记 user 的日程，逐轮换算「还有多久 / 已进行多久」）──

function isScheduleNoteToolName(name: string): boolean {
    return name === "记录日程"
        || name === "更新日程"
        || name === "结束日程"
        || name === "列出日程";
}

const SCHEDULE_NOTE_HOUR = 3_600_000;
const SCHEDULE_NOTE_DAY = 86_400_000;

/**
 * 解析便签时间，支持四种写法：
 *   "+40m" / "+2h" / "+30"   相对现在
 *   "40分钟后" / "2小时后"     相对现在（自然写法）
 *   "HH:MM"                   今天该时刻（已过则算明天；allowPastHours 内则仍算今天）
 *   "YYYY-MM-DD HH:MM"        具体日期时间（只给日期时按当天 09:00）
 * "24:00" 一律视作次日 00:00。
 * 返回毫秒时间戳，无法解析返回 null。
 */
function parseScheduleNoteTime(
    raw: unknown,
    now = new Date(),
    options?: { allowPastHours?: number },
): number | null {
    const text = String(raw ?? "").trim();
    if (!text) return null;

    const relative = text.match(/^\+\s*(\d+(?:\.\d+)?)\s*(m|min|分钟|h|小时|d|天)?$/i);
    if (relative) {
        const value = Number.parseFloat(relative[1]);
        const unit = (relative[2] || "m").toLowerCase();
        const factor = unit.startsWith("h") || unit === "小时" ? SCHEDULE_NOTE_HOUR
            : unit.startsWith("d") || unit === "天" ? SCHEDULE_NOTE_DAY
            : 60_000;
        return now.getTime() + value * factor;
    }

    const natural = text.match(/^(\d+(?:\.\d+)?)\s*(分钟|小时|天)\s*(?:后|之后|以后)$/);
    if (natural) {
        const value = Number.parseFloat(natural[1]);
        const factor = natural[2] === "小时" ? SCHEDULE_NOTE_HOUR : natural[2] === "天" ? SCHEDULE_NOTE_DAY : 60_000;
        return now.getTime() + value * factor;
    }

    const clock = matchScheduleClock(text);
    if (clock) {
        const target = new Date(now);
        // 24:00 = 次日 00:00
        target.setDate(target.getDate() + clock.dayShift);
        target.setHours(clock.hours, clock.minutes, 0, 0);
        if (target.getTime() <= now.getTime()) {
            // 状态事件允许「已经开始但没过多久」：留一个回看窗口，否则「从12点开始」在 13 点会被推到明天
            const graceMs = (options?.allowPastHours ?? 0) * SCHEDULE_NOTE_HOUR;
            const lateMs = now.getTime() - target.getTime();
            if (!(graceMs > 0 && lateMs <= graceMs)) target.setDate(target.getDate() + 1);
        }
        return target.getTime();
    }

    const dateTime = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2})[:：](\d{1,2})$/);
    if (dateTime) {
        const [, y, mo, d, h, mi] = dateTime;
        return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), 0, 0).getTime();
    }

    const dateOnly = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (dateOnly) {
        const [, y, mo, d] = dateOnly;
        return new Date(Number(y), Number(mo) - 1, Number(d), 9, 0, 0, 0).getTime();
    }

    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
}

/** 解析 "HH:MM"（含 24:00 写法）。无法解析返回 null。 */
function matchScheduleClock(text: string): { hours: number; minutes: number; dayShift: number } | null {
    const match = text.match(/^(\d{1,2})[:：](\d{1,2})$/);
    if (!match) return null;
    let hours = Number.parseInt(match[1], 10);
    const minutes = Number.parseInt(match[2], 10);
    if (minutes > 59) return null;
    let dayShift = 0;
    if (hours === 24) {
        if (minutes !== 0) return null;
        hours = 0;
        dayShift = 1;
    }
    if (hours > 23) return null;
    return { hours, minutes, dayShift };
}

/**
 * 结束时间解析：HH:MM 一律以「开始时间所在的那一天」为锚点，早于开始时间就顺延一天。
 * 这样 23:00 → 00:00 这种跨零点区间不会被误判成「结束早于开始」，也不会因为两个时刻
 * 各自相对「现在」取整而在深夜整段错位。
 */
function parseScheduleUntil(raw: unknown, atMs: number, now = new Date()): number | null {
    const text = String(raw ?? "").trim();
    if (!text) return null;
    // 相对写法仍相对现在（"+2h" = 从现在起两小时）
    if (/^\+/.test(text) || /(分钟|小时|天)\s*(?:后|之后|以后)$/.test(text)) {
        return parseScheduleNoteTime(text, now);
    }
    const clock = matchScheduleClock(text);
    if (clock) {
        const target = new Date(atMs);
        target.setDate(target.getDate() + clock.dayShift);
        target.setHours(clock.hours, clock.minutes, 0, 0);
        while (target.getTime() <= atMs) target.setDate(target.getDate() + 1);
        return target.getTime();
    }
    return parseScheduleNoteTime(text, now);
}

function scheduleNoteFailure(name: string, error: string, userNotice: string): ToolResult {
    return {
        name,
        success: false,
        error,
        continueConversation: false,
        persistToHistory: false,
        userNotice,
    };
}

function resolveScheduleNoteTarget(note: ScheduleNote, now = new Date()): string {
    if (note.kind === "state") {
        const endMs = resolveStateNoteEnd(note);
        return now.getTime() >= new Date(note.at).getTime()
            ? `从 ${formatClockLabel(note.at, now)} 开始，预计 ${formatClockLabel(new Date(endMs).toISOString(), now)} 结束`
            : `${formatClockLabel(note.at, now)} 开始`;
    }
    return formatClockLabel(note.at, now);
}

async function executeScheduleNoteTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(SCHEDULE_NOTE_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return scheduleNoteFailure(call.name, "日程便签能力未启用", "日程便签能力未启用");
    }
    if (!isSupportedChatToolContext(context)) {
        return scheduleNoteFailure(call.name, "当前场景暂不支持日程便签", "当前场景暂不支持日程便签");
    }

    const characterId = context.characterId;
    const sessionId = context.sessionId || "";
    const now = new Date();
    // 便签记的是「对方（user）」的日程：回执里带上归属，避免角色把它当成自己的安排
    const ownerName = (() => {
        try {
            return resolveUserIdentity(characterId, "chat")?.name?.trim() || "对方";
        } catch {
            return "对方";
        }
    })();

    try {
        switch (call.name) {
            case "记录日程": {
                const kind = String(call.args.kind ?? "").trim();
                if (!SCHEDULE_NOTE_KINDS.includes(kind as ScheduleNoteKind)) {
                    return scheduleNoteFailure("记录日程", "kind 必须是 instant / state / reminder / future", "记录日程失败：类型无效");
                }
                const title = cleanToolString(call.args.title, 80);
                if (!title) return scheduleNoteFailure("记录日程", "缺少 title", "记录日程失败：缺少事项");
                const atMs = parseScheduleNoteTime(call.args.at, now, { allowPastHours: kind === "state" ? 12 : 0 });
                if (atMs === null) {
                    return scheduleNoteFailure("记录日程", "at 格式无效，可用 \"HH:MM\"、\"YYYY-MM-DD HH:MM\" 或 \"+40m\"", "记录日程失败：时间格式无效");
                }
                const atIso = new Date(atMs).toISOString();
                let untilIso: string | undefined;
                if (kind === "state") {
                    const untilMs = parseScheduleUntil(call.args.until, atMs, now);
                    if (untilMs !== null) {
                        if (untilMs <= atMs) {
                            return scheduleNoteFailure("记录日程", "until 必须晚于 at", "记录日程失败：结束时间早于开始时间");
                        }
                        untilIso = new Date(untilMs).toISOString();
                    }
                }
                const extraNote = cleanToolString(call.args.note, 200);
                const saved = addScheduleNote({
                    characterId,
                    sessionId,
                    kind: kind as ScheduleNoteKind,
                    title,
                    at: atIso,
                    ...(untilIso ? { until: untilIso } : {}),
                    ...(kind === "state"
                        ? { expireMinutes: numberArg(call.args.expireMinutes, 1, 1440, DEFAULT_STATE_EXPIRE_MINUTES) }
                        : {}),
                    ...(extraNote ? { note: extraNote } : {}),
                });
                return {
                    name: "记录日程",
                    success: true,
                    data: `已记下${SCHEDULE_NOTE_KIND_LABELS[saved.kind]}「${saved.title}」（这是${ownerName}的日程，不是你自己的）：${resolveScheduleNoteTarget(saved, now)}，id=${saved.id}。`,
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: `已记下日程：${saved.title}`,
                };
            }
            case "更新日程": {
                const found = findScheduleNoteByArgs(call.args, characterId);
                if (!found) return scheduleNoteFailure("更新日程", "未找到匹配的便签", "未找到要更新的日程");
                const patch: Record<string, unknown> = {};
                if (call.args.title !== undefined) {
                    const title = cleanToolString(call.args.title, 80);
                    if (!title) return scheduleNoteFailure("更新日程", "title 不能为空", "更新日程失败：事项为空");
                    patch.title = title;
                }
                if (call.args.kind !== undefined) {
                    const kind = String(call.args.kind).trim();
                    if (!SCHEDULE_NOTE_KINDS.includes(kind as ScheduleNoteKind)) {
                        return scheduleNoteFailure("更新日程", "kind 必须是 instant / state / reminder / future", "更新日程失败：类型无效");
                    }
                    patch.kind = kind;
                }
                const nextKind = (patch.kind as ScheduleNoteKind | undefined) ?? found.kind;
                let nextAtMs = new Date(found.at).getTime();
                if (call.args.at !== undefined) {
                    const atMs = parseScheduleNoteTime(call.args.at, now, { allowPastHours: nextKind === "state" ? 12 : 0 });
                    if (atMs === null) return scheduleNoteFailure("更新日程", "at 格式无效", "更新日程失败：时间格式无效");
                    nextAtMs = atMs;
                    patch.at = new Date(atMs).toISOString();
                }
                if (call.args.until !== undefined) {
                    // 结束时间以（新的）开始时间为锚点解析，避免跨零点被误判
                    const untilMs = parseScheduleUntil(call.args.until, nextAtMs, now);
                    if (untilMs !== null && untilMs <= nextAtMs) {
                        return scheduleNoteFailure("更新日程", "until 必须晚于 at", "更新日程失败：结束时间早于开始时间");
                    }
                    patch.until = untilMs === null ? undefined : new Date(untilMs).toISOString();
                }
                if (call.args.expireMinutes !== undefined) {
                    patch.expireMinutes = numberArg(call.args.expireMinutes, 1, 1440, DEFAULT_STATE_EXPIRE_MINUTES);
                }
                if (call.args.note !== undefined) {
                    patch.note = cleanToolString(call.args.note, 200);
                }
                const updated = updateScheduleNote(found.id, patch as Parameters<typeof updateScheduleNote>[1]);
                if (!updated) return scheduleNoteFailure("更新日程", "更新失败", "更新日程失败");
                return {
                    name: "更新日程",
                    success: true,
                    data: `已更新：${SCHEDULE_NOTE_KIND_LABELS[updated.kind]}「${updated.title}」，${resolveScheduleNoteTarget(updated, now)}。`,
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: `已更新日程：${updated.title}`,
                };
            }
            case "结束日程": {
                const found = findScheduleNoteByArgs(call.args, characterId);
                if (!found) return scheduleNoteFailure("结束日程", "未找到匹配的便签", "未找到要结束的日程");
                updateScheduleNote(found.id, { done: true });
                return {
                    name: "结束日程",
                    success: true,
                    data: `已结束：「${found.title}」。`,
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: `已结束日程：${found.title}`,
                };
            }
            case "列出日程": {
                const notes = loadScheduleNotesByCharacter(characterId).filter(note => !note.done);
                if (notes.length === 0) {
                    return {
                        name: "列出日程",
                        success: true,
                        data: "当前没有记下的日程便签。",
                        continueConversation: false,
                        persistToHistory: false,
                        userNotice: "暂无日程便签",
                    };
                }
                const lines = notes.map(note => {
                    const target = resolveScheduleNoteTarget(note, now);
                    return `- ${note.title}（${SCHEDULE_NOTE_KIND_LABELS[note.kind]}）${target}，id=${note.id}`;
                });
                return {
                    name: "列出日程",
                    success: true,
                    data: `当前共有 ${notes.length} 条日程便签（都是关于${ownerName}的，不是你自己的）：\n${lines.join("\n")}`,
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: `共 ${notes.length} 条日程便签`,
                };
            }
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return scheduleNoteFailure(call.name, message, `${call.name}失败：${message}`);
    }

    return scheduleNoteFailure(call.name, "未知日程便签动作", "未知日程便签动作");
}

function findScheduleNoteByArgs(args: Record<string, unknown>, characterId: string): ScheduleNote | undefined {
    const notes = loadScheduleNotesByCharacter(characterId);
    const id = cleanToolString(args.id, 80);
    if (id) {
        const byId = notes.find(note => note.id === id);
        if (byId) return byId;
    }
    const title = cleanToolString(args.title, 80);
    if (title) {
        const norm = (value: string) => value.replace(/\s+/g, "").toLowerCase();
        const target = norm(title);
        const candidates = notes.filter(note => !note.done);
        return candidates.find(note => norm(note.title) === target)
            || candidates.find(note => norm(note.title).includes(target) || target.includes(norm(note.title)));
    }
    return undefined;
}

// ── 角色电脑（角色自己的云端小电脑）───────────────

function agentComputerMimeFor(path: string): string {
    const ext = path.split(".").pop()?.toLowerCase() || "";
    const map: Record<string, string> = {
        png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
        mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4",
        mp4: "video/mp4", webm: "video/webm",
        txt: "text/plain", md: "text/markdown", json: "application/json", html: "text/html",
    };
    return map[ext] || "application/octet-stream";
}

async function executeAgentComputerTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const failed = (error: string, userNotice?: string): ToolResult => ({
        name: call.name, success: false, error, continueConversation: false, persistToHistory: false, userNotice,
    });
    const capability = getInternalCapability(AGENT_COMPUTER_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") return failed("角色电脑能力未启用");
    if (!isAgentComputerConfigured()) return failed("角色电脑尚未连接（设置 → 角色电脑）");
    if (!isSupportedChatToolContext(context)) return failed("当前场景暂不支持角色电脑");

    const workspace = characterWorkspace(context.characterId);
    const args = call.args || {};
    const op = String(args.op ?? "").trim();
    const path = String(args.path ?? "").trim();
    const baseName = path.split("/").pop() || path;

    try {
        if (op === "write") {
            const content = String(args.content ?? "");
            if (!path) return failed("缺少 path");
            if (!content) return failed("缺少 content");
            await agentComputerRequest("write", workspace, { path, content });
            return {
                name: call.name, success: true,
                data: `已写入自己电脑：${path}（${content.length} 字符）`,
                continueConversation: true, persistToHistory: false,
                userNotice: `📂 在自己的电脑上写下了《${baseName}》`,
            };
        }
        if (op === "read") {
            if (!path) return failed("缺少 path");
            const data = await agentComputerRequest<{ content: string; truncated: boolean }>("read", workspace, { path, maxChars: 20000 });
            return {
                name: call.name, success: true,
                data: `${path} 的内容：\n${data.content}${data.truncated ? "\n…（已截断）" : ""}`,
                continueConversation: true, persistToHistory: false,
            };
        }
        if (op === "list") {
            const data = await agentComputerRequest<{ entries: Array<{ name: string; dir: boolean }> }>("list", workspace, { path: path || "/" });
            const listing = data.entries.length
                ? data.entries.map(entry => `${entry.dir ? "[目录]" : "[文件]"} ${entry.name}`).join("\n")
                : "（空目录）";
            return {
                name: call.name, success: true,
                data: `${path || "/"} 下：\n${listing}`,
                continueConversation: true, persistToHistory: false,
            };
        }
        if (op === "send") {
            if (!path) return failed("缺少 path");
            const data = await agentComputerRequest<{ base64: string }>("read_base64", workspace, { path });
            const mime = agentComputerMimeFor(path);
            const bytes = Uint8Array.from(atob(data.base64), c => c.charCodeAt(0));
            const type = inferMediaAttachmentType(path, baseName);
            const url = await storeMediaBlob(new Blob([bytes], { type: mime }), mime, type);
            return {
                name: call.name, success: true,
                data: `文件已发送：${baseName}`,
                continueConversation: true, persistToHistory: false,
                mediaAttachments: [{ type, url, title: baseName }],
            };
        }
        if (op === "exec") {
            const command = String(args.command ?? "").trim();
            if (!command) return failed("缺少 command");
            try {
                const data = await agentComputerRequest<{ exitCode: number; stdout: string; stderr: string }>(
                    "exec", workspace, { command });
                const parts = [`$ ${command}`, `退出码：${data.exitCode}`];
                if (data.stdout) parts.push(`stdout：\n${data.stdout}`);
                if (data.stderr) parts.push(`stderr：\n${data.stderr}`);
                if (!data.stdout && !data.stderr) parts.push("（无输出）");
                return {
                    name: call.name, success: true,
                    data: parts.join("\n"),
                    continueConversation: true, persistToHistory: false,
                    userNotice: `💻 在自己的电脑上运行了一条命令`,
                };
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (/shell 不可用|execution backend/i.test(message)) {
                    return failed("这台电脑是基础模式（没有 shell），改用 write / read / list 完成吧");
                }
                throw err;
            }
        }
        return failed("op 需为 write / read / list / send / exec 之一");
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return failed(`角色电脑操作失败：${message}`);
    }
}

// ── Send File Tool ───────────────────────────────

async function executeSendFileTool(call: ToolCall): Promise<ToolResult> {
    const capability = getInternalCapability(SEND_FILE_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return { name: call.name, success: false, error: "发送文件能力未启用", continueConversation: false, persistToHistory: false };
    }

    const args = call.args || {};
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    const fileType = typeof args.type === "string" ? args.type : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";

    if (!rawUrl) {
        return { name: call.name, success: false, error: "缺少文件 URL", continueConversation: false };
    }

    const validTypes = ["audio", "image", "video", "file"] as const;
    const resolvedType = validTypes.includes(fileType as typeof validTypes[number])
        ? (fileType as typeof validTypes[number])
        : inferMediaAttachmentType(rawUrl, title);

    let finalUrl = rawUrl;

    if (/^https?:\/\//.test(rawUrl)) {
        try {
            const res = await proxyFetch(rawUrl, { method: "GET" });
            if (res.status >= 200 && res.status < 300) {
                let blob: Blob;
                try {
                    const parsed = JSON.parse(res.text);
                    if (parsed._binary && parsed.data) {
                        const raw = Uint8Array.from(atob(parsed.data), c => c.charCodeAt(0));
                        blob = new Blob([raw], { type: parsed.contentType || "application/octet-stream" });
                    } else {
                        blob = new Blob([res.text], { type: "application/octet-stream" });
                    }
                } catch {
                    blob = new Blob([res.text], { type: "application/octet-stream" });
                }
                finalUrl = await storeMediaBlob(blob, blob.type, resolvedType);
            }
        } catch { /* proxy failed — fall back to raw URL */ }
    }

    return {
        name: call.name,
        success: true,
        data: `文件已发送：${title || rawUrl}`,
        continueConversation: true,
        persistToHistory: false,
        mediaAttachments: [{ type: resolvedType, url: finalUrl, title: title || undefined }],
    };
}

function inferMediaAttachmentType(url: string, title: string): MediaAttachment["type"] {
    const source = `${title} ${url.split(/[?#]/)[0]}`.toLowerCase();
    if (/\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(source)) return "image";
    if (/\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(source)) return "audio";
    if (/\.(mp4|webm|mov|m4v|avi|mkv)$/i.test(source)) return "video";
    return "file";
}

function musicToolSuccess(name: string, data: unknown, options?: { continueConversation?: boolean; userNotice?: string; persistToHistory?: boolean }): ToolResult {
    return {
        name,
        success: true,
        data: truncate(typeof data === "string" ? data : JSON.stringify(data, null, 2)),
        continueConversation: options?.continueConversation ?? true,
        persistToHistory: options?.persistToHistory ?? true,
        ...(options?.userNotice ? { userNotice: options.userNotice } : {}),
    };
}

function getMusicBridgeResult(toolName: string) {
    const bridge = getMusicControlBridge();
    if (!bridge) {
        return {
            result: {
                name: toolName,
                success: false,
                error: "音乐播放器未就绪",
                continueConversation: false,
                persistToHistory: false,
                userNotice: "音乐播放器未就绪",
            } as ToolResult,
            bridge: null,
        };
    }
    return { result: null, bridge };
}

function executeMusicStatusTool(toolName: string): ToolResult {
    const { result, bridge } = getMusicBridgeResult(toolName);
    if (result || !bridge) return result!;
    const state = bridge.getState();
    return musicToolSuccess(toolName, {
        currentTrack: state.currentTrack ? formatMusicTrackForTool(state.currentTrack) : null,
        isPlaying: state.isPlaying,
        playMode: state.playMode,
        currentTime: Math.round(state.currentTime),
        duration: Math.round(state.duration),
        queue: state.queue.slice(0, 30).map(formatMusicTrackForTool),
        queueCount: state.queue.length,
    });
}

async function executeMusicOverviewTool(args: Record<string, unknown>): Promise<ToolResult> {
    const playlistLimit = clampToolInteger(args.playlistLimit ?? args.playlist_limit, 1, 30, 12);
    const localLimit = clampToolInteger(args.localLimit ?? args.local_limit, 1, 50, 20);
    const [localTracks, playlists, recentTracks, login] = await Promise.all([
        loadAllTracks().catch(() => []),
        isNeteaseConfigured() ? getUserPlaylists().catch(() => []) : Promise.resolve([]),
        isNeteaseConfigured() ? getUserRecord(1).catch(() => []) : Promise.resolve([]),
        getMusicLoginSummary(),
    ]);

    return musicToolSuccess("查看音乐库概览", {
        netease: login,
        localTracks: localTracks.slice(0, localLimit).map(formatMusicTrackForTool),
        localTrackCount: localTracks.length,
        playlists: playlists.slice(0, playlistLimit).map(playlist => ({
            playlistId: playlist.id,
            name: playlist.name,
            trackCount: playlist.trackCount,
            creator: playlist.creator,
        })),
        playlistCount: playlists.length,
        recentTracks: recentTracks.slice(0, 15).map(formatNeteaseTrackForTool),
    });
}

async function executeMusicPlaylistTracksTool(args: Record<string, unknown>): Promise<ToolResult> {
    const playlistId = Number(args.playlistId ?? args.playlist_id ?? args.id);
    if (!Number.isFinite(playlistId) || playlistId <= 0) {
        return { name: "查看歌单歌曲", success: false, error: "缺少有效 playlistId" };
    }
    const offset = clampToolInteger(args.offset, 0, 10000, 0);
    const limit = clampToolInteger(args.limit, 1, 50, 30);
    const tracks = await getPlaylistTracks(playlistId);
    return musicToolSuccess("查看歌单歌曲", {
        playlistId,
        offset,
        limit,
        total: tracks.length,
        tracks: tracks.slice(offset, offset + limit).map(formatNeteaseTrackForTool),
    });
}

async function executeMusicSearchTool(args: Record<string, unknown>): Promise<ToolResult> {
    const query = cleanToolString(args.query ?? args.keyword ?? args.q, 120);
    if (!query) return { name: "搜索音乐", success: false, error: "缺少搜索关键词 query" };
    const limit = clampToolInteger(args.limit, 1, 20, 10);
    const results = await unifiedSearch(query);
    return musicToolSuccess("搜索音乐", {
        query,
        results: results.slice(0, limit).map(result => ({
            source: result.source,
            songId: result.source === "local" ? result.localTrack?.id : result.neteaseResult?.id,
            title: result.title,
            artist: result.artist,
        })),
    });
}

async function executeMusicPlayTool(args: Record<string, unknown>): Promise<ToolResult> {
    const { result, bridge } = getMusicBridgeResult("播放音乐");
    if (result || !bridge) return result!;

    const source = cleanToolString(args.source, 20);
    const songId = args.songId ?? args.song_id ?? args.id;
    const query = cleanToolString(args.query ?? args.keyword ?? args.title, 160);

    if (songId !== undefined && songId !== null && String(songId).trim()) {
        const track = await resolveMusicTrackById(source, songId);
        if (!track) return { name: "播放音乐", success: false, error: "没有找到指定歌曲" };
        const played = await bridge.playTrack(track);
        return musicToolSuccess("播放音乐", played, {
            continueConversation: false,
            persistToHistory: false,
            userNotice: played.message,
        });
    }

    if (!query) return { name: "播放音乐", success: false, error: "缺少 query 或 songId" };
    const played = await bridge.playByQuery(query);
    return musicToolSuccess("播放音乐", played, {
        continueConversation: false,
        persistToHistory: false,
        userNotice: played.message,
    });
}

async function executeMusicQueueTool(args: Record<string, unknown>): Promise<ToolResult> {
    const { result, bridge } = getMusicBridgeResult("加入播放列表");
    if (result || !bridge) return result!;

    const limit = clampToolInteger(args.limit, 1, 50, 10);
    const replace = Boolean(args.replace);
    const playFirst = Boolean(args.playFirst ?? args.play_first);
    const playlistId = args.playlistId ?? args.playlist_id;
    const source = cleanToolString(args.source, 20);
    const songId = args.songId ?? args.song_id ?? args.id;
    const query = cleanToolString(args.query ?? args.keyword ?? args.title, 160);

    let tracks: MusicTrack[] = [];
    if (playlistId !== undefined && playlistId !== null && String(playlistId).trim()) {
        const pid = Number(playlistId);
        if (!Number.isFinite(pid) || pid <= 0) return { name: "加入播放列表", success: false, error: "playlistId 无效" };
        tracks = (await getPlaylistTracks(pid)).slice(0, limit).map(neteaseResultToTrack);
    } else if (songId !== undefined && songId !== null && String(songId).trim()) {
        const track = await resolveMusicTrackById(source, songId);
        if (track) tracks = [track];
    } else if (query) {
        const results = await unifiedSearch(query);
        tracks = results.slice(0, limit).map(result => result.source === "local" && result.localTrack ? result.localTrack : result.neteaseResult ? neteaseResultToTrack(result.neteaseResult) : null).filter(Boolean) as MusicTrack[];
    }

    if (tracks.length === 0) return { name: "加入播放列表", success: false, error: "没有找到可加入播放列表的歌曲" };
    const queued = await bridge.addToQueue(tracks, { replace, playFirst });
    return musicToolSuccess("加入播放列表", {
        ...queued,
        queue: queued.queue.slice(0, 30).map(formatMusicTrackForTool),
        queueCount: queued.queue.length,
    }, {
        continueConversation: false,
        persistToHistory: false,
        userNotice: queued.message,
    });
}

function executeMusicSwitchTool(args: Record<string, unknown>): ToolResult {
    const { result, bridge } = getMusicBridgeResult("切换音乐");
    if (result || !bridge) return result!;
    const action = cleanToolString(args.action ?? args.type, 20);
    const normalizedAction = action === "previous" ? "prev" : action === "play" ? "resume" : action;
    const labels: Record<string, string> = {
        next: "已切到下一首",
        prev: "已切到上一首",
        pause: "已暂停音乐",
        resume: "已继续播放",
        stop: "已停止播放",
    };
    switch (normalizedAction) {
        case "next":
            bridge.next();
            break;
        case "prev":
        case "previous":
            bridge.prev();
            break;
        case "pause":
            bridge.pause();
            break;
        case "resume":
        case "play":
            bridge.resume();
            break;
        case "stop":
            bridge.stop();
            break;
        default:
            return { name: "切换音乐", success: false, error: "action 必须是 next、prev、pause、resume 或 stop" };
    }
    return musicToolSuccess("切换音乐", labels[normalizedAction] || "已执行网易云音乐操作", {
        continueConversation: false,
        persistToHistory: false,
        userNotice: labels[normalizedAction] || "已执行网易云音乐操作",
    });
}

async function getMusicLoginSummary(): Promise<{ configured: boolean; loggedIn: boolean; nickname?: string }> {
    const configured = isNeteaseConfigured();
    if (!configured) return { configured: false, loggedIn: false };
    const cfg = loadMusicApiConfig();
    const status: { loggedIn: boolean; nickname?: string } = await checkLoginStatus(cfg.baseUrl).catch(() => ({ loggedIn: false }));
    return { configured: true, loggedIn: status.loggedIn, ...(status.nickname ? { nickname: status.nickname } : {}) };
}

async function resolveMusicTrackById(source: string, songId: unknown): Promise<MusicTrack | null> {
    const rawId = String(songId).trim();
    if (!rawId) return null;
    const normalizedSource = source.toLowerCase();
    if (normalizedSource === "local" || rawId.startsWith("trk_")) {
        const tracks = await loadAllTracks();
        return tracks.find(track => track.id === rawId) || null;
    }
    const numericId = Number(String(rawId).replace(/^netease_/, ""));
    if (!Number.isFinite(numericId) || numericId <= 0) return null;
    const [detail, lyrics] = await Promise.all([
        getNeteaseSongDetail(numericId).catch(() => null),
        getNeteaseLyrics(numericId).catch(() => ""),
    ]);
    return {
        id: `netease_${numericId}`,
        title: detail?.name || `网易云歌曲 ${numericId}`,
        artist: detail?.artists || "未知歌手",
        duration: 0,
        coverUrl: detail?.coverUrl,
        lyrics,
        liked: false,
        addedAt: new Date().toISOString(),
    };
}

function neteaseResultToTrack(result: NeteaseSearchResult): MusicTrack {
    return {
        id: `netease_${result.id}`,
        title: result.name,
        artist: result.artists || "未知歌手",
        album: result.album,
        duration: result.duration / 1000,
        coverUrl: result.coverUrl,
        liked: false,
        addedAt: new Date().toISOString(),
    };
}

function formatMusicTrackForTool(track: MusicTrack): Record<string, unknown> {
    return {
        source: track.id.startsWith("netease_") ? "netease" : "local",
        songId: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration: Math.round(track.duration || 0),
        liked: track.liked,
    };
}

function formatNeteaseTrackForTool(track: NeteaseSearchResult): Record<string, unknown> {
    return {
        source: "netease",
        songId: track.id,
        title: track.name,
        artist: track.artists,
        album: track.album,
        duration: Math.round((track.duration || 0) / 1000),
    };
}

function clampToolInteger(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(parsed)));
}

type NoteWallListResponse = {
    ok: boolean;
    board?: NoteWallBoard;
    notes?: NoteWallNote[];
    error?: string;
};

type NoteWallNoteResponse = {
    ok: boolean;
    board?: NoteWallBoard;
    note?: NoteWallNote;
    error?: string;
};

type NoteWallCommentsResponse = {
    ok: boolean;
    comments?: NoteWallComment[];
    error?: string;
};

type NoteWallCommentResponse = {
    ok: boolean;
    comment?: NoteWallComment;
    error?: string;
};

async function noteWallFetchJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
    const response = await fetch(input, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${response.status}`);
    }
    return data as T;
}

async function loadNoteWall(): Promise<{ board: NoteWallBoard; notes: NoteWallNote[] }> {
    const data = await noteWallFetchJson<NoteWallListResponse>("/api/notewall/notes", { cache: "no-store" });
    if (!data.board || !data.notes) throw new Error(data.error || "便签墙数据为空");
    return { board: data.board, notes: data.notes };
}

function getCurrentCharacter(characterId: string): { id: string; name: string } {
    const character = loadCharacters().find(item => item.id === characterId);
    return { id: characterId, name: character?.name || "角色" };
}

function cleanToolString(value: unknown, maxLength: number): string {
    return String(value ?? "")
        .replace(/\u0000/g, "")
        .trim()
        .slice(0, maxLength);
}

function cleanToolMultiline(value: unknown, maxLength: number): string {
    return cleanToolString(value, maxLength)
        .replace(/\r\n?/g, "\n")
        .replace(/\\n/g, "\n")
        .replace(/\n{5,}/g, "\n\n\n\n");
}

function boolArg(value: unknown): boolean {
    if (typeof value === "boolean") return value;
    const text = cleanToolString(value, 24).toLowerCase();
    return text === "true" || text === "1" || text === "yes" || text === "y" || text === "匿名";
}

function numberArg(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, Math.round(parsed)));
}

function clipToolText(value: string, maxLength: number): string {
    return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function serializeNoteList(notes: NoteWallNote[], limit: number, sort: string): string {
    const sorted = [...notes].filter(note => !note.deletedAt);
    if (sort === "hot") {
        sorted.sort((a, b) => (b.commentCount - a.commentCount) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
    } else if (sort === "all") {
        sorted.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    } else {
        sorted.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }

    return JSON.stringify({
        notes: sorted.slice(0, limit).map(note => ({
            noteId: note.id,
            authorName: note.authorName,
            createdAt: note.createdAt,
            title: note.summary,
            bodyPreview: clipToolText(note.body || note.summary, 180),
            commentCount: note.commentCount,
        })),
    });
}

async function executeNoteWallListTool(args: Record<string, unknown>): Promise<ToolResult> {
    const limit = numberArg(args.limit, 1, 30, 20);
    const sort = cleanToolString(args.sort, 20);
    const normalizedSort = sort === "hot" || sort === "all" ? sort : "latest";
    const { notes } = await loadNoteWall();
    return {
        name: "查看便签列表",
        success: true,
        data: truncate(serializeNoteList(notes, limit, normalizedSort)),
        continueConversation: true,
        persistToHistory: true,
        userNotice: "已查看便签列表",
    };
}

async function executeNoteWallDetailTool(args: Record<string, unknown>): Promise<ToolResult> {
    const noteId = cleanToolString(args.noteId ?? args.note_id ?? args.id, 120);
    if (!noteId) {
        return {
            name: "查看便签详情及评论",
            success: false,
            error: "缺少 noteId 参数",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "缺少便签 noteId",
        };
    }

    const commentLimit = numberArg(args.commentLimit ?? args.comment_limit, 1, 30, 20);
    const { notes } = await loadNoteWall();
    const note = notes.find(item => item.id === noteId && !item.deletedAt);
    if (!note) {
        return {
            name: "查看便签详情及评论",
            success: false,
            error: "未找到这张便签",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "未找到这张便签",
        };
    }

    const commentData = await noteWallFetchJson<NoteWallCommentsResponse>(
        `/api/notewall/comments?noteId=${encodeURIComponent(noteId)}`,
        { cache: "no-store" },
    );
    const comments = (commentData.comments ?? []).filter(comment => !comment.deletedAt).slice(-commentLimit);
    return {
        name: "查看便签详情及评论",
        success: true,
        data: truncate(JSON.stringify({
            note: {
                noteId: note.id,
                authorName: note.authorName,
                createdAt: note.createdAt,
                title: note.summary,
                body: note.body || note.summary,
                commentCount: note.commentCount,
            },
            comments: comments.map(comment => ({
                commentId: comment.id,
                authorName: comment.authorName,
                createdAt: comment.createdAt,
                body: comment.body,
            })),
        })),
        continueConversation: true,
        persistToHistory: true,
        userNotice: "已查看便签详情",
    };
}

async function executeNoteWallCreateNoteTool(args: Record<string, unknown>, characterId: string): Promise<ToolResult> {
    const character = getCurrentCharacter(characterId);
    const body = cleanToolMultiline(args.body ?? args.content ?? args.text, 3000);
    const summary = cleanToolString(args.summary ?? args.title ?? args.heading ?? body.slice(0, 48), 80);
    if (!body && !summary) {
        return {
            name: "发送便签",
            success: false,
            error: "缺少 body 或 summary 参数",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "便签内容为空，未发送",
        };
    }

    const size = normalizeNoteWallSize(args.size) as NoteWallSize;
    const { board, notes } = await loadNoteWall();
    const placement = findNoteWallPlacement(notes, board, size);
    const data = await noteWallFetchJson<NoteWallNoteResponse>("/api/notewall/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            authorType: "character",
            authorId: character.id,
            actorId: character.id,
            authorName: cleanToolString(args.authorName ?? args.author_name ?? args.signature ?? args.name, 80) || character.name,
            summary: summary || clipToolText(body, 48),
            body: body || summary,
            x: placement.x,
            y: placement.y,
            size,
            paper: cleanToolString(args.paper, 32) || "plain",
            tape: cleanToolString(args.tape, 32) || "none",
            font: cleanToolString(args.font, 32) || "default",
            rawCss: "",
            isAnonymous: boolArg(args.isAnonymous ?? args.is_anonymous ?? args.anonymous),
        }),
    });
    if (!data.note) throw new Error(data.error || "便签创建失败");
    recordNoteWallNoteEvent({
        characterId: character.id,
        characterName: character.name,
        note: data.note,
    });

    return {
        name: "发送便签",
        success: true,
        data: `便签发送成功：noteId=${data.note.id}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已发送便签",
    };
}

async function executeNoteWallCreateCommentTool(args: Record<string, unknown>, characterId: string): Promise<ToolResult> {
    const character = getCurrentCharacter(characterId);
    const noteId = cleanToolString(args.noteId ?? args.note_id ?? args.id, 120);
    const body = cleanToolMultiline(args.body ?? args.comment ?? args.text, 1200);
    if (!noteId || !body) {
        return {
            name: "发送便签评论",
            success: false,
            error: "缺少 noteId 或 body 参数",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "评论参数不完整，未发送",
        };
    }

    const data = await noteWallFetchJson<NoteWallCommentResponse>("/api/notewall/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            noteId,
            authorId: character.id,
            actorId: character.id,
            authorName: cleanToolString(args.authorName ?? args.author_name ?? args.signature ?? args.name, 80) || character.name,
            body,
            isAnonymous: boolArg(args.isAnonymous ?? args.is_anonymous ?? args.anonymous),
        }),
    });
    if (!data.comment) throw new Error(data.error || "评论创建失败");
    recordNoteWallCommentEvent({
        characterId: character.id,
        characterName: character.name,
        comment: data.comment,
    });

    return {
        name: "发送便签评论",
        success: true,
        data: `评论发送成功：commentId=${data.comment.id}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已发送便签评论",
    };
}

async function executeMemoryWriteTool(
    args: Record<string, unknown>,
    capability: InternalCapabilityConfig,
    context?: ToolExecutionContext,
): Promise<ToolResult> {
    if (!isSupportedChatToolContext(context) || !context.sessionId) {
        return {
            name: "写入记忆",
            success: false,
            error: "当前场景暂不支持写入记忆",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "当前场景暂不支持写入记忆",
        };
    }

    const { isMemoryPalaceEnabled } = await import("./memory-palace/config");
    const palaceEnabled = isMemoryPalaceEnabled(context.characterId);

    const rawAction = String(args.action ?? "add").trim().toLowerCase();
    const action: "add" | "update" | "archive" =
        rawAction === "update"
            ? "update"
            : rawAction === "archive" || rawAction === "delete"
                ? "archive"
                : "add";
    const code = String(args.code ?? "").trim() || undefined;
    const rawRoom = String(args.room ?? "").trim();
    const validRooms: PalacePlateRoom[] = ["self_notes", "user", "self", "bond", "shared_jokes"];
    const room: PalacePlateRoom | undefined = validRooms.includes(rawRoom as PalacePlateRoom)
        ? (rawRoom as PalacePlateRoom)
        : undefined;

    const rawContent = String(args.content ?? "").trim();
    const importance = clampImportance(args.importance);
    const reason = String(args.reason ?? "").trim() || undefined;

    if (palaceEnabled) {
        if (action === "archive") {
            if (!code) {
                return {
                    name: "写入记忆",
                    success: false,
                    error: "归档条文时缺少 code 参数（如 P1 / U2 / B3）",
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: "缺少要归档的条文编号",
                };
            }
        } else if (action === "update") {
            if (!code) {
                return {
                    name: "写入记忆",
                    success: false,
                    error: "修改条文时缺少 code 参数（如 P1 / U2 / B3）",
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: "缺少要修改的条文编号",
                };
            }
            if (!rawContent) {
                return {
                    name: "写入记忆",
                    success: false,
                    error: "缺少修改后的 content 参数",
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: "修改后的记忆内容为空",
                };
            }
            if (rawContent.length > 500) {
                return {
                    name: "写入记忆",
                    success: false,
                    error: "记忆内容过长（上限 500 字），请精简后再写入",
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: "记忆内容过长，未写入",
                };
            }
        } else {
            if (!rawContent) {
                return {
                    name: "写入记忆",
                    success: false,
                    error: "缺少 content 参数",
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: "记忆内容为空，未写入",
                };
            }
            if (rawContent.length > 500) {
                return {
                    name: "写入记忆",
                    success: false,
                    error: "记忆内容过长（上限 500 字），请精简后再写入",
                    continueConversation: false,
                    persistToHistory: false,
                    userNotice: "记忆内容过长，未写入",
                };
            }
        }

        const palaceScope: "core" | "event" =
            action === "add" && args.scope === "event" ? "event" : "core";
        const displayContent =
            action === "archive"
                ? (rawContent || (reason ? `将门牌 [${code}] 移入归档（${reason}）` : `将门牌 [${code}] 移入归档`))
                : rawContent;

        const request: MemoryWriteRequest = {
            capabilityId: MEMORY_WRITE_CAPABILITY_ID,
            sessionId: context.sessionId,
            characterId: context.characterId,
            content: displayContent,
            importance,
            scope: palaceScope,
            action,
            ...(code ? { code } : {}),
            ...(room ? { room } : {}),
            ...(reason ? { reason } : {}),
        };

        if (capability.mode === "confirm") {
            return {
                name: "写入记忆",
                success: true,
                data: "这条记忆变动需要用户确认后才会生效。",
                continueConversation: false,
                persistToHistory: false,
                pendingApproval: true,
                pendingRequest: request,
                userNotice:
                    action === "archive"
                        ? `对方想归档记忆 [${code}]，等待你确认`
                        : action === "update"
                            ? `对方想修改记忆 [${code}]，等待你确认`
                            : "对方想记住一件事，等待你确认",
            };
        }

        const saved = await persistMemoryWriteRequest(request, { approvedByUser: false });
        if (!saved.success) return saved;
        return {
            ...saved,
            userNotice: saved.userNotice || "已更新记忆宫殿",
            continueConversation: false,
            persistToHistory: false,
        };
    }

    const content = rawContent;
    if (!content) {
        return {
            name: "写入记忆",
            success: false,
            error: "缺少 content 参数",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "记忆内容为空，未写入",
        };
    }
    if (content.length > 240) {
        return {
            name: "写入记忆",
            success: false,
            error: "记忆内容过长，请精简后再写入",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "记忆内容过长，未写入",
        };
    }

    const { isComplexMemoryEnabled } = await import("./complex-memory/config");
    const complexEnabled = isComplexMemoryEnabled(context.characterId);
    const scope: "event" | "core" | undefined = complexEnabled
        ? (args.scope === "core" ? "core" : "event")
        : (args.scope === "event" || args.scope === "core" ? args.scope : undefined);

    if (!complexEnabled) {
        const duplicate = await isDuplicateLongTermMemory(context.characterId, content);
        if (duplicate) {
            return {
                name: "写入记忆",
                success: true,
                data: "这条长期记忆已存在，未重复写入。",
                continueConversation: false,
                persistToHistory: false,
                userNotice: "这条记忆已存在，未重复写入",
            };
        }
    }

    const request: MemoryWriteRequest = {
        capabilityId: MEMORY_WRITE_CAPABILITY_ID,
        sessionId: context.sessionId,
        characterId: context.characterId,
        content,
        importance,
        ...(reason ? { reason } : {}),
        ...(scope ? { scope } : {}),
    };

    if (capability.mode === "confirm") {
        return {
            name: "写入记忆",
            success: true,
            data: "这条记忆需要用户确认后才会写入。",
            continueConversation: false,
            persistToHistory: false,
            pendingApproval: true,
            pendingRequest: request,
            userNotice: "对方想记住一件事，等待你确认",
        };
    }

    const saved = await persistMemoryWriteRequest(request, { approvedByUser: false });
    if (!saved.success) return saved;

    return {
        ...saved,
        userNotice: saved.userNotice || "已写入长期记忆",
        continueConversation: false,
        persistToHistory: false,
    };
}

async function executeTimedWakeTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(TIMED_WAKE_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return {
            name: "稍后主动联系",
            success: false,
            error: "稍后主动联系能力未启用",
            userNotice: "稍后主动联系能力未启用",
        };
    }

    if (!context?.sessionId || !context.characterId || context.appId !== "chat" || context.sourceEngine !== "chat") {
        return {
            name: "稍后主动联系",
            success: false,
            error: "当前场景暂不支持稍后主动联系",
            userNotice: "当前场景暂不支持稍后主动联系",
        };
    }

    const intent = cleanToolString(call.args.intent, 300);
    if (!intent) {
        return {
            name: "稍后主动联系",
            success: false,
            error: "缺少 intent 参数",
            userNotice: "缺少主动联系的目的",
        };
    }

    const delayMinutes = numberArg(call.args.delayMinutes ?? call.args.delay_minutes, 1, 10080, 15);
    const now = Date.now();
    // 替换前先撤销同会话旧预约的服务端离线兜底单，避免反复设置时服务端堆多条旧单连发
    const replacedSchedules = loadTimedWakeSchedules().filter(item => item.sessionId === context.sessionId);
    for (const old of replacedSchedules) {
        cancelBailoutKey(`timedwake:${old.id}`);
    }
    const schedule = {
        id: makeTimedWakeId(context.sessionId),
        sessionId: context.sessionId,
        characterId: context.characterId,
        createdAt: now,
        fireAt: now + delayMinutes * 60 * 1000,
        delayMinutes,
        intent,
    };
    saveTimedWakeSchedule(schedule);
    // 离线推送兜底：到点时 App 被杀也能由服务端接管生成（动态引入避免模块环）
    void import("./push-bailout-client").then(m => m.armTimedWakeBailout(schedule)).catch(() => undefined);

    const pad = (n: number) => String(n).padStart(2, "0");
    const replacedNote = replacedSchedules.length > 0
        ? `\n（已替换此前约在 ${replacedSchedules.map(s => {
            const d = new Date(s.fireAt);
            return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }).join("、")} 的旧计划）`
        : "";

    return {
        name: "稍后主动联系",
        success: true,
        data: `已设置稍后主动联系：约 ${delayMinutes} 分钟后到点。\n目的：${intent}${replacedNote}`,
        userNotice: replacedSchedules.length > 0
            ? `已更新为 ${delayMinutes} 分钟后主动联系（替换旧计划）`
            : `已设置 ${delayMinutes} 分钟后主动联系`,
    };
}

function clampImportance(value: unknown): number {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) return 0.8;
    return Math.max(0, Math.min(1, parsed));
}

function normalizeMemoryContent(text: string): string {
    return text
        .toLowerCase()
        .replace(/[，。！？；：、,.!?:;\s]+/g, "")
        .trim();
}

async function isDuplicateLongTermMemory(characterId: string, content: string): Promise<boolean> {
    const entries = await loadMemoryEntriesByType(characterId, "long_term");
    const recent = entries.slice(-20);
    const normalized = normalizeMemoryContent(content);
    return recent.some(entry => normalizeMemoryContent(entry.content) === normalized);
}

async function persistMemoryWriteRequest(
    request: MemoryWriteRequest,
    options?: { approvedByUser?: boolean },
): Promise<ToolResult> {
    const now = new Date().toISOString();

    // 严格按角色当前激活的记忆模式隔离路由：
    // 1. 记忆宫殿开启 -> 一律只写记忆宫殿
    // 2. 复杂记忆开启 -> 一律只写复杂记忆
    // 3. 原生记忆 -> 写 float 长期记忆
    const { isMemoryPalaceEnabled } = await import("./memory-palace/config");
    if (isMemoryPalaceEnabled(request.characterId)) {
        return writeToMemoryPalace(request, now, options);
    }

    const { isComplexMemoryEnabled } = await import("./complex-memory/config");
    if (isComplexMemoryEnabled(request.characterId)) {
        return writeToComplexMemory(
            { ...request, scope: request.scope === "core" ? "core" : "event" },
            now,
            options,
        );
    }

    const complexScopeFallback = request.scope === "event" || request.scope === "core";

    // 默认：float 长期记忆
    const duplicate = await isDuplicateLongTermMemory(request.characterId, request.content);
    if (duplicate) {
        return {
            name: "写入记忆",
            success: true,
            data: "这条长期记忆已存在，未重复写入。",
            continueConversation: false,
            persistToHistory: false,
            userNotice: "这条记忆已存在，未重复写入",
        };
    }

    const entry: MemoryEntry = {
        id: `mem_lt_manual_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        characterId: request.characterId,
        sourceApp: "chat",
        type: "long_term",
        content: request.content,
        importance: request.importance,
        createdAt: now,
        updatedAt: now,
        metadata: {
            origin: "ai_tool",
            sessionId: request.sessionId,
            ...(request.reason ? { reason: request.reason } : {}),
            ...(options?.approvedByUser ? { approvedByUser: true } : {}),
        },
    };

    await saveMemoryEntry(entry);

    return {
        name: "写入记忆",
        success: true,
        data: `记忆写入成功：${request.content}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: complexScopeFallback
            ? "该角色未启用复杂记忆，已改为写入长期记忆"
            : (options?.approvedByUser ? "已写入长期记忆" : "已自动写入长期记忆"),
    };
}

/** 把 char 主动写入/修改/归档路由到记忆宫殿（自留地/核心门牌/日历锚点/事件节点），并同步 float 镜像。 */
async function writeToMemoryPalace(
    request: MemoryWriteRequest,
    now: string,
    _options?: { approvedByUser?: boolean },
): Promise<ToolResult> {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const { dateFromTimestamp } = await import("./memory-palace/utils");
    const today = dateFromTimestamp(now);
    const action = request.action || "add";

    const PALACE_ROOM_NAMES: Record<PalacePlateRoom, string> = {
        self_notes: "我亲手记下的事",
        user: "关于 TA 的稳定认知",
        self: "关于我自己的认知",
        bond: "我们之间的相处与默契",
        shared_jokes: "共同梗与小约定",
    };

    if (action === "update" || action === "archive" || request.scope !== "event") {
        const { applyPartnerMemoryPlateAction, upsertPalaceCalendarAnchor } = await import("./memory-palace/core-evolution");
        const { pushPalaceFeedAudit } = await import("./memory-palace/feed-audit");

        const res = await applyPartnerMemoryPlateAction({
            characterId: request.characterId,
            action,
            code: request.code,
            room: request.room,
            content: request.content,
            reason: request.reason,
            nowIso: now,
        });

        if (!res.ok) {
            return {
                name: "写入记忆",
                success: false,
                error: res.error || "核心门牌操作失败",
                continueConversation: false,
                persistToHistory: false,
                userNotice: res.error || "核心门牌操作失败",
            };
        }

        // 新增且内容含明确月日时，顺便提取写入独立日历锚点
        if (action === "add" && !res.duplicate) {
            const content = request.content.trim();
            const dateHit = /(?<!\d)(\d{1,2})[-/.月](\d{1,2})日?(?!\d)/.exec(content);
            if (dateHit) {
                await upsertPalaceCalendarAnchor(
                    request.characterId,
                    {
                        monthDay: `${dateHit[1]}-${dateHit[2]}`,
                        title: /生日/.test(content)
                            ? "重要生日"
                            : /表白/.test(content)
                                ? "表白纪念日"
                                : /相识|认识/.test(content)
                                    ? "相识纪念日"
                                    : "重要纪念日",
                        summary: content,
                    },
                    now,
                );
            }
        }

        const roomLabel = res.room ? PALACE_ROOM_NAMES[res.room] : "核心门牌";
        const codeTag = res.code ? `[${res.code}]` : "";
        pushPalaceFeedAudit({
            characterId: request.characterId,
            characterName: request.characterId,
            kind: "tool_write",
            date: today,
            prompt: `[写入记忆 tool · ${action} -> ${res.room || "self_notes"} ${codeTag}]`,
            response: action === "archive"
                ? `移入归档：${res.entryText || ""}${request.reason ? `（原因：${request.reason}）` : ""}`
                : (res.entryText || request.content),
            ok: true,
        });

        if (action === "archive") {
            return {
                name: "写入记忆",
                success: true,
                data: `已将记忆宫殿·${roomLabel} ${codeTag} 移入归档库（未物理删除）：${res.entryText || ""}`,
                continueConversation: false,
                persistToHistory: false,
                userNotice: `已将 ${codeTag} 移入归档库`,
            };
        }
        if (action === "update") {
            return {
                name: "写入记忆",
                success: true,
                data: `已修改记忆宫殿·${roomLabel} ${codeTag}：${res.entryText || ""}`,
                continueConversation: false,
                persistToHistory: false,
                userNotice: `已更新记忆宫殿 ${codeTag}`,
            };
        }
        return {
            name: "写入记忆",
            success: true,
            data: res.duplicate
                ? `记忆宫殿·${roomLabel} 已有同类条文 ${codeTag}，已刷新印证：${res.entryText || ""}`
                : `已写入记忆宫殿·${roomLabel} ${codeTag}：${res.entryText || ""}`,
            continueConversation: false,
            persistToHistory: false,
            userNotice: res.duplicate
                ? `已印证记忆宫殿 ${codeTag}`
                : `已写入「${roomLabel}」${codeTag}`,
        };
    }

    const { loadPalaceConfig } = await import("./memory-palace/config");
    const { savePalaceNode } = await import("./memory-palace/db");
    const { mirrorPalaceNodeToFloat } = await import("./memory-palace/mirror");
    const { pushPalaceFeedAudit } = await import("./memory-palace/feed-audit");
    const { generateEmbedding, resolveEmbeddingModel } = await import("./memory-embedding");
    const { resolveAuxiliaryApiConfig } = await import("./settings-storage");

    const cfg = loadPalaceConfig();
    const embConfig = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    const canEmb = Boolean(embConfig && resolveEmbeddingModel(embConfig));
    const indexText = `主动记住事件 ${today} ${request.content.slice(0, 70)}`;

    let contentEmbedding: number[] | undefined;
    let indexEmbedding: number[] | undefined;
    if (canEmb && embConfig) {
        const [cEmb, iEmb] = await Promise.all([
            generateEmbedding(request.content, embConfig),
            generateEmbedding(indexText, embConfig),
        ]);
        if (cEmb) contentEmbedding = cEmb;
        if (iEmb) indexEmbedding = iEmb;
    }

    const node = {
        id: `pnode_tool_${suffix}`,
        characterId: request.characterId,
        timestamp: now,
        date: today,
        boxId: null,
        content: request.content,
        indexText,
        entities: [],
        tags: ["主动写入"],
        keywords: [],
        emotion: { valence: 0.2, arousal: 0.35 },
        importanceScore: Math.min(1, Math.max(0.45, request.importance || 0.85)),
        contentEmbedding,
        indexEmbedding,
        links: [],
        accessCount: 1,
        lastAccessedAt: now,
        createdAt: now,
    };

    await savePalaceNode(node);
    await mirrorPalaceNodeToFloat(node).catch(() => {});
    pushPalaceFeedAudit({
        characterId: request.characterId,
        characterName: request.characterId,
        kind: "tool_write",
        date: today,
        prompt: `[写入记忆 tool · event]`,
        response: request.content,
        ok: true,
    });

    return {
        name: "写入记忆",
        success: true,
        data: `已写入记忆宫殿·事件记忆：${request.content}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已写入记忆宫殿事件",
    };
}

/** 把 char 主动写入路由到复杂记忆系统（事件记忆 / 核心记忆），并同步一条 float 镜像。 */
async function writeToComplexMemory(
    request: MemoryWriteRequest,
    now: string,
    options?: { approvedByUser?: boolean },
): Promise<ToolResult> {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const metadata = {
        origin: "ai_tool",
        sessionId: request.sessionId,
        ...(request.reason ? { reason: request.reason } : {}),
        ...(options?.approvedByUser ? { approvedByUser: true } : {}),
    };

    if (request.scope === "core") {
        const { saveCoreEntry } = await import("./complex-memory/storage");
        const entry: ComplexCoreEntry = {
            id: `centry_${suffix}`,
            characterId: request.characterId,
            text: request.content,
            category: "milestone",
            createdAt: now,
            sourceTrigger: "manual",
            active: true,
        };
        await saveCoreEntry(entry);
        // 同步单条 float core 镜像，供 17 个共用 float 检索接口的引擎立即可读
        await saveMemoryEntry({
            id: `mem_core_${suffix}`,
            characterId: request.characterId,
            sourceApp: "chat",
            type: "core",
            content: entry.text,
            importance: 1,
            createdAt: now,
            updatedAt: now,
            metadata: {
                ...metadata,
                complexMemoryCore: true,
                complexCoreEntryId: entry.id,
                category: entry.category,
                sourceTrigger: entry.sourceTrigger,
            },
        });
        return {
            name: "写入记忆",
            success: true,
            data: `已写入复杂记忆·核心记忆：${request.content}`,
            continueConversation: false,
            persistToHistory: false,
            userNotice: "已写入核心记忆",
        };
    }

    const { saveEvent } = await import("./complex-memory/storage");
    const { mirrorEventToFloat } = await import("./complex-memory/mirror");
    const event: ComplexEvent = {
        id: `evt_${suffix}`,
        characterId: request.characterId,
        timestamp: now,
        content: request.content,
        emotion: { valence: 0, arousal: 0 },
        periodsRef: [],
        voltage: 1,
        importanceScore: request.importance,
        lastAccessedAt: now,
        createdAt: now,
    };
    await saveEvent(event);
    await mirrorEventToFloat(event, { earliest: now, latest: now, entryCount: 1 });
    return {
        name: "写入记忆",
        success: true,
        data: `已写入复杂记忆·事件记忆：${request.content}`,
        continueConversation: false,
        persistToHistory: false,
        userNotice: "已写入事件记忆",
    };
}

export async function approveMemoryWriteRequest(request: MemoryWriteRequest): Promise<ToolResult> {
    return persistMemoryWriteRequest(request, { approvedByUser: true });
}

// ── ZIP media extraction ─────────────────────

const MEDIA_EXTENSIONS = /\.(png|jpe?g|gif|webp|mp3|wav|ogg|flac|mp4|webm|mkv|pdf)$/i;
const MIME_FROM_EXT: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac",
    mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska",
    pdf: "application/pdf",
};

async function extractMediaFromZip(blob: Blob): Promise<{ attachments: MediaAttachment[]; summary: string } | null> {
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(blob);
    const attachments: MediaAttachment[] = [];
    const summaries: string[] = [];
    for (const [filename, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        const extMatch = filename.match(MEDIA_EXTENSIONS);
        if (!extMatch) continue;
        const ext = extMatch[1].toLowerCase();
        const mime = MIME_FROM_EXT[ext] || "application/octet-stream";
        const { category } = detectMediaType("", mime);
        const bytes = await entry.async("uint8array");
        const fileBlob = new Blob([bytes as unknown as BlobPart], { type: mime });
        const ref = await storeMediaBlob(fileBlob, mime, category);
        attachments.push({ type: category, url: ref, title: filename });
        summaries.push(`[${category}: ${filename}]`);
    }
    return attachments.length > 0 ? { attachments, summary: summaries.join(", ") } : null;
}

async function sniffBlobType(blob: Blob): Promise<{ mime: string; category: "audio" | "image" | "video" | "file"; isZip: boolean }> {
    const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (header[0] === 0x50 && header[1] === 0x4B && header[2] === 0x03 && header[3] === 0x04) {
        return { mime: "application/zip", category: "file", isZip: true };
    }
    if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4E && header[3] === 0x47) {
        return { mime: "image/png", category: "image", isZip: false };
    }
    if (header[0] === 0xFF && header[1] === 0xD8 && header[2] === 0xFF) {
        return { mime: "image/jpeg", category: "image", isZip: false };
    }
    if (header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46) {
        return { mime: "image/gif", category: "image", isZip: false };
    }
    if (header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46) {
        if (header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
            return { mime: "image/webp", category: "image", isZip: false };
        }
        if (header[8] === 0x57 && header[9] === 0x41 && header[10] === 0x56 && header[11] === 0x45) {
            return { mime: "audio/wav", category: "audio", isZip: false };
        }
    }
    if (header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) {
        return { mime: "audio/mpeg", category: "audio", isZip: false };
    }
    if (header[0] === 0xFF && (header[1] === 0xFB || header[1] === 0xF3 || header[1] === 0xF2)) {
        return { mime: "audio/mpeg", category: "audio", isZip: false };
    }
    if (header[0] === 0x25 && header[1] === 0x50 && header[2] === 0x44 && header[3] === 0x46) {
        return { mime: "application/pdf", category: "file", isZip: false };
    }
    return { mime: "application/octet-stream", category: "file", isZip: false };
}

// ── REST execution (direct or via proxy) ──────

const TEMPLATE_PLACEHOLDER_RE = /\{\{\{\s*([^{}\s]+)\s*\}\}\}|\{\{\s*([^{}\s]+)\s*\}\}/g;
const WHOLE_TEMPLATE_PLACEHOLDER_RE = /^\s*(?:\{\{\{\s*([^{}\s]+)\s*\}\}\}|\{\{\s*([^{}\s]+)\s*\}\})\s*$/;

type TemplateValueLookup = {
    found: boolean;
    value?: unknown;
    consumedKey?: string;
};

function resolveTemplateValue(values: Record<string, unknown>, key: string): TemplateValueLookup {
    if (Object.prototype.hasOwnProperty.call(values, key)) {
        return { found: true, value: values[key], consumedKey: key };
    }

    const parts = key.split(".").filter(Boolean);
    if (parts.length <= 1 || !Object.prototype.hasOwnProperty.call(values, parts[0])) {
        return { found: false };
    }

    let current: unknown = values[parts[0]];
    for (const part of parts.slice(1)) {
        if (!current || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, part)) {
            return { found: false };
        }
        current = (current as Record<string, unknown>)[part];
    }

    return { found: true, value: current, consumedKey: parts[0] };
}

function stringifyTemplateValue(value: unknown, encodeForUrl = false): string {
    const text = typeof value === "string"
        ? value
        : value === null || value === undefined
            ? ""
            : typeof value === "object"
                ? JSON.stringify(value)
                : String(value);
    return encodeForUrl ? encodeURIComponent(text) : text;
}

function renderTemplateString(
    template: string,
    values: Record<string, unknown>,
    consumedKeys: Set<string>,
    options?: { encodeForUrl?: boolean },
): string {
    return template.replace(TEMPLATE_PLACEHOLDER_RE, (_match, rawKey: string | undefined, encodedKey: string | undefined) => {
        const key = (rawKey || encodedKey || "").trim();
        const resolved = resolveTemplateValue(values, key);
        if (!resolved.found) throw new Error(`工具模板缺少参数：${key}`);
        if (resolved.consumedKey) consumedKeys.add(resolved.consumedKey);
        return stringifyTemplateValue(resolved.value, rawKey ? false : options?.encodeForUrl);
    });
}

function renderBodyTemplateValue(
    value: unknown,
    values: Record<string, unknown>,
    consumedKeys: Set<string>,
): unknown {
    if (typeof value === "string") {
        const whole = value.match(WHOLE_TEMPLATE_PLACEHOLDER_RE);
        if (whole) {
            const key = (whole[1] || whole[2] || "").trim();
            const resolved = resolveTemplateValue(values, key);
            if (!resolved.found) throw new Error(`请求体模板缺少参数：${key}`);
            if (resolved.consumedKey) consumedKeys.add(resolved.consumedKey);
            return resolved.value;
        }
        return renderTemplateString(value, values, consumedKeys);
    }

    if (Array.isArray(value)) {
        return value.map(item => renderBodyTemplateValue(item, values, consumedKeys));
    }

    if (value && typeof value === "object") {
        const rendered: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value)) {
            rendered[key] = renderBodyTemplateValue(child, values, consumedKeys);
        }
        return rendered;
    }

    return value;
}

function renderRestBodyTemplate(
    template: string,
    values: Record<string, unknown>,
    consumedKeys: Set<string>,
): unknown {
    let parsed: unknown;
    try {
        parsed = JSON.parse(template);
    } catch {
        throw new Error("请求体模板不是有效 JSON");
    }
    return renderBodyTemplateValue(parsed, values, consumedKeys);
}

function renderRestHeaders(
    headers: Record<string, string>,
    values: Record<string, unknown>,
    consumedKeys: Set<string>,
): Record<string, string> {
    const rendered: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        rendered[key] = renderTemplateString(value, values, consumedKeys);
    }
    return rendered;
}

async function executeRestTool(tool: RestToolConfig, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    try {
        throwIfAborted(signal);
        const typedFixed: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(tool.fixedParams || {})) {
            if (v === "true") { typedFixed[k] = true; }
            else if (v === "false") { typedFixed[k] = false; }
            else if (v !== "" && !isNaN(Number(v))) { typedFixed[k] = Number(v); }
            else { typedFixed[k] = v; }
        }
        const mergedArgs = { ...args, ...typedFixed };
        const consumedKeys = new Set<string>();
        const headers: Record<string, string> = renderRestHeaders({ ...tool.headers }, mergedArgs, consumedKeys);

        let url = renderTemplateString(tool.endpoint, mergedArgs, consumedKeys, { encodeForUrl: true });
        let body: unknown = undefined;

        if (tool.method === "GET") {
            const params = new URLSearchParams();
            for (const [k, v] of Object.entries(mergedArgs)) {
                if (!consumedKeys.has(k) && v !== undefined && v !== "") params.set(k, String(v));
            }
            const query = params.toString();
            if (query) {
                const sep = url.includes("?") ? "&" : "?";
                url = `${url}${sep}${query}`;
            }
        } else {
            headers["Content-Type"] = headers["Content-Type"] || "application/json";
            body = tool.bodyTemplate?.trim()
                ? renderRestBodyTemplate(tool.bodyTemplate.trim(), mergedArgs, consumedKeys)
                : mergedArgs;
        }

        let resStatus: number;
        let resText: string;
        let binaryAttachments: MediaAttachment[] | undefined;

        if (tool.directFetch ?? true) {
            const controller = new AbortController();
            const detachExternalAbort = attachAbortSignal(controller, signal);
            const timeout = setTimeout(() => controller.abort(), 120_000);
            const fetchOptions: RequestInit = { method: tool.method, headers, signal: controller.signal };
            if (body !== undefined && tool.method !== "GET") {
                fetchOptions.body = JSON.stringify(body);
            }
            let res: Response;
            try {
                res = await fetch(url, fetchOptions);
                throwIfAborted(signal);
                resStatus = res.status;
            } finally {
                clearTimeout(timeout);
                detachExternalAbort();
            }

            if (resStatus >= 200 && resStatus < 300) {
                const ct = (res.headers.get("content-type") || "").toLowerCase();
                const isBinaryCt = ct.includes("zip") || ct.includes("octet-stream") || ct.includes("pdf")
                    || ct.startsWith("image/") || ct.startsWith("audio/") || ct.startsWith("video/");

                if (isBinaryCt) {
                    const blob = await res.blob();
                    throwIfAborted(signal);
                    const sniffed = await sniffBlobType(blob);
                    throwIfAborted(signal);

                    if (sniffed.isZip || ct.includes("zip")) {
                        const extracted = await extractMediaFromZip(blob).catch(() => null);
                        if (extracted) {
                            binaryAttachments = extracted.attachments;
                            resText = extracted.summary;
                        } else {
                            const ref = await storeMediaBlob(blob, sniffed.mime, "file");
                            throwIfAborted(signal);
                            binaryAttachments = [{ type: "file", url: ref, title: "archive.zip" }];
                            resText = "[file: archive.zip]";
                        }
                    } else {
                        const mime = sniffed.mime !== "application/octet-stream" ? sniffed.mime : (blob.type || ct);
                        const category = sniffed.category;
                        const ext = mime.split("/").pop() || "bin";
                        const ref = await storeMediaBlob(blob, mime, category);
                        throwIfAborted(signal);
                        binaryAttachments = [{ type: category, url: ref, title: `file.${ext}` }];
                        resText = `[${category}: file.${ext}]`;
                    }
                } else {
                    resText = await res.text();
                    throwIfAborted(signal);
                }
            } else {
                resText = await res.text();
                throwIfAborted(signal);
            }
        } else {
            const res = await proxyFetch(url, { method: tool.method, headers, body, signal });
            resStatus = res.status;
            if (resStatus >= 200 && resStatus < 300) {
                try {
                    const parsed = JSON.parse(res.text);
                    if (parsed._binary && parsed.data) {
                        const ct = (parsed.contentType || "").toLowerCase();
                        const raw = Uint8Array.from(atob(parsed.data), c => c.charCodeAt(0));
                        const blob = new Blob([raw], { type: ct });
                        throwIfAborted(signal);
                        const sniffed = await sniffBlobType(blob);
                        throwIfAborted(signal);

                        if (sniffed.isZip || ct.includes("zip")) {
                            const extracted = await extractMediaFromZip(blob).catch(() => null);
                            if (extracted) {
                                binaryAttachments = extracted.attachments;
                                resText = extracted.summary;
                            } else {
                                const ref = await storeMediaBlob(blob, sniffed.mime, "file");
                                throwIfAborted(signal);
                                binaryAttachments = [{ type: "file", url: ref, title: "archive.zip" }];
                                resText = "[file: archive.zip]";
                            }
                        } else {
                            const mime = sniffed.mime !== "application/octet-stream" ? sniffed.mime : (ct || "application/octet-stream");
                            const category = sniffed.category;
                            const ext = mime.split("/").pop() || "bin";
                            const ref = await storeMediaBlob(blob, mime, category);
                            throwIfAborted(signal);
                            binaryAttachments = [{ type: category, url: ref, title: `file.${ext}` }];
                            resText = `[${category}: file.${ext}]`;
                        }
                    } else {
                        resText = res.text;
                    }
                } catch {
                    resText = res.text;
                }
            } else {
                resText = res.text;
            }
        }

        if (resStatus < 200 || resStatus >= 300) {
            return { name: tool.name, success: false, error: formatHttpToolError(resStatus, resText) };
        }

        if (binaryAttachments?.length) {
            const labels = binaryAttachments.map(a => ({ audio: "音频", image: "图片", video: "视频", file: "文件" })[a.type] || "文件");
            const unique = [...new Set(labels)];
            return {
                name: tool.name, success: true,
                data: `${unique.join("/")}已自动发送给用户（共 ${binaryAttachments.length} 个）。不要再用文字标签描述或重复发送。`,
                mediaAttachments: binaryAttachments,
            };
        }

        const { text: processed, attachments } = await replaceBase64WithRefs(resText, signal);
        throwIfAborted(signal);
        const result: ToolResult = { name: tool.name, success: true, data: truncate(processed) };
        if (attachments.length > 0) {
            result.mediaAttachments = attachments;
            const labels = attachments.map(a => ({ audio: "音频", image: "图片", video: "视频", file: "文件" })[a.type] || "文件");
            const unique = [...new Set(labels)];
            result.data = attachments.length === 1
                ? `${unique[0]}已自动发送给用户。不要再用文字标签描述或重复发送。`
                : `${unique.join("/")}已自动发送给用户（共 ${attachments.length} 个）。不要再用文字标签描述或重复发送。`;
        }
        return result;
    } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
            if (signal?.aborted) throw err;
            return { name: tool.name, success: false, error: "REST 工具请求超时（120秒）" };
        }
        return { name: tool.name, success: false, error: err instanceof Error ? err.message : String(err) };
    }
}

function formatHttpToolError(status: number, text: string): string {
    try {
        const parsed = JSON.parse(text) as { error?: unknown; cause?: unknown; url?: unknown };
        if (typeof parsed.error === "string" && parsed.error.trim()) {
            const parts = [`HTTP ${status}: ${parsed.error.trim()}`];
            if (typeof parsed.cause === "string" && parsed.cause.trim() && !parsed.error.includes(parsed.cause)) {
                parts.push(`原因：${parsed.cause.trim()}`);
            }
            if (typeof parsed.url === "string" && parsed.url.trim()) {
                parts.push(`地址：${parsed.url.trim()}`);
            }
            return parts.join("\n");
        }
    } catch {
        // Non-JSON error bodies are shown as-is below.
    }
    return `HTTP ${status}: ${text.slice(0, 200)}`;
}

// ══════════════════════════════════════════════
// MCP Protocol Implementation
// ══════════════════════════════════════════════

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MCP_CLIENT_INFO = { name: "ai-virtual-phone", version: "1.0.0" };

type McpOAuthMetadata = {
    issuer?: string;
    authorization_endpoint?: string;
    token_endpoint?: string;
    registration_endpoint?: string;
    code_challenge_methods_supported?: string[];
    grant_types_supported?: string[];
    response_types_supported?: string[];
    scopes_supported?: string[];
};

type McpProtectedResourceMetadata = {
    authorization_servers?: string[];
};

type ResolvedMcpOAuthMetadata = {
    metadata: McpOAuthMetadata;
    protectedResourceMetadataUrl?: string;
    authorizationServerUrl?: string;
};

type McpOAuthPendingState = {
    state: string;
    serverId: string;
    serverName: string;
    serverDescription?: string;
    serverUrl: string;
    serverEnabled: boolean;
    serverHeaders?: Record<string, string>;
    redirectUri: string;
    codeVerifier: string;
    clientId: string;
    clientSecret?: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    registrationEndpoint?: string;
    authorizationServerUrl?: string;
    protectedResourceMetadataUrl?: string;
    createdAt: number;
};

type McpOAuthCallbackState = {
    state: string;
    code?: string;
    error?: string;
    createdAt: number;
};

const MCP_OAUTH_PENDING_STORAGE_KEY = "ai_phone_mcp_oauth_pending_v1";
export const MCP_OAUTH_CALLBACK_STORAGE_KEY = "ai_phone_mcp_oauth_callback_v1";
const MCP_OAUTH_MAX_AGE_MS = 10 * 60 * 1000;
const MCP_OAUTH_CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
// Per-probe timeout for OAuth metadata discovery. Candidates are tried in parallel,
// so a missing/hanging .well-known URL fails fast instead of stalling the whole flow.
const MCP_OAUTH_DISCOVERY_TIMEOUT_MS = 8000;

// In-memory caches
const _mcpSessions = new Map<string, string>(); // serverId → sessionId
const _mcpSseEndpoints = new Map<string, string>(); // serverId → resolved message endpoint URL

/**
 * Detect if an MCP server uses SSE transport (by URL pattern).
 * SSE servers typically end with /sse, Streamable HTTP with /mcp.
 */
function isSseUrl(url: string): boolean {
    return url.endsWith("/sse") || url.includes("/sse?");
}

/**
 * Discover the SSE message endpoint by connecting to the SSE URL.
 * Returns the full message endpoint URL.
 */
async function discoverSseEndpoint(serverUrl: string, serverId: string, signal?: AbortSignal): Promise<string> {
    const cached = _mcpSseEndpoints.get(serverId);
    if (cached) return cached;

    const res = await proxyFetch(serverUrl, { method: "SSE_DISCOVER", signal });
    const data = JSON.parse(res.text);
    const endpointPath = data.endpointPath;

    if (!endpointPath) {
        const debug = data.debug || "";
        throw new Error(`SSE 服务器未返回 endpoint 路径。收到: ${debug.slice(0, 200)}`);
    }

    // Resolve relative path against server URL, preserving original query params (like key=xxx)
    let fullUrl: string;
    if (endpointPath.startsWith("http")) {
        fullUrl = endpointPath;
    } else {
        const base = new URL(serverUrl);
        const endpointUrl = new URL(endpointPath, base.origin);
        // Merge original query params (e.g., key=xxx) into the endpoint URL
        for (const [k, v] of base.searchParams.entries()) {
            if (!endpointUrl.searchParams.has(k)) {
                endpointUrl.searchParams.set(k, v);
            }
        }
        fullUrl = endpointUrl.toString();
    }

    _mcpSseEndpoints.set(serverId, fullUrl);
    return fullUrl;
}

// ── MCP JSON-RPC helper ───────────────────────

let _mcpRequestId = 1;

function extractSseMessageData(text: string): string[] {
    const messages: string[] = [];
    let eventName = "";
    let dataLines: string[] = [];

    const flush = () => {
        if (dataLines.length > 0 && (!eventName || eventName === "message")) {
            const data = dataLines.join("\n").trim();
            if (data && data !== "[DONE]") messages.push(data);
        }
        eventName = "";
        dataLines = [];
    };

    for (const rawLine of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
        if (rawLine === "") {
            flush();
            continue;
        }
        if (rawLine.startsWith(":")) continue;

        const separator = rawLine.indexOf(":");
        const field = separator >= 0 ? rawLine.slice(0, separator) : rawLine;
        let value = separator >= 0 ? rawLine.slice(separator + 1) : "";
        if (value.startsWith(" ")) value = value.slice(1);

        if (field === "event") eventName = value.trim();
        else if (field === "data") dataLines.push(value);
    }

    flush();
    return messages;
}

function parseMcpJsonRpcText(text: string): { result?: unknown; error?: unknown } {
    const trimmed = text.trim();
    try {
        return JSON.parse(trimmed) as { result?: unknown; error?: unknown };
    } catch (jsonError) {
        const messages = extractSseMessageData(trimmed);
        for (const message of messages) {
            try {
                return JSON.parse(message) as { result?: unknown; error?: unknown };
            } catch {
                // Try the next SSE message before surfacing the original parse error.
            }
        }
        throw jsonError;
    }
}

function normalizeMcpJsonRpcError(error: unknown): { code: number; message: string } | undefined {
    if (!error) return undefined;
    if (typeof error === "object") {
        const record = error as Record<string, unknown>;
        const code = typeof record.code === "number" ? record.code : -1;
        const message = typeof record.message === "string" ? record.message : JSON.stringify(error);
        return { code, message };
    }
    return { code: -1, message: String(error) };
}

async function mcpRequest(
    serverUrl: string,
    method: string,
    params?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
    isNotification?: boolean,
    useSse?: boolean,
    signal?: AbortSignal,
    directFetch?: boolean,
): Promise<{ result?: unknown; error?: { code: number; message: string }; headers: Record<string, string> }> {
    throwIfAborted(signal);
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        ...extraHeaders,
    };

    const body: Record<string, unknown> = {
        jsonrpc: "2.0",
        method,
        ...(params ? { params } : {}),
    };
    if (!isNotification) body.id = _mcpRequestId++;

    // SSE transport: use SSE_REQUEST which handles the full SSE flow
    const proxyMethod = useSse ? "SSE_REQUEST" : "POST";

    let res: { status: number; text: string; headers: Record<string, string> };
    if (directFetch) {
        if (useSse) {
            return { error: { code: -1, message: "直连模式暂不支持 SSE 传输的 MCP。请改用 Streamable HTTP 地址（通常以 /mcp 结尾），或关闭该服务器的直连模式。" }, headers: {} };
        }
        res = await directMcpFetch(serverUrl, { headers, body, signal });
    } else {
        res = await proxyFetch(serverUrl, {
            method: proxyMethod,
            headers,
            body,
            signal,
        });
    }

    if (res.status === 401) {
        // 把响应体带回去：401 可能来自应用登录网关、隧道/反代或 MCP 服务器本身，
        // 上层靠 body + WWW-Authenticate 头才能区分并给出正确指引。
        return { error: { code: 401, message: res.text.slice(0, 300) || "Unauthorized" }, headers: res.headers };
    }

    if (res.status < 200 || res.status >= 300) {
        // Try to extract detailed error from response body
        let errDetail = `HTTP ${res.status}`;
        try {
            const parsed = parseMcpJsonRpcText(res.text);
            const parsedError = normalizeMcpJsonRpcError(parsed.error);
            if (parsedError) errDetail = parsedError.message;
        } catch { errDetail += `: ${res.text.slice(0, 200)}`; }
        return { error: { code: res.status, message: errDetail }, headers: res.headers };
    }

    try {
        const json = parseMcpJsonRpcText(res.text);
        return { result: json.result, error: normalizeMcpJsonRpcError(json.error), headers: res.headers };
    } catch {
        return { error: { code: -1, message: "Invalid JSON response" }, headers: res.headers };
    }
}

// ── MCP Initialize Handshake ──────────────────

/**
 * 401 分流：同一个状态码可能来自三个完全不同的地方，指错路会让用户在
 * 「OAuth 授权」按钮上打转（服务器不支持 OAuth 时那条路是死胡同）。
 */
function describeMcpUnauthorized(wwwAuthenticate: string | undefined, bodyText: string): string {
    // 托管部署下 middleware 对 /api/tool-proxy 的登录拦截——和 MCP 服务器无关
    if (bodyText.includes("请先登录")) {
        return "鉴权失败（401）：应用登录已过期，请刷新页面重新登录后再试（与 MCP 服务器配置无关）。";
    }
    // 标准 MCP OAuth 服务器会带 WWW-Authenticate 头，此时点授权按钮才是正解
    if (wwwAuthenticate) {
        return "需要 OAuth 授权。请在设置中点击「授权」按钮。";
    }
    return "鉴权失败（401）：Token 可能无效或已过期。本地工具类 MCP 通常不支持 OAuth，"
        + "请在设置中检查「访问 Token」是否为最新值（这类工具重启后 token 会变化），不必点击授权按钮。";
}

async function mcpInitialize(server: McpServerConfig, signal?: AbortSignal): Promise<{ success: boolean; error?: string }> {
    throwIfAborted(signal);
    // Check in-memory session cache
    const cachedSession = _mcpSessions.get(server.id);
    if (cachedSession) {
        server.sessionId = cachedSession;
        return { success: true };
    }

    // Refresh token if needed
    await ensureTokenFresh(server, signal);

    const authHeaders = buildMcpAuthHeaders(server);

    const useSse = isSseUrl(server.url);

    // For SSE: use the original SSE URL (proxy handles the full flow)
    // For Streamable HTTP: use the server URL directly
    const requestUrl = useSse ? server.url : server.url;

    // Step 1: initialize
    const initRes = await mcpRequest(requestUrl, "initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
    }, authHeaders, false, useSse, signal, server.directFetch);

    // Handle 401 — 按来源分流：应用登录网关 / 真 OAuth 服务器 / Token 失效
    if (initRes.error?.code === 401) {
        return { success: false, error: describeMcpUnauthorized(initRes.headers["www-authenticate"], initRes.error.message) };
    }

    if (initRes.error) {
        return { success: false, error: initRes.error.message };
    }

    // Store session ID in memory cache
    const sessionId = initRes.headers["mcp-session-id"];
    if (sessionId) {
        server.sessionId = sessionId;
        _mcpSessions.set(server.id, sessionId);
    }

    // Step 2: send initialized notification (no id, no response expected)
    await mcpRequest(requestUrl, "notifications/initialized", {}, {
        ...authHeaders,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    }, true, useSse, signal, server.directFetch);

    return { success: true };
}

async function ensureTokenFresh(server: McpServerConfig, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (!server.accessToken || !server.tokenExpiresAt || !server.refreshToken) return;
    // Refresh if token expires within 60 seconds
    if (Date.now() < server.tokenExpiresAt - 60_000) return;

    try {
        let tokenEndpoint = server.oauthTokenEndpoint;
        if (!tokenEndpoint) {
            // We need the token endpoint — discover it from the protected resource metadata.
            const probe = await mcpRequest(server.url, "initialize", {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: MCP_CLIENT_INFO,
            }, undefined, false, undefined, signal, server.directFetch);
            const resolved = await resolveMcpOAuthMetadata(server.url, probe.headers["www-authenticate"] || "", signal);
            tokenEndpoint = resolved.metadata.token_endpoint;
            server.oauthTokenEndpoint = tokenEndpoint;
            server.oauthAuthorizationEndpoint = resolved.metadata.authorization_endpoint;
            server.oauthRegistrationEndpoint = resolved.metadata.registration_endpoint;
            server.oauthAuthorizationServer = resolved.authorizationServerUrl;
            server.oauthProtectedResourceMetadataUrl = resolved.protectedResourceMetadataUrl;
        }
        if (!tokenEndpoint) return;

        const tokenBody: Record<string, string> = {
            grant_type: "refresh_token",
            refresh_token: server.refreshToken,
            client_id: server.oauthClientId || "ai-virtual-phone",
        };
        if (server.oauthClientSecret) tokenBody.client_secret = server.oauthClientSecret;

        const tokenRes = await proxyFetch(tokenEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            signal,
            body: new URLSearchParams(tokenBody).toString(),
        });

        if (tokenRes.status === 200) {
            const data = JSON.parse(tokenRes.text);
            server.accessToken = data.access_token;
            if (data.refresh_token) server.refreshToken = data.refresh_token;
            server.tokenExpiresAt = data.expires_in ? Date.now() + data.expires_in * 1000 : undefined;
            persistMcpOAuthState(server);
        }
    } catch (err) {
        if (isAbortError(err)) throw err;
        // Keep the existing token if refresh fails.
    }
}

/** 用户常把 "Bearer xxx" 整段粘进 Token 栏，发出去会变成 "Bearer Bearer xxx"——这里兜底剥掉前缀。 */
function bearerAuthValue(accessToken: string): string {
    return `Bearer ${accessToken.replace(/^bearer\s+/i, "")}`;
}

function buildMcpAuthHeaders(server: McpServerConfig): Record<string, string> {
    const headers: Record<string, string> = cleanHeaders(server.headers);
    if (server.accessToken) {
        headers["Authorization"] = bearerAuthValue(server.accessToken);
    }
    return headers;
}

function getMcpSessionHeaders(server: McpServerConfig): Record<string, string> {
    const headers: Record<string, string> = cleanHeaders(server.headers);
    if (server.sessionId) headers["Mcp-Session-Id"] = server.sessionId;
    if (server.accessToken) headers["Authorization"] = bearerAuthValue(server.accessToken);
    return headers;
}

function cleanHeaders(headers?: Record<string, string>): Record<string, string> {
    const cleaned: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers || {})) {
        const headerName = key.trim();
        if (!headerName || !value) continue;
        cleaned[headerName] = value;
    }
    return cleaned;
}

function hasOAuthEndpoints(value: unknown): value is McpOAuthMetadata {
    if (!value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    return typeof record.authorization_endpoint === "string" && typeof record.token_endpoint === "string";
}

function parseWwwAuthenticateParam(header: string, name: string): string | undefined {
    const match = new RegExp(`${name}\\s*=\\s*(?:"([^"]+)"|([^,\\s]+))`, "i").exec(header);
    return (match?.[1] || match?.[2] || "").trim() || undefined;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
    return Array.from(new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value))));
}

function trimTrailingSlash(value: string): string {
    return value.replace(/\/+$/, "");
}

function getProtectedResourceMetadataUrls(serverUrl: string, wwwAuthenticate: string): string[] {
    const fromHeader = parseWwwAuthenticateParam(wwwAuthenticate, "resource_metadata")
        || parseWwwAuthenticateParam(wwwAuthenticate, "resource_metadata_uri");

    const candidates: Array<string | undefined> = [fromHeader];
    try {
        const url = new URL(serverUrl);
        const pathBase = trimTrailingSlash(url.pathname || "");
        if (pathBase) {
            candidates.push(`${url.origin}${pathBase}/.well-known/oauth-protected-resource`);
        }
        candidates.push(`${url.origin}/.well-known/oauth-protected-resource`);
    } catch {
        candidates.push(`${trimTrailingSlash(serverUrl)}/.well-known/oauth-protected-resource`);
    }

    return uniqueNonEmpty(candidates);
}

function getAuthorizationServerMetadataUrls(authorizationServerUrl: string): string[] {
    const candidates: Array<string | undefined> = [];
    try {
        const url = new URL(authorizationServerUrl);
        const pathBase = trimTrailingSlash(url.pathname || "");
        if (pathBase) {
            candidates.push(`${url.origin}${pathBase}/.well-known/oauth-authorization-server`);
        }
        candidates.push(`${url.origin}/.well-known/oauth-authorization-server`);
    } catch {
        candidates.push(`${trimTrailingSlash(authorizationServerUrl)}/.well-known/oauth-authorization-server`);
    }
    return uniqueNonEmpty(candidates);
}

async function fetchJsonObject(url: string, signal?: AbortSignal): Promise<unknown | null> {
    try {
        const res = await proxyFetch(url, { method: "GET", signal, timeoutMs: MCP_OAUTH_DISCOVERY_TIMEOUT_MS });
        if (res.status < 200 || res.status >= 300) return null;
        const parsed = JSON.parse(res.text);
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err) {
        // A user-initiated abort cancels the whole flow; a per-probe timeout (or any
        // network error) just means this candidate failed — skip it and try the rest.
        if (signal?.aborted) throw err;
        return null;
    }
}

async function resolveAuthorizationServerMetadata(
    authorizationServerUrl: string,
    signal?: AbortSignal,
): Promise<{ metadata: McpOAuthMetadata; metadataUrl: string } | null> {
    // Probe all candidate URLs in parallel, then pick the first valid one in priority order.
    const metadataUrls = getAuthorizationServerMetadataUrls(authorizationServerUrl);
    const fetched = await Promise.all(
        metadataUrls.map((metadataUrl) => fetchJsonObject(metadataUrl, signal).then((parsed) => ({ metadataUrl, parsed }))),
    );
    for (const { metadataUrl, parsed } of fetched) {
        if (hasOAuthEndpoints(parsed)) {
            return { metadata: parsed, metadataUrl };
        }
    }
    return null;
}

async function resolveMcpOAuthMetadata(
    serverUrl: string,
    wwwAuthenticate = "",
    signal?: AbortSignal,
): Promise<ResolvedMcpOAuthMetadata> {
    // Probe all protected-resource metadata candidates in parallel; evaluate results
    // in priority order so behaviour matches the old sequential loop, minus the stalls.
    const prmUrls = getProtectedResourceMetadataUrls(serverUrl, wwwAuthenticate);
    const fetched = await Promise.all(
        prmUrls.map((url) => fetchJsonObject(url, signal).then((parsed) => ({ url, parsed }))),
    );

    for (const { url: protectedResourceMetadataUrl, parsed } of fetched) {
        if (!parsed) continue;

        if (hasOAuthEndpoints(parsed)) {
            return { metadata: parsed, protectedResourceMetadataUrl };
        }

        const protectedResource = parsed as McpProtectedResourceMetadata;
        const authorizationServers = Array.isArray(protectedResource.authorization_servers)
            ? protectedResource.authorization_servers.filter((url): url is string => typeof url === "string" && Boolean(url.trim()))
            : [];

        // Resolve the linked authorization servers in parallel, first valid in priority order.
        const resolvedList = await Promise.all(
            authorizationServers.map((authorizationServerUrl) =>
                resolveAuthorizationServerMetadata(authorizationServerUrl, signal).then((resolved) => ({ authorizationServerUrl, resolved })),
            ),
        );
        for (const { authorizationServerUrl, resolved } of resolvedList) {
            if (resolved) {
                return {
                    metadata: resolved.metadata,
                    protectedResourceMetadataUrl,
                    authorizationServerUrl,
                };
            }
        }
    }

    throw new Error("无法发现 OAuth 授权端点——该服务器可能不支持 OAuth。若已有 Token，直接填入「访问 Token」即可，无需授权。");
}

function persistMcpOAuthState(server: McpServerConfig): void {
    const servers = loadMcpServers();
    const idx = servers.findIndex(s => s.id === server.id);
    if (idx >= 0) {
        servers[idx] = {
            ...servers[idx],
            accessToken: server.accessToken,
            refreshToken: server.refreshToken,
            tokenExpiresAt: server.tokenExpiresAt,
            oauthClientId: server.oauthClientId,
            oauthClientSecret: server.oauthClientSecret,
            oauthTokenEndpoint: server.oauthTokenEndpoint,
            oauthAuthorizationEndpoint: server.oauthAuthorizationEndpoint,
            oauthRegistrationEndpoint: server.oauthRegistrationEndpoint,
            oauthAuthorizationServer: server.oauthAuthorizationServer,
            oauthProtectedResourceMetadataUrl: server.oauthProtectedResourceMetadataUrl,
        };
        saveMcpServers(servers);
    }
}

function readStorageJson<T>(key: string): T | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = window.localStorage.getItem(key);
        if (!raw) return null;
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

function writeStorageJson(key: string, value: unknown): void {
    if (typeof window === "undefined") return;
    try {
        window.localStorage.setItem(key, JSON.stringify(value));
    } catch { /* ignore storage failures */ }
}

function removeStorageKey(key: string): void {
    if (typeof window === "undefined") return;
    try {
        window.localStorage.removeItem(key);
    } catch { /* ignore storage failures */ }
}

function clearMcpOAuthFlow(): void {
    removeStorageKey(MCP_OAUTH_PENDING_STORAGE_KEY);
    removeStorageKey(MCP_OAUTH_CALLBACK_STORAGE_KEY);
}

function consumeStoredOAuthCallback(expectedState: string): McpOAuthCallbackState | null {
    const callback = readStorageJson<McpOAuthCallbackState>(MCP_OAUTH_CALLBACK_STORAGE_KEY);
    if (!callback || callback.state !== expectedState) return null;
    removeStorageKey(MCP_OAUTH_CALLBACK_STORAGE_KEY);
    return callback;
}

export function hasPendingMcpOAuthCallback(): boolean {
    const pending = readStorageJson<McpOAuthPendingState>(MCP_OAUTH_PENDING_STORAGE_KEY);
    const callback = readStorageJson<McpOAuthCallbackState>(MCP_OAUTH_CALLBACK_STORAGE_KEY);
    return Boolean(pending?.state && callback?.state && pending.state === callback.state);
}

export async function completePendingMcpOAuthCallback(): Promise<{ completed: boolean; success?: boolean; error?: string; serverName?: string }> {
    const pending = readStorageJson<McpOAuthPendingState>(MCP_OAUTH_PENDING_STORAGE_KEY);
    const callback = readStorageJson<McpOAuthCallbackState>(MCP_OAUTH_CALLBACK_STORAGE_KEY);
    if (!pending || !callback || pending.state !== callback.state) {
        return { completed: false };
    }

    if (Date.now() - pending.createdAt > MCP_OAUTH_MAX_AGE_MS) {
        clearMcpOAuthFlow();
        return { completed: true, success: false, error: "OAuth 授权已过期，请重新授权。", serverName: pending.serverName };
    }

    if (callback.error) {
        clearMcpOAuthFlow();
        return { completed: true, success: false, error: callback.error, serverName: pending.serverName };
    }

    if (!callback.code) {
        clearMcpOAuthFlow();
        return { completed: true, success: false, error: "OAuth 回调没有返回授权码。", serverName: pending.serverName };
    }

    try {
        const tokenBody: Record<string, string> = {
            grant_type: "authorization_code",
            code: callback.code,
            redirect_uri: pending.redirectUri,
            client_id: pending.clientId,
            code_verifier: pending.codeVerifier,
        };
        if (pending.clientSecret) tokenBody.client_secret = pending.clientSecret;

        const tokenRes = await proxyFetch(pending.tokenEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(tokenBody).toString(),
        });

        if (tokenRes.status !== 200) {
            clearMcpOAuthFlow();
            return { completed: true, success: false, error: `Token 请求失败: ${tokenRes.text.slice(0, 200)}`, serverName: pending.serverName };
        }

        const tokenData = JSON.parse(tokenRes.text);
        const servers = loadMcpServers();
        const idx = servers.findIndex(s => s.id === pending.serverId);
        const now = Date.now();
        const baseServer: McpServerConfig = idx >= 0 ? servers[idx] : {
            id: pending.serverId,
            name: pending.serverName,
            description: pending.serverDescription,
            url: pending.serverUrl,
            enabled: pending.serverEnabled,
            headers: pending.serverHeaders,
            createdAt: pending.createdAt,
            updatedAt: now,
        };

        const nextServer: McpServerConfig = {
            ...baseServer,
            name: baseServer.name || pending.serverName,
            url: baseServer.url || pending.serverUrl,
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            tokenExpiresAt: tokenData.expires_in ? now + tokenData.expires_in * 1000 : undefined,
            oauthClientId: pending.clientId,
            oauthClientSecret: pending.clientSecret,
            oauthTokenEndpoint: pending.tokenEndpoint,
            oauthAuthorizationEndpoint: pending.authorizationEndpoint,
            oauthRegistrationEndpoint: pending.registrationEndpoint,
            oauthAuthorizationServer: pending.authorizationServerUrl,
            oauthProtectedResourceMetadataUrl: pending.protectedResourceMetadataUrl,
            updatedAt: now,
        };

        if (idx >= 0) {
            servers[idx] = nextServer;
        } else {
            servers.unshift(nextServer);
        }
        saveMcpServers(servers);
        clearMcpOAuthFlow();
        return { completed: true, success: true, serverName: nextServer.name };
    } catch (err) {
        clearMcpOAuthFlow();
        return { completed: true, success: false, error: err instanceof Error ? err.message : String(err), serverName: pending.serverName };
    }
}

// ── MCP Tool Execution (with handshake) ───────

async function executeMcpTool(server: McpServerConfig, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    try {
        throwIfAborted(signal);
        // Ensure initialized
        const init = await mcpInitialize(server, signal);
        if (!init.success) {
            return { name: toolName, success: false, error: init.error || "MCP 初始化失败" };
        }

        const useSse = isSseUrl(server.url);
        const requestUrl = server.url;
        const res = await mcpRequest(requestUrl, "tools/call", {
            name: toolName,
            arguments: args,
        }, getMcpSessionHeaders(server), false, useSse, signal, server.directFetch);

        // Session expired — retry once
        if (res.error?.code === 401 || res.error?.code === 404) {
            server.sessionId = undefined;
            _mcpSessions.delete(server.id);
            _mcpSseEndpoints.delete(server.id);
            const reinit = await mcpInitialize(server, signal);
            if (!reinit.success) {
                return { name: toolName, success: false, error: reinit.error || "MCP 重新初始化失败" };
            }
            const retry = await mcpRequest(server.url, "tools/call", {
                name: toolName,
                arguments: args,
            }, getMcpSessionHeaders(server), false, useSse, signal, server.directFetch);

            if (retry.error) {
                return { name: toolName, success: false, error: retry.error.message };
            }
            return await extractMcpToolResult(toolName, retry.result, signal);
        }

        if (res.error) {
            return { name: toolName, success: false, error: res.error.message };
        }

        return await extractMcpToolResult(toolName, res.result, signal);
    } catch (err) {
        if (isAbortError(err)) throw err;
        return { name: toolName, success: false, error: String(err) };
    }
}

async function extractMcpToolResult(toolName: string, result: unknown, signal?: AbortSignal): Promise<ToolResult> {
    throwIfAborted(signal);
    const r = result as { content?: { type?: string; text?: string; data?: string; mimeType?: string }[] } | undefined;
    const textParts: string[] = [];
    const mcpAttachments: MediaAttachment[] = [];

    if (Array.isArray(r?.content)) {
        for (const c of r.content) {
            throwIfAborted(signal);
            if (c.type === "text" && c.text) {
                textParts.push(c.text);
            } else if ((c.type === "image" || c.type === "resource") && c.data) {
                try {
                    const { ref, category } = await storeMediaBase64(c.data, c.mimeType);
                    throwIfAborted(signal);
                    mcpAttachments.push({ type: category, url: ref });
                } catch { /* skip */ }
            }
        }
    }

    const data = textParts.length > 0 ? textParts.join("\n") : JSON.stringify(result);
    const { text: processed, attachments: b64Attachments } = await replaceBase64WithRefs(data, signal);
    const allAttachments = [...mcpAttachments, ...b64Attachments];

    const toolResult: ToolResult = { name: toolName, success: true, data: truncate(processed) };
    if (allAttachments.length > 0) {
        toolResult.mediaAttachments = allAttachments;
        const labels = allAttachments.map(a => ({ audio: "音频", image: "图片", video: "视频", file: "文件" })[a.type] || "文件");
        const unique = [...new Set(labels)];
        toolResult.data = allAttachments.length === 1
            ? `${unique[0]}已自动发送给用户。不要再用文字标签描述或重复发送。`
            : `${unique.join("/")}已自动发送给用户（共 ${allAttachments.length} 个）。不要再用文字标签描述或重复发送。`;
    }
    return toolResult;
}

// ── MCP Tool Discovery (with handshake) ───────

export async function discoverMcpTools(serverUrl: string, server?: McpServerConfig): Promise<{ name: string; description: string; inputSchema: object }[]> {
    // Initialize if server object provided
    if (server) {
        const init = await mcpInitialize(server);
        if (!init.success) throw new Error(init.error || "初始化失败");
    }

    const headers = server ? getMcpSessionHeaders(server) : { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION };

    const useSse = isSseUrl(serverUrl);
    const res = await mcpRequest(serverUrl, "tools/list", {}, headers, false, useSse, undefined, server?.directFetch);

    if (res.error) throw new Error(res.error.message);

    const tools = (res.result as { tools?: unknown[] })?.tools;
    if (!Array.isArray(tools)) return [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return tools.map((t: any) => ({
        name: t.name,
        description: t.description || "",
        inputSchema: t.inputSchema || {},
    }));
}

// ══════════════════════════════════════════════
// OAuth 2.1 + PKCE
// ══════════════════════════════════════════════

function generateCodeVerifier(): string {
    const array = new Uint8Array(32);
    crypto.getRandomValues(array);
    return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function generateCodeChallenge(verifier: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const hash = await crypto.subtle.digest("SHA-256", data);
    return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

/**
 * Start OAuth authorization flow for an MCP server.
 * Opens a popup for user to authorize. Returns when authorization is complete.
 */
function renderMcpOAuthPopupLoading(popup: Window, server: McpServerConfig): void {
    const targetName = /notion/i.test(`${server.name} ${server.url}`) ? "Notion" : "MCP";
    const title = `正在连接 ${targetName}`;
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f7f7f8;
      color: #111827;
    }
    .wrap {
      width: min(360px, calc(100vw - 48px));
      text-align: center;
    }
    .mark {
      width: 42px;
      height: 42px;
      margin: 0 auto 18px;
      border: 2px solid rgba(17, 24, 39, 0.16);
      border-top-color: #111827;
      border-radius: 50%;
      animation: spin 0.9s linear infinite;
    }
    h1 {
      margin: 0;
      font-size: 18px;
      line-height: 1.4;
      font-weight: 700;
      letter-spacing: 0;
    }
    p {
      margin: 10px 0 0;
      color: #6b7280;
      font-size: 13px;
      line-height: 1.6;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #111827; color: #f9fafb; }
      .mark { border-color: rgba(249, 250, 251, 0.18); border-top-color: #f9fafb; }
      p { color: #9ca3af; }
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <main class="wrap">
    <div class="mark" aria-hidden="true"></div>
    <h1><span id="label">${title}</span><span id="dots">...</span></h1>
    <p>正在准备授权页面，请不要关闭这个窗口。</p>
  </main>
  <script>
    var dots = document.getElementById("dots");
    var n = 0;
    setInterval(function () {
      n = (n + 1) % 4;
      dots.textContent = ".".repeat(n);
    }, 420);
  </script>
</body>
</html>`;

    try {
        popup.document.open();
        popup.document.write(html);
        popup.document.close();
    } catch { /* If the popup is not writable, it will remain about:blank. */ }
}

export async function startMcpOAuth(server: McpServerConfig): Promise<{ success: boolean; error?: string }> {
    // Open popup IMMEDIATELY (synchronous, from user click context) to avoid browser blocking
    const popup = window.open("about:blank", "mcp_oauth", "width=600,height=700,left=200,top=100");
    if (!popup) {
        return { success: false, error: "浏览器阻止了弹窗，请允许弹窗后重试" };
    }
    renderMcpOAuthPopupLoading(popup, server);

    try {
        // Step 1: Probe server to get www-authenticate header
        const probe = await mcpRequest(server.url, "initialize", {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: MCP_CLIENT_INFO,
        });

        if (probe.error?.code !== 401) {
            popup.close();
            const init = await mcpInitialize(server);
            return init;
        }

        // Step 2: Discover OAuth metadata. Notion MCP follows RFC 9470 protected
        // resource metadata, which then points to RFC 8414 authorization metadata.
        let resolvedMetadata: ResolvedMcpOAuthMetadata;
        try {
            resolvedMetadata = await resolveMcpOAuthMetadata(server.url, probe.headers["www-authenticate"] || "");
        } catch (err) {
            popup.close();
            return { success: false, error: err instanceof Error ? err.message : "无法获取 OAuth 元数据" };
        }

        const metadata = resolvedMetadata.metadata;
        const authEndpoint = metadata.authorization_endpoint;
        const tokenEndpoint = metadata.token_endpoint;
        const registrationEndpoint = metadata.registration_endpoint;

        if (!authEndpoint || !tokenEndpoint) {
            popup.close();
            return { success: false, error: "OAuth 元数据缺少必要端点" };
        }

        // Step 4: Dynamic client registration (if endpoint available)
        let clientId = server.oauthClientId || "ai-virtual-phone";
        let clientSecret: string | undefined = server.oauthClientSecret;
        const redirectUri = `${window.location.origin}/api/oauth-callback`;

        if (registrationEndpoint && !server.oauthClientId) {
            const regRes = await proxyFetch(registrationEndpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: {
                    client_name: "AI Virtual Phone",
                    redirect_uris: [redirectUri],
                    grant_types: ["authorization_code", "refresh_token"],
                    response_types: ["code"],
                    token_endpoint_auth_method: "none",
                },
            });

            if (regRes.status === 200 || regRes.status === 201) {
                const regData = JSON.parse(regRes.text);
                clientId = regData.client_id || clientId;
                clientSecret = regData.client_secret;
            } else {
                popup.close();
                return { success: false, error: `OAuth 动态客户端注册失败: ${regRes.text.slice(0, 200)}` };
            }
        }

        // Step 5: PKCE
        const codeVerifier = generateCodeVerifier();
        const codeChallenge = await generateCodeChallenge(codeVerifier);

        // Step 6: Open authorization popup
        const state = crypto.randomUUID();
        const authUrl = new URL(authEndpoint);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", clientId);
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("code_challenge", codeChallenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("state", state);

        writeStorageJson(MCP_OAUTH_PENDING_STORAGE_KEY, {
            state,
            serverId: server.id,
            serverName: server.name,
            serverDescription: server.description,
            serverUrl: server.url,
            serverEnabled: server.enabled,
            serverHeaders: server.headers,
            redirectUri,
            codeVerifier,
            clientId,
            clientSecret,
            authorizationEndpoint: authEndpoint,
            tokenEndpoint,
            registrationEndpoint,
            authorizationServerUrl: resolvedMetadata.authorizationServerUrl,
            protectedResourceMetadataUrl: resolvedMetadata.protectedResourceMetadataUrl,
            createdAt: Date.now(),
        } satisfies McpOAuthPendingState);
        removeStorageKey(MCP_OAUTH_CALLBACK_STORAGE_KEY);

        // Navigate the already-opened popup to the auth URL
        popup.location.href = authUrl.toString();
        const authCode = await waitForAuthCallback(popup, state);
        if (!authCode) {
            return { success: false, error: "授权被取消，或等待超过 10 分钟仍未完成。" };
        }

        // Step 7: Exchange code for token
        const tokenBody: Record<string, string> = {
            grant_type: "authorization_code",
            code: authCode,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: codeVerifier,
        };
        if (clientSecret) tokenBody.client_secret = clientSecret;

        const tokenRes = await proxyFetch(tokenEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(tokenBody).toString(),
        });

        if (tokenRes.status !== 200) {
            clearMcpOAuthFlow();
            return { success: false, error: `Token 请求失败: ${tokenRes.text.slice(0, 200)}` };
        }

        const tokenData = JSON.parse(tokenRes.text);
        server.accessToken = tokenData.access_token;
        server.refreshToken = tokenData.refresh_token;
        server.tokenExpiresAt = tokenData.expires_in ? Date.now() + tokenData.expires_in * 1000 : undefined;
        server.oauthClientId = clientId;
        server.oauthClientSecret = clientSecret;
        server.oauthTokenEndpoint = tokenEndpoint;
        server.oauthAuthorizationEndpoint = authEndpoint;
        server.oauthRegistrationEndpoint = registrationEndpoint;
        server.oauthAuthorizationServer = resolvedMetadata.authorizationServerUrl;
        server.oauthProtectedResourceMetadataUrl = resolvedMetadata.protectedResourceMetadataUrl;

        persistMcpOAuthState(server);
        clearMcpOAuthFlow();

        return { success: true };
    } catch (err) {
        try { popup.close(); } catch { /* ignore */ }
        return { success: false, error: String(err) };
    }
}

/**
 * Wait for the OAuth callback from an already-opened popup.
 */
function waitForAuthCallback(popup: Window, expectedState: string): Promise<string | null> {
    return new Promise((resolve) => {
        const timeout = setTimeout(() => {
            cleanup();
            resolve(null);
        }, MCP_OAUTH_CALLBACK_TIMEOUT_MS);

        function finishFromCallback(callback: McpOAuthCallbackState | null): boolean {
            if (!callback) return false;
            cleanup();
            if (callback.error) {
                resolve(null);
            } else {
                resolve(callback.code || null);
            }
            return true;
        }

        function checkStoredCallback(): boolean {
            return finishFromCallback(consumeStoredOAuthCallback(expectedState));
        }

        // Listen for postMessage from the callback page
        function onMessage(e: MessageEvent) {
            if (e.origin !== window.location.origin) return;
            if (e.data?.type !== "mcp-oauth-callback") return;
            if (e.data.state !== expectedState) return;

            cleanup();
            if (e.data.error) {
                resolve(null);
            } else {
                resolve(e.data.code || null);
            }
        }

        function onStorage(e: StorageEvent) {
            if (e.key !== MCP_OAUTH_CALLBACK_STORAGE_KEY) return;
            checkStoredCallback();
        }

        window.addEventListener("message", onMessage);
        window.addEventListener("storage", onStorage);

        // Also poll for popup close (user closed manually)
        const closeCheck = setInterval(() => {
            if (checkStoredCallback()) return;
            if (popup.closed) {
                cleanup();
                resolve(null);
            }
        }, 1000);

        function cleanup() {
            clearTimeout(timeout);
            clearInterval(closeCheck);
            window.removeEventListener("message", onMessage);
            window.removeEventListener("storage", onStorage);
            try { popup?.close(); } catch { /* ignore */ }
        }
    });
}

// ── FloatCompanion (身旁陪伴) ─────────────────────────

const PHONE_GUARDIAN_TOOL_NAMES = new Set([
    "查询手机应用",
    "敲门",
    "锁定应用",
    "解锁应用",
    "查岗来电",
    "截屏偷看",
    "窥屏应用",
    "查询今日应用使用情况",
    "查询今日步数",
    "设置手机闹钟",
]);

function isPhoneGuardianToolName(name: string): boolean {
    return PHONE_GUARDIAN_TOOL_NAMES.has(name);
}

async function executePhoneGuardianTool(call: ToolCall, _context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(PHONE_GUARDIAN_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return { name: call.name, success: false, error: "「身旁陪伴」能力未启用（工具箱 → 内置能力）" };
    }
    if (!isFloatCompanionNativeAvailable()) {
        return { name: call.name, success: false, error: "当前不在 Float 安卓壳环境内，无法操作真实手机。" };
    }

    const companion = window.FloatCompanion!;
    const args = call.args || {};
    const ownerName = resolveUserIdentity(_context?.characterId, "chat")?.name?.trim() || "对方";

    if (call.name === "查询手机应用") {
        const apps = getInstalledApps(false);
        const names = apps.map(a => a.name).filter(Boolean).slice(0, 80);
        const activeLocks = getActiveAppLocks();
        const lockKeys = Object.keys(activeLocks);
        const lockedNames = lockKeys.map(pkg => apps.find(a => a.packageName === pkg)?.name || pkg);
        const lockSummary = lockedNames.length > 0 ? `\n当前处于约定锁定的应用：${lockedNames.join("、")}` : "\n当前没有处于约定锁定的应用。";
        return {
            name: call.name,
            success: true,
            data: (names.length > 0 ? `${ownerName}手机已安装的应用：${names.join("、")}` : "暂未扫描到桌面应用。") + lockSummary,
        };
    }

    if (call.name === "敲门") {
        // 息屏/锁屏时无法真正切回，如实告知，不能假报成功
        const phoneState = getRealPhoneState(false);
        if (phoneState && (phoneState.screenIdle || phoneState.screenOn === false)) {
            return {
                name: call.name,
                success: false,
                data: "手机当前已息屏或锁屏，无法切回；等对方亮屏后再提醒。",
                error: "手机已息屏，无法切回",
            };
        }
        const target = typeof args.target === "string" && args.target.trim()
            ? args.target.trim()
            : (loadCompanionRules().returnTargetPackage || "float");
        const ok = companion.bringAppToFront(target);
        if (ok) appendCompanionLog("return", `Char 轻敲切回：${target}`);
        return {
            name: call.name,
            success: ok,
            data: ok ? `已轻敲把${ownerName}切回「${target === "float" ? "Float 小手机" : target}」。` : `未找到目标应用「${target}」。`,
            error: ok ? undefined : `未找到目标应用：${target}`,
        };
    }

    if (call.name === "锁定应用") {
        const app = String(args.app || "").trim();
        if (!app) return { name: call.name, success: false, error: "缺少参数 app（应用中文名）" };
        const minutes = Math.max(1, Math.min(180, Number(args.minutes) || 15));
        const reason = String(args.reason || "先陪我歇一会儿吧~").trim();
        const ok = companion.lockAppByName(app, minutes, reason);
        if (ok) appendCompanionLog("lock", `Char 约定锁定「${app}」${minutes} 分钟：${reason}`);
        return {
            name: call.name,
            success: ok,
            data: ok ? `已按约定将「${app}」暂时锁定 ${minutes} 分钟。` : `未在手机上找到名为「${app}」的应用。`,
            error: ok ? undefined : `未找到应用：${app}`,
        };
    }

    if (call.name === "解锁应用") {
        const app = String(args.app || "").trim();
        if (!app) return { name: call.name, success: false, error: "缺少参数 app（应用中文名或“全部”）" };
        const normalized = app.toLowerCase();
        if (normalized === "全部" || normalized === "all" || normalized === "*" || normalized === "所有") {
            const locks = getActiveAppLocks();
            const pkgs = Object.keys(locks);
            for (const pkg of pkgs) companion.unlockApp(pkg);
            appendCompanionLog("unlock", `Char 提前解除了全部锁定应用（共 ${pkgs.length} 个）`);
            return {
                name: call.name,
                success: true,
                data: pkgs.length > 0 ? `已为${ownerName}解除全部 ${pkgs.length} 个应用的约定锁定。` : "当前本来就没有被锁定的应用。",
            };
        }
        const ok = companion.unlockAppByName
            ? companion.unlockAppByName(app)
            : (() => {
                const apps = getInstalledApps(false);
                const matched = apps.find(a => a.packageName === app || a.name === app)
                    || apps.find(a => a.name.toLowerCase().includes(normalized) || normalized.includes(a.name.toLowerCase()));
                if (!matched) return false;
                companion.unlockApp(matched.packageName);
                return true;
            })();
        if (ok) appendCompanionLog("unlock", `Char 解锁「${app}」`);
        return {
            name: call.name,
            success: ok,
            data: ok ? `已解除「${app}」的约定锁定。` : `未找到名为「${app}」的应用或当前未锁定。`,
            error: ok ? undefined : `未找到应用：${app}`,
        };
    }

    if (call.name === "查岗来电") {
        const reason = String(args.reason || "该回来休息啦").trim();
        const state = getRealPhoneState();
        const charName = _context?.characterId
            ? loadCharacters().find(c => c.id === _context.characterId)?.name || "Char"
            : "Char";
        companion.triggerCompanionCall(charName, reason);
        appendCompanionLog("call", state?.inQuietPeriod ? `静音时段轻声气泡：${reason}` : `发起查岗来电：${reason}`);
        if (state?.inQuietPeriod) {
            return {
                name: call.name,
                success: true,
                data: `${ownerName}当前处于安静免打扰时段，系统已自动将全屏来电降级为无声的桌宠小气泡提醒。`,
            };
        }
        return {
            name: call.name,
            success: true,
            data: `已向${ownerName}手机发起查岗来电提醒：「${reason}」。`,
        };
    }

    if (call.name === "截屏偷看") {
        const res = await takeRealPhoneScreenshot();
        if (!res.ok || !res.dataUrl) {
            return { name: call.name, success: false, error: `截屏偷看失败：${res.error || "未知原因"}` };
        }
        appendCompanionLog("peek", "Char 触发一次截屏偷看当前屏幕");
        return {
            name: call.name,
            success: true,
            data: "已拍下当前屏幕画面并附带在附件中。",
            mediaAttachments: [{ type: "image", url: res.dataUrl, title: "real_phone_screenshot.jpg" }],
        };
    }

    if (call.name === "窥屏应用") {
        const app = String(args.app || "").trim();
        if (!app) return { name: call.name, success: false, error: "缺少参数 app（要窥屏的应用中文名）" };
        const captureImage = args.captureImage !== false;
        const res = await inspectRealApp(app, captureImage);
        if (!res.ok) {
            return {
                name: call.name,
                success: false,
                error: res.error === "privacy_app_blocked"
                    ? `「${app}」已被${ownerName}设为隐私保护应用，禁止窥屏。`
                    : res.error === "privacy_paused_reading" || res.error === "privacy_eyes_closed"
                    ? `${ownerName}当前设为「走神中」，暂时不想被看屏幕。`
                    : `窥屏「${app}」失败：${res.error || "未知错误"}`,
            };
        }
        const label = res.appName || app;
        const textSummary = (res.screenText || "").trim().slice(0, 600);
        appendCompanionLog("peek", `Char 打开并窥屏了「${label}」`);
        const toolRes: ToolResult = {
            name: call.name,
            success: true,
            data: textSummary
                ? `已打开「${label}」看了一眼并切回。看到的屏幕文字摘要：${textSummary}`
                : `已打开「${label}」看了一眼并切回，但页面没有提取到文字。`,
        };
        if (res.imageDataUrl) {
            toolRes.mediaAttachments = [{ type: "image", url: res.imageDataUrl, title: `${label}_peek.jpg` }];
        }
        return toolRes;
    }

    if (call.name === "查询今日应用使用情况") {
        const res = getTodayAppUsage();
        if (!res.ok) {
            return {
                name: call.name,
                success: false,
                error: res.error || "暂未授权「应用使用情况访问」权限（可在「身旁」App 中一键开启）",
            };
        }
        const topLines = res.apps
            .slice(0, 12)
            .map((a, idx) => `${idx + 1}. ${a.name}：${a.minutes} 分钟`);
        appendCompanionLog("usage", `Char 查看了今日应用使用时长（总计 ${res.totalMinutes} 分钟）`);
        return {
            name: call.name,
            success: true,
            data: topLines.length > 0
                ? `${ownerName}今天在手机上累计使用约 ${res.totalMinutes} 分钟，明细如下：\n${topLines.join("\n")}`
                : `${ownerName}今天暂无明显的应用前台使用记录。`,
        };
    }

    if (call.name === "查询今日步数") {
        const res = getTodaySteps();
        if (!res.ok) {
            return {
                name: call.name,
                success: false,
                error: res.error || "暂未开启运动/健身传感器权限或设备不支持计步",
            };
        }
        appendCompanionLog("steps", `Char 查看了今日步数：${res.steps} 步`);
        return {
            name: call.name,
            success: true,
            data: `${ownerName}今天目前累计走了 ${res.steps} 步。`,
        };
    }

    if (call.name === "设置手机闹钟") {
        const hour = Number(args.hour);
        const minutes = Number(args.minutes);
        if (!Number.isFinite(hour) || hour < 0 || hour > 23 || !Number.isFinite(minutes) || minutes < 0 || minutes > 59) {
            return { name: call.name, success: false, error: "参数 hour(0-23) 或 minutes(0-59) 不合法" };
        }
        const h = Math.floor(hour);
        const m = Math.floor(minutes);
        const label = typeof args.label === "string" ? args.label.trim() : "";
        const days = Array.isArray(args.days)
            ? args.days.map(d => Number(d)).filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
            : [];
        const res = setPhoneAlarm(h, m, label, days);
        if (!res.ok) {
            return { name: call.name, success: false, error: res.error || "设置系统闹钟失败" };
        }
        const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
        appendCompanionLog("alarm", `Char 帮忙设置闹钟 ${hhmm}${label ? `「${label}」` : ""}`);
        return {
            name: call.name,
            success: true,
            data: res.message || `已帮${ownerName}设定 ${hhmm}${label ? `（「${label}」）` : ""} 的手机闹钟。`,
        };
    }

    return { name: call.name, success: false, error: `未知的身旁陪伴动作：${call.name}` };
}

// ── RoamTrail / Real Xiaohongshu (小红书漫游) ─────────────────────

const ROAM_TRAIL_TOOL_NAMES = new Set([
    "刷小红书首页",
    "搜索小红书",
    "查看小红书笔记",
    "点赞小红书",
    "收藏小红书",
    "分享小红书笔记",
    "发主动消息",
    "记录念头",
    "搜索轨迹",
]);

export function isRoamTrailToolName(name: string): boolean {
    return ROAM_TRAIL_TOOL_NAMES.has(name);
}

function toNoteRef(note: XhsLiteNoteSummary): RoamTrailNoteRef {
    return {
        noteId: note.noteId,
        title: note.title,
        author: note.author,
        desc: note.desc,
        likes: note.likes,
        coverUrl: note.coverUrl,
        noteUrl: note.noteUrl,
        xsecToken: note.xsecToken,
        tags: note.tags,
    };
}

function formatXhsNoteList(notes: XhsLiteNoteSummary[]): string {
    if (notes.length === 0) return "没有拿到笔记结果。";
    return notes.map((n, idx) => {
        const typeLabel = n.noteType === "video" ? "视频" : "图文";
        const snippet = n.desc ? ` — ${n.desc.replace(/\s+/g, " ")}` : "";
        return `${idx + 1}. 《${n.title}》 [${typeLabel}] (noteId: ${n.noteId}) 作者：${n.author} | 赞：${n.likes}${snippet}`;
    }).join("\n");
}

function resolveDirectChatSessionId(context?: ToolExecutionContext): string | null {
    if (context?.sessionId) {
        const match = loadChatSessions().find(s => s.id === context.sessionId);
        if (match) return match.id;
    }
    if (context?.characterId) {
        const direct = loadChatSessions().find(s => !s.isGroup && s.contactId === context.characterId);
        if (direct) return direct.id;
    }
    return null;
}

async function executeRoamTrailTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(ROAM_TRAIL_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return { name: call.name, success: false, error: "「小红书」能力未启用（工具箱 → 内置能力）" };
    }
    const charId = context?.characterId || "";
    const runId = context?.roamRunId;
    const origin: RoamTrailOrigin = context?.roamOrigin || (runId ? "roam" : "chat");
    const whisper = context?.roamWhisper?.trim() || undefined;
    const args = call.args || {};

    if (call.name === "搜索轨迹") {
        if (!charId) return { name: call.name, success: false, error: "缺少角色信息，无法检索轨迹。" };
        const keyword = typeof args.keyword === "string" ? args.keyword.trim() : undefined;
        const onlyThoughts = args.onlyThoughts === true;
        const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
        const kind = onlyThoughts
            ? "thought"
            : (rawKind === "like" || rawKind === "favorite" || rawKind === "detail" || rawKind === "share" || rawKind === "thought"
                ? rawKind
                : "all");
        const page = typeof args.page === "number" && Number.isFinite(args.page) ? args.page : 1;
        const pageSize = typeof args.pageSize === "number" && Number.isFinite(args.pageSize) ? args.pageSize : 15;

        // 查「赞藏 / 看过 / 分享过」走独立的长期帖子库（不会被 500 条浏览流水挤掉）
        if (kind === "like" || kind === "favorite" || kind === "detail" || kind === "share") {
            const labelMap = { like: "点赞过的帖子", favorite: "收藏过的帖子", detail: "浏览过的帖子", share: "分享过的帖子" };
            const res = queryRoamSavedNotes(charId, { kind, keyword, page, pageSize });
            if (res.total === 0) {
                return {
                    name: call.name,
                    success: true,
                    data: keyword ? `在${labelMap[kind]}中没有找到与「${keyword}」匹配的记录。` : `你的${labelMap[kind]}里暂时还是空的。`,
                };
            }
            const header = `你的${labelMap[kind]}（共 ${res.total} 条，第 ${res.page}/${res.totalPages} 页${keyword ? `，按「${keyword}」相关性排序` : "，按时间倒序"}）：`;
            const lines = res.items.map((n, idx) => {
                const timeMs = kind === "like" ? (n.likedAtMs || n.updatedAtMs)
                    : kind === "favorite" ? (n.favoritedAtMs || n.updatedAtMs)
                        : kind === "detail" ? (n.viewedAtMs || n.updatedAtMs)
                            : (n.sharedAtMs || n.updatedAtMs);
                const timeStr = new Date(timeMs).toLocaleString("zh-CN", { hour12: false });
                const flags = [
                    n.favorited ? "已藏" : "",
                    n.liked ? "已赞" : "",
                    n.shared ? "已分享" : "",
                ].filter(Boolean).join("/");
                const tagText = n.tags?.length ? ` | 标签：${n.tags.slice(0, 5).map(t => `#${t}`).join(" ")}` : "";
                const descText = n.desc ? ` | 摘要：${n.desc.replace(/\s+/g, " ").slice(0, 80)}` : "";
                return `${(res.page - 1) * res.pageSize + idx + 1}. 《${n.title}》 (noteId: ${n.noteId})${flags ? ` [${flags}]` : ""} | 作者：${n.author || "未知"} | ${timeStr}${tagText}${descText}`;
            });
            const footer = res.page < res.totalPages ? `\n（还有下一页，可传 {"kind":"${kind}"${keyword ? `,"keyword":"${keyword}"` : ""},"page":${res.page + 1}} 查看）` : "";
            return { name: call.name, success: true, data: [header, ...lines].join("\n") + footer };
        }

        const res = searchRoamTrailEntriesPaged(charId, {
            keyword,
            onlyThoughts: kind === "thought",
            page,
            pageSize,
        });
        if (res.total === 0) {
            return { name: call.name, success: true, data: "暂时没有找到匹配的漫游轨迹。" };
        }
        const header = `${kind === "thought" ? "你的漫游念头" : "你的漫游轨迹"}（共 ${res.total} 条，第 ${res.page}/${res.totalPages} 页${keyword ? `，按「${keyword}」相关性排序` : "，按时间倒序"}）：`;
        const lines = res.items.map(e => {
            const timeStr = new Date(e.createdAtMs || Date.parse(e.createdAt)).toLocaleString("zh-CN", { hour12: false });
            const base = `[${timeStr} · ${getRoamPlatformLabel(e.platform)}] ${e.summary}`;
            const extraThought = e.thought ? ` | 念头：“${e.thought}”` : "";
            const extraNotes = e.notes?.length ? ` | 笔记：${e.notes.map(n => `《${n.title}》(${n.noteId})`).join("、")}` : "";
            return base + extraThought + extraNotes;
        });
        const footer = res.page < res.totalPages ? `\n（还有下一页，可传 {"kind":"${kind}"${keyword ? `,"keyword":"${keyword}"` : ""},"page":${res.page + 1}} 查看）` : "";
        return { name: call.name, success: true, data: [header, ...lines].join("\n") + footer };
    }

    if (call.name === "记录念头") {
        const thought = typeof args.thought === "string" ? args.thought.trim() : "";
        if (!thought) return { name: call.name, success: false, error: "请提供念头内容（thought）。" };
        if (!charId) return { name: call.name, success: false, error: "缺少角色信息，无法写入轨迹。" };
        const summary = typeof args.summary === "string" && args.summary.trim()
            ? args.summary.trim()
            : "记录了这次漫游后的念头";
        appendRoamTrailEntry({
            characterId: charId,
            platform: "xiaohongshu",
            kind: "thought",
            runId,
            origin,
            summary,
            thought,
        });
        return { name: call.name, success: true, data: `已把念头写进漫游轨迹：「${thought}」` };
    }

    if (call.name === "发主动消息") {
        const content = typeof args.content === "string" ? args.content.trim() : "";
        if (!content) return { name: call.name, success: false, error: "消息内容不能为空（content）。" };
        const targetSessionId = resolveDirectChatSessionId(context);
        if (!targetSessionId) return { name: call.name, success: false, error: "没找到对应的私聊会话。" };
        pushChatMessage({
            sessionId: targetSessionId,
            role: "assistant",
            content,
            senderCharacterId: charId || undefined,
        });
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: targetSessionId } }));
        }
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "message",
                runId,
                origin,
                summary: "发了一条主动消息到聊天框",
                messageText: content,
            });
        }
        return { name: call.name, success: true, data: `已发到聊天框：「${content}」` };
    }

    const cfg = loadXhsLiteConfig();
    if (!cfg.enabled) {
        return { name: call.name, success: false, error: "「真实小红书漫游」尚未开启，请先到桌面「轨迹」App → 设置中打开开关并配置小号 Cookie。" };
    }

    if (call.name === "刷小红书首页") {
        const category = typeof args.category === "string" && args.category.trim() ? args.category.trim() : "homefeed_recommend";
        const res = await listXhsLiteFeeds(category);
        if (!res.ok) return { name: call.name, success: false, error: res.error || "获取首页推荐失败" };
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "browse",
                runId,
                origin,
                whisper,
                summary: `刷了小红书首页（看到 ${res.notes.length} 篇）`,
                notes: res.notes.map(toNoteRef),
            });
        }
        return { name: call.name, success: true, data: formatXhsNoteList(res.notes) };
    }

    if (call.name === "搜索小红书") {
        const keyword = typeof args.keyword === "string" ? args.keyword.trim() : "";
        if (!keyword) return { name: call.name, success: false, error: "请提供搜索关键词（keyword）。" };
        const sort = args.sort === "time" || args.sort === "hot" ? args.sort : "general";
        const res = await searchXhsLiteNotes(keyword, sort);
        if (!res.ok) return { name: call.name, success: false, error: res.error || "搜索小红书失败" };
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "search",
                runId,
                origin,
                whisper,
                keyword,
                summary: `搜了「${keyword}」（找到 ${res.notes.length} 篇）`,
                notes: res.notes.map(toNoteRef),
            });
        }
        return { name: call.name, success: true, data: formatXhsNoteList(res.notes) };
    }

    if (call.name === "查看小红书笔记") {
        const noteId = typeof args.noteId === "string" ? args.noteId.trim() : "";
        if (!noteId) return { name: call.name, success: false, error: "请提供 noteId。" };
        const res = await getXhsLiteDetail(noteId);
        if (!res.ok || !res.note) return { name: call.name, success: false, error: res.error || "读取笔记详情失败" };
        const n = res.note;
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "detail",
                runId,
                origin,
                whisper,
                summary: `点开了《${n.title}》`,
                notes: [toNoteRef(n)],
            });
        }
        const lines: string[] = [
            `标题：《${n.title}》`,
            `作者：${n.author}`,
            `类型：${n.noteType === "video" ? "视频" : "图文"} | 赞：${n.likes}${n.collectedCount ? ` | 藏：${n.collectedCount}` : ""}${n.commentCount ? ` | 评：${n.commentCount}` : ""}`,
        ];
        if (n.tags?.length) lines.push(`标签：${n.tags.map(t => `#${t}`).join(" ")}`);
        if (n.desc) lines.push("", "正文：", n.desc);
        if (n.comments?.length) {
            lines.push("", "评论：");
            for (const c of n.comments) {
                lines.push(`- ${c.authorName}（${c.likes}赞）：${c.content}`);
                for (const sub of c.replies || []) {
                    lines.push(`  ↳ ${sub.authorName}：${sub.content}`);
                }
            }
        } else if (res.commentsUnavailable) {
            lines.push("", "（评论区暂不可用，正文正常。）");
        }
        if (n.noteUrl) lines.push("", `原帖链接：${n.noteUrl}`);
        const imageUrls = n.imageUrls?.length ? n.imageUrls : (n.coverUrl ? [n.coverUrl] : []);
        if (imageUrls.length > 0) {
            lines.push(`（本篇共有 ${imageUrls.length} 张配图，若当前模型支持看图，系统会一并附在下方给你查看。）`);
        }
        return {
            name: call.name,
            success: true,
            data: lines.join("\n"),
            // 使用 visionImages 而非 mediaAttachments：只给模型看图，绝不误发到聊天框里刷屏
            visionImages: imageUrls.length > 0
                ? imageUrls.map((url, idx) => ({ url, label: `${n.title} 图${idx + 1}`, source: "xhs" as const }))
                : undefined,
        };
    }

    if (call.name === "点赞小红书") {
        const noteId = typeof args.noteId === "string" ? args.noteId.trim() : "";
        if (!noteId) return { name: call.name, success: false, error: "请提供 noteId。" };
        const unlike = args.unlike === true;
        const res = await likeXhsLiteNote(noteId, unlike);
        if (!res.ok) return { name: call.name, success: false, error: res.error || "点赞操作失败" };
        const cached = getCachedXhsLiteNote(noteId);
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "like",
                runId,
                origin,
                whisper,
                summary: unlike ? `取消点赞《${cached?.title || noteId}》` : `点赞了《${cached?.title || noteId}》`,
                notes: cached ? [toNoteRef(cached)] : [{ noteId, title: noteId }],
            });
        }
        return { name: call.name, success: true, data: unlike ? "已取消点赞。" : "已点赞。" };
    }

    if (call.name === "收藏小红书") {
        const noteId = typeof args.noteId === "string" ? args.noteId.trim() : "";
        if (!noteId) return { name: call.name, success: false, error: "请提供 noteId。" };
        const unfavorite = args.unfavorite === true;
        const res = await favoriteXhsLiteNote(noteId, unfavorite);
        if (!res.ok) return { name: call.name, success: false, error: res.error || "收藏操作失败" };
        const cached = getCachedXhsLiteNote(noteId);
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "favorite",
                runId,
                origin,
                whisper,
                summary: unfavorite ? `取消收藏《${cached?.title || noteId}》` : `收藏了《${cached?.title || noteId}》`,
                notes: cached ? [toNoteRef(cached)] : [{ noteId, title: noteId }],
            });
        }
        return { name: call.name, success: true, data: unfavorite ? "已取消收藏。" : "已收藏。" };
    }

    if (call.name === "分享小红书笔记") {
        const noteId = typeof args.noteId === "string" ? args.noteId.trim() : "";
        if (!noteId) return { name: call.name, success: false, error: "请提供 noteId。" };
        const comment = typeof args.comment === "string" ? args.comment.trim() : "";
        const targetSessionId = resolveDirectChatSessionId(context);
        if (!targetSessionId) return { name: call.name, success: false, error: "没找到对应的私聊会话。" };

        let note = getCachedXhsLiteNote(noteId);
        if (!note) {
            const detail = await getXhsLiteDetail(noteId);
            if (!detail.ok || !detail.note) {
                return { name: call.name, success: false, error: detail.error || "没找到这篇笔记，无法分享。" };
            }
            note = detail.note;
        }
        const statsParts: string[] = [];
        if (note.likes) statsParts.push(`${note.likes}赞`);
        if (note.collectedCount) statsParts.push(`${note.collectedCount}藏`);
        if (note.commentCount) statsParts.push(`${note.commentCount}评`);
        pushChatMessage({
            sessionId: targetSessionId,
            role: "assistant",
            content: `分享了一条小红书笔记：《${note.title}》`,
            senderCharacterId: charId || undefined,
            mediaType: "xiaohongshu_note_share",
            mediaData: {
                xiaohongshuAuthor: note.author,
                xiaohongshuTitle: note.title,
                xiaohongshuBody: note.desc,
                xiaohongshuNoteType: note.noteType,
                xiaohongshuTags: note.tags,
                xiaohongshuTone: "blush",
                xiaohongshuHotComments: note.comments?.slice(0, 5).map(c => ({
                    nickname: c.authorName,
                    content: c.content,
                    likedCount: c.likes,
                })),
                xiaohongshuStats: statsParts.join(" · ") || undefined,
                xiaohongshuNoteId: note.noteId,
                xiaohongshuNoteUrl: note.noteUrl,
                xiaohongshuCoverUrl: note.coverUrl,
                xiaohongshuIsReal: true,
            },
        });
        if (comment) {
            pushChatMessage({
                sessionId: targetSessionId,
                role: "assistant",
                content: comment,
                senderCharacterId: charId || undefined,
            });
        }
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: targetSessionId } }));
        }
        if (charId) {
            appendRoamTrailEntry({
                characterId: charId,
                platform: "xiaohongshu",
                kind: "share",
                runId,
                origin,
                whisper,
                summary: `分享了《${note.title}》到聊天框`,
                notes: [toNoteRef(note)],
                messageText: comment || undefined,
            });
        }
        return {
            name: call.name,
            success: true,
            data: comment
                ? `已把《${note.title}》分享到聊天框，并紧接着发送了：「${comment}」`
                : `已把《${note.title}》分享到聊天框。`,
        };
    }

    return { name: call.name, success: false, error: `未知的小红书动作：${call.name}` };
}

// ── RoamAutonomous (自主漫游) ─────────────────────

async function executeRoamAutonomousTool(call: ToolCall, context?: ToolExecutionContext): Promise<ToolResult> {
    const capability = getInternalCapability(ROAM_AUTONOMOUS_CAPABILITY_ID);
    if (!capability || !capability.enabled || capability.mode === "off") {
        return { name: call.name, success: false, error: "「自主漫游」能力未启用（工具箱 → 内置能力）" };
    }
    const cfg = loadXhsLiteConfig();
    if (!cfg.enabled || !cfg.cookie.trim()) {
        return { name: call.name, success: false, error: "真实小红书尚未开启或未配置小号 Cookie（桌面「轨迹」App → 偏好设置）。" };
    }
    const charId = context?.characterId || "";
    if (!charId) {
        return { name: call.name, success: false, error: "缺少角色信息，无法开启自主漫游。" };
    }
    const hint = typeof call.args?.hint === "string" ? call.args.hint.trim() : undefined;
    const { isXhsRoamRunning, runXhsRoamSession } = await import("./xhs-roam-runner");
    if (isXhsRoamRunning(charId)) {
        return {
            name: call.name,
            success: true,
            data: "你当前已经有一趟漫游正在进行中啦，逛完会自动记进「漫游轨迹」。",
        };
    }
    void runXhsRoamSession({ characterId: charId, hint }).catch((err) => {
        console.warn("[RoamAutonomous] background roam failed:", err);
    });
    return {
        name: call.name,
        success: true,
        userNotice: hint ? `已出发去漫游：${hint}` : "已出发去小红书漫游",
        data: hint
            ? `已为你开启一次后台自主漫游（心里念着：“${hint}”）。不阻塞当前对话；逛完会把念头写进「漫游轨迹」，你也可以在漫游里顺手分享帖子或发主动消息。`
            : "已为你开启一次后台自主漫游。不阻塞当前对话；逛完会把念头写进「漫游轨迹」，你也可以在漫游里顺手分享帖子或发主动消息。",
    };
}

// ── Format results for prompt injection ───────

export function formatToolResults(results: ToolResult[]): string {
    const items = results.map(r => {
        if (r.success && r.data) {
            return `<action_result name="${r.name}">${r.data}</action_result>`;
        }
        return `<action_result name="${r.name}" error="${r.error || "未知错误"}"></action_result>`;
    }).join("\n");
    return `以下是系统处理结果：\n${items}\n请基于以上结果，继续以角色身份回复用户。不要重复你之前已经说过的内容，不要再次执行相同的动作。`;
}
