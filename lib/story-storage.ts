import Dexie from "dexie";
import { formatChatTimestamp } from "./llm-prompt-assembler";

export type StorySessionMode = "main" | "extra";

export type StoryUiPrefs = {
  hideBubble?: boolean;
  hideAvatar?: boolean;
  hideTimestamp?: boolean;
  theme?: string;
};

export type StorySession = {
  id: string;
  characterId: string;
  title?: string;
  updatedAt: string;
  createdAt?: string;
  customCSS?: string;
  foldTags?: string;            // Comma-separated tag names to fold for this session.
  contextExcludedTags?: string; // Comma-separated tag names stripped before sending story history to the LLM.
  stream?: boolean;             // 流式生成：正文边生成边显示（按会话独立开关，默认关）
  uiPrefs?: StoryUiPrefs;
  lastMessageId?: string;
  lastMessagePreview?: string;
  // 番外与多分支字段（旧数据缺省时全部视作主线）
  mode?: StorySessionMode;      // "main" | "extra"；"extra" 为单向隔离番外
  excludeFromMemory?: boolean;  // mode === "extra" 时恒为 true，双重兜底锁
  isPrimaryMain?: boolean;      // 该角色唯一向主线短期/长期记忆投影的主线会话
  rootSessionId?: string;       // 所属分支树根会话 ID
  parentSessionId?: string;     // 直接父会话 ID
  forkFromMessageId?: string;   // 分叉起点消息 ID（新分支包含该条消息）
  branchLabel?: string;         // 分支标签
  isFavorite?: boolean;         // 是否收藏整个会话/分支
  favoritedAt?: string;         // 收藏时间
};

export type StoryMessageRole = "user" | "assistant" | "system";

export type StoryMessage = {
  id: string;
  sessionId: string;
  role: StoryMessageRole;
  rawContent: string;
  renderedContent?: string;
  storySummary?: string;
  regexSignature?: string;
  parserVersion?: number;
  createdAt: string;
};

export type StoryFavoriteItem = {
  id: string;
  characterId: string;
  sessionId: string;
  messageId: string;
  excerpt: string;
  note?: string;
  isExtraSnapshot?: boolean;
  createdAt: string;
};

export type StoryProjectionEntry = {
  id: string;
  timestamp: string;
  content: string;
};

class StoryDatabase extends Dexie {
  sessions!: Dexie.Table<StorySession, string>;
  messages!: Dexie.Table<StoryMessage, string>;
  favorites!: Dexie.Table<StoryFavoriteItem, string>;

  constructor() {
    super("AiPhoneStoryDB");
    this.version(1).stores({
      sessions: "id, characterId, updatedAt",
      messages: "id, sessionId, createdAt",
    });
    this.version(2).stores({
      sessions: "id, characterId, mode, rootSessionId, parentSessionId, updatedAt",
      messages: "id, sessionId, createdAt",
      favorites: "id, characterId, sessionId, messageId, createdAt",
    });
  }
}

const storyDb = new StoryDatabase();

let _hydrated = false;
let _sessionsCache: StorySession[] = [];
let _messagesCache: StoryMessage[] = [];
let _favoritesCache: StoryFavoriteItem[] = [];

