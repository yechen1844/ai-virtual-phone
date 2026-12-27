// lib/api-helpers.ts
// Unified API helpers — single source of truth for provider URL resolution,
// request headers, and response parsing. All LLM-calling modules should use these.

import type { ApiConfig } from "./settings-types";
import { pushApiLog } from "./api-log-store";
import { loadApiConfigs } from "./settings-storage";
import { explainLocalGatewayFetchFailure, sendLocalHttpViaNative } from "./llm-http";

const SIMPLE_ANTHROPIC_AUTO_MAX_TOKENS = 8192;
/** simpleLLMCall 默认请求超时：700 秒（兼容出字很慢的模型），避免生成任务无限等待。 */
const SIMPLE_LLM_TIMEOUT_MS = 700_000;

export type SimpleLLMContentPart =
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string } };

export type SimpleLLMMessage = {
    role: string;
    content: string | SimpleLLMContentPart[];
};

function summarizeContentForLog(content: string | SimpleLLMContentPart[]): string {
    if (typeof content === "string") return content;
    return content
        .map(part => (part.type === "text" ? part.text : "[附图]"))
        .join("\n");
}

function parseBase64DataUrl(url: string): { mimeType: string; data: string } | null {
    const match = url.match(/^data:([^;,]+);base64,(.+)$/i);
    if (!match) return null;
    return { mimeType: match[1], data: match[2] };
}

function toAnthropicContent(content: string | SimpleLLMContentPart[]): string | unknown[] {
    if (typeof content === "string") return content;
    return content.flatMap<unknown>((part) => {
        if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : [];
        const parsed = parseBase64DataUrl(part.image_url.url);
        if (!parsed) return [{ type: "text", text: "[附图: 外部链接暂未转编码]" }];
        return [{
            type: "image",
            source: { type: "base64", media_type: parsed.mimeType, data: parsed.data },
        }];
    });
}

function toGeminiParts(content: string | SimpleLLMContentPart[]): unknown[] {
    if (typeof content === "string") return content ? [{ text: content }] : [];
    return content.flatMap<unknown>((part) => {
        if (part.type === "text") return part.text ? [{ text: part.text }] : [];
        const parsed = parseBase64DataUrl(part.image_url.url);
        if (!parsed) return [{ text: "[附图: 外部链接暂未转编码]" }];
        return [{ inlineData: { mimeType: parsed.mimeType, data: parsed.data } }];
    });
}

/**
 * Resolve the base URL for an API config.
 * Priority: user-configured baseUrl > provider default.
 * Supports all 11 UI providers + Custom (relies on baseUrl field).
 */
export function determineBaseUrl(config: { provider: string; baseUrl?: string }): string {
    if (config.baseUrl) return config.baseUrl;
    switch (config.provider) {
        case "OpenAI":      return "https://api.openai.com/v1";
        case "Anthropic":   return "https://api.anthropic.com/v1";
        case "Google":      return "https://generativelanguage.googleapis.com/v1beta";
        case "DeepSeek":    return "https://api.deepseek.com/v1";
        case "Groq":        return "https://api.groq.com/openai/v1";
        case "OpenRouter":  return "https://openrouter.ai/api/v1";
        case "Moonshot":    return "https://api.moonshot.cn/v1";
        case "Zhipu":       return "https://open.bigmodel.cn/api/paas/v4";
        case "SiliconFlow": return "https://api.siliconflow.cn/v1";
        case "TogetherAI":  return "https://api.together.xyz/v1";
        // OpenCode Zen/Go 网关：OpenAI 兼容端点追加 /chat/completions，
        // Anthropic 兼容端点追加 /messages（见 openCodeUsesAnthropicProtocol）。
        case "OpenCode":    return "https://opencode.ai/zen/go/v1";
        case "Custom":      return ""; // must be set via baseUrl
        default:            return "";
    }
}

/**
 * 是否 OpenCode Zen/Go 官方网关。该网关对浏览器没有开放 CORS，浏览器直连必然失败，
 * 所有走它的请求都必须经 /api/llm-proxy 服务端转发（buildProviderRequest 会在 payload 上
 * 打 serverProxy 标记，simpleLLMCall 与 fetchLlmPayload 据此走代理）。
 */
export function isOpenCodeGateway(config: { provider: string }): boolean {
    return config.provider === "OpenCode";
}

