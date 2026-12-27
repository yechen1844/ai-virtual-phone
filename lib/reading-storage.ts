// lib/reading-storage.ts — Dexie IndexedDB persistence for Reading feature.

import Dexie from "dexie";
import type { Book, BookChapter, ReadingProgress, ReadingAnnotation, ReadingSummary, ReadingEssay, ReadingNote } from "./reading-types";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { DEFAULT_READING_BILINGUAL_PROMPT } from "./bilingual-prompt-defaults";

// ── Database ──

class ReadingDB extends Dexie {
    books!: Dexie.Table<Book, string>;
    chapters!: Dexie.Table<BookChapter, string>;
    progress!: Dexie.Table<ReadingProgress, string>;
    annotations!: Dexie.Table<ReadingAnnotation, string>;
    summaries!: Dexie.Table<ReadingSummary, string>;
    essays!: Dexie.Table<ReadingEssay, string>;
    notes!: Dexie.Table<ReadingNote, string>;
    rawFiles!: Dexie.Table<{ bookId: string; data: Blob }, string>;

    constructor() {
        super("reading-db");
        this.version(1).stores({
            books: "id",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
        });
        this.version(2).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
        });
        this.version(3).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
            rawFiles: "bookId",
        });
        this.version(4).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
            rawFiles: "bookId",
            summaries: "id, bookId, [bookId+chapterIndex]",
        });
        // v5：读书随笔（按角色绑定）与读书笔记（每次阅读会话一篇）。只新增表，不动既有表结构。
        this.version(5).stores({
            books: "id, createdAt",
            chapters: "id, bookId, [bookId+index]",
            progress: "bookId",
            annotations: "id, [bookId+chapterIndex]",
            rawFiles: "bookId",
            summaries: "id, bookId, [bookId+chapterIndex]",
            essays: "id, bookId, [bookId+characterId], [bookId+characterId+chapterIndex]",
            notes: "id, bookId, [bookId+characterId]",
        });
    }
}

const db = new ReadingDB();

// ── In-memory cache ──

let _booksCache: Book[] | null = null;
let _chaptersCache: Map<string, BookChapter[]> = new Map();
let _progressCache: Map<string, ReadingProgress> = new Map();
let _annotationsCache: Map<string, ReadingAnnotation[]> = new Map(); // key: bookId:chapterIndex
let _summariesCache: Map<string, ReadingSummary[]> = new Map(); // key: bookId
let _essaysCache: Map<string, ReadingEssay[]> = new Map(); // key: bookId:characterId
let _notesCache: Map<string, ReadingNote[]> = new Map(); // key: bookId:characterId

const READING_INTERACTION_CONFIG_KEY = "ai_phone_reading_interaction_config_v1";
registerKvMigration(READING_INTERACTION_CONFIG_KEY);
const RAW_FILE_DB_NAME = "reading-raw-files";
const RAW_FILE_STORE_NAME = "files";

/** TXT 导入时的段落划分方式：auto=智能探测（默认）/ blank=空行 / indent=段首缩进 / line=每行一段 */
export type ReadingParagraphMode = "auto" | "blank" | "indent" | "line";

/** 阅读模式：page=翻页 / scroll=连续滚动 */
export type ReadingViewMode = "page" | "scroll";

