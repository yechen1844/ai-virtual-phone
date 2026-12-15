// lib/llm-http.ts
// LLM 请求的统一 fetch 出口。所有走 buildProviderRequest 的调用点统一经它发请求：
//  - 普通 provider：浏览器直连（现状不变）；
//  - 本机/局域网地址（GGGateway 等 http://127.0.0.1）：安卓壳里改走原生 OkHttp 通道，
//    绕开 WebView 对 HTTPS 页面访问本机 HTTP 的拦截；普通浏览器里没有原生通道，行为不变。
//  - serverProxy 标记（OpenCode 网关）：改发本站 /api/llm-proxy，由服务端转发，
//    绕过 opencode.ai 未开放浏览器 CORS 的问题。
//  - 上游 429/5xx 与网络抖动自动退避重试（可在聊天设置里关闭），避免一次瞬时打满就整条回复失败。

import type { LlmRequestPayload } from "./llm-provider-adapter";
import { getLlmRetryCount, isLlmRetryEnabled } from "./chat-storage";
import { bgSetInterval, bgSetTimeout } from "./bg-timer";
import "./float-companion";

export type FetchLlmPayloadOptions = {
    signal?: AbortSignal;
};

/** 上游瞬时故障：值得退避后重试的状态码 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const BASE_RETRY_DELAY_MS = 1200;
/** 单次退避等待上限，避免重试次数调大后等待过久 */
const MAX_RETRY_DELAY_MS = 8000;

function isAbortLike(error: unknown): boolean {
    return error instanceof DOMException
        ? error.name === "AbortError"
        : Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

/** 本机/局域网回环地址：这类请求失败通常不是网络问题，而是浏览器安全策略拦截 */
function isLoopbackUrl(url: string): boolean {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return host === "127.0.0.1" || host === "localhost" || host === "::1"
            || host.endsWith(".localhost") || /^192\.168\./.test(host) || /^10\./.test(host)
            || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    } catch {
        return false;
    }
}

/** 把本机反代（GGGateway 等）在浏览器里被混合内容/PNA 拦截的 Failed to fetch 翻译成可读错误 */
export function explainLocalGatewayFetchFailure(url: string): string | null {
    if (!isLoopbackUrl(url)) return null;
    if (typeof window === "undefined" || window.location.protocol !== "https:") return null;
    return "无法直连本机 API（" + url + "）：本页是 HTTPS，浏览器/WebView 拦截了向本机 HTTP 地址的请求（混合内容策略）。"
        + "请使用最新版安卓壳打开 Float（壳已放开该限制）；或在 GGGateway 中确认服务已启动。"
        + "普通浏览器（Chrome/Safari）打开的网页版 Float 无法调用 127.0.0.1，属于浏览器强策略，无法绕过。";
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        let cancelTimer: () => void = () => {};
        const onAbort = () => {
            cancelTimer();
            reject(new DOMException("Aborted", "AbortError"));
        };
        cancelTimer = bgSetTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

type NativeHttpDrainResult = {
    missing?: boolean;
    status?: number;
    statusText?: string;
    contentType?: string;
    headersReady?: boolean;
    chunks?: string[];
    done?: boolean;
    error?: string;
};

type ActiveNativeHttpEntry = {
    onEvent: () => void;
};

const activeNativeHttpRequests = new Map<string, ActiveNativeHttpEntry>();
let nativeHttpHooksInstalled = false;
let nativeHttpSeq = 0;

function ensureNativeHttpHooks(): void {
    if (typeof window === "undefined" || nativeHttpHooksInstalled) return;
    nativeHttpHooksInstalled = true;
    const drainAllActive = () => {
        for (const entry of activeNativeHttpRequests.values()) {
            try { entry.onEvent(); } catch { /* ignore */ }
        }
    };
    window.__onNativeHttpEvent = (requestId: string) => {
        const entry = activeNativeHttpRequests.get(requestId);
        if (entry) entry.onEvent();
    };
    window.addEventListener("float-resume-sync", drainAllActive);
    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden) drainAllActive();
        });
    }
}

