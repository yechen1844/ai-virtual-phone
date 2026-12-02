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
} from "@/lib/chat-storage";
import {
  handleFloatIndulgenceTimeout,
  handleFloatPetDirectChat,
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
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    let wakeChangeTimer: ReturnType<typeof setTimeout> | null = null;

    const clearBgTimers = () => {
      if (wakeChangeTimer) {
        clearTimeout(wakeChangeTimer);
        wakeChangeTimer = null;
      }
    };

    const flushAllToNative = async () => {
      if (historyTimer) {
        clearTimeout(historyTimer);
        historyTimer = null;
      }
      clearBgTimers();
      await syncPetHistoryToNative();
      await syncTimedWakesToNative();
    };

    // 前台聊天冒泡时仅轻量同步桌宠最近 16 条气泡；后台大包推迟到切出后台/配置变更时再刷，彻底避免发完消息卡顿
    const schedulePetHistorySync = () => {
      if (historyTimer) clearTimeout(historyTimer);
      historyTimer = setTimeout(() => {
        historyTimer = null;
        if (active) {
          void syncPetHistoryToNative();
        }
      }, 320);
    };

    const syncAll = async () => {
      syncCompanionConfigToNative();
      await reconcileNativeDeliveredWakes();
      await syncTimedWakesToNative();
      await syncPetHistoryToNative();
      window.dispatchEvent(new CustomEvent("float-resume-sync"));
    };

    Promise.all([
      hydrateKvDb(),
      hydrateChatStorage(),
      hydrateSettingsDb(),
    ]).then(() => {
      if (!active) return;
      void syncAll();
    });

    const onTimedWakesChanged = () => {
      if (wakeChangeTimer) clearTimeout(wakeChangeTimer);
      wakeChangeTimer = setTimeout(() => {
        wakeChangeTimer = null;
        if (active) void syncTimedWakesToNative();
      }, 200);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        void flushAllToNative();
      } else {
        void syncAll();
      }
    };

    const onPetConfigChanged = () => {
      if (historyTimer) {
        clearTimeout(historyTimer);
        historyTimer = null;
      }
      void syncPetHistoryToNative();
      onTimedWakesChanged();
    };
    window.addEventListener("float-timed-wakes-changed", onTimedWakesChanged);
    window.addEventListener("float-schedule-notes-changed", onTimedWakesChanged);
    window.addEventListener("followup-message-saved", schedulePetHistorySync);
    window.addEventListener("followup-fired", onTimedWakesChanged);
    window.addEventListener("float-pet-config-changed", onPetConfigChanged);
    window.addEventListener(CHAT_MESSAGE_PUSHED_EVENT, schedulePetHistorySync);
    window.addEventListener(CHAT_MESSAGES_DELETED_EVENT, schedulePetHistorySync);
    window.addEventListener(CHAT_RESPONSE_BATCH_REPLACED_EVENT, schedulePetHistorySync);
    window.addEventListener("chat-messages-updated", schedulePetHistorySync);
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
      if (historyTimer) clearTimeout(historyTimer);
      clearBgTimers();
      window.removeEventListener("float-timed-wakes-changed", onTimedWakesChanged);
      window.removeEventListener("float-schedule-notes-changed", onTimedWakesChanged);
      window.removeEventListener("followup-message-saved", schedulePetHistorySync);
      window.removeEventListener("followup-fired", onTimedWakesChanged);
      window.removeEventListener("float-pet-config-changed", onPetConfigChanged);
      window.removeEventListener(CHAT_MESSAGE_PUSHED_EVENT, schedulePetHistorySync);
      window.removeEventListener(CHAT_MESSAGES_DELETED_EVENT, schedulePetHistorySync);
      window.removeEventListener(CHAT_RESPONSE_BATCH_REPLACED_EVENT, schedulePetHistorySync);
      window.removeEventListener("chat-messages-updated", schedulePetHistorySync);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return null;
}