/**
 * OpenCode 网关同时提供两种既有协议：
 *   - OpenAI 兼容：https://opencode.ai/zen/go/v1/chat/completions
 *   - Anthropic 兼容：https://opencode.ai/zen/go/v1/messages（qwen3xx / minimax / claude 系）
 * 这里按模型名前缀判断该走哪套协议，聊天主链路与 simpleLLMCall 共用。
 */
const OPENCODE_ANTHROPIC_PROTOCOL_MODEL_PREFIXES = ["claude", "qwen3", "minimax"];

export function openCodeUsesAnthropicProtocol(config: { provider: string; defaultModel?: string }): boolean {
    if (!isOpenCodeGateway(config)) return false;
    const model = (config.defaultModel || "").toLowerCase().trim();
    return OPENCODE_ANTHROPIC_PROTOCOL_MODEL_PREFIXES.some(prefix => model.startsWith(prefix));
}

/**
 * Build the chat completions fetch URL for a given base URL.
 * Most providers use the OpenAI-compatible `/chat/completions` endpoint.
 * Google Gemini uses a different path, handled separately by callers.
 */
export function buildChatCompletionsUrl(baseUrl: string): string {
    if (baseUrl.endsWith("/chat/completions")) return baseUrl;
    return `${baseUrl.replace(/\/$/, "")}/chat/completions`;
}

/**
 * Build request headers for an API config.
 * Handles provider-specific headers (OpenRouter, Anthropic, etc.)
 * and custom proxy/relay sites that use standard Bearer auth.
 */
export function buildRequestHeaders(config: ApiConfig, baseUrl: string): Record<string, string> {
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
    };

    if (config.provider === "Anthropic" && !config.baseUrl) {
        // Native Anthropic API uses x-api-key
        headers["x-api-key"] = config.apiKey;
        headers["anthropic-version"] = "2023-06-01";
    } else {
        // All others (including Anthropic via proxy/relay) use Bearer token
        headers["Authorization"] = `Bearer ${config.apiKey}`;
    }

    // OpenRouter requires referer headers
    if (baseUrl.includes("openrouter.ai")) {
        headers["HTTP-Referer"] = "https://aivirtualphone.local";
        headers["X-Title"] = "AI Virtual Phone";
    }

    return headers;
}

/**
 * Check if this provider uses the native Anthropic Messages API format
 * (not OpenAI-compatible chat/completions).
 * Only true for direct Anthropic API — proxies/relays that wrap Anthropic
 * behind OpenAI-compatible endpoints should use Custom provider + baseUrl.
 */
export function isNativeAnthropicApi(config: ApiConfig): boolean {
    return config.provider === "Anthropic" && !config.baseUrl;
}

/**
 * Check if this provider uses the native Google Gemini API format.
 * Only true for direct Google API — proxies that wrap Gemini behind
 * OpenAI-compatible endpoints should use Custom provider + baseUrl.
 */
export function isNativeGoogleApi(config: ApiConfig): boolean {
    // 之前要求 baseUrl 必须为空才认为是原生 Gemini，这导致中转站（如 dzzi.ai 暴露的 /v1beta 端点）
    // 没法被识别成原生 Gemini，只能走 OpenAI 兼容路径，进而 thoughtSignature 丢失、多轮工具调用失败。
    // 现在只要 provider=Google 就走原生 Gemini 协议；用户填的 baseUrl 由 determineBaseUrl 处理。
    return config.provider === "Google";
}

/**
 * Send a simple LLM request (single user message) and return the text response.
 * Used by summarizer, moments-engine, and other non-chat LLM calls.
 * Handles all provider formats automatically.
 */