/** 只有运行在安卓壳里、且目标为本机/局域网地址时，才允许走原生 HTTP 通道 */
function canUseNativeLocalChannel(url: string): boolean {
    if (typeof window === "undefined") return false;
    if (!isLoopbackUrl(url) || !/^https?:\/\//i.test(url)) return false;
    return typeof window.FloatCompanion?.startLlmHttp === "function";
}

export type LocalNativeHttpInit = {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    /** 是否按 SSE 流式读取（默认 false） */
    stream?: boolean;
};

/**
 * 仅针对本机/局域网地址：壳内走原生 OkHttp 发请求，返回与 fetch 兼容的 Response。
 * 非本机地址、或不在壳里（没有原生桥）时返回 null，调用方继续走网页 fetch。
 */
export function sendLocalHttpViaNative(url: string, init: LocalNativeHttpInit = {}): Promise<Response> | null {
    if (!canUseNativeLocalChannel(url)) return null;
    ensureNativeHttpHooks();
    const bridge = window.FloatCompanion!;
    const startLlmHttp = bridge.startLlmHttp!;
    const drainLlmHttpEventsJson = bridge.drainLlmHttpEventsJson!;
    const requestId = `nat_llm_${Date.now()}_${++nativeHttpSeq}`;
    const method = (init.method || "POST").toUpperCase();
    const bodyText = init.body ?? "";
    const isStream = init.stream === true;

    return new Promise<Response>((resolve, reject) => {
        if (init.signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }

        const encoder = new TextEncoder();
        let responseResolved = false;
        let streamClosed = false;
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let stopFallbackPoll: (() => void) | null = null;
        let cleanedUp = false;

        const cleanup = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            activeNativeHttpRequests.delete(requestId);
            if (stopFallbackPoll) {
                stopFallbackPoll();
                stopFallbackPoll = null;
            }
            init.signal?.removeEventListener("abort", onAbort);
        };

        const closeStreamSafely = () => {
            if (streamClosed || !streamController) return;
            streamClosed = true;
            try { streamController.close(); } catch { /* ignore */ }
        };

        const errorStreamSafely = (err: unknown) => {
            if (streamClosed || !streamController) return;
            streamClosed = true;
            try { streamController.error(err); } catch { /* ignore */ }
        };

        const onAbort = () => {
            try { bridge.abortLlmHttp?.(requestId); } catch { /* ignore */ }
            const abortErr = new DOMException("Aborted", "AbortError");
            cleanup();
            if (!responseResolved) {
                responseResolved = true;
                reject(abortErr);
            } else {
                errorStreamSafely(abortErr);
            }
        };
        init.signal?.addEventListener("abort", onAbort, { once: true });

        const drain = () => {
            if (cleanedUp) return;
            let parsed: NativeHttpDrainResult;
            try {
                parsed = JSON.parse(drainLlmHttpEventsJson.call(bridge, requestId)) as NativeHttpDrainResult;
            } catch {
                return;
            }
            if (parsed.missing) {
                if (!responseResolved) {
                    cleanup();
                    responseResolved = true;
                    reject(new Error("Native HTTP state missing"));
                } else {
                    cleanup();
                    closeStreamSafely();
                }
                return;
            }

            if (parsed.headersReady && !responseResolved) {
                responseResolved = true;
                const status = parsed.status || 200;
                const headers = new Headers();
                if (parsed.contentType) headers.set("Content-Type", parsed.contentType);

                const readable = new ReadableStream<Uint8Array>({
                    start(controller) {
                        streamController = controller;
                    },
                    cancel() {
                        onAbort();
                    },
                });
                resolve(new Response(readable, {
                    status,
                    statusText: parsed.statusText || "",
                    headers,
                }));
            }

            if (Array.isArray(parsed.chunks) && parsed.chunks.length > 0 && streamController && !streamClosed) {
                for (const textChunk of parsed.chunks) {
                    if (textChunk) {
                        try { streamController.enqueue(encoder.encode(textChunk)); } catch { /* ignore */ }
                    }
                }
            }

            if (parsed.done) {
                cleanup();
                if (parsed.error) {
                    const err = new Error(parsed.error);
                    if (!responseResolved) {
                        responseResolved = true;
                        reject(err);
                    } else {
                        errorStreamSafely(err);
                    }
                } else {
                    if (!responseResolved) {
                        responseResolved = true;
                        const status = parsed.status || 200;
                        const headers = new Headers();
                        if (parsed.contentType) headers.set("Content-Type", parsed.contentType);
                        const fullBody = Array.isArray(parsed.chunks) ? parsed.chunks.join("") : "";
                        resolve(new Response(fullBody, {
                            status,
                            statusText: parsed.statusText || "",
                            headers,
                        }));
                    } else {
                        closeStreamSafely();
                    }
                }
            }
        };

        activeNativeHttpRequests.set(requestId, { onEvent: drain });
        // Worker 定时兜底轮询：即便系统短时延迟了 evaluateJavascript 推送，Worker 也能拉回已完成的数据
        stopFallbackPoll = bgSetInterval(drain, 400);

        const started = startLlmHttp.call(
            bridge,
            requestId,
            method,
            url,
            JSON.stringify(init.headers || {}),
            bodyText,
            isStream,
        );
        if (!started) {
            cleanup();
            responseResolved = true;
            reject(new Error("本机原生通道启动失败"));
        }
    });
}