function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseTime(value: string | undefined): number {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isExtraStorySession(
  session?: Pick<StorySession, "mode" | "excludeFromMemory"> | null
): boolean {
  return Boolean(session && (session.mode === "extra" || session.excludeFromMemory === true));
}

function getStorySessionActivityTime(session: StorySession): number {
  const lastMessageTime = _messagesCache
    .filter((message) => message.sessionId === session.id)
    .reduce((latest, message) => Math.max(latest, parseTime(message.createdAt)), 0);
  return Math.max(lastMessageTime, parseTime(session.updatedAt));
}

function isPreferredStorySession(candidate: StorySession, current: StorySession): boolean {
  const candidateTime = getStorySessionActivityTime(candidate);
  const currentTime = getStorySessionActivityTime(current);
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  const candidateUpdated = parseTime(candidate.updatedAt);
  const currentUpdated = parseTime(current.updatedAt);
  if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;
  return candidate.id.localeCompare(current.id) > 0;
}

/**
 * 归一化会话列表：
 * - 允许同一角色同时拥有多条主线分支与多条番外会话（不再按 characterId 去重）；
 * - 强制保证所有 extra 会话 excludeFromMemory=true 且 isPrimaryMain=false；
 * - 每个角色至多有 1 条 main 会话标记 isPrimaryMain=true（仅它向主线记忆投影）。
 */
function normalizeStorySessions(sessions: StorySession[]): { items: StorySession[]; changed: boolean } {
  const normalized: StorySession[] = [];
  const seenIds = new Map<string, number>();
  let changed = false;

  for (const session of sessions) {
    const id = session.id?.trim();
    const characterId = session.characterId?.trim();
    if (!id || !characterId) {
      changed = true;
      continue;
    }

    const extra = isExtraStorySession(session);
    const nextMode: StorySessionMode = extra ? "extra" : "main";
    const nextExclude = extra ? true : false;
    const nextPrimary = extra ? false : Boolean(session.isPrimaryMain);
    const nextRoot = session.rootSessionId?.trim() || id;

    const item: StorySession =
      id === session.id
      && characterId === session.characterId
      && session.mode === nextMode
      && session.excludeFromMemory === nextExclude
      && Boolean(session.isPrimaryMain) === nextPrimary
      && session.rootSessionId === nextRoot
        ? session
        : {
          ...session,
          id,
          characterId,
          mode: nextMode,
          excludeFromMemory: nextExclude,
          isPrimaryMain: nextPrimary,
          rootSessionId: nextRoot,
        };

    const existingIndex = seenIds.get(id);
    if (existingIndex === undefined) {
      seenIds.set(id, normalized.length);
      normalized.push(item);
      if (item !== session) changed = true;
      continue;
    }

    changed = true;
    if (isPreferredStorySession(item, normalized[existingIndex])) {
      normalized[existingIndex] = item;
    }
  }

  // 每个角色确保只有 1 条 main 会话作为 isPrimaryMain
  const mainIndicesByChar = new Map<string, number[]>();
  normalized.forEach((session, idx) => {
    if (session.mode === "main") {
      const list = mainIndicesByChar.get(session.characterId) || [];
      list.push(idx);
      mainIndicesByChar.set(session.characterId, list);
    }
  });

  for (const indices of mainIndicesByChar.values()) {
    const marked = indices.filter((idx) => normalized[idx].isPrimaryMain);
    let winnerIdx: number;
    if (marked.length === 1) {
      winnerIdx = marked[0];
    } else if (marked.length > 1) {
      winnerIdx = marked.reduce((best, curr) => (
        isPreferredStorySession(normalized[curr], normalized[best]) ? curr : best
      ));
    } else {
      // 优先选根会话（非分叉），再按活跃时间选
      const roots = indices.filter((idx) => !normalized[idx].parentSessionId);
      const pool = roots.length > 0 ? roots : indices;
      winnerIdx = pool.reduce((best, curr) => (
        isPreferredStorySession(normalized[curr], normalized[best]) ? curr : best
      ));
    }

    for (const idx of indices) {
      const shouldBePrimary = idx === winnerIdx;
      if (Boolean(normalized[idx].isPrimaryMain) !== shouldBePrimary) {
        normalized[idx] = { ...normalized[idx], isPrimaryMain: shouldBePrimary };
        changed = true;
      }
    }
  }

  return { items: normalized, changed };
}

function persistStorySessionsSnapshot(sessions: StorySession[]): void {
  storyDb.transaction("rw", storyDb.sessions, async () => {
    await storyDb.sessions.clear();
    await storyDb.sessions.bulkPut(sessions);
  }).catch(() => undefined);
}

export async function hydrateStoryStorage(): Promise<void> {
  if (_hydrated || typeof window === "undefined") return;
  let failed = false;
  const [sessions, messages, favorites] = await Promise.all([
    storyDb.sessions.toArray().catch(() => { failed = true; return []; }),
    storyDb.messages.toArray().catch(() => { failed = true; return []; }),
    storyDb.favorites.toArray().catch(() => { failed = true; return []; }),
  ]);
  if (failed) return;
  _messagesCache = messages;
  _favoritesCache = favorites;
  const normalized = normalizeStorySessions(sessions);
  _sessionsCache = normalized.items;
  if (normalized.changed) persistStorySessionsSnapshot(normalized.items);
  _hydrated = true;
}

export function loadStorySessions(characterId?: string): StorySession[] {
  const normalized = normalizeStorySessions(_sessionsCache);
  if (normalized.changed) _sessionsCache = normalized.items;
  const filtered = characterId
    ? _sessionsCache.filter((session) => session.characterId === characterId)
    : _sessionsCache;
  // 空值安全：旧版本/异常导入的数据可能缺 updatedAt，排序不能让页面崩溃
  return [...filtered].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

export function getStorySessionById(sessionId: string): StorySession | null {
  return _sessionsCache.find((session) => session.id === sessionId) || null;
}

export function getPrimaryMainStorySession(characterId: string): StorySession | null {
  const sessions = loadStorySessions(characterId);
  return (
    sessions.find((session) => !isExtraStorySession(session) && session.isPrimaryMain)
    || sessions.find((session) => !isExtraStorySession(session))
    || null
  );
}

export function loadStoryMessages(sessionId: string): StoryMessage[] {
  return _messagesCache
    .filter((message) => message.sessionId === sessionId)
    .sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
}

export function createOrGetStorySession(characterId: string): StorySession {
  const normalized = normalizeStorySessions(_sessionsCache);
  if (normalized.changed) {
    _sessionsCache = normalized.items;
    persistStorySessionsSnapshot(normalized.items);
  }
  const existingMain = _sessionsCache.find(
    (session) => session.characterId === characterId && !isExtraStorySession(session) && session.isPrimaryMain
  ) || _sessionsCache.find(
    (session) => session.characterId === characterId && !isExtraStorySession(session)
  );
  if (existingMain) return existingMain;

  return createStorySession({
    characterId,
    mode: "main",
    setPrimaryMain: true,
  });
}

export function createStorySession(input: {
  characterId: string;
  mode: StorySessionMode;
  title?: string;
  branchLabel?: string;
  setPrimaryMain?: boolean;
  uiPrefs?: StoryUiPrefs;
  foldTags?: string;
  contextExcludedTags?: string;
  stream?: boolean;
  customCSS?: string;
}): StorySession {
  const now = new Date().toISOString();
  const id = generateId(input.mode === "extra" ? "story_extra" : "story_sess");
  const isExtra = input.mode === "extra";
  const hasExistingMain = _sessionsCache.some(
    (s) => s.characterId === input.characterId && !isExtraStorySession(s)
  );
  const shouldBePrimary = !isExtra && (input.setPrimaryMain === true || !hasExistingMain);

  if (shouldBePrimary) {
    _sessionsCache = _sessionsCache.map((s) => (
      s.characterId === input.characterId && s.isPrimaryMain
        ? { ...s, isPrimaryMain: false }
        : s
    ));
  }

  const session: StorySession = {
    id,
    characterId: input.characterId,
    title: input.title?.trim() || undefined,
    branchLabel: input.branchLabel?.trim() || undefined,
    mode: input.mode,
    excludeFromMemory: isExtra,
    isPrimaryMain: shouldBePrimary,
    rootSessionId: id,
    createdAt: now,
    updatedAt: now,
    uiPrefs: input.uiPrefs ? { ...input.uiPrefs } : {},
    foldTags: input.foldTags,
    contextExcludedTags: input.contextExcludedTags,
    stream: input.stream,
    customCSS: input.customCSS,
  };
  _sessionsCache.unshift(session);
  if (shouldBePrimary) {
    persistStorySessionsSnapshot(_sessionsCache);
  } else {
    storyDb.sessions.put(session).catch(() => undefined);
  }
  return session;
}

export function forkStorySession(
  sourceSessionId: string,
  forkFromMessageId: string,
  options?: {
    mode?: StorySessionMode;
    branchLabel?: string;
    title?: string;
  }
): { session: StorySession; messages: StoryMessage[] } | null {
  const source = getStorySessionById(sourceSessionId);
  if (!source) return null;

  const sourceMessages = loadStoryMessages(sourceSessionId);
  const forkIdx = sourceMessages.findIndex((msg) => msg.id === forkFromMessageId);
  if (forkIdx === -1) return null;

  // 番外会话分叉后只能继续是番外，防止意外转为主线污染记忆
  const sourceIsExtra = isExtraStorySession(source);
  const targetMode: StorySessionMode = sourceIsExtra ? "extra" : (options?.mode ?? "extra");
  const targetIsExtra = targetMode === "extra";
  const now = new Date().toISOString();
  const newSessionId = generateId(targetIsExtra ? "story_extra" : "story_branch");

  const defaultBranchLabel = targetIsExtra
    ? `番外分支 #${forkIdx + 1}`
    : `分支 #${forkIdx + 1}`;
  const copiedMessages: StoryMessage[] = sourceMessages.slice(0, forkIdx + 1).map((msg, idx) => ({
    ...msg,
    id: generateId(`story_msg_${idx}`),
    sessionId: newSessionId,
  }));
  const lastMsg = copiedMessages[copiedMessages.length - 1];
  const previewSource = lastMsg ? (lastMsg.renderedContent || lastMsg.rawContent) : "";
  const preview = previewSource.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 64);

  const session: StorySession = {
    id: newSessionId,
    characterId: source.characterId,
    title: options?.title?.trim() || source.title || undefined,
    branchLabel: options?.branchLabel?.trim() || defaultBranchLabel,
    mode: targetMode,
    excludeFromMemory: targetIsExtra,
    isPrimaryMain: false,
    rootSessionId: source.rootSessionId || source.id,
    parentSessionId: source.id,
    forkFromMessageId,
    createdAt: now,
    updatedAt: now,
    customCSS: source.customCSS,
    foldTags: source.foldTags,
    contextExcludedTags: source.contextExcludedTags,
    stream: source.stream,
    uiPrefs: source.uiPrefs ? { ...source.uiPrefs } : {},
    lastMessageId: lastMsg?.id,
    lastMessagePreview: preview || undefined,
  };

  _sessionsCache.unshift(session);
  _messagesCache.push(...copiedMessages);

  storyDb.transaction("rw", storyDb.sessions, storyDb.messages, async () => {
    await storyDb.sessions.put(session);
    if (copiedMessages.length > 0) {
      await storyDb.messages.bulkPut(copiedMessages);
    }
  }).catch(() => undefined);

  return { session, messages: copiedMessages };
}

export function setPrimaryMainStorySession(sessionId: string): StorySession | null {
  const target = getStorySessionById(sessionId);
  if (!target || isExtraStorySession(target)) return null;

  let updatedTarget: StorySession | null = null;
  _sessionsCache = _sessionsCache.map((session) => {
    if (session.characterId !== target.characterId) return session;
    const isTarget = session.id === sessionId;
    if (Boolean(session.isPrimaryMain) === isTarget) {
      if (isTarget) updatedTarget = session;
      return session;
    }
    const next = { ...session, isPrimaryMain: isTarget };
    if (isTarget) updatedTarget = next;
    return next;
  });

  persistStorySessionsSnapshot(_sessionsCache);
  return updatedTarget;
}

export function updateStorySession(sessionId: string, updates: Partial<StorySession>): StorySession | null {
  const idx = _sessionsCache.findIndex((session) => session.id === sessionId);
  if (idx === -1) return null;
  const current = _sessionsCache[idx];
  // 番外锁：一旦是番外，不允许通过普通 update 取消 excludeFromMemory 或升为 isPrimaryMain
  const extraLocked = isExtraStorySession(current);
  const nextMode: StorySessionMode = extraLocked ? "extra" : (updates.mode ?? current.mode ?? "main");
  const isExtra = nextMode === "extra";
  const next: StorySession = {
    ...current,
    ...updates,
    mode: nextMode,
    excludeFromMemory: isExtra ? true : false,
    isPrimaryMain: isExtra ? false : Boolean(updates.isPrimaryMain ?? current.isPrimaryMain),
    uiPrefs: { ...current.uiPrefs, ...updates.uiPrefs },
    updatedAt: updates.updatedAt || new Date().toISOString(),
  };
  _sessionsCache[idx] = next;
  storyDb.sessions.put(next).catch(() => undefined);
  return next;
}

export function toggleStorySessionFavorite(sessionId: string): StorySession | null {
  const target = getStorySessionById(sessionId);
  if (!target) return null;
  const nextFav = !target.isFavorite;
  return updateStorySession(sessionId, {
    isFavorite: nextFav,
    favoritedAt: nextFav ? new Date().toISOString() : undefined,
    updatedAt: target.updatedAt,
  });
}

export function deleteStorySession(sessionId: string): boolean {
  const target = getStorySessionById(sessionId);
  if (!target) return false;

  const remainingSessions = _sessionsCache
    .filter((session) => session.id !== sessionId)
    .map((session) => {
      if (session.parentSessionId !== sessionId) return session;
      return {
        ...session,
        parentSessionId: undefined,
        forkFromMessageId: undefined,
        rootSessionId: session.rootSessionId === sessionId ? session.id : session.rootSessionId,
      };
    });

  const normalized = normalizeStorySessions(remainingSessions);
  _sessionsCache = normalized.items;
  _messagesCache = _messagesCache.filter((message) => message.sessionId !== sessionId);

  storyDb.transaction("rw", storyDb.sessions, storyDb.messages, async () => {
    await storyDb.messages.where("sessionId").equals(sessionId).delete();
    await storyDb.sessions.clear();
    if (_sessionsCache.length > 0) {
      await storyDb.sessions.bulkPut(_sessionsCache);
    }
  }).catch(() => undefined);

  return true;
}

export function pushStoryMessage(
  input: Omit<StoryMessage, "id" | "createdAt">
): StoryMessage {
  const message: StoryMessage = {
    ...input,
    id: generateId("story_msg"),
    createdAt: new Date().toISOString(),
  };
  _messagesCache.push(message);
  storyDb.messages.put(message).catch(() => undefined);

  const previewSource = message.renderedContent || message.rawContent;
  const preview = previewSource.replace(/\s+/g, " ").trim().slice(0, 64);
  updateStorySession(message.sessionId, {
    lastMessageId: message.id,
    lastMessagePreview: preview,
    updatedAt: message.createdAt,
  });

  return message;
}

/** Delete a single story message */
export function deleteStoryMessage(messageId: string): void {
  _messagesCache = _messagesCache.filter((m) => m.id !== messageId);
  storyDb.messages.delete(messageId).catch(() => undefined);
}

/** Delete a message and all messages after it (by createdAt in same session) */
export function deleteStoryMessagesFrom(sessionId: string, messageId: string): void {
  const msg = _messagesCache.find((m) => m.id === messageId);
  if (!msg) return;
  const idsToDelete = _messagesCache
    .filter((m) => m.sessionId === sessionId && m.createdAt >= msg.createdAt)
    .map((m) => m.id);
  _messagesCache = _messagesCache.filter((m) => !idsToDelete.includes(m.id));
  storyDb.messages.bulkDelete(idsToDelete).catch(() => undefined);
}

/** Edit a story message's rawContent (renderedContent will be rebuilt by cache invalidation) */
export function editStoryMessage(messageId: string, newRawContent: string): void {
  const idx = _messagesCache.findIndex((m) => m.id === messageId);
  if (idx === -1) return;
  _messagesCache[idx] = {
    ..._messagesCache[idx],
    rawContent: newRawContent,
    renderedContent: undefined,
    regexSignature: undefined,
    parserVersion: undefined,
  };
  storyDb.messages.put(_messagesCache[idx]).catch(() => undefined);
}

export function replaceStoryMessages(sessionId: string, messages: StoryMessage[]): void {
  _messagesCache = _messagesCache.filter((message) => message.sessionId !== sessionId);
  _messagesCache.push(...messages);
  storyDb.messages.where("sessionId").equals(sessionId).delete()
    .then(() => storyDb.messages.bulkPut(messages))
    .catch(() => undefined);
}

// ── Favorites CRUD ──

export function loadStoryFavorites(characterId?: string): StoryFavoriteItem[] {
  const filtered = characterId
    ? _favoritesCache.filter((item) => item.characterId === characterId)
    : _favoritesCache;
  return [...filtered].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

export function isStoryMessageFavorited(messageId: string): boolean {
  return _favoritesCache.some((item) => item.messageId === messageId);
}

export function addStoryFavorite(input: {
  sessionId: string;
  messageId: string;
  excerpt: string;
  note?: string;
}): StoryFavoriteItem | null {
  const session = getStorySessionById(input.sessionId);
  if (!session) return null;

  const existingIdx = _favoritesCache.findIndex((item) => item.messageId === input.messageId);
  if (existingIdx !== -1) {
    const updated: StoryFavoriteItem = {
      ..._favoritesCache[existingIdx],
      excerpt: input.excerpt,
      note: input.note !== undefined ? input.note : _favoritesCache[existingIdx].note,
    };
    _favoritesCache[existingIdx] = updated;
    storyDb.favorites.put(updated).catch(() => undefined);
    return updated;
  }

  const fav: StoryFavoriteItem = {
    id: generateId("story_fav"),
    characterId: session.characterId,
    sessionId: session.id,
    messageId: input.messageId,
    excerpt: input.excerpt,
    note: input.note?.trim() || undefined,
    isExtraSnapshot: isExtraStorySession(session),
    createdAt: new Date().toISOString(),
  };
  _favoritesCache.unshift(fav);
  storyDb.favorites.put(fav).catch(() => undefined);
  return fav;
}

export function removeStoryFavoriteByMessage(messageId: string): void {
  const ids = _favoritesCache.filter((item) => item.messageId === messageId).map((item) => item.id);
  if (ids.length === 0) return;
  _favoritesCache = _favoritesCache.filter((item) => item.messageId !== messageId);
  storyDb.favorites.bulkDelete(ids).catch(() => undefined);
}

export function removeStoryFavorite(favoriteId: string): void {
  _favoritesCache = _favoritesCache.filter((item) => item.id !== favoriteId);
  storyDb.favorites.delete(favoriteId).catch(() => undefined);
}

function compactProjectionText(text: string, maxLen = 160): string {
  const plain = text
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_`-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  return plain.length > maxLen ? `${plain.slice(0, maxLen)}...` : plain;
}

/**
 * 短期时间线 / 长期记忆 / 复杂记忆 / 记忆宫殿 的统一剧情出口。
 * 单向隔离硬门禁：
 * - 绝不包含任何 mode === "extra" 或 excludeFromMemory === true 的番外会话；
 * - 同一角色多条主线分支时，仅投影标记为 isPrimaryMain === true 的那一条主线会话。
 */
export function loadStoryProjectionEntries(
  characterId: string,
  options?: { afterTimestamp?: string; userName?: string; charName?: string }
): StoryProjectionEntry[] {
  const session = getPrimaryMainStorySession(characterId);
  if (!session || isExtraStorySession(session)) return [];
  const messages = loadStoryMessages(session.id);
  const projections: StoryProjectionEntry[] = [];

  for (let i = 0; i < messages.length; i++) {
    const current = messages[i];
    if (current.role !== "assistant") continue;
    if (options?.afterTimestamp && current.createdAt <= options.afterTimestamp) continue;

    if (!current.storySummary) continue;
    const summaryText = compactProjectionText(current.storySummary, 500);
    if (!summaryText) continue;

    const ts = formatChatTimestamp(current.createdAt);
    projections.push({
      id: `story_projection_${current.id}`,
      timestamp: current.createdAt,
      content: `[事件 ${ts}] ${summaryText}`,
    });
  }

  return projections;
}
