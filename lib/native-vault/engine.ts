import {
  buildSingleSourcePayload,
  CLOUD_CREDENTIAL_MODULE,
  CLOUD_CREDENTIAL_SOURCE,
  CLOUD_CREDENTIAL_SOURCE_INDEX,
  countSourceRecords,
  getBackupModules,
  isModulePayload,
} from "../data-management/backup";
import { invalidateRuntimeCachesAfterDataChange } from "../data-management/cache-reset";
import { exportSource, importSource } from "../data-management/idb";
import {
  createMediaCollector,
  type MediaResolver,
  utf8Bytes,
} from "../data-management/serializers";
import type { DataModuleId, ImportResult, ModulePayload } from "../data-management/types";
import { kvGet, kvSet } from "../kv-db";
import { sha256BlobHex, sha256TextHex } from "../sha256-stream";

const STATE_KEY = "ai_phone_native_vault_state_v1";
const SOURCE_CHUNK_CHARS = 256 * 1024;
const MEDIA_CHUNK_BYTES = 256 * 1024;

type AndroidVaultBridge = {
  vaultGetSummaryJson?: () => string;
  vaultBeginWrite?: () => boolean;
  vaultHasSource?: (sourceKey: string) => boolean;
  vaultHasMedia?: (ref: string) => boolean;
  vaultBeginSourceWrite?: (sourceKey: string) => string;
  vaultAppendSourceChunk?: (handleId: string, utf8Chunk: string) => boolean;
  vaultFinishSourceWrite?: (handleId: string) => boolean;
  vaultBeginMediaWrite?: (ref: string) => boolean;
  vaultAppendMediaChunk?: (ref: string, base64Chunk: string) => boolean;
  vaultFinishMediaWrite?: (ref: string) => boolean;
  vaultCommitManifest?: (manifestJson: string, force: boolean) => string;
  vaultReadManifestJson?: () => string;
  vaultReadSourceOpen?: (sourceKey: string) => string;
  vaultReadSourceChunk?: (handleId: string, maxChars: number) => string;
  vaultReadSourceClose?: (handleId: string) => void;
  vaultReadMediaOpen?: (ref: string) => string;
  vaultReadMediaChunk?: (handleId: string, maxBytes: number) => string;
  vaultReadMediaClose?: (handleId: string) => void;
};

export type NativeVaultSummary = {
  available: boolean;
  createdAt?: string;
  totalBytes?: number;
  totalRecords?: number;
  moduleCount?: number;
  hasCredentials?: boolean;
  vaultDiskBytes?: number;
};

export type NativeVaultState = {
  lastCreatedAt?: string;
  lastCheckedAt?: string;
  lastCombinedHash?: string;
  lastTotalBytes?: number;
  lastTotalRecords?: number;
  lastResult?: "ok" | "skipped" | "anomaly" | "error";
  lastError?: string;
};

type NativeVaultSourceEntry = {
  index: number;
  label: string;
  records: number;
  bytes: number;
  hash: string;
  sourceKey: string;
  mediaRefs: string[];
};

type NativeVaultModuleEntry = {
  id: DataModuleId;
  label: string;
  critical?: boolean;
  records: number;
  bytes: number;
  hash: string;
  sources: NativeVaultSourceEntry[];
};

type NativeVaultManifest = {
  format: "ai-phone-native-vault";
  version: 1;
  createdAt: string;
  origin: string;
  totalBytes: number;
  totalRecords: number;
  combinedHash: string;
  hasCredentials: boolean;
  modules: NativeVaultModuleEntry[];
  mediaRefs: string[];
};

function getBridge(): AndroidVaultBridge | null {
  if (typeof window === "undefined") return null;
  const shell = (window as unknown as { AndroidShell?: AndroidVaultBridge }).AndroidShell;
  if (!shell || typeof shell.vaultGetSummaryJson !== "function") return null;
  return shell;
}

export function isNativeVaultAvailable(): boolean {
  const b = getBridge();
  return Boolean(
    b
    && typeof b.vaultBeginWrite === "function"
    && typeof b.vaultCommitManifest === "function"
    && typeof b.vaultReadManifestJson === "function",
  );
}

