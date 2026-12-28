import { loadChatMessages, loadChatSessions } from "./chat-storage";
import { buildChatPromptMessages, sendLLMRequest } from "./chat-engine";
import { ROAM_TRAIL_USAGE_GUIDE } from "./internal-capability-storage";
import { MacroEngine, postProcessTrim } from "./macro-engine";
import { appendRoamTrailEntry, loadRoamTrailEntries, loadRoamTrailPrefs } from "./roam-trail-storage";
import { loadApiConfigs } from "./settings-storage";
import { stripStateAndInnerForPrompt } from "./prompt-sanitizer";
import { executeToolCalls, formatToolResults, parseToolCalls, type ToolCall } from "./tool-executor";
import { fetchXhsImageAsDataUrl, getCachedXhsLiteNote } from "./xhs-lite/client";
import type { LLMContentPart, LLMMessage } from "./llm-prompt-assembler";

export type RoamProgressEvent = {
    runId: string;
    step: number;
    status: string;
    /** 当前这一轮的动作说明列表（例如：正在搜「祛痘」、正在点开《…》） */
    activeActions?: string[];
    /** 这一轮模型随口说的小念叨 / 嘀咕 */
    whisper?: string;
    /** 当前使用的 API 配置名 */
    modelLabel?: string;
};

export type RoamRunResult = {
    ok: boolean;
    runId: string;
    stopped?: boolean;
    error?: string;
    thought?: string;
};

const activeRoamCharacterIds = new Set<string>();

export function isXhsRoamRunning(characterId: string): boolean {
    return activeRoamCharacterIds.has(characterId);
}

