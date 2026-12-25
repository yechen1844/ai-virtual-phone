// lib/memory-palace/context-builder.ts
// 记忆宫殿 · 人物生成上下文组装：
// 核心特征：读取角色人设 + 角色当前绑定预设的「已启用通用预设条目」+ 用户人设 + 世界观关联。

import { loadCharacters } from "../character-storage";
import { formatCharacterRelationsForPrompt } from "../character-world-storage";
import {
  loadBindingConfig,
  loadPresets,
  resolveBinding,
  resolveUserIdentity,
} from "../settings-storage";
import type { PresetConfig, Prompt } from "../settings-types";
import { loadPalaceConfig } from "./config";
import {
  loadPalaceCalendarAnchors,
  loadPalaceImpressions,
  loadPalacePlates,
} from "./db";
import type {
  PalaceImpression,
  PalaceImpressionGranularity,
  PalacePlateRoom,
} from "./types";

export type PalaceGenerationContext = {
  persona: string;
  personality: string;
  presetName: string;
  universalPresetText: string;
  customSupplement: string;
  userPersona: string;
  worldContext: string;
};

/** 从绑定预设中提取「已启用 + 非 marker + 通用（无 App 限定 tags）」条目文本。 */
export function extractUniversalPresetEntries(preset: PresetConfig | null | undefined): string {
  if (!preset || !Array.isArray(preset.prompts)) return "";

  // 若存在 prompt_order，收集明确被启用的 identifier 集合；否则回退 prompt.enabled
  const orderEnabled = new Map<string, boolean>();
  const orderIndex = new Map<string, number>();
  if (Array.isArray(preset.prompt_order)) {
    preset.prompt_order.forEach((entry, idx) => {
      if (!entry || typeof entry.identifier !== "string") return;
      orderEnabled.set(entry.identifier, entry.enabled);
      orderIndex.set(entry.identifier, idx);
    });
  }

  // 与主聊天 llm-prompt-assembler 对齐：若所属分组总开关被关闭，整组跳过
  const isGroupEnabled = (identifier: string): boolean => {
    const groups = preset.prompt_groups;
    if (!groups?.groups?.length) return true;
    const groupId = groups.prompts?.[identifier];
    if (!groupId) return true;
    const group = groups.groups.find((g) => g.id === groupId);
    return group ? group.enabled !== false : true;
  };

  const picked: Array<{ order: number; prompt: Prompt }> = [];
  preset.prompts.forEach((p, i) => {
    if (!p || p.marker) return;
    // 与主聊天 llm-prompt-assembler 对齐：同时排除新版 tags 以及旧版 featureTag / followUpOnly
    const hasScopedTag =
      (Array.isArray(p.tags) && p.tags.length > 0) ||
      Boolean(p.featureTag) ||
      Boolean(p.followUpOnly);
    if (hasScopedTag) return;
    if (!isGroupEnabled(p.identifier)) return;
    const isEnabled = orderEnabled.has(p.identifier)
      ? Boolean(orderEnabled.get(p.identifier))
      : Boolean(p.enabled);
    if (!isEnabled) return;
    const content = (p.content || "").trim();
    if (!content) return;
    picked.push({
      order: orderIndex.has(p.identifier) ? orderIndex.get(p.identifier)! : 10_000 + i,
      prompt: p,
    });
  });

  picked.sort((a, b) => a.order - b.order);
  return picked
    .map((item) => {
      const title = item.prompt.name?.trim();
      return title ? `[${title}]\n${item.prompt.content.trim()}` : item.prompt.content.trim();
    })
    .join("\n\n");
}

