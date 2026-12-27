// lib/memory-palace/linter.ts
// Phase 3 · 记忆矛盾体检官（Memory Linter）：
// 扫描当前生效中的门牌、时效状态板、活跃事件盒，找出相互打架/过时的认知，支持一键修复。

import { simpleLLMCall } from "../api-helpers";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { loadPalaceConfig } from "./config";
import {
  loadPalaceBoxes,
  loadPalacePlates,
  loadPalaceStates,
  savePalacePlate,
  savePalaceState,
} from "./db";
import { archiveDemotedPlateEntry, createPalaceCoreSnapshot } from "./core-evolution";
import { pushPalaceFeedAudit } from "./feed-audit";
import { mirrorPalaceCoreToFloat } from "./mirror";
import { DEFAULT_PALACE_PROMPTS, renderPalacePrompt } from "./prompts";
import type { PalaceLintIssue } from "./types";
import { dateFromTimestamp, dateString, getUserName, parseJsonSafe } from "./utils";

type LintJson = {
  issues?: Array<Omit<PalaceLintIssue, "id">>;
};

export async function runPalaceMemoryLinter(
  characterId: string,
  characterName: string,
): Promise<{ success: boolean; error?: string; issues: PalaceLintIssue[] }> {
  const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
  if (!apiConfig) {
    return { success: false, error: "未配置记忆生成 API", issues: [] };
  }

  const [plates, states, boxes] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceStates(characterId),
    loadPalaceBoxes(characterId),
  ]);

  const activeStates = states.filter((s) => s.status === "active");
  const activeBoxes = boxes.filter((b) => b.status === "active").slice(0, 20);

  if (plates.length === 0 && activeStates.length === 0 && activeBoxes.length === 0) {
    return { success: true, issues: [] };
  }

  const cfg = loadPalaceConfig();
  const prompt = renderPalacePrompt(
    cfg.prompts.linter || DEFAULT_PALACE_PROMPTS.linter,
    characterName,
    getUserName(characterId),
    {
      date: dateString(0),
      platesJson: JSON.stringify(
        plates.map((p) => ({ room: p.room, entries: p.entries.map((e) => e.text) })),
        null,
        2,
      ),
      statesJson: JSON.stringify(
        activeStates.map((s) => ({
          id: s.id,
          entity: s.entity,
          state: s.state,
          affects: s.affects,
          validFrom: dateFromTimestamp(s.validFrom),
          validUntil: s.validUntil,
        })),
        null,
        2,
      ),
      boxesJson: JSON.stringify(
        activeBoxes.map((b) => ({ id: b.id, title: b.title, summary: b.summary.slice(0, 220) })),
        null,
        2,
      ),
    },
  );

  const res = await simpleLLMCall(
    apiConfig,
    [{ role: "user", content: prompt }],
    { temperature: 0.2, label: "记忆宫殿·矛盾体检" },
  );

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: "linter",
    sourceLabel: "矛盾体检",
    prompt,
    response: res.content || res.error || "",
    model: apiConfig.defaultModel,
    usage: res.usage,
    ok: Boolean(res.content) && !res.wasTruncated,
    error: res.error,
  });

  if (!res.content || res.wasTruncated) {
    return { success: false, error: res.error || "体检失败", issues: [] };
  }

  const parsed = parseJsonSafe<LintJson>(res.content);
  if (!parsed) {
    return { success: false, error: "体检返回非合法 JSON", issues: [] };
  }

  const issues: PalaceLintIssue[] = (parsed.issues ?? [])
    .filter((i) => Boolean(i.description))
    .map((i, idx) => ({
      id: `plint_${Date.now()}_${idx}`,
      severity: i.severity === "high" ? "high" : "medium",
      description: i.description,
      suggestion: i.suggestion || "",
      targetKind: i.targetKind || "plate",
      targetId: i.targetId,
      targetRoom: i.targetRoom,
      targetText: i.targetText,
      action: i.action || "note_only",
    }));

  return { success: true, issues };
}

/** 一键执行体检官给出的某条修复动作。 */
export async function applyPalaceLintFix(
  characterId: string,
  issue: PalaceLintIssue,
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  if (issue.action === "expire_state" && issue.targetId) {
    const states = await loadPalaceStates(characterId);
    const target = states.find((s) => s.id === issue.targetId);
    if (!target) return false;
    await savePalaceState({ ...target, status: "expired", updatedAt: nowIso });
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    return true;
  }

  if (issue.action === "delete_plate_entry" && issue.targetRoom && issue.targetText) {
    const plates = await loadPalacePlates(characterId);
    const plate = plates.find((p) => p.room === issue.targetRoom);
    if (!plate) return false;
    const targetText = issue.targetText.trim();
    const removed = plate.entries.filter(
      (e) =>
        !e.locked &&
        (e.text === issue.targetText || (targetText.length >= 4 && e.text.includes(targetText))),
    );
    if (removed.length === 0) return false;
    await createPalaceCoreSnapshot(characterId, dateFromTimestamp(nowIso), "linter_fix");
    const removedIds = new Set(removed.map((r) => r.id));
    const nextEntries = plate.entries.filter((e) => !removedIds.has(e.id));
    await savePalacePlate({ ...plate, entries: nextEntries, updatedAt: nowIso });
    await Promise.all(
      removed.map((entry) =>
        archiveDemotedPlateEntry(characterId, plate.room, entry, "矛盾体检降级归档", nowIso).catch(() => null),
      ),
    );
    await mirrorPalaceCoreToFloat(characterId).catch(() => {});
    return true;
  }

  return false;
}
