"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  BatteryCharging,
  BatteryMedium,
  BellOff,
  Camera,
  CheckCircle2,
  Clock,
  Eye,
  Footprints,
  History,
  Lock,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Trash2,
  Unlock,
} from "lucide-react";
import {
  PageShell,
  GlassCard,
  MenuToggleRow,
  SectionLabel,
  EmptyState,
  Avatar,
  Badge,
  StatusTag,
  Button,
} from "@/components/ui";
import {
  loadCompanionRules,
  saveCompanionRules,
  loadPetConfig,
  savePetConfig,
  loadCompanionLogs,
  getRealPhoneState,
  formatScreenOffDuration,
  getInstalledApps,
  getActiveAppLocks,
  takeRealPhoneScreenshot,
  isFloatCompanionNativeAvailable,
  type FloatCompanionRules,
  type FloatPetConfig,
  type InstalledAppInfo,
  type RealPhoneState,
  type CompanionActionLog,
  type AppLockItem,
  type QuietScheduleRule,
} from "@/lib/float-companion";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { loadBindingConfig, loadPresets, resolveBinding, savePresets } from "@/lib/settings-storage";
import { loadChatSessions } from "@/lib/chat-storage";

type TabId = "now" | "rules" | "pet" | "logs";

const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];

export function FloatCompanionApp({
  onClose,
  onNotice,
}: {
  onClose: () => void;
  onNotice?: (msg: string) => void;
}) {
  const [tab, setTab] = useState<TabId>("now");
  const [inShell, setInShell] = useState(false);
  const [phoneState, setPhoneState] = useState<RealPhoneState | null>(null);
  const [overlayGranted, setOverlayGranted] = useState(false);
  const [batteryIgnored, setBatteryIgnored] = useState(false);
  const [exactAlarmGranted, setExactAlarmGranted] = useState(false);
  const [usageGranted, setUsageGranted] = useState(false);
  const [stepGranted, setStepGranted] = useState(false);

  const [rules, setRules] = useState<FloatCompanionRules>(loadCompanionRules);
  const [petCfg, setPetCfg] = useState<FloatPetConfig>(loadPetConfig);
  const [logs, setLogs] = useState<CompanionActionLog[]>(loadCompanionLogs);
  const [locks, setLocks] = useState<Record<string, AppLockItem>>({});

  const [installedApps, setInstalledApps] = useState<InstalledAppInfo[]>([]);
  const [appSearch, setAppSearch] = useState("");
  const [appsLoading, setAppsLoading] = useState(false);

  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [presetCheckTick, setPresetCheckTick] = useState(0);

  // 课表新增输入
  const [showAddQuiet, setShowAddQuiet] = useState(false);
  const [newQuietLabel, setNewQuietLabel] = useState("早八课程");
  const [newQuietStart, setNewQuietStart] = useState("08:00");
  const [newQuietEnd, setNewQuietEnd] = useState("12:00");
  const [newQuietDays, setNewQuietDays] = useState<number[]>([1, 2, 3, 4, 5]);

  const refreshNativeStatus = (refreshText = false) => {
    const avail = isFloatCompanionNativeAvailable();
    setInShell(avail);
    if (avail && window.FloatCompanion) {
      const st = getRealPhoneState(refreshText);
      setPhoneState(st);
      setOverlayGranted(window.FloatCompanion.canDrawOverlays());
      setBatteryIgnored(window.FloatCompanion.isIgnoringBatteryOptimizations());
      setExactAlarmGranted(Boolean(st?.exactAlarmGranted ?? window.FloatCompanion.canScheduleExactAlarms?.()));
      setUsageGranted(Boolean(st?.usageStatsGranted ?? window.FloatCompanion.hasUsageStatsPermission?.()));
      setStepGranted(Boolean(st?.stepPermissionGranted ?? window.FloatCompanion.hasStepPermission?.()));
      setLocks(getActiveAppLocks());
    }
  };

  useEffect(() => {
    refreshNativeStatus(true);
    setCharacters(loadCharacters());
    const timer = setInterval(() => refreshNativeStatus(false), 4000);
    const onLogs = () => setLogs(loadCompanionLogs());
    window.addEventListener("float-companion-logs-updated", onLogs);
    return () => {
      clearInterval(timer);
      window.removeEventListener("float-companion-logs-updated", onLogs);
    };
  }, []);

  useEffect(() => {
    if (tab === "rules" && inShell && installedApps.length === 0) {
      setAppsLoading(true);
      setTimeout(() => {
        setInstalledApps(getInstalledApps(true));
        setAppsLoading(false);
      }, 60);
    }
  }, [tab, inShell, installedApps.length]);

  const handleScanApps = () => {
    setAppsLoading(true);
    setTimeout(() => {
      setInstalledApps(getInstalledApps(true));
      setAppsLoading(false);
    }, 60);
  };

  const updateRules = (next: FloatCompanionRules) => {
    setRules(next);
    saveCompanionRules(next);
  };

  const updatePetCfg = (next: FloatPetConfig) => {
    setPetCfg(next);
    savePetConfig(next);
    window.dispatchEvent(new CustomEvent("float-pet-config-changed"));
  };

  const activePresetInfo = useMemo(() => {
    void presetCheckTick;
    const targetCharId = petCfg.charId || loadChatSessions().find((s) => !s.isGroup)?.contactId || "";
    const presets = loadPresets();
    if (presets.length === 0) return null;
    const binding = loadBindingConfig();
    const slot = targetCharId ? resolveBinding(binding, targetCharId, "chat") : undefined;
    const preset = (slot?.presetId ? presets.find((p) => p.id === slot.presetId) : undefined) || presets[0];
    if (!preset) return null;

    const entry = preset.prompts.find(
      (p) => p.identifier === "realPhoneContext" || p.content.includes("{{realPhoneContext}}"),
    );
    const ord = entry ? preset.prompt_order?.find((o) => o.identifier === entry.identifier) : undefined;
    const hasEnabled = Boolean(entry && (ord ? ord.enabled : entry.enabled));
    return { preset, entry, hasEnabled };
  }, [petCfg.charId, presetCheckTick]);

  const handleEnableRealPhonePreset = () => {
    if (!activePresetInfo) return;
    const presets = loadPresets();
    const idx = presets.findIndex((p) => p.id === activePresetInfo.preset.id);
    if (idx === -1) return;

    const target = presets[idx];
    const prompts = [...target.prompts];
    const order = [...(target.prompt_order || [])];

    if (activePresetInfo.entry) {
      const pIdx = prompts.findIndex((p) => p.identifier === activePresetInfo.entry!.identifier);
      if (pIdx >= 0) {
        prompts[pIdx] = { ...prompts[pIdx], enabled: true };
      }
      const ordIdx = order.findIndex((o) => o.identifier === activePresetInfo.entry!.identifier);
      if (ordIdx >= 0) {
        order[ordIdx] = { ...order[ordIdx], enabled: true };
      } else {
        order.unshift({ identifier: activePresetInfo.entry.identifier, enabled: true });
      }
    } else {
      prompts.push({
        identifier: "realPhoneContext",
        name: "现实感知（身旁）",
        role: "system",
        content: "{{realPhoneContext}}",
        injection_position: 0,
        injection_depth: 0,
        enabled: true,
      });
      const afterIdx = order.findIndex((o) => o.identifier === "worldInfoAfter");
      const newOrd = { identifier: "realPhoneContext", enabled: true };
      if (afterIdx >= 0) {
        order.splice(afterIdx + 1, 0, newOrd);
      } else {
        order.unshift(newOrd);
      }
    }

    presets[idx] = { ...target, prompts, prompt_order: order };
    savePresets(presets);
    setPresetCheckTick((n) => n + 1);
    onNotice?.(`已在预设「${target.name}」中开启现实感知`);
  };

  const toggleIndulgenceApp = (app: InstalledAppInfo) => {
    const exists = rules.indulgenceApps.some((b) => b.packageName === app.packageName);
    const nextList = exists
      ? rules.indulgenceApps.filter((b) => b.packageName !== app.packageName)
      : [...rules.indulgenceApps, { packageName: app.packageName, name: app.name, limitMinutes: 20, forceReturn: false }];
    updateRules({ ...rules, indulgenceApps: nextList });
  };

  const togglePrivacyApp = (pkg: string) => {
    const exists = rules.privacyPackages.includes(pkg);
    const nextList = exists ? rules.privacyPackages.filter((p) => p !== pkg) : [...rules.privacyPackages, pkg];
    updateRules({ ...rules, privacyPackages: nextList });
  };

  const handleTestScreenshot = async () => {
    setPreviewing(true);
    refreshNativeStatus(true);
    const res = await takeRealPhoneScreenshot();
    setPreviewing(false);
    if (res.ok && res.dataUrl) {
      setPreviewImg(res.dataUrl);
      onNotice?.("截屏偷看成功（注：Float 自身为网页视图，读文字请切到外部 App 点桌宠测试）");
    } else {
      onNotice?.(`截屏失败：${res.error || "请先开启无障碍服务"}`);
    }
  };

  const filteredApps = useMemo(() => {
    const q = appSearch.trim().toLowerCase();
    const matched = !q
      ? installedApps
      : installedApps.filter(
          (a) => a.name.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q),
        );
    return matched.slice(0, 45);
  }, [installedApps, appSearch]);

  const handleAddQuietSchedule = () => {
    const item: QuietScheduleRule = {
      id: `q_${Date.now()}`,
      label: newQuietLabel.trim() || "免打扰时段",
      days: newQuietDays.length > 0 ? newQuietDays : [1, 2, 3, 4, 5, 6, 7],
      start: newQuietStart,
      end: newQuietEnd,
      enabled: true,
    };
    updateRules({ ...rules, quietSchedules: [...rules.quietSchedules, item] });
    setShowAddQuiet(false);
    onNotice?.("已添加静音课表时段");
  };

  const boundChar = useMemo(
    () => characters.find((c) => c.id === petCfg.charId),
    [characters, petCfg.charId],
  );

  const navItems: { id: TabId; label: string; icon: React.ComponentType<{ size?: number; strokeWidth?: number }> }[] = [
    { id: "now", label: "此刻", icon: Activity },
    { id: "rules", label: "约定", icon: Shield },
    { id: "pet", label: "桌宠", icon: Sparkles },
    { id: "logs", label: "记录", icon: History },
  ];

  const footerBar = (
    <nav
      className="shrink-0 border-t border-[var(--c-border,rgba(0,0,0,0.08))] bg-[var(--c-glass,rgba(255,255,255,0.82))] backdrop-blur-xl"
      style={{ paddingBottom: "max(10px, env(safe-area-inset-bottom))" }}
    >
      <div className="mx-auto grid max-w-md grid-cols-4 px-2 pt-2">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className="flex flex-col items-center justify-center gap-1 py-1.5 transition active:scale-95"
            >
              <span
                className={`flex h-8 w-14 items-center justify-center rounded-full transition-colors ${
                  active
                    ? "bg-[var(--c-accent,#ec4899)]/14 text-[var(--c-accent,#ec4899)]"
                    : "text-[var(--c-text-muted,#6b7280)]"
                }`}
              >
                <Icon size={20} strokeWidth={active ? 2 : 1.6} />
              </span>
              <span
                className={`text-[11px] leading-none tracking-tight ${
                  active
                    ? "font-semibold text-[var(--c-accent,#ec4899)]"
                    : "font-medium text-[var(--c-text-muted,#6b7280)]"
                }`}
              >
                {item.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );

  return (
    <PageShell
      title="身旁"
      onBack={onClose}
      rightAction={
        <button
          type="button"
          onClick={() => refreshNativeStatus(true)}
          className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--c-text-muted,#6b7280)] transition hover:bg-black/5 active:scale-90"
          aria-label="刷新状态"
        >
          <RefreshCw size={18} strokeWidth={1.7} />
        </button>
      }
      footer={footerBar}
    >
      <div className="space-y-4 pb-6">
        {tab === "now" && (
          <>
            {/* 顶部陪伴概览 Hero 卡 */}
            <GlassCard className="p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Avatar
                    src={boundChar?.avatar || petCfg.avatarBase64 || undefined}
                    name={petCfg.charName || "Char"}
                    size="lg"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[15px] font-semibold text-[var(--c-text,#111827)]">
                        {petCfg.charName || "Char"} 在你身旁
                      </span>
                      <StatusTag variant={inShell && phoneState?.accessibilityReady ? "success" : "warning"}>
                        {inShell
                          ? phoneState?.accessibilityReady
                            ? "陪伴中"
                            : "待授权"
                          : "网页预览"}
                      </StatusTag>
                    </div>
                    <p className="mt-1 truncate text-xs text-[var(--c-text-muted,#6b7280)]">
                      {phoneState?.pausedReading
                        ? "走神中已开启 · 暂停感知"
                        : inShell
                        ? phoneState?.floatForeground
                          ? "正在 Float 里和你聊天"
                          : phoneState && (phoneState.screenIdle || phoneState.screenOn === false)
                            ? `手机已息屏${phoneState.screenOffSeconds && phoneState.screenOffSeconds > 0 ? ` · 已息屏 ${formatScreenOffDuration(phoneState.screenOffSeconds)}` : ""}`
                            : `当前应用：${phoneState?.currentAppName || "桌面"}`
                        : "安装新版 Float 安卓壳 APK 后启用身旁陪伴"}
                    </p>
                  </div>
                </div>
              </div>

              {/* 实时指标四栏 */}
              <div className="mt-4 grid grid-cols-2 gap-2 border-t border-[var(--c-border,rgba(0,0,0,0.06))] pt-3 text-center sm:grid-cols-4">
                <div className="rounded-xl bg-black/[0.025] px-2 py-2">
                  <div className="flex items-center justify-center gap-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                    <Clock size={12} strokeWidth={1.7} />
                    <span>停留</span>
                  </div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--c-text,#111827)]">
                    {phoneState?.floatForeground || phoneState?.screenIdle || phoneState?.screenOn === false
                      ? "—"
                      : `${Math.floor((phoneState?.staySeconds || 0) / 60)} 分钟`}
                  </div>
                </div>
                <div className="rounded-xl bg-black/[0.025] px-2 py-2">
                  <div className="flex items-center justify-center gap-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                    {phoneState?.charging ? (
                      <BatteryCharging size={12} strokeWidth={1.7} />
                    ) : (
                      <BatteryMedium size={12} strokeWidth={1.7} />
                    )}
                    <span>电量</span>
                  </div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--c-text,#111827)]">
                    {phoneState && phoneState.battery >= 0 ? `${phoneState.battery}%` : "—"}
                  </div>
                </div>
                <div className="rounded-xl bg-black/[0.025] px-2 py-2">
                  <div className="flex items-center justify-center gap-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                    <Footprints size={12} strokeWidth={1.7} />
                    <span>今日步数</span>
                  </div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--c-text,#111827)]">
                    {stepGranted && typeof phoneState?.todaySteps === "number" && phoneState.todaySteps >= 0
                      ? `${phoneState.todaySteps}`
                      : "—"}
                  </div>
                </div>
                <div className="rounded-xl bg-black/[0.025] px-2 py-2">
                  <div className="flex items-center justify-center gap-1 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                    <BellOff size={12} strokeWidth={1.7} />
                    <span>来电策略</span>
                  </div>
                  <div className="mt-0.5 text-sm font-semibold text-[var(--c-text,#111827)]">
                    {phoneState?.inQuietPeriod ? "已静音" : "正常"}
                  </div>
                </div>
              </div>
            </GlassCard>

            {/* 权限体检 */}
            <div>
              <SectionLabel>原生权限与保活体检</SectionLabel>
              <GlassCard className="p-3">
                <div className="grid grid-cols-2 gap-2.5">
                  <PermTile
                    icon={Eye}
                    title="无障碍读屏"
                    ok={Boolean(phoneState?.accessibilityReady)}
                    onClick={() => window.FloatCompanion?.openAccessibilitySettings()}
                  />
                  <PermTile
                    icon={Sparkles}
                    title="桌宠悬浮窗"
                    ok={overlayGranted}
                    onClick={() => window.FloatCompanion?.openOverlaySettings()}
                  />
                  <PermTile
                    icon={Activity}
                    title={phoneState?.noAudioKeepAlive ? "无音频保活" : "媒体保活会话"}
                    ok={phoneState?.noAudioKeepAlive ? Boolean(phoneState?.keepAliveRunning) : Boolean(phoneState?.mediaSessionActive)}
                    onClick={() => {
                      window.FloatKeepAlive?.start();
                      setTimeout(() => refreshNativeStatus(false), 400);
                    }}
                  />
                  <PermTile
                    icon={Shield}
                    title="后台白名单"
                    ok={batteryIgnored}
                    onClick={() => window.FloatCompanion?.requestIgnoreBatteryOptimization()}
                  />
                  <PermTile
                    icon={Clock}
                    title="准点唤醒"
                    ok={exactAlarmGranted}
                    onClick={() => window.FloatCompanion?.openExactAlarmSettings?.()}
                  />
                  <PermTile
                    icon={BarChart3}
                    title="使用统计"
                    ok={usageGranted}
                    onClick={() => window.FloatCompanion?.openUsageAccessSettings?.()}
                  />
                  <PermTile
                    icon={Footprints}
                    title="运动步数"
                    ok={stepGranted}
                    onClick={() => {
                      window.FloatCompanion?.requestStepPermission?.();
                      setTimeout(() => refreshNativeStatus(false), 800);
                    }}
                  />
                </div>
              </GlassCard>
            </div>

            {/* 快捷总控 */}
            <div>
              <SectionLabel>模式与隐私控制</SectionLabel>
              <div className="space-y-2">
                <MenuToggleRow
                  label="走神中"
                  desc="暂时停止读屏与截屏偷看，桌宠仅作安静挂件"
                  checked={Boolean(phoneState?.pausedReading)}
                  onChange={(v) => {
                    window.FloatCompanion?.setPausedReading(v);
                    refreshNativeStatus();
                  }}
                />
                <MenuToggleRow
                  label="临时上课静音"
                  desc="禁掉查岗来电全屏提醒与响铃，改发桌宠文字气泡"
                  checked={Boolean(phoneState?.manualClassMute)}
                  onChange={(v) => {
                    window.FloatCompanion?.setManualClassMute(v);
                    refreshNativeStatus();
                  }}
                />
                <MenuToggleRow
                  label="退出 Float 自动变身桌宠"
                  desc="退到桌面或刷其他 App 时，Char 浮在屏幕边陪你"
                  checked={petCfg.enabled}
                  onChange={(v) => updatePetCfg({ ...petCfg, enabled: v })}
                />
                <MenuToggleRow
                  label="无音频保活（闹钟唤醒）"
                  desc="息屏停掉静音音频与媒体卡片，改用无声闹钟到点唤醒；如连不上本机代理/反代可随时关回"
                  checked={Boolean(phoneState?.noAudioKeepAlive)}
                  onChange={(v) => {
                    if (!window.FloatCompanion?.setNoAudioKeepAlive) {
                      onNotice?.("当前安卓壳版本不支持无音频保活，请先重新打包安装新版 APK");
                      return;
                    }
                    window.FloatCompanion.setNoAudioKeepAlive(v);
                    refreshNativeStatus(false);
                    if (v && !exactAlarmGranted) {
                      onNotice?.("已切到无音频保活，建议点上方「准点唤醒」开启无声准点权限");
                    } else {
                      onNotice?.(v ? "已切到无音频保活（闹钟唤醒）" : "已切回静音音频保活");
                    }
                  }}
                />
              </div>
            </div>

            {/* 屏幕实时快照预览 */}
            <div>
              <SectionLabel>屏幕感知测试</SectionLabel>
              <GlassCard className="p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs text-[var(--c-text-muted,#6b7280)]">
                    随时测试 Char 实际看到的屏幕文字与画面
                  </div>
                  <Button
                    variant="primary"
                    disabled={previewing}
                    onClick={handleTestScreenshot}
                    className="!px-3 !py-1.5 !text-xs"
                  >
                    <Camera size={14} strokeWidth={1.8} />
                    <span>{previewing ? "截屏中…" : "看一眼屏幕"}</span>
                  </Button>
                </div>

                {phoneState?.screenText ? (
                  <div className="max-h-28 overflow-y-auto rounded-xl bg-black/[0.03] p-3 text-xs leading-relaxed text-[var(--c-text,#111827)]">
                    {phoneState.screenText.slice(0, 380)}
                  </div>
                ) : (
                  <div className="rounded-xl bg-black/[0.025] px-3 py-2.5 text-xs text-[var(--c-text-muted,#6b7280)]">
                    {inShell ? "当前无可读文本（或已处于隐私保护状态）" : "装入安卓壳并开启无障碍后即可在此预览实时文本"}
                  </div>
                )}

                {previewImg && (
                  <img
                    src={previewImg}
                    alt="截屏预览"
                    className="max-h-64 w-full rounded-xl border border-[var(--c-border,rgba(0,0,0,0.08))] object-contain bg-black/5"
                  />
                )}
              </GlassCard>
            </div>
          </>
        )}

        {tab === "rules" && (
          <>
            {/* 课表免打扰时段 */}
            <div>
              <div className="mb-1.5 flex items-center justify-between px-1">
                <SectionLabel>上课 / 睡眠免打扰课表</SectionLabel>
                <button
                  type="button"
                  onClick={() => setShowAddQuiet(!showAddQuiet)}
                  className="text-xs font-medium text-[var(--c-accent,#ec4899)]"
                >
                  {showAddQuiet ? "收起" : "+ 添加时段"}
                </button>
              </div>
              <GlassCard className="p-3.5 space-y-2.5">
                {rules.quietSchedules.length === 0 ? (
                  <div className="py-3 text-center text-xs text-[var(--c-text-muted,#6b7280)]">
                    暂未设置固定静音时段
                  </div>
                ) : (
                  rules.quietSchedules.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between rounded-xl bg-black/[0.025] px-3 py-2.5"
                    >
                      <div>
                        <div className="text-[13px] font-medium text-[var(--c-text,#111827)]">
                          {s.label} · {s.start}–{s.end}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                          周{s.days.map((d) => WEEKDAY_LABELS[d - 1]).join("、")}
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={s.enabled}
                          className="h-4 w-4 accent-[var(--c-accent,#ec4899)]"
                          onChange={(e) =>
                            updateRules({
                              ...rules,
                              quietSchedules: rules.quietSchedules.map((x) =>
                                x.id === s.id ? { ...x, enabled: e.target.checked } : x,
                              ),
                            })
                          }
                        />
                        <button
                          type="button"
                          onClick={() =>
                            updateRules({
                              ...rules,
                              quietSchedules: rules.quietSchedules.filter((x) => x.id !== s.id),
                            })
                          }
                          className="text-[var(--c-text-muted,#6b7280)] hover:text-rose-500"
                          aria-label="删除时段"
                        >
                          <Trash2 size={15} strokeWidth={1.6} />
                        </button>
                      </div>
                    </div>
                  ))
                )}

                {showAddQuiet && (
                  <div className="mt-2 space-y-2.5 rounded-xl border border-[var(--c-border,rgba(0,0,0,0.08))] bg-black/[0.02] p-3">
                    <div className="flex gap-2">
                      <input
                        value={newQuietLabel}
                        onChange={(e) => setNewQuietLabel(e.target.value)}
                        placeholder="时段名称（如：高数课）"
                        className="flex-1 rounded-lg border border-[var(--c-border,rgba(0,0,0,0.1))] bg-white/80 px-2.5 py-1.5 text-xs outline-none"
                      />
                      <input
                        type="time"
                        value={newQuietStart}
                        onChange={(e) => setNewQuietStart(e.target.value)}
                        className="rounded-lg border border-[var(--c-border,rgba(0,0,0,0.1))] bg-white/80 px-2 py-1.5 text-xs"
                      />
                      <input
                        type="time"
                        value={newQuietEnd}
                        onChange={(e) => setNewQuietEnd(e.target.value)}
                        className="rounded-lg border border-[var(--c-border,rgba(0,0,0,0.1))] bg-white/80 px-2 py-1.5 text-xs"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex gap-1">
                        {[1, 2, 3, 4, 5, 6, 7].map((d) => {
                          const active = newQuietDays.includes(d);
                          return (
                            <button
                              key={d}
                              type="button"
                              onClick={() =>
                                setNewQuietDays(
                                  active ? newQuietDays.filter((x) => x !== d) : [...newQuietDays, d],
                                )
                              }
                              className={`h-6 w-6 rounded-full text-[11px] font-medium transition ${
                                active
                                  ? "bg-[var(--c-accent,#ec4899)] text-white"
                                  : "bg-black/[0.05] text-[var(--c-text-muted,#6b7280)]"
                              }`}
                            >
                              {WEEKDAY_LABELS[d - 1]}
                            </button>
                          );
                        })}
                      </div>
                      <Button variant="primary" onClick={handleAddQuietSchedule} className="!px-3 !py-1 !text-xs">
                        保存
                      </Button>
                    </div>
                  </div>
                )}
              </GlassCard>
            </div>

            {/* 暂锁应用状态 */}
            {Object.keys(locks).length > 0 && (
              <div>
                <SectionLabel>正在暂时锁定中</SectionLabel>
                <GlassCard className="p-3.5 space-y-2">
                  {Object.entries(locks).map(([pkg, info]) => {
                    const remainMin = Math.max(1, Math.ceil((info.unlockAt - Date.now()) / 60000));
                    const matched = installedApps.find((a) => a.packageName === pkg);
                    return (
                      <div
                        key={pkg}
                        className="flex items-center justify-between rounded-xl bg-rose-500/10 px-3 py-2.5"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Lock size={16} className="shrink-0 text-rose-600" />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-rose-700">
                              {matched?.name || pkg}
                            </div>
                            <div className="truncate text-[11px] text-rose-600/80">
                              剩余约 {remainMin} 分钟 · {info.reason}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            window.FloatCompanion?.unlockApp(pkg);
                            refreshNativeStatus();
                          }}
                          className="flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-medium text-rose-700 shadow-sm"
                        >
                          <Unlock size={12} />
                          <span>解锁</span>
                        </button>
                      </div>
                    );
                  })}
                </GlassCard>
              </div>
            )}

            {/* 本机 App 可视化配置 */}
            <div>
              <div className="mb-1.5 flex items-center justify-between px-1">
                <SectionLabel>
                  本机应用分类（沉溺 {rules.indulgenceApps.length} · 隐私 {rules.privacyPackages.length}）
                </SectionLabel>
                <button
                  type="button"
                  onClick={handleScanApps}
                  className="text-xs font-medium text-[var(--c-accent,#ec4899)]"
                >
                  {appsLoading ? "扫描中…" : "重新扫描"}
                </button>
              </div>
              <GlassCard className="p-3.5 space-y-3">
                <div className="flex items-center gap-2 rounded-xl bg-black/[0.035] px-3 py-2">
                  <Search size={15} className="text-[var(--c-text-muted,#6b7280)]" />
                  <input
                    value={appSearch}
                    onChange={(e) => setAppSearch(e.target.value)}
                    placeholder="搜索应用名字（如 小红书、抖音、支付宝）"
                    className="w-full bg-transparent text-xs outline-none placeholder:text-[var(--c-text-muted,#6b7280)]"
                  />
                </div>

                <div className="max-h-96 space-y-2 overflow-y-auto pr-0.5">
                  {filteredApps.length === 0 ? (
                    <EmptyState
                      icon={Smartphone}
                      message={
                        inShell
                          ? "未找到匹配的应用，可点击右上角重新扫描"
                          : "装入 Float 安卓壳 APK 后，这里会自动显示手机里的全部应用"
                      }
                    />
                  ) : (
                    filteredApps.map((app) => {
                      const indulgence = rules.indulgenceApps.find(
                        (b) => b.packageName === app.packageName,
                      );
                      const isPrivacy = rules.privacyPackages.includes(app.packageName);
                      return (
                        <div
                          key={app.packageName}
                          className="rounded-xl border border-[var(--c-border,rgba(0,0,0,0.06))] bg-white/50 p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2.5">
                            <div className="flex items-center gap-2.5 min-w-0">
                              {app.icon ? (
                                <img src={app.icon} alt="" className="h-8 w-8 shrink-0 rounded-lg" />
                              ) : (
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/5">
                                  <Smartphone size={16} />
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="truncate text-[13px] font-medium text-[var(--c-text,#111827)]">
                                  {app.name}
                                </div>
                                <div className="truncate text-[10px] text-[var(--c-text-muted,#6b7280)]">
                                  {app.packageName}
                                </div>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => toggleIndulgenceApp(app)}
                                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                                  indulgence
                                    ? "bg-amber-500 text-white"
                                    : "bg-black/[0.04] text-[var(--c-text-muted,#6b7280)]"
                                }`}
                              >
                                {indulgence ? "沉溺 ✓" : "沉溺"}
                              </button>
                              <button
                                type="button"
                                onClick={() => togglePrivacyApp(app.packageName)}
                                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                                  isPrivacy
                                    ? "bg-slate-800 text-white"
                                    : "bg-black/[0.04] text-[var(--c-text-muted,#6b7280)]"
                                }`}
                              >
                                {isPrivacy ? "隐私 ✓" : "隐私"}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const ok = window.FloatCompanion?.lockAppByName(
                                    app.packageName,
                                    15,
                                    "先歇一会儿，过会儿再看吧~",
                                  );
                                  if (ok) {
                                    refreshNativeStatus(false);
                                    onNotice?.(`已锁定「${app.name}」15 分钟`);
                                  } else {
                                    onNotice?.("系统核心应用受保护，禁止锁定");
                                  }
                                }}
                                className="rounded-lg bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-600 transition active:scale-95"
                              >
                                锁15分
                              </button>
                            </div>
                          </div>

                          {indulgence && (
                            <div className="mt-2.5 flex items-center justify-between border-t border-[var(--c-border,rgba(0,0,0,0.06))] pt-2 text-[11px] text-[var(--c-text-muted,#6b7280)]">
                              <label className="flex items-center gap-1.5">
                                <span>连续停留</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={180}
                                  value={indulgence.limitMinutes}
                                  onChange={(e) => {
                                    const val = Math.max(1, Number(e.target.value) || 20);
                                    updateRules({
                                      ...rules,
                                      indulgenceApps: rules.indulgenceApps.map((b) =>
                                        b.packageName === app.packageName ? { ...b, limitMinutes: val } : b,
                                      ),
                                    });
                                  }}
                                  className="w-12 rounded-md border border-[var(--c-border,rgba(0,0,0,0.12))] bg-white px-1.5 py-0.5 text-center text-[var(--c-text,#111827)]"
                                />
                                <span>分钟提醒</span>
                              </label>
                              <label className="flex items-center gap-1.5">
                                <input
                                  type="checkbox"
                                  checked={indulgence.forceReturn}
                                  className="accent-[var(--c-accent,#ec4899)]"
                                  onChange={(e) =>
                                    updateRules({
                                      ...rules,
                                      indulgenceApps: rules.indulgenceApps.map((b) =>
                                        b.packageName === app.packageName
                                          ? { ...b, forceReturn: e.target.checked }
                                          : b,
                                      ),
                                    })
                                  }
                                />
                                <span>超时直接敲门</span>
                              </label>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </GlassCard>
            </div>
          </>
        )}

        {tab === "pet" && (
          <div className="space-y-4">
            <div>
              <SectionLabel>桌宠角色绑定</SectionLabel>
              <GlassCard className="p-4 space-y-3">
                <div className="flex items-center gap-3">
                  <Avatar
                    src={boundChar?.avatar || petCfg.avatarBase64 || undefined}
                    name={petCfg.charName || "Char"}
                    size="md"
                  />
                  <div className="flex-1">
                    <select
                      value={petCfg.charId}
                      onChange={(e) => {
                        const chosen = characters.find((c) => c.id === e.target.value);
                        updatePetCfg({
                          ...petCfg,
                          charId: chosen?.id || "",
                          charName: chosen?.name || "Char",
                          avatarBase64:
                            chosen?.avatar && chosen.avatar.startsWith("data:image") ? chosen.avatar : "",
                        });
                      }}
                      className="w-full rounded-xl border border-[var(--c-border,rgba(0,0,0,0.1))] bg-black/[0.025] px-3 py-2 text-xs text-[var(--c-text,#111827)] outline-none"
                    >
                      <option value="">默认 / 最近对话的角色</option>
                      {characters.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="space-y-3 border-t border-[var(--c-border,rgba(0,0,0,0.06))] pt-3">
                  <MenuToggleRow
                    label="退到后台定时主动发起聊天"
                    desc="离开 Float 后超过设定间隔未聊天，Char 会在后台主动冒泡并通知你"
                    checked={petCfg.proactiveEnabled !== false}
                    onChange={(v) => updatePetCfg({ ...petCfg, proactiveEnabled: v })}
                  />
                  {petCfg.proactiveEnabled !== false && (
                    <div className="flex items-center justify-between text-xs pl-1">
                      <span className="text-[var(--c-text-muted,#6b7280)]">后台主动聊天间隔（分钟）</span>
                      <input
                        type="number"
                        min={1}
                        max={180}
                        value={petCfg.proactiveIntervalMinutes || 10}
                        onChange={(e) =>
                          updatePetCfg({
                            ...petCfg,
                            proactiveIntervalMinutes: Math.max(1, Number(e.target.value) || 10),
                          })
                        }
                        className="w-20 rounded-lg border border-[var(--c-border,rgba(0,0,0,0.12))] bg-white/80 px-2.5 py-1 text-center text-xs"
                      />
                    </div>
                  )}
                  <div className="flex items-center justify-between text-xs pl-1">
                    <span className="text-[var(--c-text-muted,#6b7280)]">沉溺应用重复提醒冷却（分钟）</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={rules.cooldownMinutes}
                      onChange={(e) =>
                        updateRules({
                          ...rules,
                          cooldownMinutes: Math.max(1, Number(e.target.value) || 10),
                        })
                      }
                      className="w-20 rounded-lg border border-[var(--c-border,rgba(0,0,0,0.12))] bg-white/80 px-2.5 py-1 text-center text-xs"
                    />
                  </div>
                </div>
              </GlassCard>
            </div>

            <div>
              <SectionLabel>视觉与直聊能力</SectionLabel>
              <MenuToggleRow
                label="允许直聊时附带看图（多模态）"
                desc="在桌宠输入框发起对话时，悄悄截取当前画面传给视觉模型"
                checked={petCfg.allowVision}
                onChange={(v) => updatePetCfg({ ...petCfg, allowVision: v })}
              />
            </div>

            {activePresetInfo && (
              <div>
                <SectionLabel>主聊天预设同步</SectionLabel>
                <GlassCard className="p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--c-text,#111827)] truncate">
                      当前预设：{activePresetInfo.preset.name}
                    </span>
                    <Badge variant={activePresetInfo.hasEnabled ? "success" : "warning"}>
                      {activePresetInfo.hasEnabled ? "已含现实感知" : "未开启现实感知"}
                    </Badge>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[var(--c-text-muted,#6b7280)]">
                    桌宠直聊与后台主动联系默认完全沿用该主聊天预设；若自定义预设缺少{" "}
                    <code>{"{{realPhoneContext}}"}</code>，角色在桌宠里将无法感知你当前正在用的 App。
                  </p>
                  {!activePresetInfo.hasEnabled && (
                    <Button
                      variant="soft-action"
                      className="w-full"
                      onClick={handleEnableRealPhonePreset}
                    >
                      <CheckCircle2 size={15} strokeWidth={1.7} />
                      <span>一键添加到当前主聊天预设</span>
                    </Button>
                  )}
                </GlassCard>
              </div>
            )}

            <Button
              variant="soft-action"
              className="w-full"
              onClick={() => {
                window.FloatCompanion?.showPetBubble(
                  `你好呀，我是 ${petCfg.charName}！退出 Float 后我就会这样浮在桌面上陪着你~`,
                );
                onNotice?.("已发送桌宠测试气泡（退到后台即可看见）");
              }}
            >
              <Sparkles size={15} strokeWidth={1.7} />
              <span>测试桌宠冒泡效果</span>
            </Button>
          </div>
        )}

        {tab === "logs" && (
          <div>
            <SectionLabel>Char 后台陪伴与直聊记录</SectionLabel>
            {logs.length === 0 ? (
              <GlassCard className="p-6">
                <EmptyState icon={History} message="暂无后台陪伴或桌宠对话记录" />
              </GlassCard>
            ) : (
              <GlassCard className="divide-y divide-[var(--c-border,rgba(0,0,0,0.06))] p-2">
                {logs.map((item) => (
                  <div key={item.id} className="flex items-start gap-3 px-2.5 py-2.5 text-xs">
                    <Badge variant="default">{item.time}</Badge>
                    <span className="leading-relaxed text-[var(--c-text,#111827)]">{item.summary}</span>
                  </div>
                ))}
              </GlassCard>
            )}
          </div>
        )}
      </div>
    </PageShell>
  );
}

function PermTile({
  icon: Icon,
  title,
  ok,
  onClick,
}: {
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  title: string;
  ok: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center justify-between rounded-xl border px-3 py-2.5 text-left transition active:scale-[0.98] ${
        ok
          ? "border-emerald-500/20 bg-emerald-500/[0.07] text-emerald-700"
          : "border-rose-500/20 bg-rose-500/[0.06] text-rose-700"
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Icon size={15} strokeWidth={1.8} />
        <span className="truncate text-xs font-medium">{title}</span>
      </div>
      {ok ? (
        <CheckCircle2 size={15} className="shrink-0 text-emerald-600" />
      ) : (
        <ShieldAlert size={15} className="shrink-0 text-rose-500" />
      )}
    </button>
  );
}
