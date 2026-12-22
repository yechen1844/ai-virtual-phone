import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export const TIMED_WAKE_SCHEDULES_KEY = "ai_phone_timed_wake_schedules_v1";

registerKvMigration(TIMED_WAKE_SCHEDULES_KEY);

export type TimedWakeSchedule = {
    id: string;
    sessionId: string;
    characterId: string;
    fireAt: number;
    createdAt: number;
    delayMinutes: number;
    intent: string;
    /** 创建来源：tool=角色自己约的（"你当时想着"视角）/ user=用户预约（"TA拜托你"视角）。缺省按 tool。 */
    source?: "tool" | "user";
};

export function makeTimedWakeId(sessionId: string): string {
    return `timed_wake_${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadTimedWakeSchedules(): TimedWakeSchedule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(TIMED_WAKE_SCHEDULES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isTimedWakeSchedule);
    } catch {
        return [];
    }
}

function saveTimedWakeSchedules(schedules: TimedWakeSchedule[]): void {
    if (typeof window === "undefined") return;
    kvSet(TIMED_WAKE_SCHEDULES_KEY, JSON.stringify(schedules));
    window.dispatchEvent(new CustomEvent("float-timed-wakes-changed"));
}

export function saveTimedWakeSchedule(schedule: TimedWakeSchedule): void {
    const all = loadTimedWakeSchedules();
    const next = all.filter(item => item.sessionId !== schedule.sessionId);
    next.push(schedule);
    saveTimedWakeSchedules(next);
}

export function clearTimedWakeSchedule(sessionId: string): void {
    saveTimedWakeSchedules(loadTimedWakeSchedules().filter(item => item.sessionId !== sessionId));
}

export function removeTimedWakeSchedule(id: string): void {
    saveTimedWakeSchedules(loadTimedWakeSchedules().filter(item => item.id !== id));
}

function formatClockBrief(targetMs: number, now: Date): string {
    const dt = new Date(targetMs);
    const pad = (n: number) => String(n).padStart(2, "0");
    const hm = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
    const sameDay =
        dt.getFullYear() === now.getFullYear()
        && dt.getMonth() === now.getMonth()
        && dt.getDate() === now.getDate();
    return sameDay ? hm : `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${hm}`;
}

function formatRemainBrief(diffMs: number): string {
    if (diffMs <= 60_000) return "即将到点";
    const totalMin = Math.round(diffMs / 60_000);
    if (totalMin < 60) return `还有 ${totalMin} 分钟`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins > 0 ? `还有 ${hours} 小时 ${mins} 分钟` : `还有 ${hours} 小时`;
}

/** 仅当当前会话存在待触发的「稍后主动联系」计划时，生成简洁注入块；无计划则返回空串。 */
export function buildTimedWakePromptBlock(sessionId: string, now = new Date()): string {
    if (!sessionId) return "";
    const active = loadTimedWakeSchedules().filter(item => item.sessionId === sessionId);
    if (active.length === 0) return "";

    const nowMs = now.getTime();
    const lines = active
        .slice()
        .sort((a, b) => a.fireAt - b.fireAt)
        .map(item => {
            const origin = item.source === "user" ? "对方预约的" : "你刚设定的";
            const clock = formatClockBrief(item.fireAt, now);
            const timing = item.fireAt > nowMs
                ? formatRemainBrief(item.fireAt - nowMs)
                : "已到点，即将发送";
            return `· 稍后主动联系（${origin}）：约 ${clock}（${timing}）——「${item.intent}」`;
        });

    return [
        "[已计划的主动消息]",
        ...lines,
        "（以上计划已排队生效，无需重复设置；若需调整时间或目的，重新调用即可替换。）",
        "[/已计划的主动消息]",
    ].join("\n");
}

function isTimedWakeSchedule(value: unknown): value is TimedWakeSchedule {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<TimedWakeSchedule>;
    return typeof item.id === "string"
        && typeof item.sessionId === "string"
        && typeof item.characterId === "string"
        && typeof item.fireAt === "number"
        && typeof item.createdAt === "number"
        && typeof item.delayMinutes === "number"
        && typeof item.intent === "string";
}
