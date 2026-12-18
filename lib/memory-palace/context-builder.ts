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

  const picked: Array<{ order: number; prompt: Prompt }> = [];
  preset.prompts.forEach((p, i) => {
    if (!p || p.marker) return;
    // 跳过记忆占位/系统插入标记，只取真正描述角色与行为准则的通用预设条目
    const isUniversalTag = !p.tags || p.tags.length === 0;
    if (!isUniversalTag) return;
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

  return {
    persona: char?.persona ?? "",
    personality: char?.personality ?? "",
    presetName: preset?.name ?? "",
    universalPresetText: extractUniversalPresetEntries(preset),
    customSupplement: loadPalaceConfig().customSupplement.trim(),
    userPersona,
    worldContext: formatCharacterRelationsForPrompt(characterId),
  };
}
