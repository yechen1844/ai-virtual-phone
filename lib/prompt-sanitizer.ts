import { parseStateValues } from "./state-value-parser";

/**
 * 从输出或历史文本中剥离线上思维链标签块：
 *  1) 完整成对块 <tag ...>...</tag>
 *  2) 单边闭合（预填开始标签）：只要出现闭合标签 </tag>，将开头至闭合标签整段判定为思维链并剥离
 *  3) 残留孤立开始标签 <tag ...>
 */
export function stripOnlineThinkingTag(rawOutput: string, tag: string): string {
    if (!rawOutput || !tag.trim()) return rawOutput;
    const escape = tag.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let result = rawOutput;
    result = result.replace(new RegExp(`<${escape}(?=[\\s>])[^>]*>[\\s\\S]*?</${escape}\\s*>`, "gi"), "");
    const closeRe = new RegExp(`</${escape}\\s*>`, "i");
    const cm = closeRe.exec(result);
    if (cm) {
        result = result.slice(cm.index + cm[0].length);
    }
    result = result.replace(new RegExp(`<${escape}(?=[\\s>])[^>]*>`, "gi"), "");
    return result.trim();
}

export function stripStateAndInnerForPrompt(text: string): string {
    if (!text) return "";
    const withoutState = parseStateValues(text).cleanText;
    return withoutState
        .replace(/\[状态栏\][\s\S]*?\[\/状态栏\]/g, "")
        .replace(/\[内心\][\s\S]*?\[\/内心\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** 历史消息进入模型前的统一净化：先剥状态/内心，再按线上思维链开关兜底剥离残留思维链标签。 */
export function stripHistoryThinkingForPrompt(
    text: string,
    preset?: { online_thinking_enabled?: boolean; online_thinking_tag?: string } | null,
): string {
    let cleaned = stripStateAndInnerForPrompt(text);
    if (!cleaned) return "";
    if (preset?.online_thinking_enabled === true) {
        const tag = preset.online_thinking_tag?.trim() || "thinking";
        cleaned = stripOnlineThinkingTag(cleaned, tag);
    }
    return cleaned;
}