export type ReadingInteractionConfig = {
    bilingualTranslationEnabled: boolean;
    collapseBilingualTranslation: boolean;
    bilingualTranslationPrompt: string;
    /** 导入 TXT 时如何划分段落（默认自动探测书格式） */
    paragraphMode: ReadingParagraphMode;
    /** TXT 编码解析：auto=自动探测（默认）/ utf-8 / gb18030 / gbk / big5 / utf-16le / utf-16be */
    txtEncoding: "auto" | "utf-8" | "gb18030" | "gbk" | "big5" | "utf-16le" | "utf-16be";
    /** 阅读模式：翻页 / 连续滚动 */
    readingMode: ReadingViewMode;
    /** 自动批注失败时的静默重试次数（0=不重试） */
    annotationRetryCount: number;
    /** TXT 预批注：读到上一批批注阈值时提前生成下一批（TXT 按段落分批）；默认关闭，由用户手动开启 */
    autoAnnotatePrefetch: boolean;
    /** PDF 预批注：同上，但针对 PDF（按页分批）；默认关闭，由用户手动开启 */
    autoAnnotatePrefetchPdf: boolean;
    /** 批注预生成触发时机：读到上一批批注的多少比例时提前生成下一批（0-1，默认 2/3） */
    annotationPrefetchThreshold: number;
    /** 共读讨论悬浮窗展开时是否自动滚动到最新消息（默认开启；用户可随后自由滑动打断） */
    chatAutoScrollOnOpen: boolean;
    /** PDF 渲染：页面缩放率（1=按容器宽度原样，>1 放大；配合「一屏一页」使用） */
    pdfZoom: number;
    /** PDF 渲染：当前页前后各预渲染几页（懒加载粒度；过小会导致滚动到未渲染页反复渲染闪烁） */
    pdfPreloadRadius: number;
    /** PDF 预加载：开启后阅读时提前渲染后续页，滚动更平滑 */
    pdfPreloadEnabled: boolean;
    /** 摘要字数上限：达到此字数时触发提炼（压缩为当前的 1/3），默认 3000 */
    maxSummariesChars: number;
    /** 前情提要注入策略：开启后无论读到哪，始终只注入最新、最全面的一条提炼摘要（char 记得全部已看情节）；
     *  关闭则按当前阅读位置动态判定（提炼点未读到的不注入，防剧透），默认关闭 */
    alwaysInjectLatestDistilled: boolean;
    /** 批注时是否参考主聊天历史（含共读讨论消息），让批注理解用户近况；默认开启 */
    annotateIncludeChatHistory: boolean;
    /** 随笔字数上限：达到后自动提炼为 1/3，默认 1500 */
    maxEssayChars: number;
};

export const DEFAULT_READING_INTERACTION_CONFIG: ReadingInteractionConfig = {
    bilingualTranslationEnabled: true,
    collapseBilingualTranslation: true,
    bilingualTranslationPrompt: DEFAULT_READING_BILINGUAL_PROMPT,
    paragraphMode: "auto",
    txtEncoding: "auto",
    readingMode: "page",
    annotationRetryCount: 3,
    autoAnnotatePrefetch: false,
    autoAnnotatePrefetchPdf: false,
    annotationPrefetchThreshold: 2 / 3,
    chatAutoScrollOnOpen: true,
    pdfZoom: 1,
    pdfPreloadRadius: 3,
    pdfPreloadEnabled: true,
    maxSummariesChars: 3000,
    alwaysInjectLatestDistilled: false,
    annotateIncludeChatHistory: true,
    maxEssayChars: 1500,
};

