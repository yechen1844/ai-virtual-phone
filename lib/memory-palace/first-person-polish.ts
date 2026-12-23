// lib/memory-palace/first-person-polish.ts
// 记忆宫殿 · 存量第一人称轻量翻新引擎：
// 不重读 180 天原始聊天记录，直接把库里现有条目按批打包，全程注入人设 + 预设通用条目 + 附加要求 + 完整核心记忆，
// 原位润色成自然的第一人称口吻，保留全部事实、日期与关联边。任何一批失败即刻暂停，严禁静默跳过。

import { simpleLLMCall } from "../api-helpers";
import { generateEmbedding, resolveEmbeddingModel } from "../memory-embedding";
import { resolveAuxiliaryApiConfig } from "../settings-storage";
import { acquirePalaceLock, loadPalaceConfig, releasePalaceLock } from "./config";
import { buildPalaceCharacterContext, buildPalaceCoreMemoryContext } from "./context-builder";
import { createPalaceCoreSnapshot } from "./core-evolution";
import {
  loadPalaceBoxes,
  loadPalaceImpressions,
  loadPalaceNodes,
  loadPalacePlates,
  loadPalaceStates,
  loadPalaceTensions,
  savePalaceBoxes,
  savePalaceImpressions,
  savePalaceNodes,
  savePalacePlates,
  savePalaceStates,
  savePalaceTensions,
} from "./db";
import { pushPalaceFeedAudit } from "./feed-audit";
import { mirrorPalaceCoreToFloat, mirrorPalaceNodeToFloat } from "./mirror";
import { renderPalacePrompt } from "./prompts";
import type {
  PalaceEventBox,
  PalaceImpression,
  PalaceNode,
  PalacePlate,
  PalaceStateItem,
  PalaceTensionItem,
} from "./types";
import { dateString, getUserName, parseJsonSafe } from "./utils";

export type PalacePolishCategory =
  | "plates"
  | "boxes"
  | "states"
  | "activeTensions"
  | "nodes"
  | "impressions";

export type PalacePolishProgress = {
  category: PalacePolishCategory;
  categoryLabel: string;
  doneBatches: number;
  totalBatches: number;
  updatedCount: number;
};

type PolishResponseJson = {
  updates?: Array<{
    id?: string;
    text?: string;
    title?: string;
  }>;
};

const CATEGORY_LABELS: Record<PalacePolishCategory, string> = {
  plates: "常驻门牌",
  boxes: "事件盒",
  states: "活跃时效状态",
  activeTensions: "活跃牵挂期盼",
  nodes: "历史记忆片段",
  impressions: "岁月印象",
};

const BATCH_SIZES: Record<PalacePolishCategory, number> = {
  plates: 100,
  impressions: 100,
  boxes: 15,
  states: 25,
  activeTensions: 25,
  nodes: 25,
};

