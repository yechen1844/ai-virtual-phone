// lib/float-companion.ts
// Float × 身旁（FloatCompanion）前端数据中心与原生 JS 桥封装

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { splitBilingualText } from "./bilingual-text";

export interface InstalledAppInfo {
  name: string;
  packageName: string;
  icon?: string;
}

export interface IndulgenceAppRule {
  packageName: string;
  name: string;
  limitMinutes: number;
  forceReturn: boolean;
}

export interface QuietScheduleRule {
  id: string;
  label: string;
  days: number[]; // 1..7 (周一..周日)
  start: string;  // "08:00"
  end: string;    // "12:00"
  enabled: boolean;
}

export interface FloatCompanionRules {
  indulgenceApps: IndulgenceAppRule[];
  privacyPackages: string[];
  returnTargetPackage: string;
  cooldownMinutes: number;
  quietSchedules: QuietScheduleRule[];
}

export interface FloatPetConfig {
  enabled: boolean;
  charId: string;
  charName: string;
  avatarBase64?: string;
  allowVision: boolean;
  proactiveEnabled: boolean;
  proactiveIntervalMinutes: number;
}

export interface RealPhoneState {
  accessibilityReady: boolean;
  pausedReading: boolean;
  manualClassMute: boolean;
  inQuietPeriod: boolean;
  currentPackage: string;
  currentAppName: string;
  staySeconds: number;
  isPrivacyApp: boolean;
  screenText: string;
  battery: number;
  charging: boolean;
  screenOn: boolean;
  /** 屏幕熄灭或锁屏都算"息屏"（没有在用手机） */
  screenIdle?: boolean;
  /** 已息屏秒数；亮屏时为 0，无有效起点时也为 0 */
  screenOffSeconds?: number;
  /** 人此刻就在 Float 里（无障碍看不到自己，靠 Activity 前台标记补齐） */
  floatForeground?: boolean;
  hasFloatingApp?: boolean;
  floatingApps?: Array<{
    packageName: string;
    name: string;
    staySeconds: number;
    isPrivacyApp?: boolean;
  }>;
  bypassTodayTotal?: number;
  activeLockBypasses?: Array<{
    packageName: string;
    name: string;
    sessionCount: number;
    unlockAt: number;
  }>;
  keepAliveRunning: boolean;
  mediaSessionActive: boolean;
  noAudioKeepAlive?: boolean;
  exactAlarmGranted?: boolean;
  usageStatsGranted?: boolean;
  stepPermissionGranted?: boolean;
  todaySteps?: number;
  todayStepsDelta?: number;
}

export interface AppUsageEntry {
  name: string;
  packageName: string;
  minutes: number;
}

export interface TodayAppUsageResult {
  ok: boolean;
  error?: string;
  totalMinutes: number;
  apps: AppUsageEntry[];
}

export interface TodayStepsResult {
  ok: boolean;
  error?: string;
  steps: number;
  supported: boolean;
}

export interface SetAlarmResult {
  ok: boolean;
  error?: string;
  message?: string;
}

export interface CompanionActionLog {
  id: string;
  time: string;
  type: "peek" | "pet_chat" | "timeout" | "lock" | "unlock" | "call" | "return" | "usage" | "steps" | "alarm";
  summary: string;
}

export interface AppLockItem {
  packageName: string;
  unlockAt: number;
  reason: string;
}

