import { DEFAULT_THEME_PROFILE, normalizeThemeProfile, type ThemeAssetType, type ThemeProfile } from "@/lib/theme-types";
import { kvGet, kvSet, kvRemove, registerKvMigration } from "./kv-db";
import { openIndexedDbAtLeast } from "./idb-open";

export const THEME_PROFILE_STORAGE_KEY = "ai_phone_theme_profile_v1";
registerKvMigration(THEME_PROFILE_STORAGE_KEY);

const THEME_DB_NAME = "ai_phone_theme_db_v1";
const THEME_DB_VERSION = 2;
const THEME_ASSET_STORE = "assets";
const IMAGE_MAX_DIMENSION = 2200;
const IMAGE_TARGET_SIZE_BYTES = 2 * 1024 * 1024;
/**
 * 动图（GIF）不经 canvas 重编码，会原样落库，因此单独限制体积。
 * dataUrl 存储比原文件再大约 1/3，超过这个阈值应让用户换图而不是静默拍平成静帧。
 */
export const ANIMATED_ASSET_MAX_BYTES = 3 * 1024 * 1024;

/** 动图体积超限：调用方应提示用户换一张更小的图。 */
export class AnimatedAssetTooLargeError extends Error {
  constructor() {
    super("动图体积超出限制");
    this.name = "AnimatedAssetTooLargeError";
  }
}

/** 该 blob 是否是必须保留原始编码的动图格式。 */
export function isAnimatedImageBlob(blob: Blob): boolean {
  return (blob.type || "").toLowerCase() === "image/gif";
}

/** 上传前预检：返回给用户看的错误文案，通过则返回 null。 */
export function checkAnimatedAssetSize(blob: Blob): string | null {
  if (!isAnimatedImageBlob(blob)) return null;
  if (blob.size <= ANIMATED_ASSET_MAX_BYTES) return null;
  const limitMb = Math.round(ANIMATED_ASSET_MAX_BYTES / (1024 * 1024));
  return `GIF 需小于 ${limitMb}MB（当前 ${(blob.size / (1024 * 1024)).toFixed(1)}MB），请换一张`;
}

/** 把上传异常翻译成给用户看的文案。 */
export function describeAssetSaveError(error: unknown, fallback = "上传失败，请重试"): string {
  if (error instanceof AnimatedAssetTooLargeError) {
    const limitMb = Math.round(ANIMATED_ASSET_MAX_BYTES / (1024 * 1024));
    return `GIF 需小于 ${limitMb}MB，请换一张`;
  }
  return fallback;
}

export type ThemeAssetRecord = {
  id: string;
  type: ThemeAssetType;
  mimeType: string;
  dataUrl: string;
  updatedAt: string;
};