export async function hydrateReadingStorage(): Promise<void> {
    _booksCache = await db.books.toArray();
    _booksCache.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

// ── Books ──

export function loadBooks(): Book[] {
    return _booksCache || [];
}

export async function addBook(book: Book): Promise<void> {
    await db.books.put(book);
    _booksCache = null;
    _booksCache = await db.books.orderBy("createdAt").reverse().toArray();
}

export async function updateBook(book: Book): Promise<void> {
    await db.books.put(book);
    _booksCache = null;
    _booksCache = await db.books.orderBy("createdAt").reverse().toArray();
}

export async function deleteBook(bookId: string): Promise<void> {
    await db.books.delete(bookId);
    await db.chapters.where("bookId").equals(bookId).delete();
    await db.progress.delete(bookId);
    await db.annotations.where("[bookId+chapterIndex]").between([bookId, Dexie.minKey], [bookId, Dexie.maxKey]).delete();
    await db.summaries.where("bookId").equals(bookId).delete();
    await db.essays.where("bookId").equals(bookId).delete();
    await db.notes.where("bookId").equals(bookId).delete();
    await deleteRawFile(bookId).catch(() => {});
    _booksCache = null;
    _booksCache = await db.books.orderBy("createdAt").reverse().toArray();
    _chaptersCache.delete(bookId);
    _progressCache.delete(bookId);
    // Clear annotation cache for this book
    for (const key of _annotationsCache.keys()) {
        if (key.startsWith(bookId + ":")) _annotationsCache.delete(key);
    }
    _summariesCache.delete(bookId);
    for (const key of [..._essaysCache.keys()]) {
        if (key.startsWith(bookId + ":")) _essaysCache.delete(key);
    }
    for (const key of [..._notesCache.keys()]) {
        if (key.startsWith(bookId + ":")) _notesCache.delete(key);
    }
}

// ── Chapters ──

export async function saveChapters(bookId: string, chapters: BookChapter[]): Promise<void> {
    await db.chapters.bulkPut(chapters);
    const existing = _chaptersCache.get(bookId) ?? await db.chapters.where("bookId").equals(bookId).toArray();
    const merged = new Map(existing.map((chapter) => [chapter.id, chapter]));
    for (const chapter of chapters) {
        merged.set(chapter.id, chapter);
    }
    const next = [...merged.values()].sort((a, b) => a.index - b.index);
    _chaptersCache.set(bookId, next);
}

export async function loadChapters(bookId: string): Promise<BookChapter[]> {
    if (_chaptersCache.has(bookId)) return _chaptersCache.get(bookId)!;
    const chapters = await db.chapters.where("bookId").equals(bookId).sortBy("index");
    _chaptersCache.set(bookId, chapters);
    return chapters;
}

// ── Progress ──

export async function loadProgress(bookId: string): Promise<ReadingProgress | null> {
    if (_progressCache.has(bookId)) return _progressCache.get(bookId)!;
    const p = await db.progress.get(bookId);
    if (p) _progressCache.set(bookId, p);
    return p || null;
}

export async function saveProgress(progress: ReadingProgress): Promise<void> {
    await db.progress.put(progress);
    _progressCache.set(progress.bookId, progress);
}

// ── Annotations ──

function annotationKey(bookId: string, chapterIndex: number): string {
    return `${bookId}:${chapterIndex}`;
}

export async function loadAnnotations(bookId: string, chapterIndex: number): Promise<ReadingAnnotation[]> {
    const key = annotationKey(bookId, chapterIndex);
    if (_annotationsCache.has(key)) return _annotationsCache.get(key)!;
    const annots = await db.annotations.where("[bookId+chapterIndex]").equals([bookId, chapterIndex]).toArray();
    _annotationsCache.set(key, annots);
    return annots;
}

export async function saveAnnotation(annotation: ReadingAnnotation): Promise<void> {
    await db.annotations.put(annotation);
    const key = annotationKey(annotation.bookId, annotation.chapterIndex);
    if (!_annotationsCache.has(key)) {
        const full = await db.annotations.where("[bookId+chapterIndex]").equals([annotation.bookId, annotation.chapterIndex]).toArray();
        _annotationsCache.set(key, full);
        return;
    }
    const cached = _annotationsCache.get(key)!.slice();
    const existingIndex = cached.findIndex((item) => item.id === annotation.id);
    if (existingIndex >= 0) cached[existingIndex] = annotation;
    else cached.push(annotation);
    _annotationsCache.set(key, cached);
}

export async function saveAnnotations(annotations: ReadingAnnotation[]): Promise<void> {
    if (annotations.length === 0) return;
    await db.annotations.bulkPut(annotations);
    // Refresh cache for affected chapters
    const affected = new Set(annotations.map(a => annotationKey(a.bookId, a.chapterIndex)));
    for (const key of affected) {
        const [bookId, chapterIdx] = key.split(":");
        _annotationsCache.set(key, await db.annotations.where("[bookId+chapterIndex]").equals([bookId, Number(chapterIdx)]).toArray());
    }
}

export async function deleteAnnotation(annotationId: string): Promise<void> {
    const existing = await db.annotations.get(annotationId);
    if (!existing) return;

    await db.annotations.delete(annotationId);
    const key = annotationKey(existing.bookId, existing.chapterIndex);
    const cached = _annotationsCache.get(key);
    if (cached) {
        _annotationsCache.set(key, cached.filter((annotation) => annotation.id !== annotationId));
    }
}

// ── Summaries ──

/** 将 (chapterIndex, paragraphIndex) 编码为线性位置值，用于 distilledUpTo 比较。 */
export function encodeReadingPosition(chapterIndex: number, paragraphIndex: number): number {
    return chapterIndex * 100000 + paragraphIndex;
}

export async function loadSummaries(bookId: string): Promise<ReadingSummary[]> {
    if (_summariesCache.has(bookId)) return _summariesCache.get(bookId)!;
    const summaries = await db.summaries.where("bookId").equals(bookId).toArray();
    summaries.sort((a, b) => {
        if (a.isDistilled !== b.isDistilled) return a.isDistilled ? -1 : 1; // 提炼摘要在前
        if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
        return a.startParagraph - b.startParagraph;
    });
    _summariesCache.set(bookId, summaries);
    return summaries;
}

export async function saveSummary(summary: ReadingSummary): Promise<void> {
    await db.summaries.put(summary);
    const cached = _summariesCache.get(summary.bookId);
    if (cached) {
        const idx = cached.findIndex(s => s.id === summary.id);
        if (idx >= 0) cached[idx] = summary;
        else cached.push(summary);
        cached.sort((a, b) => {
            if (a.isDistilled !== b.isDistilled) return a.isDistilled ? -1 : 1;
            if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
            return a.startParagraph - b.startParagraph;
        });
        _summariesCache.set(summary.bookId, cached);
    }
}

export function getTotalSummaryChars(summaries: ReadingSummary[]): number {
    return summaries.reduce((sum, s) => sum + s.content.length, 0);
}

/** 删除一条摘要（含提炼摘要）；同步清掉内存缓存，避免列表读到已删条目。 */
export async function deleteSummary(id: string, bookId: string): Promise<void> {
    await db.summaries.delete(id);
    const cached = _summariesCache.get(bookId);
    if (cached) {
        const idx = cached.findIndex(s => s.id === id);
        if (idx >= 0) cached.splice(idx, 1);
        _summariesCache.set(bookId, cached);
    }
}

// ── Reading Essays（读书随笔，按角色绑定） ──

function sortEssays(essays: ReadingEssay[]): ReadingEssay[] {
    return [...essays].sort((a, b) => {
        if (a.isDistilled !== b.isDistilled) return a.isDistilled ? -1 : 1; // 提炼随笔在前
        if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
        return a.startParagraph - b.startParagraph;
    });
}

export async function loadEssays(bookId: string, characterId: string): Promise<ReadingEssay[]> {
    const key = `${bookId}:${characterId}`;
    if (_essaysCache.has(key)) return _essaysCache.get(key)!;
    const essays = await db.essays.where("[bookId+characterId]").equals([bookId, characterId]).toArray();
    const sorted = sortEssays(essays);
    _essaysCache.set(key, sorted);
    return sorted;
}

export async function saveEssay(essay: ReadingEssay): Promise<void> {
    await db.essays.put(essay);
    const key = `${essay.bookId}:${essay.characterId}`;
    const cached = _essaysCache.get(key);
    if (cached) {
        const idx = cached.findIndex(s => s.id === essay.id);
        if (idx >= 0) cached[idx] = essay;
        else cached.push(essay);
        _essaysCache.set(key, sortEssays(cached));
    }
}

export async function loadAllEssays(bookId: string): Promise<ReadingEssay[]> {
    return db.essays.where("bookId").equals(bookId).toArray();
}

/** 删除一条随笔（含提炼随笔）；同步清掉内存缓存。 */
export async function deleteEssay(id: string, bookId: string, characterId: string): Promise<void> {
    await db.essays.delete(id);
    const key = `${bookId}:${characterId}`;
    const cached = _essaysCache.get(key);
    if (cached) {
        const idx = cached.findIndex(e => e.id === id);
        if (idx >= 0) cached.splice(idx, 1);
        _essaysCache.set(key, cached);
    }
}

// ── Reading Notes（读书笔记，每次阅读会话一篇） ──

export async function loadNotes(bookId: string, characterId: string): Promise<ReadingNote[]> {
    const key = `${bookId}:${characterId}`;
    if (_notesCache.has(key)) return _notesCache.get(key)!;
    const notes = await db.notes.where("[bookId+characterId]").equals([bookId, characterId]).toArray();
    notes.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    _notesCache.set(key, notes);
    return notes;
}

export async function saveNote(note: ReadingNote): Promise<void> {
    await db.notes.put(note);
    const key = `${note.bookId}:${note.characterId}`;
    const cached = _notesCache.get(key);
    if (cached) {
        const idx = cached.findIndex(n => n.id === note.id);
        if (idx >= 0) cached[idx] = note;
        else cached.push(note);
        cached.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        _notesCache.set(key, cached);
    }
}

/** 删除一篇读书笔记；同步清掉内存缓存。 */
export async function deleteNote(id: string, bookId: string, characterId: string): Promise<void> {
    await db.notes.delete(id);
    const key = `${bookId}:${characterId}`;
    const cached = _notesCache.get(key);
    if (cached) {
        const idx = cached.findIndex(n => n.id === id);
        if (idx >= 0) cached.splice(idx, 1);
        _notesCache.set(key, cached);
    }
}

// ── Reading Interaction Config ──

export function loadReadingInteractionConfig(): ReadingInteractionConfig {
    if (typeof window === "undefined") return DEFAULT_READING_INTERACTION_CONFIG;
    try {
        const raw = kvGet(READING_INTERACTION_CONFIG_KEY);
        if (!raw) return DEFAULT_READING_INTERACTION_CONFIG;
        const parsed = JSON.parse(raw) as Partial<ReadingInteractionConfig>;
        const merged: ReadingInteractionConfig = {
            ...DEFAULT_READING_INTERACTION_CONFIG,
            ...parsed,
        };
        // 迁移：旧默认 5000 视为「未自定义过」，跟随新默认降为 3000；手动改过其他值的保留
        if (parsed.maxSummariesChars === 5000) {
            merged.maxSummariesChars = DEFAULT_READING_INTERACTION_CONFIG.maxSummariesChars;
        }
        return merged;
    } catch {
        return DEFAULT_READING_INTERACTION_CONFIG;
    }
}

export function saveReadingInteractionConfig(config: ReadingInteractionConfig): void {
    if (typeof window === "undefined") return;
    kvSet(READING_INTERACTION_CONFIG_KEY, JSON.stringify(config));
}

// ── Raw Files (for PDF native rendering) ──

function openRawFileDatabaseAt(version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        let request: IDBOpenDBRequest;
        try {
            request = version ? indexedDB.open(RAW_FILE_DB_NAME, version) : indexedDB.open(RAW_FILE_DB_NAME);
        } catch (err) {
            reject(err);
            return;
        }

        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains(RAW_FILE_STORE_NAME)) {
                request.result.createObjectStore(RAW_FILE_STORE_NAME);
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(request.error);
    });
}