export function getNativeVaultSummary(): NativeVaultSummary {
  const b = getBridge();
  if (!b?.vaultGetSummaryJson) return { available: false };
  try {
    const parsed = JSON.parse(b.vaultGetSummaryJson()) as NativeVaultSummary;
    return parsed && typeof parsed.available === "boolean" ? parsed : { available: false };
  } catch {
    return { available: false };
  }
}

export function loadNativeVaultState(): NativeVaultState {
  try {
    const raw = kvGet(STATE_KEY);
    return raw ? (JSON.parse(raw) as NativeVaultState) : {};
  } catch {
    return {};
  }
}

function saveNativeVaultState(state: NativeVaultState): void {
  try {
    kvSet(STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

let vaultLock: Promise<unknown> = Promise.resolve();

function withVaultLock<T>(task: () => Promise<T>): Promise<T> {
  const next = vaultLock.then(task, task);
  vaultLock = next.catch(() => {});
  return next;
}

export type NativeVaultProgress = (info: { percent: number; detail: string }) => void;

export type NativeVaultBackupResult = {
  status: "ok" | "skipped" | "anomaly";
  writtenSources: number;
  writtenMedia: number;
  totalBytes: number;
  totalRecords: number;
  error?: string;
};

/** 仅用轻量检查判断当前本地是否已有核心用户数据（用于自动保护与空库自愈探测） */
export function hasLocalCoreUserData(): boolean {
  try {
    const charsRaw = kvGet("ai_phone_characters_v1");
    const apisRaw = kvGet("ai_phone_api_configs_v1");
    const chars = charsRaw ? (JSON.parse(charsRaw) as unknown[]) : [];
    const apis = apisRaw ? (JSON.parse(apisRaw) as unknown[]) : [];
    return (Array.isArray(chars) && chars.length > 0) || (Array.isArray(apis) && apis.length > 0);
  } catch {
    return false;
  }
}

export function isVaultRecoveryPending(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as unknown as { __floatVaultRecoveryPending?: boolean }).__floatVaultRecoveryPending);
}

export function setVaultRecoveryPending(pending: boolean): void {
  if (typeof window === "undefined") return;
  (window as unknown as { __floatVaultRecoveryPending?: boolean }).__floatVaultRecoveryPending = pending;
}

/**
 * 把与云端备份完全一致的全部 11 个模块与多媒体二进制文件，流式增量写入安卓私有目录。
 */
export function runNativeVaultBackup(options: {
  force?: boolean;
  yieldToUi?: boolean;
  onProgress?: NativeVaultProgress;
} = {}): Promise<NativeVaultBackupResult> {
  return withVaultLock(async () => {
    const bridge = getBridge();
    if (!bridge || !isNativeVaultAvailable()) {
      throw new Error("当前环境不支持安卓本地保险箱");
    }
    const onProgress = options.onProgress ?? (() => {});
    const shouldYield = Boolean(options.yieldToUi);
    const yieldFrame = () => (shouldYield
      ? new Promise<void>((resolve) => setTimeout(resolve, 12))
      : Promise.resolve());
    const state = loadNativeVaultState();

    if (!bridge.vaultBeginWrite!()) {
      throw new Error("无法初始化本地保险箱写入目录");
    }

    const modules = getBackupModules();
    const totalSources = Math.max(1, modules.reduce((s, m) => s + m.sources.length, 0));
    let completedSources = 0;
    let writtenSources = 0;
    let writtenMedia = 0;
    let totalBytes = 0;
    let totalRecords = 0;
    let hasCredentials = false;

    const moduleHashes: string[] = [];
    const manifestModules: NativeVaultModuleEntry[] = [];
    const allMediaRefs = new Set<string>();

    const writeSourceJson = async (sourceKey: string, json: string) => {
      if (bridge.vaultHasSource?.(sourceKey)) return false;
      const handle = bridge.vaultBeginSourceWrite!(sourceKey);
      if (!handle) throw new Error(`保险箱打开写入失败：${sourceKey}`);
      for (let off = 0; off < json.length; off += SOURCE_CHUNK_CHARS) {
        const ok = bridge.vaultAppendSourceChunk!(handle, json.slice(off, off + SOURCE_CHUNK_CHARS));
        if (!ok) throw new Error(`保险箱写入分片失败：${sourceKey}`);
        if (shouldYield) await yieldFrame();
      }
      if (!bridge.vaultFinishSourceWrite!(handle)) {
        throw new Error(`保险箱提交分片失败：${sourceKey}`);
      }
      return true;
    };

    const writeMediaBlob = async (ref: string, blob: Blob) => {
      if (bridge.vaultHasMedia?.(ref)) return false;
      if (!bridge.vaultBeginMediaWrite!(ref)) throw new Error(`保险箱写入媒体失败：${ref}`);
      for (let off = 0; off < blob.size; off += MEDIA_CHUNK_BYTES) {
        const slice = blob.slice(off, Math.min(blob.size, off + MEDIA_CHUNK_BYTES));
        const bytes = new Uint8Array(await slice.arrayBuffer());
        const ok = bridge.vaultAppendMediaChunk!(ref, uint8ToBase64(bytes));
        if (!ok) throw new Error(`保险箱写入媒体分片失败：${ref}`);
        if (shouldYield) await yieldFrame();
      }
      if (!bridge.vaultFinishMediaWrite!(ref)) {
        throw new Error(`保险箱提交媒体失败：${ref}`);
      }
      return true;
    };

    for (const dataModule of modules) {
      const sourceEntries: NativeVaultSourceEntry[] = [];
      const sourceHashes: string[] = [];
      let moduleBytes = 0;
      let moduleRecords = 0;

      for (let sourceIndex = 0; sourceIndex < dataModule.sources.length; sourceIndex += 1) {
        const sourceLabel = dataModule.sources[sourceIndex].label ?? `数据源 ${sourceIndex + 1}`;
        const spanStart = 2 + (completedSources / totalSources) * 90;
        onProgress({ percent: spanStart, detail: `读取 ${dataModule.label} · ${sourceLabel}…` });

        const collector = createMediaCollector();
        const built = await buildSingleSourcePayload(dataModule, sourceIndex, { excludeMedia: false }, collector);
        if (built.warnings.length > 0 && dataModule.critical) {
          throw new Error(built.warnings.join("；"));
        }

        let json: string | null = JSON.stringify(built.payload);
        built.payload = null as unknown as ModulePayload;
        const hash = await sha256TextHex(json);
        const sourceKey = `${dataModule.id}__${String(sourceIndex).padStart(3, "0")}__${hash}`;
        const mediaBytes = Array.from(collector.media.values()).reduce((sum, b) => sum + b.size, 0);
        const bytes = utf8Bytes(json) + mediaBytes;

        if (await writeSourceJson(sourceKey, json)) {
          writtenSources += 1;
        }
        json = null;

        const mediaRefs = Array.from(collector.media.keys());
        for (let mIdx = 0; mIdx < mediaRefs.length; mIdx += 1) {
          const ref = mediaRefs[mIdx];
          allMediaRefs.add(ref);
          const blob = collector.media.get(ref)!;
          if (await writeMediaBlob(ref, blob)) {
            writtenMedia += 1;
          }
          if (shouldYield && (mIdx + 1) % 4 === 0) {
            await yieldFrame();
          }
        }
        collector.media.clear();
        if (shouldYield) await yieldFrame();

        sourceEntries.push({
          index: sourceIndex,
          label: sourceLabel,
          records: built.records,
          bytes,
          hash,
          sourceKey,
          mediaRefs,
        });
        sourceHashes.push(`${sourceIndex}:${hash}`);
        moduleBytes += bytes;
        moduleRecords += built.records;
        completedSources += 1;
      }

      // 云端连接凭据一并存进本地保险箱的 settings 模块下，全空重建时可直接带回云端配置
      if (dataModule.id === CLOUD_CREDENTIAL_MODULE) {
        const credSource = await exportSource(CLOUD_CREDENTIAL_SOURCE);
        const credRecords = countSourceRecords(credSource);
        if (credRecords > 0) {
          hasCredentials = true;
          const credPayload: ModulePayload = { moduleId: CLOUD_CREDENTIAL_MODULE, sources: [credSource] };
          const credJson = JSON.stringify(credPayload);
          const credHash = await sha256TextHex(credJson);
          const credKey = `${CLOUD_CREDENTIAL_MODULE}__${String(CLOUD_CREDENTIAL_SOURCE_INDEX).padStart(3, "0")}__${credHash}`;
          const credBytes = utf8Bytes(credJson);
          if (await writeSourceJson(credKey, credJson)) writtenSources += 1;
          sourceEntries.push({
            index: CLOUD_CREDENTIAL_SOURCE_INDEX,
            label: "云服务连接信息",
            records: credRecords,
            bytes: credBytes,
            hash: credHash,
            sourceKey: credKey,
            mediaRefs: [],
          });
          sourceHashes.push(`${CLOUD_CREDENTIAL_SOURCE_INDEX}:${credHash}`);
          moduleBytes += credBytes;
          moduleRecords += credRecords;
        }
      }

      const modHash = await sha256TextHex(sourceHashes.join("|"));
      moduleHashes.push(`${dataModule.id}:${modHash}`);
      manifestModules.push({
        id: dataModule.id,
        label: dataModule.label,
        critical: Boolean(dataModule.critical),
        records: moduleRecords,
        bytes: moduleBytes,
        hash: modHash,
        sources: sourceEntries,
      });
      totalBytes += moduleBytes;
      totalRecords += moduleRecords;
    }

    const combinedHash = await sha256TextHex(moduleHashes.join("|"));
    if (!options.force && state.lastCombinedHash === combinedHash && writtenSources === 0 && writtenMedia === 0) {
      saveNativeVaultState({
        ...state,
        lastCheckedAt: new Date().toISOString(),
        lastResult: "skipped",
        lastError: undefined,
      });
      onProgress({ percent: 100, detail: "数据无变化，已跳过" });
      return { status: "skipped", writtenSources: 0, writtenMedia: 0, totalBytes, totalRecords };
    }

    onProgress({ percent: 96, detail: "提交保险箱清单…" });
    const createdAt = new Date().toISOString();
    const manifest: NativeVaultManifest = {
      format: "ai-phone-native-vault",
      version: 1,
      createdAt,
      origin: typeof window !== "undefined" ? window.location.origin : "",
      totalBytes,
      totalRecords,
      combinedHash,
      hasCredentials,
      modules: manifestModules,
      mediaRefs: Array.from(allMediaRefs),
    };

    const commitRes = JSON.parse(
      bridge.vaultCommitManifest!(JSON.stringify(manifest), Boolean(options.force)),
    ) as { ok?: boolean; anomaly?: boolean; error?: string };

    if (!commitRes.ok) {
      if (commitRes.anomaly) {
        saveNativeVaultState({
          ...state,
          lastCheckedAt: createdAt,
          lastResult: "anomaly",
          lastError: commitRes.error,
        });
        return {
          status: "anomaly",
          writtenSources,
          writtenMedia,
          totalBytes,
          totalRecords,
          error: commitRes.error,
        };
      }
      throw new Error(commitRes.error || "保险箱提交失败");
    }

    saveNativeVaultState({
      lastCreatedAt: createdAt,
      lastCheckedAt: createdAt,
      lastCombinedHash: combinedHash,
      lastTotalBytes: totalBytes,
      lastTotalRecords: totalRecords,
      lastResult: "ok",
      lastError: undefined,
    });
    onProgress({ percent: 100, detail: "完成" });
    return { status: "ok", writtenSources, writtenMedia, totalBytes, totalRecords };
  });
}

/**
 * 从手机原生保险箱流式还原全部 11 个模块与所有多媒体文件。
 */
export function restoreFromNativeVault(onProgress?: NativeVaultProgress): Promise<ImportResult> {
  return withVaultLock(async () => {
    invalidateRuntimeCachesAfterDataChange();
    const bridge = getBridge();
    if (!bridge || !isNativeVaultAvailable()) {
      throw new Error("当前环境不支持安卓本地保险箱");
    }
    const rawManifest = bridge.vaultReadManifestJson!();
    if (!rawManifest) {
      throw new Error("手机本地保险箱里还没有可用备份");
    }
    const manifest = JSON.parse(rawManifest) as NativeVaultManifest;
    if (manifest.format !== "ai-phone-native-vault" || !Array.isArray(manifest.modules)) {
      throw new Error("本地保险箱清单格式异常");
    }

    const total: ImportResult = { added: 0, skipped: 0, overwritten: 0, errors: [] };
    const invalidMedia = new Set<string>();

    const resolver: MediaResolver = async (ref: string) => {
      if (invalidMedia.has(ref)) return null;
      const handle = bridge.vaultReadMediaOpen!(ref);
      if (!handle) {
        invalidMedia.add(ref);
        return null;
      }
      const parts: BlobPart[] = [];
      try {
        while (true) {
          const b64Chunk = bridge.vaultReadMediaChunk!(handle, MEDIA_CHUNK_BYTES);
          if (!b64Chunk) break;
          parts.push(base64ToUint8(b64Chunk) as unknown as BlobPart);
        }
      } finally {
        bridge.vaultReadMediaClose!(handle);
      }
      const blob = new Blob(parts, { type: "application/octet-stream" });
      if ((await sha256BlobHex(blob)) !== ref) {
        invalidMedia.add(ref);
        return null;
      }
      return blob;
    };

    const allSources = manifest.modules.flatMap((mod) =>
      (mod.sources ?? []).map((src) => ({ modLabel: mod.label, src })),
    );
    const count = Math.max(1, allSources.length);

    let lastProgressAt = 0;
    for (let idx = 0; idx < allSources.length; idx += 1) {
      const { modLabel, src } = allSources[idx];
      const basePercent = (idx / count) * 95;
      const spanPercent = 95 / count;
      onProgress?.({
        percent: Math.round(basePercent),
        detail: `恢复 ${modLabel} · ${src.label}…`,
      });
      lastProgressAt = Date.now();
      const handle = bridge.vaultReadSourceOpen!(src.sourceKey);
      if (!handle) {
        total.errors.push(`${modLabel} · ${src.label}: 本地保险箱分片缺失`);
        continue;
      }
      const chunks: string[] = [];
      try {
        while (true) {
          const c = bridge.vaultReadSourceChunk!(handle, SOURCE_CHUNK_CHARS);
          if (!c) break;
          chunks.push(c);
        }
      } finally {
        bridge.vaultReadSourceClose!(handle);
      }
      const jsonStr = chunks.join("");
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        total.errors.push(`${modLabel} · ${src.label}: 数据损坏`);
        continue;
      }
      if (!isModulePayload(parsed)) {
        total.errors.push(`${modLabel} · ${src.label}: 结构异常`);
        continue;
      }
      const subCount = Math.max(1, parsed.sources.length);
      for (let sIdx = 0; sIdx < parsed.sources.length; sIdx += 1) {
        const sourcePayload = parsed.sources[sIdx];
        const res = await importSource(sourcePayload, true, resolver, (done, tot) => {
          const now = Date.now();
          if (done < tot && now - lastProgressAt < 100) return;
          lastProgressAt = now;
          const innerFrac = tot > 0 ? (sIdx + done / tot) / subCount : (sIdx + 1) / subCount;
          onProgress?.({
            percent: Math.min(95, Math.round(basePercent + innerFrac * spanPercent)),
            detail: `恢复 ${modLabel} · ${src.label}（${done}/${tot}）`,
          });
        });
        total.added += res.added;
        total.skipped += res.skipped;
        total.overwritten += res.overwritten;
        total.errors.push(...res.errors);
      }
    }

    if (invalidMedia.size > 0) {
      total.errors.push(`${invalidMedia.size} 个本地媒体文件校验失败`);
    }
    invalidateRuntimeCachesAfterDataChange();
    onProgress?.({ percent: 100, detail: "恢复完成" });
    return total;
  });
}
