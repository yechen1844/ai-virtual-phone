import { loadChatMessages, loadChatSessions } from "./chat-storage";
import { buildChatPromptMessages, sendLLMRequest } from "./chat-engine";
import { ROAM_TRAIL_USAGE_GUIDE } from "./internal-capability-storage";
import { MacroEngine, postProcessTrim } from "./macro-engine";
import { appendRoamTrailEntry, loadRoamTrailEntries } from "./roam-trail-storage";
import { stripStateAndInnerForPrompt } from "./prompt-sanitizer";
import { executeToolCalls, formatToolResults, parseToolCalls } from "./tool-executor";
import type { LLMMessage } from "./llm-prompt-assembler";

export type RoamProgressEvent = {
    runId: string;
    step: number;
    status: string;
};

export type RoamRunResult = {
    ok: boolean;
    runId: string;
    stopped?: boolean;
    error?: string;
    thought?: string;
};

function createRunId(): string {
    return `roam_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function stripThinking(text: string): string {
    return text
        .replace(/<think(?:ing)?[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, "")
        .replace(/\[内心\][\s\S]*?\[\/内心\]/g, "")
        .trim();
}

/**
 * 以爱人为主体的一次自由漫游：
 * - 直接复用主聊天的完整预设、完整人设、完整记忆和近期对话（buildChatPromptMessages）
 * - 直接把小红书工具说明内联放进去，不需要 TA 再额外展开一次
 * - 不写死步数：每一轮都由爱人自己决定是继续刷/搜/换词/点开/赞藏/分享，还是写下念头结束
 * - 只有用户手动点「停止」或接口报错时才会中止
 */
export async function runXhsRoamSession(options: {
    characterId: string;
    signal?: AbortSignal;
    onProgress?: (event: RoamProgressEvent) => void;
}): Promise<RoamRunResult> {
    const runId = createRunId();
    const { characterId, signal, onProgress } = options;
    const emit = (step: number, status: string) => onProgress?.({ runId, step, status });

    const session = loadChatSessions().find(s => !s.isGroup && s.contactId === characterId);
    if (!session) {
        return { ok: false, runId, error: "没找到这个角色的私聊会话，请先和 TA 开一次对话。" };
    }

    emit(0, "正在准备主聊天预设与记忆…");

    const history = loadChatMessages(session.id, 200);
    const built = await buildChatPromptMessages(session, history, {
        appId: "chat",
        appTags: ["chat", "text"],
    });

    const userName = built.userIdentity?.name?.trim() || "用户";
    const charName = built.character.name || "Char";
    const macro = new MacroEngine(charName, userName);
    const expand = (text: string) => postProcessTrim(macro.expand(text));

    const sceneInstruction = expand([
        `<xhs_roam_scene>`,
        `${userName}现在在忙，你现在有机会可以看看${userName}的世界，顺着自己的想法逛逛吧。`,
        `可以看看首页，也可以随意搜索些感兴趣的，就像自己正常刷手机一样。`,
        `逛完后，调用「记录念头」把这次漫游后的念头写进漫游轨迹里；如果看到想说的，也可以直接调用「分享小红书笔记」把帖子分享到聊天框，或者调用「发主动消息」去聊天页面发消息给${userName}。`,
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
            emit(step, step === 1 ? "正在想要逛点什么…" : "正在继续看…");

            const rawReply = await sendLLMRequest(
                built.config,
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
                },
            );

            if (signal?.aborted) {
                return { ok: false, runId, stopped: true, error: "已停止漫游" };
            }

            const cleaned = stripThinking(stripStateAndInnerForPrompt(rawReply || ""));
            const { toolCalls } = parseToolCalls(cleaned || rawReply || "");
            if (cleaned) lastVisibleText = cleaned;

            if (toolCalls.length === 0) {
                // 爱人不再调浏览工具，自然结束这一趟漫游
                break;
            }

            const callingLabel = toolCalls.map(tc => tc.name).join("、");
            emit(step, `正在${callingLabel}…`);

            const results = await executeToolCalls(toolCalls, {
                appId: "chat",
                sessionId: session.id,
                characterId: built.character.id,
                sourceEngine: "chat",
                roamRunId: runId,
                roamOrigin: "roam",
                signal,
            });

            if (results.some(r => r.name === "记录念头" && r.success)) {
                wroteThought = true;
            }

            messages.push({ role: "assistant", content: rawReply });

            // 若爱人已经主动调用了「记录念头」并且这一轮没有同时继续刷/搜/看详情，就自然结束这一趟
            const onlyFinished = results.every(r =>
                r.name === "记录念头" || r.name === "分享小红书笔记" || r.name === "发主动消息",
            );
            if (wroteThought && onlyFinished) {
                break;
            }

            // 如果工具报错是小红书风控/未开启/登录失效，如实停下来提示用户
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

            messages.push({
                role: "user",
                content: formatToolResults(results),
            });
        }

        // 若爱人没单独调「记录念头」但直接输出了文字念头，帮 TA 原样存进本次漫游卡片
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
}