export async function simpleLLMCall(
    config: ApiConfig,
    messages: SimpleLLMMessage[],
    options?: {
        temperature?: number;
        max_tokens?: number;
        signal?: AbortSignal;
        label?: string;
        noThinking?: boolean;
        /** 显式指定 API 配置 id（覆盖 config）；id 不存在时仍使用 config，保证不传时行为不变。 */
        apiConfigId?: string;
    },
): Promise<{
    content: string | null;
    error?: string;
    finishReason?: string;
    wasTruncated?: boolean;
    usedReasoningFallback?: boolean;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}> {
    // 冒险 app 等场景可以按 id 绑定一份 API 配置；找不到绑定项时沿用调用方传入的 config。
    if (options?.apiConfigId) {
        const bound = loadApiConfigs().find(c => c.id === options.apiConfigId);
        if (bound) config = bound;
    }
    const baseUrl = determineBaseUrl(config);
    if (!baseUrl || !config.apiKey) {
        return { content: null, error: "API 地址或密钥无效" };
    }

    // 默认 700s 超时：兼容出字很慢的模型（调用方可用 signal 覆盖）
    const effectiveSignal = options?.signal;
    const timeoutController = effectiveSignal ? null : new AbortController();
    const timeoutTimer = timeoutController
        ? setTimeout(() => timeoutController.abort(), SIMPLE_LLM_TIMEOUT_MS)
        : null;
    const signal = effectiveSignal ?? timeoutController?.signal;

    const headers = buildRequestHeaders(config, baseUrl);
    const temperature = options?.temperature ?? 0.7;
    const max_tokens = options?.max_tokens;
    // noThinking：请求层关闭模型思维链，用于重排序等只需快速结论的副调用。
    // 仅原生 Gemini 2.5+/3 支持 thinkingConfig:0（其余模型不支持该字段会 400）；
    // Anthropic 默认不思考；OpenAI 兼容端点无法统一关思考，由调用方 assistant 预填绕过。
    const noThinking = options?.noThinking === true;
    const googleThinkingCapable = /gemini-(2\.5|3)/i.test(config.defaultModel ?? "");
    const startedAt = Date.now();
    const durationMs = () => Date.now() - startedAt;

    try {
        let fetchUrl: string;
        let body: string;

        if (isNativeAnthropicApi(config) || openCodeUsesAnthropicProtocol(config)) {
            // Anthropic Messages API（OpenCode 网关的 qwen3/minimax/claude 系模型也走此协议）
            fetchUrl = `${baseUrl.replace(/\/$/, "")}/messages`;
            const anthropicMessages = messages
                .filter(m => m.role !== "system")
                .map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: toAnthropicContent(m.content) }));
            const systemText = messages
                .filter(m => m.role === "system")
                .map(m => summarizeContentForLog(m.content))
                .filter(Boolean)
                .join("\n\n");
            body = JSON.stringify({
                model: config.defaultModel,
                messages: anthropicMessages,
                ...(systemText ? { system: systemText } : {}),
                temperature,
                // Anthropic requires max_tokens. Keep this helper aligned with
                // the main chat engine instead of silently capping output low.
                max_tokens: max_tokens ?? SIMPLE_ANTHROPIC_AUTO_MAX_TOKENS,
            });
        } else if (isNativeGoogleApi(config)) {
            // Google Gemini API
            fetchUrl = `${baseUrl.replace(/\/$/, "")}/models/${config.defaultModel}:generateContent?key=${config.apiKey}`;
            // Remove Authorization header for Gemini (uses URL key)
            delete headers["Authorization"];
            const parts = messages.map(m => ({
                role: m.role === "assistant" ? "model" : "user",
                parts: toGeminiParts(m.content),
            }));
            body = JSON.stringify({
                contents: parts,
                generationConfig: {
                    temperature,
                    ...(max_tokens ? { maxOutputTokens: max_tokens } : {}),
                    ...(noThinking && googleThinkingCapable ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
                },
            });
        } else {
            // OpenAI-compatible (all others including proxies/relays/custom)
            fetchUrl = buildChatCompletionsUrl(baseUrl);
            body = JSON.stringify({
                model: config.defaultModel,
                messages,
                temperature,
                ...(max_tokens ? { max_tokens } : {}),
            });
        }

        const bodySize = body.length;
        const bodyTokenEstimate = Math.ceil(bodySize / 3);
        console.log("[simpleLLMCall] Request:", { url: fetchUrl.slice(0, 80), bodySize, bodyTokenEstimate, model: config.defaultModel });

        // OpenCode 网关未开放浏览器 CORS，统一经本站 /api/llm-proxy 服务端转发
        const isOpenCode = isOpenCodeGateway(config);
        // 本机/局域网地址：壳内走原生通道，绕开 WebView 拦截；公网地址仍走网页 fetch
        const localNativeRequest = isOpenCode ? null : sendLocalHttpViaNative(fetchUrl, {
            method: "POST",
            headers,
            body,
            signal,
        });
        const res = isOpenCode
            ? await fetch("/api/llm-proxy", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url: fetchUrl, headers, body }),
                signal,
            })
            : localNativeRequest
                ? await localNativeRequest
                : await fetch(fetchUrl, { method: "POST", headers, body, signal }).catch((err: unknown) => {
                    // 本机反代被浏览器/WebView 混合内容策略拦截时给出可读错误
                    const explained = explainLocalGatewayFetchFailure(fetchUrl);
                    throw explained ? new Error(explained) : err;
                });

        if (!res.ok) {
            const errText = await res.text().catch(() => "");
            console.warn("[simpleLLMCall] API error:", res.status, errText.slice(0, 300));
            pushApiLog({
                characterName: options?.label,
                source: "background",
                model: config.defaultModel,
                durationMs: durationMs(),
                messages: messages.map(m => ({ role: m.role, content: summarizeContentForLog(m.content) })),
                rawResponse: `[API 错误 ${res.status}] ${errText.slice(0, 2000)}`,
            });
            return { content: null, error: `API 错误 ${res.status}: ${errText.slice(0, 200)}` };
        }

        const data = await res.json();

        // Extract content — try multiple response formats for maximum compatibility
        // meta.usedReasoningFallback 仅用于标记「正文实际来自 reasoning_content」，
        // 供记忆总结链路拒绝把思维链当正文入库；默认返回行为不变。
        const extractMeta: LLMContentExtractionMeta = {};
        const content = extractLLMContent(data, config.provider, extractMeta);
        const usedReasoningFallback = extractMeta.usedReasoningFallback === true;
        const finishReason = extractFinishReason(data);
        const wasTruncated = isTruncationFinishReason(finishReason);
        const usage = extractUsage(data);
        pushApiLog({
            characterName: options?.label,
            source: "background",
            model: config.defaultModel,
            durationMs: durationMs(),
            messages: messages.map(m => ({ role: m.role, content: summarizeContentForLog(m.content) })),
            rawResponse: content ?? describeEmptyLLMResponse(data, finishReason, wasTruncated, config),
            usage,
        });
        if (!content) {
            console.warn("[simpleLLMCall] Empty response. Keys:", JSON.stringify(Object.keys(data || {})),
                "Full:", JSON.stringify(data).slice(0, 500));
            return { content: null, error: describeEmptyLLMResponse(data, finishReason, wasTruncated, config), finishReason, wasTruncated, usedReasoningFallback, usage };
        }

        return { content, finishReason, wasTruncated, usedReasoningFallback, usage };
    } catch (err) {
        console.warn("[simpleLLMCall] fetch error:", err);
        pushApiLog({
            characterName: options?.label,
            source: "background",
            model: config.defaultModel,
            durationMs: durationMs(),
            messages: messages.map(m => ({ role: m.role, content: summarizeContentForLog(m.content) })),
            rawResponse: `[请求失败] ${err instanceof Error ? err.message : String(err)}`,
        });
        return { content: null, error: `请求失败: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
    }
}

export type SimpleLLMImageAttachment = {
    caption: string;
    dataUrl: string;
};

/**
 * 带图调用 simpleLLMCall；若附带图片但模型/代理拒收报错，自动降级为纯文本重试一次，
 * 保证总结任务在任何模型配置下都不会因附图而彻底失败。
 */
export async function simpleLLMCallWithMediaFallback(
    config: ApiConfig,
    promptText: string,
    attachments: SimpleLLMImageAttachment[],
    options?: Parameters<typeof simpleLLMCall>[2],
): Promise<Awaited<ReturnType<typeof simpleLLMCall>>> {
    if (!attachments.length) {
        return simpleLLMCall(config, [{ role: "user", content: promptText }], options);
    }

    const parts: SimpleLLMContentPart[] = [{ type: "text", text: promptText }];
    for (const att of attachments) {
        parts.push({ type: "text", text: att.caption });
        parts.push({ type: "image_url", image_url: { url: att.dataUrl } });
    }

    const primary = await simpleLLMCall(config, [{ role: "user", content: parts }], options);
    if (primary.content || options?.signal?.aborted) {
        return primary;
    }

    console.warn("[simpleLLMCallWithMediaFallback] Multimodal call failed, retrying text-only:", primary.error);
    return simpleLLMCall(
        config,
        [{ role: "user", content: promptText }],
        {
            ...options,
            label: options?.label ? `${options.label}·纯文回退` : undefined,
        },
    );
}

export function extractUsage(data: Record<string, unknown>): { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined {
    if (!data) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;
    const usage = d?.usage ?? d?.output?.usage ?? d?.candidates?.[0]?.usageMetadata;
    if (!usage) return undefined;
    return {
        prompt_tokens: usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount,
        completion_tokens: usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount,
        total_tokens: usage.total_tokens ?? usage.totalTokenCount,
    };
}

export function extractFinishReason(data: Record<string, unknown>): string | undefined {
    if (!data) return undefined;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;

    return d?.choices?.[0]?.finish_reason
        ?? d?.stop_reason
        ?? d?.candidates?.[0]?.finishReason
        ?? d?.output?.finish_reason
        ?? d?.finish_reason
        ?? undefined;
}

function isTruncationFinishReason(reason?: string): boolean {
    if (!reason) return false;
    const normalized = String(reason).trim().toLowerCase();
    return normalized === "length"
        || normalized === "max_tokens"
        || normalized === "max_output_tokens"
        || normalized === "max_completion_tokens";
}

function isSafetyFinishReason(reason?: string): boolean {
    if (!reason) return false;
    const normalized = String(reason).trim().toLowerCase();
    return normalized.includes("content_filter")
        || normalized.includes("safety")
        || normalized.includes("blocked")
        || normalized.includes("block")
        || normalized.includes("prohibited")
        || normalized.includes("policy");
}

function shortDebugText(value: unknown, limit = 120): string {
    let text = "";
    if (typeof value === "string") text = value;
    else if (value !== undefined && value !== null) {
        try { text = JSON.stringify(value); } catch { text = String(value); }
    }
    text = text.replace(/\s+/g, " ").trim();
    return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function describeEmptyLLMResponse(
    data: Record<string, unknown>,
    finishReason?: string,
    wasTruncated = false,
    config?: Pick<ApiConfig, "provider" | "defaultModel">
): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;
    const parts = [
        "LLM 返回了空内容",
        config?.provider ? `provider=${config.provider}` : "",
        config?.defaultModel ? `model=${config.defaultModel}` : "",
        finishReason ? `finishReason=${finishReason}` : "finishReason=未返回",
    ].filter(Boolean);

    if (wasTruncated) parts.push("原因判断=输出被长度上限截断，模型可能把输出额度耗尽后没有留下正文");
    if (isSafetyFinishReason(finishReason)) parts.push("原因判断=供应商安全过滤或策略拦截导致正文为空");

    const choice = d?.choices?.[0];
    if (choice) {
        const message = choice.message ?? {};
        const messageKeys = message && typeof message === "object" ? Object.keys(message) : [];
        if (messageKeys.length) parts.push(`message字段=${messageKeys.join(",")}`);
        if (typeof message?.content === "string") parts.push(`content长度=${message.content.length}`);
        if (typeof message?.reasoning_content === "string") parts.push(`reasoning长度=${message.reasoning_content.length}`);
        if (typeof message?.reasoning === "string") parts.push(`reasoning长度=${message.reasoning.length}`);
        if (message?.refusal) parts.push(`refusal=${shortDebugText(message.refusal)}`);
        if (choice.finish_reason && !finishReason) parts.push(`choice.finish_reason=${choice.finish_reason}`);
    }

    const candidate = d?.candidates?.[0];
    if (candidate) {
        if (candidate.finishReason && !finishReason) parts.push(`candidate.finishReason=${candidate.finishReason}`);
        const partsValue = candidate.content?.parts;
        if (Array.isArray(partsValue)) {
            const visibleCount = partsValue.filter((part: unknown) => {
                const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
                return item.thought !== true && item.type !== "thinking" && item.type !== "thought" && typeof item.text === "string" && item.text.trim();
            }).length;
            const thoughtCount = partsValue.length - visibleCount;
            parts.push(`geminiParts=visible:${visibleCount},thought:${thoughtCount}`);
        }
    }

    const promptFeedback = d?.promptFeedback ?? d?.prompt_feedback;
    if (promptFeedback) parts.push(`promptFeedback=${shortDebugText(promptFeedback)}`);
    if (d?.error) parts.push(`providerError=${shortDebugText(d.error)}`);
    parts.push(`返回顶层字段=${JSON.stringify(Object.keys(data || {}))}`);
    return parts.join("；");
}

/**
 * Extract text content from various API response formats.
 * Supports: OpenAI, Anthropic, Google Gemini, DashScope, simple proxies.
 */
/**
 * Strip AI-hallucinated timestamps. Single source of truth — llm-provider-adapter
 * re-exports this one, and the WeChat assistant runtime keeps a byte-identical copy
 * (tools/weixin-local-assistant/assistant-core.mjs · cleanReplyText).
 *
 * 括号内以完整日期时间开头的一律剥掉：兼容带秒、时区（Europe/Madrid、UTC+2）、
 * 星期等尾巴与全角括号——prompt 给历史消息标注的时间带时区时，AI 会照格式模仿。
 */
export function stripHallucinatedTimestamps(text: string): string {
    return text
        .replace(/[（(]\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?(?:\s+[^)）]*)?[)）]\s*/g, "")
        .replace(/\(system\s*time\s*[:：][^)]*\)\s*/gi, "");
}

function stripReasoningMarkup(text: string): string {
    return text
        .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "")
        .trim();
}

// Gemini may return thought parts before the visible answer. Only expose non-thought text here.
function extractGeminiVisibleText(parts: unknown): string | null {
    if (!Array.isArray(parts)) return null;
    const visible = parts
        .filter((part) => {
            const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
            return item.thought !== true && item.type !== "thinking" && item.type !== "thought";
        })
        .map((part) => {
            const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
            return typeof item.text === "string" ? item.text.trim() : "";
        })
        .filter(Boolean)
        .join("\n");
    return visible || null;
}

export type LLMContentExtractionMeta = {
    /** 正文为空、实际回退使用了 reasoning_content。 */
    usedReasoningFallback?: boolean;
};

export function extractLLMContent(
    data: Record<string, unknown>,
    provider?: string,
    meta?: LLMContentExtractionMeta,
): string | null {
    if (!data) return null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;

    let raw: string | null = null;

    // OpenAI-compatible (most providers, proxies, relays)
    const openai = d?.choices?.[0]?.message?.content;
    if (typeof openai === "string" && openai.trim()) {
        raw = openai.trim();
    } else if (Array.isArray(openai)) {
        const joined = openai
            .map((part: unknown) => {
                if (typeof part === "string") return part;
                if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
                    return (part as { text: string }).text;
                }
                return "";
            })
            .filter(Boolean)
            .join("\n")
            .trim();
        if (joined) raw = joined;
    }

    // Anthropic Messages API (skip thinking/non-text blocks when extended thinking is enabled)
    if (!raw && Array.isArray(d?.content)) {
        const textBlock = d.content.find(
            (b: unknown) => b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string",
        ) as { text: string } | undefined;
        const fallbackBlock = d.content.find(
            (b: unknown) => b && typeof b === "object" && (b as { type?: unknown }).type !== "thinking" && typeof (b as { text?: unknown }).text === "string",
        ) as { text: string } | undefined;
        const anthropicText = textBlock?.text ?? fallbackBlock?.text;
        if (anthropicText && anthropicText.trim()) raw = anthropicText.trim();
    }

    // Google Gemini
    if (!raw) raw = extractGeminiVisibleText(d?.candidates?.[0]?.content?.parts);

    // Alibaba DashScope
    if (!raw) { const dashscope = d?.output?.text; if (dashscope) raw = String(dashscope).trim(); }

    // Simple proxy format
    if (!raw) { const simple = d?.response; if (typeof simple === "string" && simple.trim()) raw = simple.trim(); }

    // Fallback: try choices[0].text (older completions API)
    if (!raw) { const legacy = d?.choices?.[0]?.text; if (legacy) raw = String(legacy).trim(); }

    // Last resort: reasoning models (DeepSeek-R1 / v4-pro) put their output in
    // reasoning_content and may leave content empty when max_tokens is exhausted
    // mid-thought. Surface the reasoning rather than reporting an empty response.
    if (!raw) {
        const reasoning = d?.choices?.[0]?.message?.reasoning_content;
        if (reasoning) {
            raw = String(reasoning).trim();
            if (meta) meta.usedReasoningFallback = true;
        }
    }

    if (!raw) return null;

    // Strip non-user-facing model metadata before any downstream processing
    return stripHallucinatedTimestamps(stripReasoningMarkup(raw));
}

/**
 * Extract reasoning/thinking content from API response (DeepSeek-R1, Anthropic Claude extended thinking).
 * Returns the reasoning text or empty string if none found.
 * Only used by story mode to prepend as <think> block.
 */
export function extractReasoningContent(data: Record<string, unknown>): string {
    if (!data) return "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;

    // DeepSeek-R1: reasoning_content field
    const reasoning = d?.choices?.[0]?.message?.reasoning_content;
    if (reasoning) return String(reasoning).trim();

    // Anthropic: thinking blocks in content array
    if (Array.isArray(d?.content)) {
        const thinkingBlocks = d.content
            .filter((b: any) => b.type === "thinking" && b.thinking)
            .map((b: any) => String(b.thinking).trim());
        if (thinkingBlocks.length > 0) return thinkingBlocks.join("\n\n");
    }

    return "";
}