interface NativeFloatCompanion {
  isAccessibilityEnabled(): boolean;
  openAccessibilitySettings(): void;
  canDrawOverlays(): boolean;
  openOverlaySettings(): void;
  isIgnoringBatteryOptimizations(): boolean;
  requestIgnoreBatteryOptimization(): void;
  canScheduleExactAlarms?(): boolean;
  openExactAlarmSettings?(): void;
  isNoAudioKeepAlive?(): boolean;
  setNoAudioKeepAlive?(enabled: boolean): void;
  hasUsageStatsPermission?(): boolean;
  openUsageAccessSettings?(): void;
  getTodayAppUsageJson?(): string;
  hasStepPermission?(): boolean;
  requestStepPermission?(): void;
  getTodayStepsJson?(): string;
  setPhoneAlarmJson?(hour: number, minutes: number, label: string, daysJson: string): string;
  getPhoneStateJson(refreshText?: boolean): string;
  getInstalledAppsJson(includeIcons: boolean): string;
  takeScreenshotAsync(callbackId: string): void;
  peekAppAsync(callbackId: string, appNameOrPkg: string, captureImage: boolean): void;
  setPausedReading(paused: boolean): void;
  setManualClassMute(muted: boolean): void;
  saveCompanionRulesJson(json: string): void;
  getCompanionRulesJson(): string;
  savePetConfigJson(json: string): void;
  getPetConfigJson(): string;
  showPetBubble(text: string): void;
  sendPetReply(text: string): void;
  triggerCompanionCall(charName: string, reason: string): void;
  lockAppByName(appNameOrPkg: string, minutes: number, reason: string): boolean;
  unlockApp(packageName: string): void;
  unlockAppByName?(appNameOrPkg: string): boolean;
  getAppLocksJson(): string;
  bringAppToFront(appNameOrPkg: string): boolean;
  saveNativeTimedWakesJson(json: string): void;
  saveNativeBgBundleJson(json: string): void;
  saveLlmConfigJson(json: string): void;
  hasPendingDeliveredWakes?(): boolean;
  isNativeBgGenerating?(): boolean;
  tryClaimProactiveSlot?(sessionId: string, source: string, cooldownMs: number): boolean;
  releaseProactiveSlot?(sessionId: string, source: string, succeeded: boolean): void;
  getLastSharedProactiveAt?(sessionId: string): number;
  isNativeKeepAliveActive?(): boolean;
  isNativeBackgroundActive?(): boolean;
  commitReportedSteps?(steps: number): void;
  peekDeliveredWakesJson?(): string;
  ackDeliveredWakesJson?(keysJson: string): void;
  consumeDeliveredWakesJson(): string;
  clearPendingNativeTurnsBefore?(cutoffMs: number): void;
  recordMainChatTurn?(sessionId: string, role: string, text: string, ts: number): void;
  startLlmHttp?(requestId: string, method: string, url: string, headersJson: string, body: string, stream: boolean): boolean;
  abortLlmHttp?(requestId: string): void;
  drainLlmHttpEventsJson?(requestId: string): string;
  clearMainChatTailTurnsBefore?(cutoffMs: number): void;
  showBackgroundChatNotification?(title: string, body: string): void;
  sendPetReplyBubblesJson(json: string): void;
  syncPetHistoryJson(json: string): void;
}

declare global {
  interface Window {
    FloatCompanion?: NativeFloatCompanion;
    FloatKeepAlive?: {
      start(): void;
      stop(): void;
      status(): string;
      showBall(): void;
      hideBall(): void;
    };
    __onFloatScreenshot?: (callbackId: string, ok: boolean, payload: string) => void;
    __onFloatInspectAppResult?: (callbackId: string, jsonPayload: string) => void;
    __onFloatPetChatSend?: (userText: string, includeScreen: boolean) => void;
    __onFloatNativeTick?: () => void;
    __onFloatIndulgenceTimeout?: (appLabel: string, stayMinutes: number) => void;
    __onFloatResumeSync?: () => void;
    __onFloatPauseSync?: () => void;
    __onNativeHttpEvent?: (requestId: string) => void;
  }
}

const RULES_KEY = "ai_phone_companion_rules_v1";
const PET_CONFIG_KEY = "ai_phone_companion_pet_config_v1";
const LOGS_KEY = "ai_phone_companion_action_logs_v1";
registerKvMigration(RULES_KEY);
registerKvMigration(PET_CONFIG_KEY);
registerKvMigration(LOGS_KEY);

const DEFAULT_RULES: FloatCompanionRules = {
  indulgenceApps: [],
  privacyPackages: [],
  returnTargetPackage: "",
  cooldownMinutes: 10,
  quietSchedules: [
    {
      id: "default_sleep",
      label: "深夜睡觉免打扰",
      days: [1, 2, 3, 4, 5, 6, 7],
      start: "23:30",
      end: "07:30",
      enabled: true,
    },
  ],
};

const DEFAULT_PET_CONFIG: FloatPetConfig = {
  enabled: true,
  charId: "",
  charName: "Char",
  avatarBase64: "",
  allowVision: false,
  proactiveEnabled: true,
  proactiveIntervalMinutes: 10,
};

export function isFloatCompanionNativeAvailable(): boolean {
  return typeof window !== "undefined" && Boolean(window.FloatCompanion);
}

export function loadCompanionRules(): FloatCompanionRules {
  if (typeof window === "undefined") return DEFAULT_RULES;
  try {
    const raw = kvGet(RULES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_RULES, ...parsed };
    }
  } catch { /* ignore */ }
  return DEFAULT_RULES;
}

