import { downloadFile } from "./download-utils";
import type { MacroEngine } from "./macro-engine";
import { addBook, saveChapters, saveProgress } from "./reading-storage";
import type { Book, BookChapter } from "./reading-types";
import type { RegexConfig } from "./settings-types";
import { parseStoryResponse } from "./story-parser";
import {
  isExtraStorySession,
  type StoryFavoriteItem,
  type StoryMessage,
  type StorySession,
} from "./story-storage";

export type StoryExportFormat = "md" | "txt" | "json";

export type StoryRenderContext = {
  regexes: RegexConfig[];
  regexSignature?: string;
  parserVersion?: number;
  foldTags?: string;
  summaryTag?: string;
  macroEngine?: MacroEngine;
};

export type StoryExportOptions = {
  excludeFoldTags: boolean;
  includeSummary: boolean;
  includeSystem: boolean;
  foldTags?: string;
  summaryTag?: string;
  renderContext?: StoryRenderContext;
};

const DEFAULT_STRIP_TAGS = ["think", "thinking", "reasoning"];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function normalizeTagList(raw?: string): string[] {
  const list = (raw || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set([...DEFAULT_STRIP_TAGS, ...list]));
}

/**
 * 获取一条剧情消息「正则解析后」的文本。
 * 优先复用与当前正则签名一致的 renderedContent；否则现场跑 parseStoryResponse。
 */
export function resolveStoryMessageRenderedText(
  message: Pick<StoryMessage, "role" | "rawContent" | "renderedContent" | "regexSignature" | "parserVersion">,
  renderContext?: StoryRenderContext,
): string {
  if (message.role !== "assistant") return message.rawContent || "";

  const cacheFresh = Boolean(
    message.renderedContent
    && (!renderContext?.regexSignature || message.regexSignature === renderContext.regexSignature)
    && (!renderContext?.parserVersion || message.parserVersion === renderContext.parserVersion)
  );
  if (cacheFresh && message.renderedContent) {
    return message.renderedContent;
  }

  if (renderContext?.regexes) {
    try {
      return parseStoryResponse(message.rawContent || "", renderContext.regexes, {
        summaryTag: renderContext.summaryTag,
        foldTags: renderContext.foldTags,
        macroEngine: renderContext.macroEngine,
        activeTags: ["story"],
      }).renderedText;
    } catch {
      // 回退到已有渲染缓存或原文
    }
  }

  return message.renderedContent || message.rawContent || "";
}

/**
 * 把「正则解析后的文本」清洗为可读正文：
 * - 去掉 <!--RHR-FOLD:...--> 折叠块（思维链、摘要等，除非明确要求保留摘要）；
 * - 去掉 <details> 折叠块、```html 卡片代码块、<style>/<script> 与 HTML 注释；
 * - 去掉残留的思考/折叠标签及 HTML 标签，解码实体；
 * - 去掉每行段首多余的半角/全角空格（避免导入阅读器后重复缩进）。
 */
