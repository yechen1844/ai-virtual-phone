"use client";

import { useEffect } from "react";
import { hydrateChatStorage } from "@/lib/chat-storage";
import { hydrateKvDb } from "@/lib/kv-db";
import {
  getNativeVaultSummary,
  hasLocalCoreUserData,
  isNativeVaultAvailable,
  isVaultRecoveryPending,
  loadNativeVaultState,
  runNativeVaultBackup,
} from "@/lib/native-vault/engine";
import { hydrateSettingsDb } from "@/lib/settings-db";

let nativeVaultRunning = false;
const INITIAL_IDLE_CHECK_MS = 90_000;
const AUTO_CHECK_INTERVAL_MS = 15 * 60_000;
const MIN_RUN_GAP_MS = 10 * 60_000;
const BG_HIDE_MIN_GAP_MS = 3 * 60_000;

/**
 * 安卓壳全量本地保险箱后台定时维护器：
 * 避开开屏黄金交互期并在闲时/切后台时分片执行增量检测，
 * 脱离 WebView 缓存目录保存到原生 filesDir，防止系统更新或回收导致全库归零。
 */
export function NativeVaultScheduler() {
  useEffect(() => {
    if (!isNativeVaultAvailable()) return;
    let cancelled = false;
    let ready = false;
    let idleCallbackId: number | null = null;

    void Promise.all([
      hydrateKvDb(),
      hydrateChatStorage(),
      hydrateSettingsDb(),
    ]).then(() => {
      ready = true;
    }).catch(() => {});

    const runBackupNow = (minGapMs: number) => {
      if (cancelled || !ready || nativeVaultRunning) return;
      if (isVaultRecoveryPending() || !hasLocalCoreUserData()) return;

      const state = loadNativeVaultState();
      const summary = getNativeVaultSummary();
      const lastOk = state.lastCreatedAt ? Date.parse(state.lastCreatedAt) : 0;
      const lastChk = state.lastCheckedAt ? Date.parse(state.lastCheckedAt) : 0;
      const lastSummary = summary.createdAt ? Date.parse(summary.createdAt) : 0;
      const latest = Math.max(
        Number.isFinite(lastOk) ? lastOk : 0,
        Number.isFinite(lastChk) ? lastChk : 0,
        Number.isFinite(lastSummary) ? lastSummary : 0,
      );
      if (latest > 0 && Date.now() - latest < minGapMs) return;

      nativeVaultRunning = true;
      void runNativeVaultBackup({ yieldToUi: true })
        .catch((err) => {
          console.warn("[NativeVault] auto backup failed:", err);
        })
        .finally(() => {
          nativeVaultRunning = false;
        });
    };

    const triggerWhenIdle = (minGapMs: number) => {
      if (cancelled || !ready || nativeVaultRunning) return;
      if (typeof window.requestIdleCallback === "function") {
        if (idleCallbackId !== null && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleCallbackId);
        }
        idleCallbackId = window.requestIdleCallback(() => {
          idleCallbackId = null;
          runBackupNow(minGapMs);
        }, { timeout: 5000 });
      } else {
        runBackupNow(minGapMs);
      }
    };

    const initialTimer = window.setTimeout(() => triggerWhenIdle(MIN_RUN_GAP_MS), INITIAL_IDLE_CHECK_MS);
    const interval = window.setInterval(() => triggerWhenIdle(AUTO_CHECK_INTERVAL_MS), AUTO_CHECK_INTERVAL_MS);
    const onVisChange = () => {
      if (document.visibilityState === "hidden") {
        // 切后台时不再卡住前台体验，可直接检查是否需要补充快照
        runBackupNow(BG_HIDE_MIN_GAP_MS);
      }
    };
    document.addEventListener("visibilitychange", onVisChange);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      if (idleCallbackId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleCallbackId);
      }
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, []);

  return null;
}