function createRunId(): string {
    return `roam_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function stripThinking(text: string): string {
    return text
        .replace(/<think(?:ing)?[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, "")
        .replace(/\[内心\][\s\S]*?\[\/内心\]/g, "")
        .trim();
}

function extractInlineWhisper(cleaned: string): string {
    return cleaned
        .replace(/\[执行动作:[\s\S]*?\]/g, "")
        .replace(/\[获取指令:[\s\S]*?\]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function describeToolCall(tc: ToolCall): string {
    const args = tc.args || {};
    switch (tc.name) {
        case "刷小红书首页":
            return "正在刷首页推荐";
        case "搜索小红书": {
            const kw = typeof args.keyword === "string" ? args.keyword.trim() : "";
            return kw ? `正在搜「${kw}」` : "正在搜索小红书";
        }
        case "查看小红书笔记": {
            const id = typeof args.noteId === "string" ? args.noteId.trim() : "";
            const cached = id ? getCachedXhsLiteNote(id) : null;
            return cached?.title ? `正在翻《${cached.title}》` : "正在翻看一篇笔记";
        }
        case "点赞小红书": {
            const id = typeof args.noteId === "string" ? args.noteId.trim() : "";
            const cached = id ? getCachedXhsLiteNote(id) : null;
            return args.unlike
                ? `正在取消点赞${cached?.title ? `《${cached.title}》` : ""}`
                : `正在点赞${cached?.title ? `《${cached.title}》` : ""}`;
        }
        case "收藏小红书": {
            const id = typeof args.noteId === "string" ? args.noteId.trim() : "";
            const cached = id ? getCachedXhsLiteNote(id) : null;
            return args.unfavorite
                ? `正在取消收藏${cached?.title ? `《${cached.title}》` : ""}`
                : `正在收藏${cached?.title ? `《${cached.title}》` : ""}`;
        }
        case "分享小红书笔记": {
            const id = typeof args.noteId === "string" ? args.noteId.trim() : "";
            const cached = id ? getCachedXhsLiteNote(id) : null;
            return `准备把${cached?.title ? `《${cached.title}》` : "这篇帖子"}分享给你`;
        }
        case "发主动消息":
            return "正在往聊天框发消息";
        case "记录念头":
            return "正在写下这次漫游的念头";
        case "搜索轨迹":
            return "正在翻看以前的轨迹";
        default:
            return `正在${tc.name}`;
    }
}

/**
 * 以爱人为主体的一次自由漫游：
 * - 直接复用主聊天的完整预设、完整人设、完整记忆和近期对话（buildChatPromptMessages）
 * - 可在「轨迹 → 设置」里单独切换更稳的 API 模型（不改变预设与记忆）
 * - 直接把小红书工具说明内联放进去，不需要 TA 再额外展开一次
 * - 实时推送当前动作、参数与爱人的随口小念叨，让用户在旁边能看见 TA 在逛什么
 * - 不写死步数：每一轮都由爱人自己决定下一步还是写下念头结束
 */
export async function runXhsRoamSession(options: {
    characterId: string;
    hint?: string;
    signal?: AbortSignal;
    onProgress?: (event: RoamProgressEvent) => void;
}): Promise<RoamRunResult> {
    const runId = createRunId();
    const { characterId, hint, signal, onProgress } = options;

    if (activeRoamCharacterIds.has(characterId)) {
        return { ok: false, runId, error: "当前已经有一趟漫游正在进行中，逛完会自动记进轨迹。" };
    }

    const session = loadChatSessions().find(s => !s.isGroup && s.contactId === characterId);
    if (!session) {
        return { ok: false, runId, error: "没找到这个角色的私聊会话，请先和 TA 开一次对话。" };
    }

    activeRoamCharacterIds.add(characterId);
    try {

    onProgress?.({ runId, step: 0, status: "正在准备主聊天预设与记忆…" });

    const history = loadChatMessages(session.id, 200);
    const built = await buildChatPromptMessages(session, history, {
        appId: "chat",
        appTags: ["chat", "text"],
    });

    // 若用户在轨迹设置里指定了专用 API 模型，只切换 API 配置，保留全部主聊天预设/记忆/人设
    const prefs = loadRoamTrailPrefs();
    let effectiveConfig = built.config;
    if (prefs.apiConfigIdOverride) {
        const override = loadApiConfigs().find(c => c.id === prefs.apiConfigIdOverride);
        if (override) effectiveConfig = override;
    }
    const modelLabel = effectiveConfig.name || effectiveConfig.defaultModel || "";

    const emit = (patch: Partial<RoamProgressEvent> & { step: number; status: string }) =>
        onProgress?.({ runId, modelLabel, ...patch });

    const userName = built.userIdentity?.name?.trim() || "用户";
    const charName = built.character.name || "Char";
    const macro = new MacroEngine(charName, userName);
    const expand = (text: string) => postProcessTrim(macro.expand(text));

    const cleanHint = hint?.trim();
    const sceneInstruction = expand([
        `<xhs_roam_scene>`,
        `${userName}现在在忙，你现在有机会可以看看${userName}的世界，顺着自己的想法逛逛吧。`,
        ...(cleanHint ? [`这次出发前，你心里念着：“${cleanHint}”。`] : []),
        `可以看看首页，也可以随意搜索些感兴趣的，就像自己正常刷手机一样。`,
        `逛完后，调用「记录念头」把这次漫游后的念头写进漫游轨迹里；如果看到想说的，也可以同时调用「分享小红书笔记」把帖子分享到聊天框、调用「发主动消息」去聊天页面发消息给${userName}。`,
        ``,
        ROAM_TRAIL_USAGE_GUIDE,
        ``,
        `重要：这一轮是在漫游轨迹里逛手机。想逛的时候直接输出 [执行动作:动作名(参数JSON)] 即可；不需要再先执行 [获取指令:小红书]。当你觉得逛够了，就调用 [执行动作:记录念头({"thought":"..."})] 写下你的念头（也可以直接把念头说出来结束这一趟）。`,
        `</xhs_roam_scene>`,
    ].join("\n"));

    const messages: LLMMessage[] = [
        ...built.llmMessages,
        { role: "user", content: sceneInstruction },
    ];

    let step = 0;
    let lastVisibleText = "";
    let wroteThought = false;

    try {
        while (true) {
            if (signal?.aborted) {
                return { ok: false, runId, stopped: true, error: "已停止漫游" };
            }

            step += 1;
            emit({
                step,
                status: step === 1 ? "正在想要逛点什么…" : "正在想下一步看什么…",
            });

            let reasoningSnippet = "";
            const rawReply = await sendLLMRequest(
                effectiveConfig,
                built.preset,
                messages,
                built.regexes,
                { characterName: charName, userName },
                {
                    skipOutputRegex: true,
                    appId: "chat",
                    appTags: ["chat", "text"],
                    debugSessionId: session.id,
                    signal,
                    onReasoning: (text) => {
                        const clean = text.replace(/\s+/g, " ").trim();
                        if (clean) reasoningSnippet = clean;
                    },
                },
            );

            if (signal?.aborted) {
                return { ok: false, runId, stopped: true, error: "已停止漫游" };
            }

            const cleaned = stripThinking(stripStateAndInnerForPrompt(rawReply || ""));
            const { toolCalls } = parseToolCalls(cleaned || rawReply || "");
            if (cleaned) lastVisibleText = cleaned;

            if (toolCalls.length === 0) {
                break;
            }

            const inlineWhisper = extractInlineWhisper(cleaned);
            const whisper = inlineWhisper || (reasoningSnippet ? reasoningSnippet.slice(0, 120) : "");
            const activeActions = toolCalls.map(describeToolCall);
            emit({
                step,
                status: activeActions.join(" · "),
                activeActions,
                whisper: whisper || undefined,
            });

            // 仅把随口小念叨挂到这一轮的第一个工具动作上，避免同一轮多步重复出现同一句话
            const results = [];
            for (let i = 0; i < toolCalls.length; i++) {
                const res = await executeToolCalls([toolCalls[i]], {
                    appId: "chat",
                    sessionId: session.id,
                    characterId: built.character.id,
                    sourceEngine: "chat",
                    roamRunId: runId,
                    roamOrigin: "roam",
                    roamWhisper: i === 0 && whisper ? whisper : undefined,
                    signal,
                });
                results.push(...res);
            }

            if (results.some(r => r.name === "记录念头" && r.success)) {
                wroteThought = true;
            }

            messages.push({ role: "assistant", content: rawReply });

            const onlyFinished = results.every(r =>
                r.name === "记录念头" || r.name === "分享小红书笔记" || r.name === "发主动消息",
            );
            if (wroteThought && onlyFinished) {
                break;
            }

            const hardFail = results.find(r =>
                !r.success && typeof r.error === "string" && (
                    r.error.includes("406")
                    || r.error.includes("登录已失效")
                    || r.error.includes("尚未开启")
                    || r.error.includes("尚未填写")
                    || r.error.includes("尚未粘贴")
                ),
            );
            if (hardFail) {
                return { ok: false, runId, error: hardFail.error };
            }

            const formattedText = formatToolResults(results);
            const visionImgs = effectiveConfig.enableImageRecognition === true
                ? results
                    .filter(r => r.name === "查看小红书笔记" && r.success && r.visionImages?.length)
                    .flatMap(r => r.visionImages || [])
                : [];
            if (visionImgs.length > 0) {
                emit({ step, status: `正在加载笔记配图（${visionImgs.length} 张）…` });
                const resolved = (await Promise.all(
                    visionImgs.map(async (img) => ({
                        label: img.label,
                        url: await fetchXhsImageAsDataUrl(img.url),
                    })),
                )).filter((x): x is { label: string | undefined; url: string } => Boolean(x.url));
                if (resolved.length > 0) {
                    const parts: LLMContentPart[] = [
                        { type: "text", text: formattedText },
                    ];
                    for (const item of resolved) {
                        if (item.label) parts.push({ type: "text", text: `（配图：${item.label}）` });
                        parts.push({ type: "image_url", image_url: { url: item.url, detail: "auto" } });
                    }
                    messages.push({ role: "user", content: parts });
                    continue;
                }
            }
            messages.push({
                role: "user",
                content: formattedText,
            });
        }

        if (!wroteThought) {
            const plainThought = lastVisibleText.replace(/\[执行动作:[\s\S]*?\]/g, "").trim();
            if (plainThought) {
                appendRoamTrailEntry({
                    characterId: built.character.id,
                    platform: "xiaohongshu",
                    kind: "thought",
                    runId,
                    origin: "roam",
                    summary: "记录了这次漫游后的念头",
                    thought: plainThought,
                });
            }
        }

        const savedThought = loadRoamTrailEntries(built.character.id)
            .find(e => e.runId === runId && e.kind === "thought")?.thought;

        return { ok: true, runId, thought: savedThought };
    } catch (err) {
        if (signal?.aborted) {
            return { ok: false, runId, stopped: true, error: "已停止漫游" };
        }
        return {
            ok: false,
            runId,
            error: err instanceof Error ? err.message : String(err),
        };
    }
    } finally {
        activeRoamCharacterIds.delete(characterId);
    }
}