export function extractCleanStoryText(
  textInput: string,
  options?: {
    excludeFoldTags?: boolean;
    foldTags?: string;
    includeSummary?: boolean;
    summaryTag?: string;
    stripMarkdown?: boolean;
  },
): string {
  let text = textInput || "";
  const effectiveSummaryTag = (options?.summaryTag?.trim() || "summary").toLowerCase();
  const isSummaryLabel = (label: string) => {
    const low = label.trim().toLowerCase();
    return low === effectiveSummaryTag || low === "summary" || low === "摘要";
  };

  // 1. 先处理 parseStoryResponse 产出的折叠标记块 <!--RHR-FOLD:label-->...<!--/RHR-FOLD-->
  text = text.replace(
    /<!--RHR-FOLD:([^>]+)-->\s*([\s\S]*?)\s*<!--\/RHR-FOLD-->/gi,
    (_match, label: string, inner: string) => {
      if (options?.includeSummary && isSummaryLabel(label)) {
        return `\n${inner.trim()}\n`;
      }
      return "";
    },
  );

  // 2. 移除 ```html ... ``` 渲染卡片代码块（书籍正文中不显示 HTML 源码）
  text = text.replace(/```html\s*\n[\s\S]*?```/gi, "");

  // 3. 移除 style / script 块
  text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");

  // 4. 移除 <details>...</details> 折叠块（如正则生成的思考/状态/草稿折叠）
  if (options?.excludeFoldTags !== false) {
    text = text.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, "");
  }

  // 5. 移除剩余 HTML 注释（如 4a4c 草稿注释）
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  // 6. 移除尚未被折叠标记处理的思考与折叠标签块
  if (options?.excludeFoldTags !== false) {
    const tags = normalizeTagList(options?.foldTags).filter((tag) => {
      if (options?.includeSummary && isSummaryLabel(tag)) return false;
      return true;
    });
    if (tags.length > 0) {
      const alt = tags.map(escapeRegExp).join("|");
      text = text.replace(new RegExp(`<(${alt})>[\\s\\S]*?<\\/\\1>`, "gi"), "");
    }
  }

  // 7. 根据选项保留或移除摘要标签
  if (!options?.includeSummary) {
    const summaryTags = Array.from(new Set([effectiveSummaryTag, "summary", "摘要"].filter(Boolean)));
    const alt = summaryTags.map(escapeRegExp).join("|");
    text = text.replace(new RegExp(`<(${alt})>[\\s\\S]*?<\\/\\1>`, "gi"), "");
  }

  // 8. 常见块级 HTML 标签转换行，再移除剩余标签
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|blockquote|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  text = decodeHtmlEntities(text);

  if (options?.stripMarkdown) {
    text = text
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/\*(.*?)\*/g, "$1");
  }

  // 9. 归一化换行并去掉每行段首多余半角/全角空格
  text = text
    .replace(/\r\n/g, "\n")
    .replace(/^[ \t\u3000\u00a0]+/gm, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}