function sendLlmPayloadWebFetch(
    payload: LlmRequestPayload,
    options: FetchLlmPayloadOptions,
): Promise<Response> {
    const bodyText = JSON.stringify(payload.body);
    if (payload.serverProxy) {
        return fetch("/api/llm-proxy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: payload.url,
                headers: payload.headers,
                body: bodyText,
            }),
            signal: options.signal,
        });
    }
    return fetch(payload.url, {
        method: "POST",
        headers: payload.headers,
        body: bodyText,
        signal: options.signal,
    });
}

function sendLlmPayloadOnce(
    payload: LlmRequestPayload,
    options: FetchLlmPayloadOptions,
): Promise<Response> {
    // 本机/局域网地址：壳内改走原生通道，绕开 WebView 拦截；公网地址仍走网页 fetch
    if (!payload.serverProxy) {
        const isStream = Boolean((payload.body as { stream?: unknown } | undefined)?.stream === true);
        const nativeRequest = sendLocalHttpViaNative(payload.url, {
            method: "POST",
            headers: payload.headers,
            body: JSON.stringify(payload.body),
            signal: options.signal,
            stream: isStream,
        });
        if (nativeRequest) return nativeRequest;
    }
    return sendLlmPayloadWebFetch(payload, options);
}

export async function fetchLlmPayload(
    payload: LlmRequestPayload,
    options: FetchLlmPayloadOptions = {},
): Promise<Response> {
    // 每次请求时读取配置：总尝试次数 = 1 次首发 + 用户配置的重试次数（开关关闭则只发一次）
    const attempts = isLlmRetryEnabled() ? 1 + getLlmRetryCount() : 1;

    for (let attempt = 1; ; attempt++) {
        const isLastAttempt = attempt >= attempts;
        try {
            const response = await sendLlmPayloadOnce(payload, options);
            if (response.ok || isLastAttempt || !RETRYABLE_STATUS.has(response.status)) return response;
            // 丢掉响应体再重试，避免连接被占住
            try { await response.text(); } catch { /* 忽略读取失败 */ }
            console.warn(`[LLM] upstream ${response.status}, retry ${attempt}/${attempts - 1}`);
        } catch (error) {
            // 用户主动停止 / 超时取消：不重试
            if (isAbortLike(error) || isLastAttempt) throw error;
            // 壳内本机地址已走原生通道：失败就是真实网络错误（如 GG 未启动/端口不对），不再翻译成混合内容提示，也不空转重试
            if (canUseNativeLocalChannel(payload.url)) throw error;
            // 本机反代被浏览器安全策略拦截：重试毫无意义，直接给出可读错误
            const explained = explainLocalGatewayFetchFailure(payload.url);
            if (explained) throw new Error(explained);
            console.warn(`[LLM] request failed, retry ${attempt}/${attempts - 1}`, error);
        }
        await waitForRetry(
            Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS),
            options.signal,
        );
    }
}
