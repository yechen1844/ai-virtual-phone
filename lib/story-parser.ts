import type { RegexConfig } from "./settings-types";
import { applyAllOutputRegex, applyAllReasoningRegex } from "./llm-prompt-assembler";
import type { MacroEngine } from "./macro-engine";

export const STORY_PARSER_VERSION = 7;

export type ParsedStoryResponse = {
  rawText: string;
  renderedText: string;
  summaryText: string;
};

function escapeTagName(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractXmlField(rawText: string, preferredTag?: string): string {
  const candidates = [preferredTag?.trim(), "summary"]
    .filter(Boolean)
    .filter((value, index, list) => list.indexOf(value) === index) as string[];

  for (const tag of candidates) {
    const match = rawText.match(new RegExp(`<${escapeTagName(tag)}>([\\s\\S]*?)</${escapeTagName(tag)}>`, "i"));
    const content = match?.[1]?.trim();
    if (content) return content;
  }
  return "";
}

/** Convert `<tagname>...</tagname>` into renderer fold markers for each configured fold tag. */
function applyFoldTags(text: string, foldTags?: string): string {
  if (!foldTags) return text;
  const tags = Array.from(new Set(foldTags.split(",").map(t => t.trim()).filter(Boolean)));
  if (tags.length === 0) return text;

  const placeholders: { placeholder: string; label: string; content: string }[] = [];
  const tagAlternation = tags.map(escapeTagName).join("|");
  const rx = new RegExp(`<(${tagAlternation})>([\\s\\S]*?)<\\/\\1>`, "gi");
  const protectedText = text.replace(rx, (_match, tag: string, content: string) => {
    const trimmed = content.trim();
    if (!trimmed) return "";
    const placeholder = `\x00STORY_FOLD_${placeholders.length}\x00`;
    placeholders.push({
      placeholder,
      label: tag.toLowerCase(),
      content: trimmed,
    });
    return placeholder;
  });

  let result = protectedText;
  for (const { placeholder, label, content } of placeholders) {
    const replacement = `\n<!--RHR-FOLD:${label}-->\n${content}\n<!--/RHR-FOLD-->\n`;
    result = result.split(placeholder).join(replacement);
  }
  return result;
}

export function parseStoryResponse(
  rawText: string,
  regexes: RegexConfig[],
  options?: { summaryTag?: string; foldTags?: string; macroEngine?: MacroEngine; activeTags?: string[] },
): ParsedStoryResponse {
  const trimmed = rawText.trim();
  // Strip fold-tag blocks (thinking/think) BEFORE extracting summary,
  // so that <summary> mentioned inside thinking content isn't matched first.
  // 注意跳过摘要标签本身——summary 也可以配进折叠标签（默认已包含），
  // 若在此被剥掉，摘要就提取不到了（recent_story/记忆会断）。
  const effectiveSummaryTag = (options?.summaryTag?.trim() || "summary").toLowerCase();
  let textForSummary = trimmed;
  if (options?.foldTags) {
    for (const tag of options.foldTags.split(",").map(t => t.trim()).filter(Boolean)) {
      if (tag.toLowerCase() === effectiveSummaryTag) continue;
      const escaped = escapeTagName(tag);
      textForSummary = textForSummary.replace(new RegExp(`<${escaped}>[\\s\\S]*?</${escaped}>`, "gi"), "");
    }
  }
  const summaryText = extractXmlField(textForSummary, options?.summaryTag);

  // Temporarily replace fold-tag blocks with placeholders before output regex,
  // so that <content>/<summary> mentioned inside thinking aren't matched by regex rules
  let textForRegex = trimmed;
  const foldPlaceholders: { placeholder: string; original: string }[] = [];
  if (options?.foldTags) {
    for (const tag of options.foldTags.split(",").map(t => t.trim()).filter(Boolean)) {
      const escaped = escapeTagName(tag);
      const rx = new RegExp(`<${escaped}>[\\s\\S]*?</${escaped}>`, "gi");
      textForRegex = textForRegex.replace(rx, (match) => {
        const placeholder = `\x00FOLD_${foldPlaceholders.length}\x00`;
        foldPlaceholders.push({ placeholder, original: match });
        return placeholder;
      });
    }
  }
  const regexRendered = applyAllOutputRegex(textForRegex, regexes, {
    macroEngine: options?.macroEngine,
    activeTags: options?.activeTags,
  });
  // Restore fold blocks and apply reasoning regex inside them
  let reasoningProcessed = regexRendered;
  for (const { placeholder, original } of foldPlaceholders) {
    let restored = original;
    // Apply placement=6 (reasoning) regex inside the fold block
    if (regexes.length > 0) {
      // Extract tag name and content from the original fold block
      const tagMatch = original.match(/^<(\w+)>([\s\S]*)<\/\1>$/i);
      if (tagMatch) {
        const [, tagName, content] = tagMatch;
        const regexed = applyAllReasoningRegex(content.trim(), regexes, {
          macroEngine: options?.macroEngine,
          activeTags: options?.activeTags,
        });
        restored = `<${tagName}>${regexed}</${tagName}>`;
      }
    }
    reasoningProcessed = reasoningProcessed.replace(placeholder, restored);
  }

  const folded = applyFoldTags(reasoningProcessed, options?.foldTags);
  const renderedText = folded
    .replace(/\r\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();

  return {
    rawText: trimmed,
    renderedText,
    summaryText,
  };
}

/**
 * 流式预览专用解析：
 * - 先把末尾「尚未闭合」的折叠标签（如 <think>…）、HTML 草稿注释（<!--…）、
 *   以及未闭合的 ```html 代码块暂时隐藏，避免流式过程中露出原始思维链或标签残片；
 * - 已闭合的块照常保留，并复用 parseStoryResponse 跑输出正则 + 推理正则 + 折叠标记，
 *   让流式生成期间就能看到和最终落库一致的排版渲染效果。
 */
export function parseStoryStreamPreview(
  rawAccumulated: string,
  regexes: RegexConfig[],
  options?: { summaryTag?: string; foldTags?: string; macroEngine?: MacroEngine; activeTags?: string[] },
): string {
  if (!rawAccumulated) return "";
  let text = rawAccumulated;

  // 1. 隐藏未闭合的折叠标签块（已闭合的保留给 parseStoryResponse 正常折叠）
  const effectiveSummaryTag = options?.summaryTag?.trim();
  const foldList = Array.from(new Set(
    [
      ...(options?.foldTags ?? "think,thinking,summary").split(",").map((t) => t.trim()).filter(Boolean),
      ...(effectiveSummaryTag ? [effectiveSummaryTag] : []),
    ]
  ));
  for (const tag of foldList) {
    const escaped = escapeTagName(tag);
    // 先把已闭合的该标签块临时占位，再剥掉任何未闭合的开标签到结尾，最后还原已闭合块
    const closed: string[] = [];
    const openCloseRx = new RegExp(`<${escaped}>[\\s\\S]*?<\\/${escaped}>`, "gi");
    text = text.replace(openCloseRx, (match) => {
      const token = `\x00STREAM_CLOSED_${closed.length}\x00`;
      closed.push(match);
      return token;
    });
    text = text.replace(new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*$`, "gi"), "");
    // 也处理末尾刚吐了一半的开标签，如 "<thi" 或 "<summa"
    const lastLt = text.lastIndexOf("<");
    if (lastLt !== -1 && text.indexOf(">", lastLt) === -1) {
      const partial = text.slice(lastLt + 1).toLowerCase();
      if (partial.length > 0 && tag.toLowerCase().startsWith(partial)) {
        text = text.slice(0, lastLt);
      }
    }
    for (let i = 0; i < closed.length; i++) {
      text = text.replace(`\x00STREAM_CLOSED_${i}\x00`, closed[i]);
    }
  }

  // 2. 隐藏末尾尚未闭合的 HTML 注释（如 4a4c 草稿注释）
  const lastCommentOpen = text.lastIndexOf("<!--");
  if (lastCommentOpen !== -1 && text.indexOf("-->", lastCommentOpen) === -1) {
    text = text.slice(0, lastCommentOpen);
  }

  // 3. 隐藏末尾尚未闭合的 ```html 代码块，避免卡片代码裸露闪烁
  const closedHtmlBlocks: string[] = [];
  text = text.replace(/```html\s*\n[\s\S]*?```/gi, (match) => {
    const token = `\x00STREAM_HTML_${closedHtmlBlocks.length}\x00`;
    closedHtmlBlocks.push(match);
    return token;
  });
  text = text.replace(/```html[\s\S]*$/i, "");
  for (let i = 0; i < closedHtmlBlocks.length; i++) {
    text = text.replace(`\x00STREAM_HTML_${i}\x00`, closedHtmlBlocks[i]);
  }

  if (!text.trim()) return "";

  return parseStoryResponse(text, regexes, options).renderedText;
}