export function buildStoryExcerpt(
  message: StoryMessage,
  foldTags?: string,
  maxLen = 180,
  renderContext?: StoryRenderContext,
): string {
  const source = resolveStoryMessageRenderedText(message, renderContext);
  const cleaned = extractCleanStoryText(source, {
    excludeFoldTags: true,
    foldTags,
    includeSummary: false,
    summaryTag: renderContext?.summaryTag,
    stripMarkdown: true,
  })
    .replace(/[#>*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "（空白片段）";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

export function getStorySessionDisplayLabel(session: StorySession, characterName: string): string {
  const modeLabel = isExtraStorySession(session) ? "番外" : "主线";
  const branch = session.branchLabel?.trim();
  const title = session.title?.trim();
  if (title && branch) return `${title} · ${branch}`;
  if (branch) return `${characterName} · ${modeLabel} · ${branch}`;
  if (title) return title;
  return isExtraStorySession(session) ? `${characterName} · 番外` : `${characterName} · 主线`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "story";
}

function dateStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

export function buildStoryExportFilename(
  characterName: string,
  session: StorySession,
  ext: StoryExportFormat,
): string {
  const modeLabel = isExtraStorySession(session) ? "番外" : "主线";
  const branch = session.branchLabel?.trim() || session.title?.trim() || "";
  const raw = [characterName, modeLabel, branch, dateStamp()].filter(Boolean).join("-");
  return `${sanitizeFilename(raw)}.${ext}`;
}

function formatRoleLabel(role: StoryMessage["role"], characterName: string, userName: string): string {
  if (role === "user") return userName || "我";
  if (role === "assistant") return characterName || "角色";
  return "系统";
}

export function formatStoryAsMarkdown(
  characterName: string,
  userName: string,
  session: StorySession,
  messages: StoryMessage[],
  opts: StoryExportOptions,
): string {
  const heading = getStorySessionDisplayLabel(session, characterName);
  const modeText = isExtraStorySession(session) ? "番外（单向隔离）" : "主线";
  const lines: string[] = [
    `# ${heading}`,
    "",
    `- 模式：${modeText}`,
    `- 角色：${characterName}`,
    `- 导出时间：${new Date().toLocaleString("zh-CN")}`,
    "",
    "---",
    "",
  ];

  for (const msg of messages) {
    if (msg.role === "system" && !opts.includeSystem) continue;
    const source = resolveStoryMessageRenderedText(msg, opts.renderContext);
    const body = extractCleanStoryText(source, {
      excludeFoldTags: opts.excludeFoldTags,
      foldTags: opts.foldTags,
      includeSummary: opts.includeSummary,
      summaryTag: opts.summaryTag,
    });
    if (!body) continue;
    const speaker = formatRoleLabel(msg.role, characterName, userName);
    lines.push(`## ${speaker}`);
    lines.push("");
    lines.push(body);
    if (opts.includeSummary && msg.storySummary?.trim()) {
      lines.push("");
      lines.push(`> 摘要：${msg.storySummary.trim()}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

export function formatStoryAsPlainText(
  characterName: string,
  userName: string,
  session: StorySession,
  messages: StoryMessage[],
  opts: StoryExportOptions,
): string {
  const heading = getStorySessionDisplayLabel(session, characterName);
  const modeText = isExtraStorySession(session) ? "番外（单向隔离）" : "主线";
  const lines: string[] = [
    heading,
    `模式：${modeText} | 角色：${characterName}`,
    "========================================",
    "",
  ];

  for (const msg of messages) {
    if (msg.role === "system" && !opts.includeSystem) continue;
    const source = resolveStoryMessageRenderedText(msg, opts.renderContext);
    const body = extractCleanStoryText(source, {
      excludeFoldTags: opts.excludeFoldTags,
      foldTags: opts.foldTags,
      includeSummary: opts.includeSummary,
      summaryTag: opts.summaryTag,
      stripMarkdown: true,
    });
    if (!body) continue;
    const speaker = formatRoleLabel(msg.role, characterName, userName);
    lines.push(`【${speaker}】`);
    lines.push(body);
    if (opts.includeSummary && msg.storySummary?.trim()) {
      lines.push(`（摘要：${msg.storySummary.trim()}）`);
    }
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

export function formatStoryAsJson(
  characterName: string,
  session: StorySession,
  messages: StoryMessage[],
  opts: StoryExportOptions,
): string {
  const payload = {
    app: "float",
    type: "story_export",
    version: 1,
    exportedAt: new Date().toISOString(),
    characterName,
    session: {
      id: session.id,
      characterId: session.characterId,
      title: session.title,
      branchLabel: session.branchLabel,
      mode: isExtraStorySession(session) ? "extra" : "main",
      excludeFromMemory: isExtraStorySession(session),
      rootSessionId: session.rootSessionId,
      parentSessionId: session.parentSessionId,
      forkFromMessageId: session.forkFromMessageId,
      foldTags: session.foldTags,
      contextExcludedTags: session.contextExcludedTags,
      customCSS: session.customCSS,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    },
    messages: messages
      .filter((msg) => opts.includeSystem || msg.role !== "system")
      .map((msg) => ({
        id: msg.id,
        role: msg.role,
        rawContent: msg.rawContent,
        storySummary: msg.storySummary,
        createdAt: msg.createdAt,
      })),
  };
  return JSON.stringify(payload, null, 2);
}

export async function exportStorySessionFile(params: {
  characterName: string;
  userName: string;
  session: StorySession;
  messages: StoryMessage[];
  format: StoryExportFormat;
  options: StoryExportOptions;
}): Promise<void> {
  const { characterName, userName, session, messages, format, options } = params;
  const filename = buildStoryExportFilename(characterName, session, format);
  let content: string;
  let mime: string;

  if (format === "md") {
    content = formatStoryAsMarkdown(characterName, userName, session, messages, options);
    mime = "text/markdown;charset=utf-8";
  } else if (format === "txt") {
    content = formatStoryAsPlainText(characterName, userName, session, messages, options);
    mime = "text/plain;charset=utf-8";
  } else {
    content = formatStoryAsJson(characterName, session, messages, options);
    mime = "application/json;charset=utf-8";
  }

  const blob = new Blob([content], { type: mime });
  await downloadFile(blob, filename);
}

export async function exportStoryFavoriteFile(params: {
  characterName: string;
  favorite: StoryFavoriteItem;
  message?: StoryMessage;
  foldTags?: string;
  renderContext?: StoryRenderContext;
  format: "md" | "txt";
}): Promise<void> {
  const { characterName, favorite, message, foldTags, renderContext, format } = params;
  const text = message
    ? extractCleanStoryText(resolveStoryMessageRenderedText(message, renderContext), {
      excludeFoldTags: true,
      foldTags,
      includeSummary: false,
      summaryTag: renderContext?.summaryTag,
      stripMarkdown: format === "txt",
    })
    : favorite.excerpt;
  const modeLabel = favorite.isExtraSnapshot ? "番外收藏" : "主线收藏";
  const content = format === "md"
    ? `# ${characterName} · ${modeLabel}\n\n${favorite.note ? `> 备注：${favorite.note}\n\n` : ""}${text}\n`
    : `${characterName} · ${modeLabel}\n${favorite.note ? `备注：${favorite.note}\n` : ""}\n${text}\n`;
  const filename = `${sanitizeFilename(`${characterName}-${modeLabel}-${dateStamp()}`)}.${format}`;
  const mime = format === "md" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8";
  await downloadFile(new Blob([content], { type: mime }), filename);
}

function splitParagraphs(text: string): string[] {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : ["（空白内容）"];
}

export async function addStoryToReadingShelf(params: {
  title: string;
  author: string;
  userName: string;
  characterName: string;
  companionCharacterId: string;
  messages: StoryMessage[];
  splitMode: "per_assistant" | "single";
  excludeFoldTags?: boolean;
  foldTags?: string;
  includeSummary?: boolean;
  summaryTag?: string;
  renderContext?: StoryRenderContext;
}): Promise<Book> {
  const now = new Date().toISOString();
  const bookId = `book_story_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const cleanedEntries = params.messages
    .filter((msg) => msg.role !== "system")
    .map((msg) => ({
      role: msg.role,
      text: extractCleanStoryText(resolveStoryMessageRenderedText(msg, params.renderContext), {
        excludeFoldTags: params.excludeFoldTags ?? true,
        foldTags: params.foldTags,
        includeSummary: params.includeSummary ?? false,
        summaryTag: params.summaryTag,
        stripMarkdown: true,
      }),
    }))
    .filter((item) => item.text.length > 0);

  const chapters: BookChapter[] = [];

  if (params.splitMode === "single" || cleanedEntries.length === 0) {
    const paragraphs: string[] = [];
    for (const entry of cleanedEntries) {
      const speaker = entry.role === "user" ? params.userName : params.characterName;
      paragraphs.push(`【${speaker}】`);
      paragraphs.push(...splitParagraphs(entry.text));
    }
    chapters.push({
      id: `${bookId}_ch_0`,
      bookId,
      index: 0,
      title: params.title.trim() || "正文",
      paragraphs: paragraphs.length > 0 ? paragraphs : ["（暂无正文）"],
    });
  } else {
    let chapterIdx = 0;
    let pendingUserParas: string[] = [];
    for (const entry of cleanedEntries) {
      if (entry.role === "user") {
        pendingUserParas.push(`【${params.userName}】`);
        pendingUserParas.push(...splitParagraphs(entry.text));
      } else {
        const paragraphs = [...pendingUserParas, ...splitParagraphs(entry.text)];
        pendingUserParas = [];
        chapters.push({
          id: `${bookId}_ch_${chapterIdx}`,
          bookId,
          index: chapterIdx,
          title: `第 ${chapterIdx + 1} 幕`,
          paragraphs,
        });
        chapterIdx += 1;
      }
    }
    if (pendingUserParas.length > 0) {
      chapters.push({
        id: `${bookId}_ch_${chapterIdx}`,
        bookId,
        index: chapterIdx,
        title: `第 ${chapterIdx + 1} 幕`,
        paragraphs: pendingUserParas,
      });
    }
  }

  const book: Book = {
    id: bookId,
    title: params.title.trim() || `${params.characterName} 剧情`,
    author: params.author.trim() || `${params.userName} x ${params.characterName}`,
    format: "txt",
    totalChapters: chapters.length,
    createdAt: now,
  };

  await addBook(book);
  await saveChapters(bookId, chapters);
  await saveProgress({
    bookId,
    chapterIndex: 0,
    scrollPosition: 0,
    companionCharacterId: params.companionCharacterId || undefined,
    lastReadAt: now,
  });

  return book;
}

export async function addFavoriteToReadingShelf(params: {
  title: string;
  author: string;
  companionCharacterId: string;
  content: string;
}): Promise<Book> {
  const now = new Date().toISOString();
  const bookId = `book_story_fav_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const chapters: BookChapter[] = [
    {
      id: `${bookId}_ch_0`,
      bookId,
      index: 0,
      title: params.title.trim() || "收藏片段",
      paragraphs: splitParagraphs(params.content),
    },
  ];
  const book: Book = {
    id: bookId,
    title: params.title.trim() || "剧情收藏片段",
    author: params.author.trim() || undefined,
    format: "txt",
    totalChapters: 1,
    createdAt: now,
  };
  await addBook(book);
  await saveChapters(bookId, chapters);
  await saveProgress({
    bookId,
    chapterIndex: 0,
    scrollPosition: 0,
    companionCharacterId: params.companionCharacterId || undefined,
    lastReadAt: now,
  });
  return book;
}
