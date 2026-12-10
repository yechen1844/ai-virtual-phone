// lib/runtime-diagnostics.ts
// 运行时状态自检：把「生成中」相关的几处状态集中读出来，便于出现
// 「回复不显示 / 一直提示正在回复 / 时好时坏」时定位到底是哪一处卡住。
// 同时提供强制复位，避免每次都要重启 App。

import { getKvHydrationError, isKvHydrated, kvGet, kvKeysWithPrefix, kvRemove } from "./kv-db";
import { isChatStorageHydrated, loadChatSessions } from "./chat-storage";
import { chatDb } from "./chat-db";
import {
    hasNativePendingDeliveredWakes,
    isFloatCompanionNativeAvailable,
    isNativeBackgroundGenerating,
    isNativeBackgroundTakingOver,
} from "./float-companion";

/** 与 chat-room.tsx 里的生成锁前缀、TTL 保持一致 */
export const GENERATION_LOCK_PREFIX = "chat-generating:";
const GENERATION_LOCK_TTL_MS = 5 * 60 * 1000;

export type GenerationLockInfo = {
    sessionId: string;
    startedAt: number;
    ageMs: number;
    expired: boolean;
};

export type RuntimeDiagnostics = {
    /** 本地键值库是否已水合（未水合时读到的都是空/旧值） */
    kvHydrated: boolean;
    kvError: string | null;
    /** 聊天存储（消息/会话内存缓存）是否已从数据库载入 */
    chatHydrated: boolean;
    sessionCount: number;
    /** 数据库连接是否正常打开 */
    dbOpen: boolean;
    /** 本地「正在生成」锁（5 分钟自动过期） */
    generationLocks: GenerationLockInfo[];
    /** 内存里仍在跟踪的生成轮所属会话（只在正常结束时清除） */
    memoryRuns: string[];
    /** 正在合流原生后台消息（为 true 时轮询会整体暂停） */
    reconcilingNative: boolean;
    nativeAvailable: boolean;
    nativeGenerating: boolean;
    nativePendingWakes: boolean;
    /** 页面当前是否被判定为后台（WebView 冻结/切后台） */
    pageHidden: boolean;
    /** 是否由原生接管后台（页面隐藏时 Web 端轮询让位给原生） */
    nativeTakingOver: boolean;
};

declare global {
    interface Window {
        /** chat-room 挂载时注册：返回内存里仍在跟踪的生成会话 id */
        __floatRuntimeProbe?: () => { activeRunSessions: string[] };
        /** chat-room 挂载时注册：强制清空内存生成记录，返回清掉的数量 */
        __floatResetGenerations?: () => number;
        /** follow-up-service 注册：返回是否正在合流原生消息 */
        __floatRuntimeProbeReconcile?: () => boolean;
        /** follow-up-service 注册：强制结束合流状态 */
        __floatResetReconcile?: () => void;
    }
}

export function collectRuntimeDiagnostics(): RuntimeDiagnostics {
    const now = Date.now();
    const generationLocks: GenerationLockInfo[] = [];
    try {
        for (const key of kvKeysWithPrefix(GENERATION_LOCK_PREFIX)) {
            const sessionId = key.slice(GENERATION_LOCK_PREFIX.length);
            let startedAt = 0;
            try {
                startedAt = Number((JSON.parse(kvGet(key) || "{}") as { startedAt?: number })?.startedAt) || 0;
            } catch {
                startedAt = 0;
            }
            const ageMs = startedAt > 0 ? now - startedAt : 0;
            generationLocks.push({
                sessionId,
                startedAt,
                ageMs,
                expired: startedAt <= 0 || ageMs > GENERATION_LOCK_TTL_MS,
            });
        }
    } catch { /* 读取失败按无锁处理 */ }

    let memoryRuns: string[] = [];
    try {
        memoryRuns = window.__floatRuntimeProbe?.()?.activeRunSessions ?? [];
    } catch { /* ignore */ }

    let reconcilingNative = false;
    try {
        reconcilingNative = window.__floatRuntimeProbeReconcile?.() === true;
    } catch { /* ignore */ }

    let kvError: string | null = null;
    try {
        const err = getKvHydrationError();
        if (err) kvError = err instanceof Error ? err.message : String(err);
    } catch { /* ignore */ }

    return {
        kvHydrated: isKvHydrated(),
        kvError,
        chatHydrated: isChatStorageHydrated(),
        sessionCount: (() => {
            try { return loadChatSessions().length; } catch { return 0; }
        })(),
        dbOpen: (() => {
            try { return chatDb.isOpen(); } catch { return false; }
        })(),
        generationLocks,
        memoryRuns,
        reconcilingNative,
        nativeAvailable: isFloatCompanionNativeAvailable(),
        nativeGenerating: isNativeBackgroundGenerating(),
        nativePendingWakes: hasNativePendingDeliveredWakes(),
        pageHidden: typeof document !== "undefined" ? document.hidden : false,
        nativeTakingOver: (() => {
            try { return isNativeBackgroundTakingOver(); } catch { return false; }
        })(),
    };
}

/** 强制复位：清掉所有卡住的「正在生成」状态，不需要重启 App。 */
export function resetRuntimeState(): { clearedLocks: number; clearedRuns: number } {
    let clearedLocks = 0;
    try {
        for (const key of kvKeysWithPrefix(GENERATION_LOCK_PREFIX)) {
            kvRemove(key);
            clearedLocks += 1;
        }
    } catch { /* ignore */ }

    let clearedRuns = 0;
    try {
        clearedRuns = window.__floatResetGenerations?.() ?? 0;
    } catch { /* ignore */ }

    try {
        window.__floatResetReconcile?.();
    } catch { /* ignore */ }

    return { clearedLocks, clearedRuns };
}
