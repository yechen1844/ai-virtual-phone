"use client";

import { useEffect } from "react";
import { hydrateKvDb } from "@/lib/kv-db";
import { hydrateSettingsDb } from "@/lib/settings-db";
import { syncCompanionConfigToNative } from "@/lib/float-companion";
import {
  CHAT_MESSAGES_DELETED_EVENT,
  CHAT_MESSAGE_PUSHED_EVENT,
  CHAT_RESPONSE_BATCH_REPLACED_EVENT,
  hydrateChatStorage,
  type ChatMessage,
} from "@/lib/chat-storage";
import { bgSetTimeout } from "@/lib/bg-timer";
import {
  handleFloatIndulgenceTimeout,
  handleFloatPetDirectChat,
  isReconcilingNativeWakesActive,
  notifyNativeMainChatMessageSaved,
  pollSchedules,
  reconcileNativeDeliveredWakes,
  syncPetHistoryToNative,
  syncTimedWakesToNative,
} from "@/lib/follow-up-service";

/**
 * 身旁 × 桌宠原生调度器：
 *  - 启动时将本地规则、桌宠设置、定时提醒与活跃 API 同步给 Android 原生层
 *  - 实时监听主聊天增删改事件与前后台切换，保证桌宠气泡与主聊天室双向实时一致
 *  - 切回前台时第一时间合并原生后台已发送的消息（防重复去重）
 *  - 接收桌宠迷你直聊消息 (__onFloatPetChatSend) 与沉溺超时通知 (__onFloatIndulgenceTimeout)
 */
export function FloatCompanionScheduler() {
  useEffect(() => {
    let active = true;
    let cancelHistoryTimer: (() => void) | null = null;
    let cancelWakeChangeTimer: (() => void) | null = null;
    let cancelBgBundleTimer: (() => void) | null = null;

    const clearBgTimers = () => {
      if (cancelWakeChangeTimer) {
        cancelWakeChangeTimer();
        cancelWakeChangeTimer = null;
      }
      if (cancelBgBundleTimer) {
        cancelBgBundleTimer();
        cancelBgBundleTimer = null;
      }
    };

    // 水合 Promise：所有同步前都必须等它完成，否则会在聊天存储为空时把原生队列消费掉
    const hydrationReady = Promise.all([
      hydrateKvDb(),
      hydrateChatStorage(),
      hydrateSettingsDb(),
    ]).catch(() => undefined);

    const flushAllToNative = async () => {
      await hydrationReady;
      if (!active) return;
      if (cancelHistoryTimer) {
        cancelHistoryTimer();
        cancelHistoryTimer = null;
      }
      clearBgTimers();
      await syncPetHistoryToNative();
      await syncTimedWakesToNative();
    };

    // 前台聊天冒泡时：轻量化同步桌宠最近 16 条气泡；后台包改用 2500ms 合并防抖（多条 800ms 连发气泡只重编译一次，
    // 切后台会由 flushAllToNative 立即刷出），并跳过原生合流期间的事件，避免在 user/assistant 之间抢跑重编译。
    const schedulePetHistorySync = () => {
      if (cancelHistoryTimer) cancelHistoryTimer();
      cancelHistoryTimer = bgSetTimeout(() => {
        cancelHistoryTimer = null;
        if (active) {
          void syncPetHistoryToNative();
        }
      }, 320);
    };

    const scheduleBgBundleSync = () => {
      if (isReconcilingNativeWakesActive()) return;
      if (cancelBgBundleTimer) cancelBgBundleTimer();
      cancelBgBundleTimer = bgSetTimeout(() => {
        cancelBgBundleTimer = null;
        if (active && !isReconcilingNativeWakesActive()) {
          void syncTimedWakesToNative({ skipReconcile: true });
        }
      }, 2500);
    };

    const onChatMessagePushed = (e: Event) => {
      const msg = (e as CustomEvent<{ message?: ChatMessage }>).detail?.message;
      notifyNativeMainChatMessageSaved(msg);
      schedulePetHistorySync();
      scheduleBgBundleSync();
    };

    const onChatStoreMutated = () => {
      schedulePetHistorySync();
      scheduleBgBundleSync();
    };

    const syncAll = async () => {
      await hydrationReady;
      if (!active) return;
      syncCompanionConfigToNative();
      await reconcileNativeDeliveredWakes();
      await syncTimedWakesToNative();
      await syncPetHistoryToNative();
      window.dispatchEvent(new CustomEvent("float-resume-sync"));
    };

    void hydrationReady.then(() => {
      if (!active) return;
      void syncAll();
    });

    const onTimedWakesChanged = () => {
      if (cancelWakeChangeTimer) cancelWakeChangeTimer();
      cancelWakeChangeTimer = bgSetTimeout(() => {
        cancelWakeChangeTimer = null;
        if (active) void syncTimedWakesToNative();
      }, 50);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        void flushAllToNative();
      } else {
        void syncAll();
      }
    };

    const onPetConfigChanged = () => {
      if (cancelHistoryTimer) {
        cancelHistoryTimer();
        cancelHistoryTimer = null;
      }
      void syncPetHistoryToNative();
      onTimedWakesChanged();
    };
    window.addEventListener("float-timed-wakes-changed", onTimedWakesChanged);
    window.addEventListener("float-schedule-notes-changed", onTimedWakesChanged);
    window.addEventListener("followup-message-saved", onChatStoreMutated);
    window.addEventListener("followup-fired", onTimedWakesChanged);
    window.addEventListener("float-pet-config-changed", onPetConfigChanged);
    window.addEventListener(CHAT_MESSAGE_PUSHED_EVENT, onChatMessagePushed);
    window.addEventListener(CHAT_MESSAGES_DELETED_EVENT, onChatStoreMutated);
    window.addEventListener(CHAT_RESPONSE_BATCH_REPLACED_EVENT, onChatStoreMutated);
    window.addEventListener("chat-messages-updated", onChatStoreMutated);
    document.addEventListener("visibilitychange", onVisibilityChange);

    window.__onFloatPauseSync = () => {
      void flushAllToNative();
    };

    window.__onFloatResumeSync = () => {
      void syncAll();
    };

    window.__onFloatNativeTick = () => {
      try {
        pollSchedules();
      } catch (e) {
        console.warn("[FloatCompanionScheduler] pollSchedules error:", e);
      }
    };

    window.__onFloatPetChatSend = (userText: string, includeScreen: boolean) => {
      void handleFloatPetDirectChat(userText, includeScreen);
    };

    window.__onFloatIndulgenceTimeout = (appLabel: string, stayMinutes: number) => {
      void handleFloatIndulgenceTimeout(appLabel, stayMinutes);
    };

    return () => {
      active = false;
      if (cancelHistoryTimer) cancelHistoryTimer();
      clearBgTimers();
      window.removeEventListener("float-timed-wakes-changed", onTimedWakesChanged);
      window.removeEventListener("float-schedule-notes-changed", onTimedWakesChanged);
      window.removeEventListener("followup-message-saved", onChatStoreMutated);
      window.removeEventListener("followup-fired", onTimedWakesChanged);
      window.removeEventListener("float-pet-config-changed", onPetConfigChanged);
      window.removeEventListener(CHAT_MESSAGE_PUSHED_EVENT, onChatMessagePushed);
      window.removeEventListener(CHAT_MESSAGES_DELETED_EVENT, onChatStoreMutated);
      window.removeEventListener(CHAT_RESPONSE_BATCH_REPLACED_EVENT, onChatStoreMutated);
      window.removeEventListener("chat-messages-updated", onChatStoreMutated);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return null;
}
