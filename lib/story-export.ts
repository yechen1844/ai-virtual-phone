import { downloadFile } from "./download-utils";
import { addBook, saveChapters, saveProgress } from "./reading-storage";
import type { Book, BookChapter } from "./reading-types";
import {
  isExtraStorySession,
  type StoryFavoriteItem,
  type StoryMessage,
  type StorySession,
} from "./story-storage";

export type StoryExportFormat = "md" | "txt" | "json";

export type StoryExportOptions = {
  excludeFoldTags: boolean;
  includeSummary: boolean;
  includeSystem: boolean;
  foldTags?: string;
  summaryTag?: string;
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

export function extractCleanStoryText(
  rawText: string,
  options?: {
    excludeFoldTags?: boolean;
    foldTags?: string;
    includeSummary?: boolean;
    summaryTag?: string;
  },
): string {
  let text = rawText || "";
  const effectiveSummaryTag = (options?.summaryTag?.trim() || "summary").toLowerCase();

  // 移除草稿 / 内部 HTML 注释（如 4a4c 草稿注释与折叠标记注释）
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  // 移除思考与折叠标签块
  if (options?.excludeFoldTags !== false) {
    const tags = normalizeTagList(options?.foldTags).filter((tag) => {
      if (options?.includeSummary && (tag === effectiveSummaryTag || tag === "summary" || tag === "摘要")) {
        return false;
      }
      return true;
    });
    if (tags.length > 0) {
      const alt = tags.map(escapeRegExp).join("|");
      text = text.replace(new RegExp(`<(${alt})>[\\s\\S]*?<\\/\\1>`, "gi"), "");
    }
  }

  // 根据选项保留或移除摘要标签
  if (!options?.includeSummary) {
    const summaryTags = Array.from(new Set([effectiveSummaryTag, "summary", "摘要"].filter(Boolean)));
    const alt = summaryTags.map(escapeRegExp).join("|");
    text = text.replace(new RegExp(`<(${alt})>[\\s\\S]*?<\\/\\1>`, "gi"), "");
  }

  // 移除 style / script 块，避免导出 HTML 代码噪声
  text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");

  // 常见块级 HTML 标签转换行
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|blockquote|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  text = decodeHtmlEntities(text);
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function buildStoryExcerpt(message: StoryMessage, foldTags?: string, maxLen = 180): string {
  const cleaned = extractCleanStoryText(message.rawContent, {
    excludeFoldTags: true,
    foldTags,
    includeSummary: false,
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
    const body = extractCleanStoryText(msg.rawContent, {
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
    const body = extractCleanStoryText(msg.rawContent, {
      excludeFoldTags: opts.excludeFoldTags,
      foldTags: opts.foldTags,
      includeSummary: opts.includeSummary,
      summaryTag: opts.summaryTag,
    })
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/\*(.*?)\*/g, "$1");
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
  rawContent?: string;
  foldTags?: string;
  format: "md" | "txt";
}): Promise<void> {
  const { characterName, favorite, rawContent, foldTags, format } = params;
  const text = rawContent
    ? extractCleanStoryText(rawContent, { excludeFoldTags: true, foldTags, includeSummary: false })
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
}): Promise<Book> {
  const now = new Date().toISOString();
  const bookId = `book_story_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const cleanedEntries = params.messages
    .filter((msg) => msg.role !== "system")
    .map((msg) => ({
      role: msg.role,
      text: extractCleanStoryText(msg.rawContent, {
        excludeFoldTags: params.excludeFoldTags ?? true,
        foldTags: params.foldTags,
        includeSummary: params.includeSummary ?? false,
        summaryTag: params.summaryTag,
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