function hasBrowserApi(): boolean {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function hasLocalStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function runRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function runTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

let _sharedThemeDb: IDBDatabase | null = null;
let _sharedThemeDbPromise: Promise<IDBDatabase | null> | null = null;

// 轻量 LRU 内存缓存：同时限制条数（300）与总字符体积（~24MB），防止大图/GIF 占满手机内存
const MAX_ASSET_URL_CACHE = 300;
const MAX_ASSET_URL_CACHE_CHARS = 24 * 1024 * 1024;
const MAX_SINGLE_CACHED_ASSET_CHARS = 2 * 1024 * 1024;
const _assetUrlCache = new Map<string, string>();
let _assetUrlCacheChars = 0;

// 轻量 ObjectURL 缓存：blob: URL 仅 ~60 字符，不占 JS 堆里的 base64 字符串内存，
// 大动图（GIF）也能常驻缓存，避免滑出/重开面板反复读 IndexedDB 和重新 base64 解码。
const _assetObjectUrlCache = new Map<string, string>();

function dataUrlToBlobFast(dataUrl: string): Blob | null {
  try {
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx < 0) return null;
    const header = dataUrl.slice(0, commaIdx);
    const mimeMatch = /^data:([^;,]+)/i.exec(header);
    const mimeType = mimeMatch ? mimeMatch[1] : "application/octet-stream";
    if (!/;base64/i.test(header)) {
      return new Blob([decodeURIComponent(dataUrl.slice(commaIdx + 1))], { type: mimeType });
    }
    const binary = atob(dataUrl.slice(commaIdx + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  } catch {
    return null;
  }
}

function deleteCachedObjectUrl(id: string): void {
  const prev = _assetObjectUrlCache.get(id);
  if (prev === undefined) return;
  _assetObjectUrlCache.delete(id);
  try { URL.revokeObjectURL(prev); } catch { /* ignore */ }
}

function getOrCreateObjectUrl(id: string, dataUrl: string): string {
  const existing = _assetObjectUrlCache.get(id);
  if (existing !== undefined) return existing;
  const blob = dataUrlToBlobFast(dataUrl);
  if (!blob) return dataUrl;
  const objUrl = URL.createObjectURL(blob);
  _assetObjectUrlCache.set(id, objUrl);
  return objUrl;
}

export function getCachedThemeAssetObjectUrl(id: string): string | undefined {
  return id ? _assetObjectUrlCache.get(id) : undefined;
}

function deleteCachedAssetUrl(id: string): void {
  const prev = _assetUrlCache.get(id);
  if (prev !== undefined) {
    _assetUrlCache.delete(id);
    _assetUrlCacheChars = Math.max(0, _assetUrlCacheChars - prev.length);
  }
}

/** 清理主题与表情包图片内存缓存（导入/恢复/清理数据时调用）。 */
export function invalidateThemeAssetCache(): void {
  _assetUrlCache.clear();
  _assetUrlCacheChars = 0;
  _assetObjectUrlCache.forEach((url) => {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  });
  _assetObjectUrlCache.clear();
}

function setCachedAssetUrl(id: string, dataUrl: string): void {
  deleteCachedAssetUrl(id);
  if (dataUrl.length > MAX_SINGLE_CACHED_ASSET_CHARS) return;
  _assetUrlCache.set(id, dataUrl);
  _assetUrlCacheChars += dataUrl.length;
  while (_assetUrlCache.size > MAX_ASSET_URL_CACHE || _assetUrlCacheChars > MAX_ASSET_URL_CACHE_CHARS) {
    const oldest = _assetUrlCache.keys().next().value;
    if (oldest === undefined) break;
    deleteCachedAssetUrl(oldest);
  }
}

function getCachedAssetUrl(id: string): string | undefined {
  const hit = _assetUrlCache.get(id);
  if (hit === undefined) return undefined;
  // 刷新 LRU 顺序
  _assetUrlCache.delete(id);
  _assetUrlCache.set(id, hit);
  return hit;
}

async function openThemeDb(): Promise<IDBDatabase | null> {
  if (!hasBrowserApi()) {
    return null;
  }
  if (_sharedThemeDb) {
    return _sharedThemeDb;
  }
  if (_sharedThemeDbPromise) {
    return _sharedThemeDbPromise;
  }

  // Open at >= THEME_DB_VERSION: a backup restore may have bumped the stored
  // version higher, and opening at a fixed lower version would throw a VersionError.
  _sharedThemeDbPromise = openIndexedDbAtLeast(THEME_DB_NAME, THEME_DB_VERSION, (database) => {
    if (!database.objectStoreNames.contains(THEME_ASSET_STORE)) {
      database.createObjectStore(THEME_ASSET_STORE, { keyPath: "id" });
    }
  }).then((database) => {
    _sharedThemeDb = database;
    database.onversionchange = () => {
      try { database.close(); } catch { /* ignore */ }
      if (_sharedThemeDb === database) _sharedThemeDb = null;
    };
    database.onclose = () => {
      if (_sharedThemeDb === database) _sharedThemeDb = null;
    };
    return database;
  }).catch(() => null).finally(() => {
    _sharedThemeDbPromise = null;
  });

  return _sharedThemeDbPromise;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
}

function dataUrlToMimeType(dataUrl: string): string {
  const match = /^data:([^;]+);base64,/.exec(dataUrl);
  return match ? match[1] : "application/octet-stream";
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to decode image"));
    };
    image.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Failed to encode image"));
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

async function normalizeRasterBlob(blob: Blob): Promise<Blob> {
  const image = await loadImageFromBlob(blob);
  const largestSide = Math.max(image.naturalWidth, image.naturalHeight);
  const scale = largestSide > IMAGE_MAX_DIMENSION ? IMAGE_MAX_DIMENSION / largestSide : 1;
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");

  if (!context) {
    return blob;
  }

  context.drawImage(image, 0, 0, width, height);

  const sourceMime = blob.type.toLowerCase();
  if (sourceMime === "image/jpeg" || sourceMime === "image/jpg") {
    let quality = 0.9;
    let encoded = await canvasToBlob(canvas, "image/jpeg", quality);
    while (encoded.size > IMAGE_TARGET_SIZE_BYTES && quality > 0.5) {
      quality = Number((quality - 0.1).toFixed(2));
      encoded = await canvasToBlob(canvas, "image/jpeg", quality);
    }
    return encoded;
  }

  if (sourceMime === "image/webp") {
    let quality = 0.9;
    let encoded = await canvasToBlob(canvas, "image/webp", quality);
    while (encoded.size > IMAGE_TARGET_SIZE_BYTES && quality > 0.5) {
      quality = Number((quality - 0.1).toFixed(2));
      encoded = await canvasToBlob(canvas, "image/webp", quality);
    }
    return encoded;
  }

  return canvasToBlob(canvas, "image/png");
}

async function normalizeIncomingBlob(blob: Blob): Promise<Blob> {
  const mime = blob.type.toLowerCase();
  if (mime === "image/svg+xml") {
    return blob;
  }
  if (mime === "image/gif") {
    // GIF 必须原样保留：canvas 只能取到第一帧，重编码等于把动图拍平成静态图。
    // 代价是无法压缩，所以改为体积超限时报错，交给调用方提示用户。
    if (blob.size > ANIMATED_ASSET_MAX_BYTES) {
      throw new AnimatedAssetTooLargeError();
    }
    return blob;
  }
  if (!mime.startsWith("image/")) {
    return blob;
  }
  return normalizeRasterBlob(blob);
}

function createThemeAssetId(type: ThemeAssetType): string {
  const uuid = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}_${Math.random()}`;
  return `${type}_${uuid}`;
}

async function openThemeTransaction(mode: IDBTransactionMode): Promise<IDBTransaction | null> {
  let database = await openThemeDb();
  if (!database) return null;
  try {
    return database.transaction(THEME_ASSET_STORE, mode);
  } catch {
    if (_sharedThemeDb === database) _sharedThemeDb = null;
    database = await openThemeDb();
    if (!database) return null;
    return database.transaction(THEME_ASSET_STORE, mode);
  }
}

async function saveAssetRecord(record: ThemeAssetRecord): Promise<void> {
  const transaction = await openThemeTransaction("readwrite");
  if (!transaction) {
    return;
  }

  const store = transaction.objectStore(THEME_ASSET_STORE);
  const done = runTransactionDone(transaction);
  store.put(record);
  await done;
  setCachedAssetUrl(record.id, record.dataUrl);
}

async function readAssetRecord(id: string): Promise<ThemeAssetRecord | null> {
  const transaction = await openThemeTransaction("readonly");
  if (!transaction) {
    return null;
  }

  // 只读事务在 store.get 完成时即可直接取结果；切勿在 await runRequest 之后再去挂 transaction.oncomplete，
  // 否则事务提前自动提交会导致 Promise 永久挂起（死锁）。
  const store = transaction.objectStore(THEME_ASSET_STORE);
  const result = await runRequest(store.get(id));
  const record = (result as ThemeAssetRecord | undefined) ?? null;
  if (record?.dataUrl) {
    setCachedAssetUrl(record.id, record.dataUrl);
  }
  return record;
}

export async function getThemeAssetDataUrl(id: string): Promise<string | null> {
  if (!id) return null;
  const cached = getCachedAssetUrl(id);
  if (cached !== undefined) return cached;
  const record = await readAssetRecord(id);
  return record?.dataUrl ?? null;
}

export async function getThemeAssetObjectUrl(id: string): Promise<string | null> {
  if (!id || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return getThemeAssetDataUrl(id);
  }
  const objCached = _assetObjectUrlCache.get(id);
  if (objCached !== undefined) return objCached;
  const dataUrl = await getThemeAssetDataUrl(id);
  if (!dataUrl) return null;
  return getOrCreateObjectUrl(id, dataUrl);
}

export async function getThemeAssetObjectUrlMap(ids: string[]): Promise<Record<string, string>> {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return getThemeAssetMap(ids);
  }
  const map: Record<string, string> = {};
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const missingIds: string[] = [];

  for (const id of uniqueIds) {
    const objCached = _assetObjectUrlCache.get(id);
    if (objCached !== undefined) {
      map[id] = objCached;
      continue;
    }
    const dataCached = getCachedAssetUrl(id);
    if (dataCached !== undefined) {
      map[id] = getOrCreateObjectUrl(id, dataCached);
      continue;
    }
    missingIds.push(id);
  }
  if (missingIds.length === 0) return map;

  const transaction = await openThemeTransaction("readonly");
  if (!transaction) return map;

  const store = transaction.objectStore(THEME_ASSET_STORE);
  const rows = await Promise.all(
    missingIds.map((id) => runRequest(store.get(id)).catch(() => undefined)),
  );

  rows.forEach((raw) => {
    const row = raw as ThemeAssetRecord | undefined;
    if (!row?.dataUrl) return;
    map[row.id] = getOrCreateObjectUrl(row.id, row.dataUrl);
    // 仍仅把中小图放入 base64 缓存；大图仅保留轻量 blob: ObjectURL
    setCachedAssetUrl(row.id, row.dataUrl);
  });
  return map;
}

export async function getThemeAssetMap(ids: string[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const missingIds: string[] = [];

  for (const id of uniqueIds) {
    const cached = getCachedAssetUrl(id);
    if (cached !== undefined) {
      map[id] = cached;
    } else {
      missingIds.push(id);
    }
  }
  if (missingIds.length === 0) {
    return map;
  }

  const transaction = await openThemeTransaction("readonly");
  if (!transaction) {
    return map;
  }

  // 单连接 + 单事务批量读取，避免 100 张表情包开关 100 次 IndexedDB
  const store = transaction.objectStore(THEME_ASSET_STORE);
  const rows = await Promise.all(
    missingIds.map((id) => runRequest(store.get(id)).catch(() => undefined)),
  );

  rows.forEach((raw) => {
    const row = raw as ThemeAssetRecord | undefined;
    if (!row?.dataUrl) return;
    map[row.id] = row.dataUrl;
    setCachedAssetUrl(row.id, row.dataUrl);
  });
  return map;
}

export async function readThemeAssetRecords(ids: string[]): Promise<ThemeAssetRecord[]> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const transaction = await openThemeTransaction("readonly");
  if (!transaction) return [];

  const store = transaction.objectStore(THEME_ASSET_STORE);
  const rows = await Promise.all(
    uniqueIds.map((id) => runRequest(store.get(id)).catch(() => undefined)),
  );

  const valid = rows.filter((row): row is ThemeAssetRecord => Boolean(row));
  valid.forEach((row) => {
    if (row.dataUrl) setCachedAssetUrl(row.id, row.dataUrl);
  });
  return valid;
}

export async function writeThemeAssetRecords(records: ThemeAssetRecord[]): Promise<void> {
  const uniqueRecords = new Map<string, ThemeAssetRecord>();
  records.forEach((record) => {
    if (!record.id || !record.dataUrl) {
      return;
    }
    uniqueRecords.set(record.id, {
      ...record,
      updatedAt: record.updatedAt || new Date().toISOString()
    });
  });

  if (uniqueRecords.size === 0) return;
  const transaction = await openThemeTransaction("readwrite");
  if (!transaction) return;

  const store = transaction.objectStore(THEME_ASSET_STORE);
  const done = runTransactionDone(transaction);
  uniqueRecords.forEach((record) => store.put(record));
  await done;
  uniqueRecords.forEach((record) => setCachedAssetUrl(record.id, record.dataUrl));
}

export async function deleteThemeAsset(id: string): Promise<void> {
  const transaction = await openThemeTransaction("readwrite");
  if (!transaction) {
    return;
  }
  const done = runTransactionDone(transaction);
  transaction.objectStore(THEME_ASSET_STORE).delete(id);
  await done;
  deleteCachedAssetUrl(id);
  deleteCachedObjectUrl(id);
}

export async function saveThemeAssetFromBlob(
  blob: Blob,
  type: ThemeAssetType,
  providedId?: string
): Promise<string> {
  const normalized = await normalizeIncomingBlob(blob);
  const dataUrl = await blobToDataUrl(normalized);
  const mimeType = normalized.type || dataUrlToMimeType(dataUrl);
  const id = providedId ?? createThemeAssetId(type);
  const record: ThemeAssetRecord = {
    id,
    type,
    mimeType,
    dataUrl,
    updatedAt: new Date().toISOString()
  };
  await saveAssetRecord(record);
  return id;
}

export function readThemeProfile(): ThemeProfile {
  if (!hasLocalStorage()) {
    return { ...DEFAULT_THEME_PROFILE };
  }

  const raw = kvGet(THEME_PROFILE_STORAGE_KEY);
  if (!raw) {
    return { ...DEFAULT_THEME_PROFILE };
  }

  try {
    return normalizeThemeProfile(JSON.parse(raw) as unknown);
  } catch {
    kvRemove(THEME_PROFILE_STORAGE_KEY);
    return { ...DEFAULT_THEME_PROFILE };
  }
}

export function writeThemeProfile(profile: ThemeProfile): ThemeProfile {
  const normalized = normalizeThemeProfile({
    ...profile,
    updatedAt: new Date().toISOString()
  });

  if (hasLocalStorage()) {
    kvSet(THEME_PROFILE_STORAGE_KEY, JSON.stringify(normalized));
  }

  return normalized;
}

export function collectThemeAssetIds(profile: ThemeProfile): string[] {
  const iconIds = Object.values(profile.iconSkins).filter((value): value is string => Boolean(value));
  const iconSchemeIds = profile.iconSchemes.flatMap((scheme) =>
    Object.values(scheme.iconSkins).filter((value): value is string => Boolean(value))
  );
  return [
    profile.wallpaperAssetId ?? "",
    profile.fontAssetId ?? "",
    profile.dockSkinAssetId ?? "",
    ...profile.wallpaperLibrary,
    ...iconIds,
    ...iconSchemeIds,
  ].filter(Boolean);
}
