// lib/memory-palace/utils.ts
// 记忆宫殿 · 共享工具函数。

import { resolveUserIdentity } from "../settings-storage";

export const SOURCE_MATERIALS_CAP = 3000;

export function capSourceMaterials(text: string): string {
  if (!text) return "";
  if (text.length <= SOURCE_MATERIALS_CAP) return text;
  return `${text.slice(0, SOURCE_MATERIALS_CAP)}\n…[原始素材过长已截断，共 ${text.length} 字符]`;
}

export function getUserName(characterId: string): string {
  try {
    return resolveUserIdentity(characterId, "chat")?.name || "用户";
  } catch {
    return "用户";
  }
}

export function dateString(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 按本地时区构造 YYYY-MM-DD 当日 23:55 的 ISO 字符串，避免 UTC+8 跨天导致 {{weekday}} 错位一天。 */
export function localEndOfDayIso(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ymd || "").trim());
  if (!m) return new Date().toISOString();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 55, 0, 0).toISOString();
}

export function dateFromTimestamp(timestamp: string): string {
  const bare = /^\d{4}-\d{2}-\d{2}$/.exec(timestamp ?? "");
  if (bare) return bare[0];
  const dt = new Date(timestamp);
  if (Number.isNaN(dt.getTime())) return (timestamp ?? "").slice(0, 10);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const day = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatLocalDateTime(timestamp: string): string {
  const bare = /^\d{4}-\d{2}-\d{2}$/.exec(timestamp ?? "");
  if (bare) return bare[0];
  const dt = new Date(timestamp);
  if (Number.isNaN(dt.getTime())) return (timestamp ?? "").slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function parseJsonSafe<T>(text: string): T | null {
  if (!text) return null;
  const cleaned = text
    .replace(/^```(?:json|JSON)?\s*/gm, "")
    .replace(/\s*```$/gm, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

export function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

export function normalizeEntityKey(v: string): string {
  return v
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replace(/^[\s“”‘’「」『』【】《》"']+|[\s“”‘’「」『』【】《》"']+$/gu, "")
    .replace(/\s+/gu, "");
}