export function saveCompanionRules(rules: FloatCompanionRules): void {
  if (typeof window === "undefined") return;
  const json = JSON.stringify(rules);
  kvSet(RULES_KEY, json);
  try {
    window.FloatCompanion?.saveCompanionRulesJson(json);
  } catch { /* ignore */ }
}

export function loadPetConfig(): FloatPetConfig {
  if (typeof window === "undefined") return DEFAULT_PET_CONFIG;
  try {
    const raw = kvGet(PET_CONFIG_KEY);
    if (raw) return { ...DEFAULT_PET_CONFIG, ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return DEFAULT_PET_CONFIG;
}

export function savePetConfig(cfg: FloatPetConfig): void {
  if (typeof window === "undefined") return;
  const json = JSON.stringify(cfg);
  kvSet(PET_CONFIG_KEY, json);
  try {
    window.FloatCompanion?.savePetConfigJson(json);
  } catch { /* ignore */ }
}

export function syncCompanionConfigToNative(): void {
  if (!isFloatCompanionNativeAvailable()) return;
  try {
    window.FloatCompanion!.saveCompanionRulesJson(JSON.stringify(loadCompanionRules()));
    window.FloatCompanion!.savePetConfigJson(JSON.stringify(loadPetConfig()));
  } catch { /* ignore */ }
}

export interface DeliveredNativeWake {
  schedId: string;
  sessionId: string;
  characterId: string;
  replyText: string;
  createdAt: number;
  kind?: string;
  ruleId?: string;
  errorText?: string;
  screenshotDataUrl?: string;
}

export interface PetBubbleItem {
  isUser: boolean;
  original: string;
  translated?: string;
  imageUrl?: string;
  emoji?: string;
}

/** 将一条消息文本（或表情包/图片/Emoji）拆分为桌宠原生双语气泡结构 */
export function toPetBubbleItem(
  isUser: boolean,
  rawText: string,
  imageUrl?: string,
  emoji?: string,
): PetBubbleItem | null {
  const cleaned = (rawText || "").trim();
  const img = (imageUrl || "").trim();
  const em = (emoji || "").trim();
  if (!cleaned && !img && !em) return null;
  if (!isUser && cleaned) {
    const bi = splitBilingualText(cleaned);
    if (bi) {
      return {
        isUser: false,
        original: bi.original,
        translated: bi.translated,
        ...(img ? { imageUrl: img } : {}),
        ...(em ? { emoji: em } : {}),
      };
    }
  }
  return {
    isUser,
    original: cleaned,
    ...(img ? { imageUrl: img } : {}),
    ...(em ? { emoji: em } : {}),
  };
}

export function hasNativePendingDeliveredWakes(): boolean {
  if (!isFloatCompanionNativeAvailable()) return false;
  try {
    return window.FloatCompanion?.hasPendingDeliveredWakes?.() === true;
  } catch {
    return false;
  }
}

export function isNativeBackgroundGenerating(): boolean {
  if (!isFloatCompanionNativeAvailable()) return false;
  try {
    return window.FloatCompanion?.isNativeBgGenerating?.() === true;
  } catch {
    return false;
  }
}

export function tryClaimNativeProactiveSlot(sessionId: string, source: string, cooldownMs: number): boolean {
  if (!isFloatCompanionNativeAvailable()) return true;
  try {
    const fn = window.FloatCompanion?.tryClaimProactiveSlot;
    if (typeof fn !== "function") return true;
    return fn.call(window.FloatCompanion, sessionId, source, cooldownMs) === true;
  } catch {
    return true;
  }
}

export function releaseNativeProactiveSlot(sessionId: string, source: string, succeeded: boolean): void {
  if (!isFloatCompanionNativeAvailable()) return;
  try {
    window.FloatCompanion?.releaseProactiveSlot?.(sessionId, source, succeeded);
  } catch { /* ignore */ }
}

export function getLastSharedProactiveAt(sessionId: string): number {
  if (!isFloatCompanionNativeAvailable()) return 0;
  try {
    const val = window.FloatCompanion?.getLastSharedProactiveAt?.(sessionId);
    return typeof val === "number" && Number.isFinite(val) ? val : 0;
  } catch {
    return 0;
  }
}

export function isNativeKeepAliveServiceActive(): boolean {
  if (!isFloatCompanionNativeAvailable()) return false;
  try {
    return window.FloatCompanion?.isNativeKeepAliveActive?.() === true;
  } catch {
    return false;
  }
}

export function isNativeBackgroundTakingOver(): boolean {
  if (!isFloatCompanionNativeAvailable()) return false;
  try {
    return window.FloatCompanion?.isNativeBackgroundActive?.() === true;
  } catch {
    return false;
  }
}

export function peekNativeDeliveredWakes(): { items: DeliveredNativeWake[]; supported: boolean } {
  if (!isFloatCompanionNativeAvailable()) return { items: [], supported: false };
  const peekFn = window.FloatCompanion?.peekDeliveredWakesJson;
  if (typeof peekFn !== "function" || typeof window.FloatCompanion?.ackDeliveredWakesJson !== "function") {
    return { items: [], supported: false };
  }
  try {
    const raw = peekFn.call(window.FloatCompanion);
    const arr = JSON.parse(raw);
    return { items: Array.isArray(arr) ? arr : [], supported: true };
  } catch {
    return { items: [], supported: true };
  }
}

export function ackNativeDeliveredWakes(keys: string[]): void {
  if (!isFloatCompanionNativeAvailable() || keys.length === 0) return;
  try {
    window.FloatCompanion?.ackDeliveredWakesJson?.(JSON.stringify(keys));
  } catch { /* ignore */ }
}

export function consumeNativeDeliveredWakes(): DeliveredNativeWake[] {
  if (!isFloatCompanionNativeAvailable()) return [];
  try {
    const raw = window.FloatCompanion!.consumeDeliveredWakesJson();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function clearNativePendingTurnsBefore(cutoffMs: number): void {
  if (!isFloatCompanionNativeAvailable() || cutoffMs <= 0) return;
  try {
    window.FloatCompanion?.clearPendingNativeTurnsBefore?.(cutoffMs);
  } catch { /* ignore */ }
}

export function recordNativeMainChatTurn(sessionId: string, role: string, text: string, ts: number): void {
  if (!isFloatCompanionNativeAvailable() || !sessionId || ts <= 0) return;
  try {
    window.FloatCompanion?.recordMainChatTurn?.(sessionId, role, text, ts);
  } catch { /* ignore */ }
}

export function clearNativeMainChatTailTurnsBefore(cutoffMs: number): void {
  if (!isFloatCompanionNativeAvailable() || cutoffMs <= 0) return;
  try {
    window.FloatCompanion?.clearMainChatTailTurnsBefore?.(cutoffMs);
  } catch { /* ignore */ }
}

export function showNativeBackgroundChatNotification(title: string, body: string): void {
  if (!isFloatCompanionNativeAvailable() || !title.trim() || !body.trim()) return;
  try {
    window.FloatCompanion?.showBackgroundChatNotification?.(title.trim(), body.trim());
  } catch { /* ignore */ }
}

export function loadCompanionLogs(): CompanionActionLog[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(LOGS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function appendCompanionLog(type: CompanionActionLog["type"], summary: string): void {
  if (typeof window === "undefined") return;
  const logs = loadCompanionLogs();
  logs.unshift({
    id: `clog_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    time: new Date().toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }),
    type,
    summary,
  });
  kvSet(LOGS_KEY, JSON.stringify(logs.slice(0, 60)));
  window.dispatchEvent(new CustomEvent("float-companion-logs-updated"));
}

export function getRealPhoneState(refreshText = false): RealPhoneState | null {
  if (!isFloatCompanionNativeAvailable()) return null;
  try {
    return JSON.parse(window.FloatCompanion!.getPhoneStateJson(refreshText)) as RealPhoneState;
  } catch {
    return null;
  }
}

export function getInstalledApps(includeIcons = true): InstalledAppInfo[] {
  if (!isFloatCompanionNativeAvailable()) return [];
  try {
    return JSON.parse(window.FloatCompanion!.getInstalledAppsJson(includeIcons)) as InstalledAppInfo[];
  } catch {
    return [];
  }
}

export function getActiveAppLocks(): Record<string, AppLockItem> {
  if (!isFloatCompanionNativeAvailable()) return {};
  try {
    return JSON.parse(window.FloatCompanion!.getAppLocksJson()) as Record<string, AppLockItem>;
  } catch {
    return {};
  }
}

export function getTodayAppUsage(): TodayAppUsageResult {
  if (!isFloatCompanionNativeAvailable() || !window.FloatCompanion?.getTodayAppUsageJson) {
    return { ok: false, error: "当前安卓壳版本暂不支持读取应用使用时长", totalMinutes: 0, apps: [] };
  }
  try {
    return JSON.parse(window.FloatCompanion.getTodayAppUsageJson()) as TodayAppUsageResult;
  } catch {
    return { ok: false, error: "读取应用使用情况失败", totalMinutes: 0, apps: [] };
  }
}

export function getTodaySteps(): TodayStepsResult {
  if (!isFloatCompanionNativeAvailable() || !window.FloatCompanion?.getTodayStepsJson) {
    return { ok: false, error: "当前安卓壳版本暂不支持获取步数", steps: 0, supported: false };
  }
  try {
    return JSON.parse(window.FloatCompanion.getTodayStepsJson()) as TodayStepsResult;
  } catch {
    return { ok: false, error: "读取今日步数失败", steps: 0, supported: false };
  }
}

export function setPhoneAlarm(hour: number, minutes: number, label = "", days: number[] = []): SetAlarmResult {
  if (!isFloatCompanionNativeAvailable() || !window.FloatCompanion?.setPhoneAlarmJson) {
    return { ok: false, error: "当前安卓壳版本暂不支持设置手机闹钟" };
  }
  try {
    return JSON.parse(
      window.FloatCompanion.setPhoneAlarmJson(hour, minutes, label, JSON.stringify(days)),
    ) as SetAlarmResult;
  } catch {
    return { ok: false, error: "设置手机闹钟失败" };
  }
}

const screenshotCallbacks = new Map<string, (ok: boolean, payload: string) => void>();

export function takeRealPhoneScreenshot(): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  if (!isFloatCompanionNativeAvailable()) {
    return Promise.resolve({ ok: false, error: "not_in_android_shell" });
  }
  if (typeof window !== "undefined" && !window.__onFloatScreenshot) {
    window.__onFloatScreenshot = (cbId, ok, payload) => {
      const fn = screenshotCallbacks.get(cbId);
      if (fn) {
        screenshotCallbacks.delete(cbId);
        fn(ok, payload);
      }
    };
  }
  return new Promise((resolve) => {
    const id = `sc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const timer = setTimeout(() => {
      screenshotCallbacks.delete(id);
      resolve({ ok: false, error: "screenshot_timeout" });
    }, 8000);

    screenshotCallbacks.set(id, (ok, payload) => {
      clearTimeout(timer);
      if (ok) resolve({ ok: true, dataUrl: payload });
      else resolve({ ok: false, error: payload });
    });

    try {
      window.FloatCompanion!.takeScreenshotAsync(id);
    } catch (e) {
      clearTimeout(timer);
      screenshotCallbacks.delete(id);
      resolve({ ok: false, error: String(e) });
    }
  });
}

const inspectAppCallbacks = new Map<string, (res: { ok: boolean; error?: string; appName?: string; screenText?: string; imageDataUrl?: string }) => void>();

export function inspectRealApp(
  appNameOrPkg: string,
  captureImage = false,
): Promise<{ ok: boolean; error?: string; appName?: string; screenText?: string; imageDataUrl?: string }> {
  if (!isFloatCompanionNativeAvailable()) {
    return Promise.resolve({ ok: false, error: "not_in_android_shell" });
  }
  if (typeof window !== "undefined" && !window.__onFloatInspectAppResult) {
    window.__onFloatInspectAppResult = (cbId, jsonPayload) => {
      const fn = inspectAppCallbacks.get(cbId);
      if (fn) {
        inspectAppCallbacks.delete(cbId);
        try {
          fn(JSON.parse(jsonPayload));
        } catch {
          fn({ ok: false, error: "invalid_inspect_response" });
        }
      }
    };
  }
  return new Promise((resolve) => {
    const id = `pk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const timer = setTimeout(() => {
      inspectAppCallbacks.delete(id);
      resolve({ ok: false, error: "inspect_app_timeout" });
    }, 10000);

    inspectAppCallbacks.set(id, (res) => {
      clearTimeout(timer);
      resolve(res);
    });

    try {
      window.FloatCompanion!.peekAppAsync(id, appNameOrPkg, captureImage);
    } catch (e) {
      clearTimeout(timer);
      inspectAppCallbacks.delete(id);
      resolve({ ok: false, error: String(e) });
    }
  });
}

/** 把息屏秒数格式化为"X 分钟 / X 小时 Y 分钟 / X 天 Y 小时"（不足 1 分钟返回"不到 1 分钟"） */
export function formatScreenOffDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  if (s < 60) return "不到 1 分钟";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return h > 0 ? `${d} 天 ${h} 小时` : `${d} 天`;
}

/**
 * 构建用于注入预设条目的 {{realPhoneContext}} 文本。
 * 仅在真正组装提示词时按需抓取一次屏幕文字，日常零扫屏开销。
 */
export function buildRealPhoneContextForPrompt(
  userName?: string,
  options?: { commitStepBaseline?: boolean },
): string {
  const st = getRealPhoneState(true);
  if (!st || !st.accessibilityReady) return "";
  const who = userName?.trim() || "{{user}}";
  if (st.pausedReading) {
    return `<real_phone_context>\n${who}当前设为「走神中」，暂时没有把屏幕内容分享给你，请温柔尊重，不要过问屏幕内容。\n</real_phone_context>`;
  }
  const screenIdle = st.screenIdle === true || st.screenOn === false;
  const offSeconds = typeof st.screenOffSeconds === "number" ? st.screenOffSeconds : 0;
  const stayMin = Math.floor((st.staySeconds || 0) / 60);
  const appLine = st.floatForeground
    ? `- 当前正在使用应用：Float（正在和你聊天，不是在用别的 App）`
    : screenIdle
      ? (offSeconds > 0
        ? `- 手机已息屏：${formatScreenOffDuration(offSeconds)}`
        : `- 手机当前已息屏`)
      : `- 当前正在使用应用：${st.currentAppName || "桌面"}${stayMin > 0 ? `（已连续停留 ${stayMin} 分钟）` : ""}`;
  const lines: string[] = [
    "<real_phone_context>",
    appLine,
  ];
  if (!screenIdle && Array.isArray(st.floatingApps) && st.floatingApps.length > 0) {
    const desc = st.floatingApps
      .map((fa) => {
        const min = Math.floor((fa.staySeconds || 0) / 60);
        if (fa.isPrivacyApp) return `${fa.name}（隐私免读）`;
        return min > 0 ? `${fa.name}（已停留 ${min} 分钟）` : fa.name;
      })
      .join("、");
    lines.push(`- 悬浮小屏：${desc}`);
  }
  const activeBypasses = Array.isArray(st.activeLockBypasses) ? st.activeLockBypasses : [];
  const bypassToday = typeof st.bypassTodayTotal === "number" ? Math.max(0, Math.floor(st.bypassTodayTotal)) : 0;
  if (activeBypasses.length > 0) {
    const detail = activeBypasses
      .map((b) => `「${b.name}」本次已放行 ${b.sessionCount} 次`)
      .join("、");
    lines.push(`- 手动应急放行（1分钟）：${detail}${bypassToday > 0 ? `（今日累计 ${bypassToday} 次）` : ""}`);
  } else if (bypassToday > 0) {
    lines.push(`- 手动应急放行（1分钟）：今日累计 ${bypassToday} 次`);
  }
  if (st.battery >= 0) {
    lines.push(`- 手机电量：${st.battery}%${st.charging ? "（充电中）" : ""}`);
  }
  if (typeof st.todaySteps === "number" && st.todaySteps >= 0 && st.stepPermissionGranted) {
    const delta = typeof st.todayStepsDelta === "number" && Number.isFinite(st.todayStepsDelta)
      ? Math.max(0, Math.floor(st.todayStepsDelta))
      : 0;
    lines.push(`- 今日步数：${st.todaySteps} 步（+${delta} 步）`);
    if (options?.commitStepBaseline) {
      try {
        window.FloatCompanion?.commitReportedSteps?.(st.todaySteps);
      } catch { /* ignore */ }
    }
  }
  if (st.inQuietPeriod) {
    lines.push(`- 免打扰状态：${who}当前处于【上课/静音免打扰时段】，请保持安静，不要发起全屏来电提醒，用柔和文字气泡交流即可。`);
  }
  const hasFloatingNonPrivacy = Array.isArray(st.floatingApps) && st.floatingApps.some((fa) => !fa.isPrivacyApp);
  if (st.isPrivacyApp && !hasFloatingNonPrivacy) {
    lines.push("- 屏幕内容：当前为隐私敏感应用，已自动屏蔽读屏。");
  } else if (st.screenText && st.screenText.trim().length > 0 && !screenIdle) {
    const snippet = st.screenText.trim().slice(0, 600);
    lines.push(`- 屏幕文字摘要：${snippet}`);
  } else if (st.isPrivacyApp && hasFloatingNonPrivacy) {
    lines.push("- 主屏内容：当前为隐私敏感应用，已自动屏蔽读屏。");
  }
  lines.push("</real_phone_context>");
  return lines.join("\n");
}