export function buildPalaceCharacterContext(characterId: string, appId = "chat"): PalaceGenerationContext {
  const char = loadCharacters().find((c) => c.id === characterId);
  const binding = resolveBinding(loadBindingConfig(), characterId, appId);
  const presets = loadPresets();
  const preset =
    (binding.presetId ? presets.find((p) => p.id === binding.presetId) : undefined) ??
    presets.find((p) => p.builtIn) ??
    null;

  const identity = resolveUserIdentity(characterId, appId);
  const userPersona = identity
    ? [
        identity.name ? `姓名：${identity.name}` : "",
        identity.bio ? `简介：${identity.bio}` : "",
        identity.gender ? `性别：${identity.gender}` : "",
        identity.age ? `年龄：${identity.age}` : "",
        identity.occupation ? `职业：${identity.occupation}` : "",
        identity.customSettings ? `补充设定：${identity.customSettings}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  const rawPersona = (char?.persona ?? "").trim();
  const rawPersonality = (char?.personality ?? "").trim();
  const mergedPersona =
    rawPersonality && !rawPersona.includes(rawPersonality)
      ? [rawPersona, `性格：${rawPersonality}`].filter(Boolean).join("\n")
      : rawPersona;

  return {
    persona: mergedPersona,
    personality: rawPersonality,
    presetName: preset?.name ?? "",
    universalPresetText: extractUniversalPresetEntries(preset),
    customSupplement: loadPalaceConfig().customSupplement.trim(),
    userPersona,
    worldContext: formatCharacterRelationsForPrompt(characterId),
  };
}

const CORE_PLATE_LABELS: Record<PalacePlateRoom, string> = {
  self_notes: "我亲手记下的事",
  user: "关于对方",
  self: "关于我",
  bond: "我们之间",
  shared_jokes: "共同梗与约定",
};

const IMPRESSION_GRAN_LABELS: Record<PalaceImpressionGranularity, string> = {
  year: "年度印象",
  half_year: "半年度印象",
  quarter: "季度印象",
  month: "月度印象",
};

const IMPRESSION_GRAN_ORDER: Record<PalaceImpressionGranularity, number> = {
  year: 4,
  half_year: 3,
  quarter: 2,
  month: 1,
};

/** 确定性筛选当前生效的岁月印象（全部年度 + 未被真实存在父记录折叠且未被更粗周期覆盖的最小集合）。 */
export function selectActiveImpressionsList(all: PalaceImpression[]): PalaceImpression[] {
  const existingIds = new Set(all.map((i) => i.id));
  const annual = all
    .filter((i) => i.granularity === "year" && i.summary.trim().length > 0)
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  const isCoveredBy = (inner: PalaceImpression, outer: PalaceImpression) =>
    outer.id !== inner.id &&
    outer.summary.trim().length > 0 &&
    outer.periodStart <= inner.periodStart &&
    outer.periodEnd >= inner.periodEnd;

  const unfoldedCandidates = all
    .filter(
      (i) =>
        i.granularity !== "year" &&
        (!i.foldedIntoId || !existingIds.has(i.foldedIntoId)) &&
        i.summary.trim().length > 0,
    )
    .filter((i) => !annual.some((y) => isCoveredBy(i, y)));

  const recent = unfoldedCandidates
    .filter(
      (i) =>
        !unfoldedCandidates.some(
          (other) =>
            IMPRESSION_GRAN_ORDER[other.granularity] > IMPRESSION_GRAN_ORDER[i.granularity] &&
            isCoveredBy(i, other),
        ),
    )
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  return [...annual, ...recent];
}

/** 统一组装核心记忆上下文（四块常驻门牌 + 纪念日索引 + 当前生效岁月印象），供各总结/消化/润色管线共用。 */
export async function buildPalaceCoreMemoryContext(characterId: string): Promise<string> {
  if (!characterId) return "";
  const [plates, anchors, impressions] = await Promise.all([
    loadPalacePlates(characterId),
    loadPalaceCalendarAnchors(characterId),
    loadPalaceImpressions(characterId),
  ]);

  const sections: string[] = [];

  const plateBlocks: string[] = [];
  for (const room of ["self_notes", "user", "self", "bond", "shared_jokes"] as PalacePlateRoom[]) {
    const found = plates.find((p) => p.room === room);
    if (!found || found.entries.length === 0) continue;
    plateBlocks.push(
      `【${CORE_PLATE_LABELS[room]}】\n${found.entries.map((e) => `- ${e.text}`).join("\n")}`,
    );
  }
  if (plateBlocks.length > 0) {
    sections.push(plateBlocks.join("\n"));
  }

  if (anchors.length > 0) {
    sections.push(
      `【重要纪念日】${anchors.map((a) => `${a.monthDay} ${a.title}`).join(" | ")}`,
    );
  }

  const activeImpressions = selectActiveImpressionsList(impressions);
  if (activeImpressions.length > 0) {
    sections.push(
      `【共同走过的岁月印象】\n${activeImpressions
        .map(
          (imp) =>
            `- [${IMPRESSION_GRAN_LABELS[imp.granularity]} ${imp.periodStart}~${imp.periodEnd}] ${imp.summary}`,
        )
        .join("\n")}`,
    );
  }

  return sections.join("\n\n");
}
