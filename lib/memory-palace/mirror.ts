// lib/memory-palace/mirror.ts
// 记忆宫殿 · 原生 float 记忆镜像写入。
// 核心隔离守卫：
//   只有当该角色「当前启用记忆宫殿」时，才往原生 float 库同步镜像；
//   若角色仍在后台静默迁移且前台还在用复杂记忆，绝不触碰原生镜像，确保前台零干扰！

import {
  deleteMemoryEntries,
  loadMemoryEntriesByType,
  saveMemoryEntry,
} from "../memory-storage";
import { isMemoryPalaceEnabled, loadPalaceConfig } from "./config";
import { loadPalaceNodes, loadPalacePlates, loadPalaceStates } from "./db";
import type { PalaceNode } from "./types";

const PLATE_LABELS: Record<string, string> = {
  user: "关于TA",
  self: "关于我",
  bond: "我们之间",
  shared_jokes: "共同梗与约定",
};

/** 单条节点生成后镜像写入原生 long_term（仅角色已切到宫殿时执行）。 */
export async function mirrorPalaceNodeToFloat(node: PalaceNode): Promise<void> {
  if (!isMemoryPalaceEnabled(node.characterId)) return;
  if (!loadPalaceConfig().mirrorToFloatEnabled) return;

  await saveMemoryEntry({
    id: `mem_lt_mp_${node.id}`,
    characterId: node.characterId,
    sourceApp: "chat",
    type: "long_term",
    content: node.content,
    embedding: node.contentEmbedding ?? node.indexEmbedding,
    importance: node.importanceScore,
    createdAt: node.timestamp,
    updatedAt: new Date().toISOString(),
    metadata: {
      palaceMemoryEvent: true,
      palaceNodeId: node.id,
      date: node.date,
    },
  });
}

/** 将宫殿门牌与活跃状态板整体镜像到原生 core（只替换带有 palaceMemoryCore 标记的条目）。 */
export async function mirrorPalaceCoreToFloat(characterId: string): Promise<void> {
  if (!isMemoryPalaceEnabled(characterId)) return;
  if (!loadPalaceConfig().mirrorToFloatEnabled) return;

  const [existing, plates, states] = await Promise.all([
    loadMemoryEntriesByType(characterId, "core"),
    loadPalacePlates(characterId),
    loadPalaceStates(characterId),
  ]);

  const oldPalaceCore = existing.filter((e) => e.metadata?.palaceMemoryCore === true);
  if (oldPalaceCore.length > 0) {
    await deleteMemoryEntries(oldPalaceCore.map((e) => e.id));
  }

  const now = new Date().toISOString();
  for (const plate of plates) {
    const label = PLATE_LABELS[plate.room] || plate.room;
    for (const entry of plate.entries) {
      await saveMemoryEntry({
        id: `mem_core_mp_${entry.id}`,
        characterId,
        sourceApp: "chat",
        type: "core",
        content: `[${label}] ${entry.text}`,
        importance: 1,
        createdAt: entry.firstLearnedAt || now,
        updatedAt: now,
        metadata: {
          palaceMemoryCore: true,
          palaceRoom: plate.room,
        },
      });
    }
  }

  const activeStates = states.filter((s) => s.status === "active");
  for (const s of activeStates) {
    await saveMemoryEntry({
      id: `mem_core_mps_${s.id}`,
      characterId,
      sourceApp: "chat",
      type: "core",
      content: `[近期现状·${s.entity}] ${s.state}${s.validUntil ? `（有效期至 ${s.validUntil.slice(0, 10)}）` : ""}`,
      importance: 0.95,
      createdAt: s.createdAt,
      updatedAt: now,
      metadata: {
        palaceMemoryCore: true,
        palaceStateId: s.id,
      },
    });
  }
}

/** 切入宫殿模式时：把宫殿里最近的重要节点和全部门牌同步进原生库。 */
export async function syncPalaceMirrorToFloat(characterId: string): Promise<void> {
  if (!isMemoryPalaceEnabled(characterId)) return;
  if (!loadPalaceConfig().mirrorToFloatEnabled) return;
  await mirrorPalaceCoreToFloat(characterId);
  const nodes = await loadPalaceNodes(characterId);
  // 同步最近 60 条高价值节点供其它 App 直接读取
  const recent = nodes.slice(-60);
  for (const n of recent) {
    await mirrorPalaceNodeToFloat(n);
  }
}

/** 切出宫殿模式时：只清除带 palaceMemory* 标记的镜像，绝不动原生或复杂记忆数据。 */
export async function clearPalaceMirrorFromFloat(characterId: string): Promise<void> {
  const [cores, longTerms] = await Promise.all([
    loadMemoryEntriesByType(characterId, "core"),
    loadMemoryEntriesByType(characterId, "long_term"),
  ]);
  const toDelete = [
    ...cores.filter((e) => e.metadata?.palaceMemoryCore === true).map((e) => e.id),
    ...longTerms.filter((e) => e.metadata?.palaceMemoryEvent === true).map((e) => e.id),
  ];
  if (toDelete.length > 0) {
    await deleteMemoryEntries(toDelete);
  }
}