async function callPolishBatch(params: {
  characterId: string;
  characterName: string;
  userName: string;
  category: PalacePolishCategory;
  charCtx: ReturnType<typeof buildPalaceCharacterContext>;
  coreMemory: string;
  apiConfig: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>>;
  items: Array<{ id: string; text: string; title?: string; date?: string }>;
}): Promise<{ ok: boolean; error?: string; updates: Array<{ id: string; text?: string; title?: string }> }> {
  const { characterId, characterName, userName, category, charCtx, coreMemory, apiConfig, items } = params;
  if (items.length === 0) return { ok: true, updates: [] };

  const titleRule = category === "boxes" ? "；事件盒可同时润色 title（16字内）" : "";
  const titleSchema = category === "boxes" ? `, "title": "润色后的第一人称简短标题（可选）"` : "";

  const prompt = renderPalacePrompt(
    `你是 {{char}}。请以 {{char}} 自己的第一人称（「我」）润色下方记忆条目的口吻；提到 {{user}} 时，按平时习惯自然称呼（直呼 {{user}} 的名字、称「你」或「TA」都可以）${titleRule}。

【我是谁（人设、绑定预设与一路相伴的核心记忆）】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【待润色条目（类别：${CATEGORY_LABELS[category]}）】
{{itemsJson}}

要求：
1. 原样保留所有事实、时间、地点、物品与情绪细节，不要凭空增删事实；
2. 本身已是自然第一人称的条目可以跳过不输出，只输出确实需要改写的条目；
3. 严格只输出 JSON（不要额外解释）：
{
  "updates": [
    { "id": "原条目id", "text": "润色后的第一人称正文"${titleSchema} }
  ]
}`,
    characterName,
    userName,
    {
      persona: charCtx.persona,
      universalPreset: charCtx.universalPresetText ? `【绑定预设通用条目】\n${charCtx.universalPresetText}` : "",
      customSupplement: charCtx.customSupplement ? `【额外补充规则】\n${charCtx.customSupplement}` : "",
      userPersona: charCtx.userPersona,
      coreMemory: coreMemory ? `【核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : "",
      itemsJson: JSON.stringify(items, null, 2),
    },
  );

  const res = await simpleLLMCall(apiConfig, [{ role: "user", content: prompt }], {
    temperature: 0.25,
    label: `记忆宫殿·第一人称翻新(${CATEGORY_LABELS[category]})`,
  });

  pushPalaceFeedAudit({
    characterId,
    characterName,
    kind: "digestion",
    sourceLabel: `第一人称翻新(${CATEGORY_LABELS[category] ?? category})`,
    date: dateString(0),
    prompt,
    response: res.content || res.error || "",
    model: apiConfig.defaultModel,
    usage: res.usage,
    ok: Boolean(res.content) && !res.wasTruncated,
    error: res.error,
  });

  if (!res.content) return { ok: false, error: res.error || "翻新 API 调用失败", updates: [] };
  if (res.wasTruncated) return { ok: false, error: "翻新输出疑似截断", updates: [] };
  const parsed = parseJsonSafe<PolishResponseJson>(res.content);
  if (!parsed || !Array.isArray(parsed.updates)) {
    return { ok: false, error: "翻新输出非合法 JSON", updates: [] };
  }

  return {
    ok: true,
    updates: parsed.updates
      .filter((u) => typeof u?.id === "string" && u.id.trim().length > 0)
      .map((u) => ({
        id: u.id!.trim(),
        text: typeof u.text === "string" ? u.text.trim() : undefined,
        title: typeof u.title === "string" ? u.title.trim() : undefined,
      })),
  };
}

/**
 * 分批对选中的存量记忆类别做第一人称原位润色翻新（不重读聊天记录，保留事实/日期/关联边，报错即暂停）。
 */
export async function runPalaceFirstPersonPolish(
  characterId: string,
  characterName: string,
  categories: PalacePolishCategory[],
  opts?: {
    shouldStop?: () => boolean;
    onProgress?: (p: PalacePolishProgress) => Promise<void> | void;
  },
): Promise<{
  success: boolean;
  stopped?: boolean;
  error?: string;
  updatedCount: number;
}> {
  if (categories.length === 0) {
    return { success: false, error: "请至少勾选一个需要翻新的类别", updatedCount: 0 };
  }
  if (!acquirePalaceLock(characterId, "digestion")) {
    return { success: false, error: "已有消化或翻新任务进行中，请稍后再试", updatedCount: 0 };
  }

  let updatedCount = 0;

  try {
    const apiConfig = resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
    if (!apiConfig) {
      return { success: false, error: "未配置记忆生成 API", updatedCount: 0 };
    }

    const cfg = loadPalaceConfig();
    const embCfg = cfg.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    const canEmb = Boolean(embCfg && resolveEmbeddingModel(embCfg));
    const charCtx = buildPalaceCharacterContext(characterId);
    const coreMemory = await buildPalaceCoreMemoryContext(characterId);
    const userName = getUserName(characterId);
    const nowIso = new Date().toISOString();

    for (const category of categories) {
      const catLabel = CATEGORY_LABELS[category];
      const batchSize = BATCH_SIZES[category];

      if (category === "plates") {
        const plates = await loadPalacePlates(characterId);
        const items: Array<{ id: string; text: string }> = [];
        for (const p of plates) {
          for (const e of p.entries) {
            if (!e.locked && e.text.trim()) {
              items.push({ id: e.id, text: e.text });
            }
          }
        }
        if (items.length === 0) continue;
        if (opts?.shouldStop?.()) return { success: true, stopped: true, updatedCount };

        const res = await callPolishBatch({
          characterId,
          characterName,
          userName,
          category,
          charCtx,
          coreMemory,
          apiConfig,
          items,
        });
        if (!res.ok) {
          return {
            success: false,
            error: `【${catLabel}】第 1/1 批翻新暂停（未跳过）：${res.error || "未知错误"}`,
            updatedCount,
          };
        }
        const updateMap = new Map(res.updates.filter((u) => u.text).map((u) => [u.id, u.text!]));
        const changedPlates: PalacePlate[] = [];
        let batchUpdated = 0;
        for (const p of plates) {
          let dirty = false;
          const nextEntries = p.entries.map((e) => {
            if (e.locked) return e;
            const nextText = updateMap.get(e.id);
            if (nextText && nextText !== e.text) {
              dirty = true;
              batchUpdated += 1;
              return { ...e, text: nextText, updatedAt: nowIso };
            }
            return e;
          });
          if (dirty) changedPlates.push({ ...p, entries: nextEntries, updatedAt: nowIso });
        }
        if (changedPlates.length > 0) {
          await createPalaceCoreSnapshot(characterId, dateString(0), "manual_edit").catch(() => {});
          await savePalacePlates(changedPlates);
          await mirrorPalaceCoreToFloat(characterId).catch(() => {});
          updatedCount += batchUpdated;
        }
        await opts?.onProgress?.({ category, categoryLabel: catLabel, doneBatches: 1, totalBatches: 1, updatedCount });
        continue;
      }

      if (category === "impressions") {
        const impressions = await loadPalaceImpressions(characterId);
        const targetList = impressions.filter((i) => i.summary.trim().length > 0);
        if (targetList.length === 0) continue;
        if (opts?.shouldStop?.()) return { success: true, stopped: true, updatedCount };

        const res = await callPolishBatch({
          characterId,
          characterName,
          userName,
          category,
          charCtx,
          coreMemory,
          apiConfig,
          items: targetList.map((i) => ({
            id: i.id,
            date: `${i.periodStart}~${i.periodEnd}`,
            text: i.summary,
          })),
        });
        if (!res.ok) {
          return {
            success: false,
            error: `【${catLabel}】第 1/1 批翻新暂停（未跳过）：${res.error || "未知错误"}`,
            updatedCount,
          };
        }
        const updateMap = new Map(res.updates.filter((u) => u.text).map((u) => [u.id, u.text!]));
        const changed: PalaceImpression[] = [];
        for (const imp of targetList) {
          const nextText = updateMap.get(imp.id);
          if (nextText && nextText !== imp.summary) {
            changed.push({ ...imp, summary: nextText, updatedAt: nowIso });
          }
        }
        if (changed.length > 0) {
          await savePalaceImpressions(changed);
          await mirrorPalaceCoreToFloat(characterId).catch(() => {});
          updatedCount += changed.length;
        }
        await opts?.onProgress?.({ category, categoryLabel: catLabel, doneBatches: 1, totalBatches: 1, updatedCount });
        continue;
      }

      if (category === "boxes") {
        const boxes = await loadPalaceBoxes(characterId);
        const totalBatches = Math.ceil(boxes.length / batchSize);
        for (let b = 0; b < totalBatches; b++) {
          if (opts?.shouldStop?.()) return { success: true, stopped: true, updatedCount };
          const slice = boxes.slice(b * batchSize, (b + 1) * batchSize);
          const res = await callPolishBatch({
            characterId,
            characterName,
            userName,
            category,
            charCtx,
            coreMemory,
            apiConfig,
            items: slice.map((x) => ({ id: x.id, title: x.title, text: x.summary })),
          });
          if (!res.ok) {
            return {
              success: false,
              error: `【${catLabel}】第 ${b + 1}/${totalBatches} 批翻新暂停（未跳过）：${res.error || "未知错误"}`,
              updatedCount,
            };
          }
          const map = new Map(res.updates.map((u) => [u.id, u]));
          const changed: PalaceEventBox[] = [];
          for (const box of slice) {
            const u = map.get(box.id);
            if (!u) continue;
            const nextTitle = u.title && u.title.length > 0 ? u.title.slice(0, 40) : box.title;
            const nextSummary = u.text && u.text.length > 0 ? u.text : box.summary;
            if (nextTitle === box.title && nextSummary === box.summary) continue;
            let summaryEmbedding = box.summaryEmbedding;
            let indexEmbedding = box.indexEmbedding;
            if (canEmb && embCfg) {
              const [sEmb, iEmb] = await Promise.all([
                generateEmbedding(nextSummary, embCfg).catch(() => null),
                generateEmbedding(`${nextTitle} ${box.entities.join(" ")} ${box.tags.join(" ")}`, embCfg).catch(() => null),
              ]);
              if (sEmb) summaryEmbedding = sEmb;
              if (iEmb) indexEmbedding = iEmb;
            }
            changed.push({
              ...box,
              title: nextTitle,
              summary: nextSummary,
              summaryEmbedding,
              indexEmbedding,
              updatedAt: nowIso,
            });
          }
          if (changed.length > 0) {
            await savePalaceBoxes(changed);
            updatedCount += changed.length;
          }
          await opts?.onProgress?.({ category, categoryLabel: catLabel, doneBatches: b + 1, totalBatches, updatedCount });
        }
        continue;
      }

      if (category === "states") {
        const states = await loadPalaceStates(characterId);
        const active = states.filter((s) => s.status === "active");
        const totalBatches = Math.ceil(active.length / batchSize);
        let anySaved = false;
        for (let b = 0; b < totalBatches; b++) {
          if (opts?.shouldStop?.()) return { success: true, stopped: true, updatedCount };
          const slice = active.slice(b * batchSize, (b + 1) * batchSize);
          const res = await callPolishBatch({
            characterId,
            characterName,
            userName,
            category,
            charCtx,
            coreMemory,
            apiConfig,
            items: slice.map((s) => ({ id: s.id, date: s.validFrom.slice(0, 10), text: s.state })),
          });
          if (!res.ok) {
            return {
              success: false,
              error: `【${catLabel}】第 ${b + 1}/${totalBatches} 批翻新暂停（未跳过）：${res.error || "未知错误"}`,
              updatedCount,
            };
          }
          const map = new Map(res.updates.filter((u) => u.text).map((u) => [u.id, u.text!]));
          const changed: PalaceStateItem[] = [];
          for (const st of slice) {
            const nextState = map.get(st.id);
            if (nextState && nextState !== st.state) {
              changed.push({ ...st, state: nextState, updatedAt: nowIso });
            }
          }
          if (changed.length > 0) {
            await savePalaceStates(changed);
            anySaved = true;
            updatedCount += changed.length;
          }
          await opts?.onProgress?.({ category, categoryLabel: catLabel, doneBatches: b + 1, totalBatches, updatedCount });
        }
        if (anySaved) await mirrorPalaceCoreToFloat(characterId).catch(() => {});
        continue;
      }

      if (category === "activeTensions") {
        const tensions = await loadPalaceTensions(characterId);
        const active = tensions.filter((t) => t.status === "active");
        const totalBatches = Math.ceil(active.length / batchSize);
        for (let b = 0; b < totalBatches; b++) {
          if (opts?.shouldStop?.()) return { success: true, stopped: true, updatedCount };
          const slice = active.slice(b * batchSize, (b + 1) * batchSize);
          const res = await callPolishBatch({
            characterId,
            characterName,
            userName,
            category,
            charCtx,
            coreMemory,
            apiConfig,
            items: slice.map((t) => ({ id: t.id, date: t.createdAt.slice(0, 10), text: t.content })),
          });
          if (!res.ok) {
            return {
              success: false,
              error: `【${catLabel}】第 ${b + 1}/${totalBatches} 批翻新暂停（未跳过）：${res.error || "未知错误"}`,
              updatedCount,
            };
          }
          const map = new Map(res.updates.filter((u) => u.text).map((u) => [u.id, u.text!]));
          const changed: PalaceTensionItem[] = [];
          for (const tn of slice) {
            const nextContent = map.get(tn.id);
            if (nextContent && nextContent !== tn.content) {
              changed.push({ ...tn, content: nextContent, updatedAt: nowIso });
            }
          }
          if (changed.length > 0) {
            await savePalaceTensions(changed);
            updatedCount += changed.length;
          }
          await opts?.onProgress?.({ category, categoryLabel: catLabel, doneBatches: b + 1, totalBatches, updatedCount });
        }
        continue;
      }

      if (category === "nodes") {
        const nodes = await loadPalaceNodes(characterId);
        const totalBatches = Math.ceil(nodes.length / batchSize);
        for (let b = 0; b < totalBatches; b++) {
          if (opts?.shouldStop?.()) return { success: true, stopped: true, updatedCount };
          const slice = nodes.slice(b * batchSize, (b + 1) * batchSize);
          const res = await callPolishBatch({
            characterId,
            characterName,
            userName,
            category,
            charCtx,
            coreMemory,
            apiConfig,
            items: slice.map((n) => ({ id: n.id, date: n.date, text: n.content })),
          });
          if (!res.ok) {
            return {
              success: false,
              error: `【${catLabel}】第 ${b + 1}/${totalBatches} 批翻新暂停（未跳过）：${res.error || "未知错误"}`,
              updatedCount,
            };
          }
          const map = new Map(res.updates.filter((u) => u.text).map((u) => [u.id, u.text!]));
          const changed: PalaceNode[] = [];
          for (const node of slice) {
            const nextContent = map.get(node.id);
            if (!nextContent || nextContent === node.content) continue;
            let contentEmbedding = node.contentEmbedding;
            if (canEmb && embCfg) {
              const cEmb = await generateEmbedding(nextContent, embCfg).catch(() => null);
              if (cEmb) contentEmbedding = cEmb;
            }
            changed.push({ ...node, content: nextContent, contentEmbedding });
          }
          if (changed.length > 0) {
            await savePalaceNodes(changed);
            await Promise.all(changed.map((n) => mirrorPalaceNodeToFloat(n).catch(() => {})));
            updatedCount += changed.length;
          }
          await opts?.onProgress?.({ category, categoryLabel: catLabel, doneBatches: b + 1, totalBatches, updatedCount });
        }
      }
    }

    return { success: true, updatedCount };
  } finally {
    releasePalaceLock(characterId);
  }
}