async function openRawFileDatabase(): Promise<IDBDatabase> {
    let idb: IDBDatabase;
    try {
        idb = await openRawFileDatabaseAt(1);
    } catch (err) {
        if (err instanceof DOMException && err.name === "VersionError") {
            idb = await openRawFileDatabaseAt(undefined);
        } else {
            throw err;
        }
    }

    if (!idb.objectStoreNames.contains(RAW_FILE_STORE_NAME)) {
        const nextVersion = idb.version + 1;
        idb.close();
        idb = await openRawFileDatabaseAt(nextVersion);
    }

    return idb;
}

export async function saveRawFile(bookId: string, data: ArrayBuffer | Blob): Promise<void> {
    const idb = await openRawFileDatabase();
    await new Promise<void>((resolve, reject) => {
        const tx = idb.transaction(RAW_FILE_STORE_NAME, "readwrite");
        tx.objectStore(RAW_FILE_STORE_NAME).put(data instanceof Blob ? data : new Blob([data]), bookId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    idb.close();
}

export async function deleteRawFile(bookId: string): Promise<void> {
    const idb = await openRawFileDatabase();
    await new Promise<void>((resolve, reject) => {
        const tx = idb.transaction(RAW_FILE_STORE_NAME, "readwrite");
        tx.objectStore(RAW_FILE_STORE_NAME).delete(bookId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    idb.close();
}

/** 逐条列出原始文件的 bookId 与大小（blob.size 只读元数据，不载入内容）。 */
export async function listRawFileSummaries(): Promise<Array<{ bookId: string; bytes: number }>> {
    try {
        const idb = await openRawFileDatabase();
        const out: Array<{ bookId: string; bytes: number }> = [];
        await new Promise<void>((resolve, reject) => {
            const tx = idb.transaction(RAW_FILE_STORE_NAME, "readonly");
            const req = tx.objectStore(RAW_FILE_STORE_NAME).openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return resolve();
                const blob = cursor.value as Blob | undefined;
                out.push({ bookId: String(cursor.primaryKey), bytes: blob?.size ?? 0 });
                cursor.continue();
            };
            req.onerror = () => reject(req.error);
        });
        idb.close();
        return out;
    } catch {
        return [];
    }
}

export async function loadRawFile(bookId: string): Promise<ArrayBuffer | null> {
    const blob = await loadRawFileBlob(bookId);
    if (!blob) return null;
    return blob.arrayBuffer();
}

export async function loadRawFileBlob(bookId: string): Promise<Blob | null> {
    try {
        const idb = await openRawFileDatabase();
        const blob = await new Promise<Blob | null>((resolve, reject) => {
            const tx = idb.transaction(RAW_FILE_STORE_NAME, "readonly");
            const req = tx.objectStore(RAW_FILE_STORE_NAME).get(bookId);
            req.onsuccess = () => resolve(req.result as Blob || null);
            req.onerror = () => reject(req.error);
        });
        idb.close();
        return blob;
    } catch {
        return null;
    }
}
