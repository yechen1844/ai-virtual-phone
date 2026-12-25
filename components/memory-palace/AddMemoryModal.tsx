"use client";

import React, { useState } from "react";
import { Check, Plus, X } from "lucide-react";
import { generateEmbedding, resolveEmbeddingModel } from "@/lib/memory-embedding";
import { resolveAuxiliaryApiConfig } from "@/lib/settings-storage";
import {
  applyPalaceStateUpdates,
  assignNodeToBoxAndMaybeCompress,
  createPalaceCoreSnapshot,
  loadPalaceConfig,
  loadPalaceNodes,
  loadPalacePlates,
  mirrorPalaceCoreToFloat,
  mirrorPalaceNodeToFloat,
  palacePlateId,
  savePalaceNode,
  savePalacePlate,
  savePalaceTension,
} from "@/lib/memory-palace";
import type { PalaceEventBox, PalaceNode, PalacePlateRoom } from "@/lib/memory-palace/types";
import { dateString } from "@/lib/memory-palace/utils";

type AddKind = "event" | "state" | "plate" | "tension";

export interface AddMemoryModalProps {
  open: boolean;
  characterId: string;
  characterName: string;
  boxes: PalaceEventBox[];
  onClose: () => void;
  onSaved: (message: string) => Promise<void> | void;
}

function splitTokens(raw: string): string[] {
  return raw
    .split(/[,，、\n]/u)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function AddMemoryModal({
  open,
  characterId,
  characterName,
  boxes,
  onClose,
  onSaved,
}: AddMemoryModalProps) {
  const [kind, setKind] = useState<AddKind>("event");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // Event Node fields
  const [eventContent, setEventContent] = useState("");
  const [eventBoxChoice, setEventBoxChoice] = useState<string>("__new__");
  const [eventNewBoxTitle, setEventNewBoxTitle] = useState("");
  const [eventEntities, setEventEntities] = useState("");
  const [eventDate, setEventDate] = useState(() => dateString(0));
  const [eventImportance, setEventImportance] = useState("0.75");

  // State Ledger fields
  const [stateEntity, setStateEntity] = useState("");
  const [stateDesc, setStateDesc] = useState("");
  const [stateAffects, setStateAffects] = useState("");
  const [stateKeywords, setStateKeywords] = useState("");
  const [stateValidDays, setStateValidDays] = useState("30");

  // Plate Entry fields
  const [plateRoom, setPlateRoom] = useState<PalacePlateRoom>("user");
  const [plateText, setPlateText] = useState("");

  // Tension fields
  const [tensionKind, setTensionKind] = useState<"attic" | "windowsill">("windowsill");
  const [tensionContent, setTensionContent] = useState("");
  const [tensionEntities, setTensionEntities] = useState("");
  const [tensionIntensity, setTensionIntensity] = useState("0.7");

  if (!open) return null;

  const resetForms = () => {
    setEventContent("");
    setEventNewBoxTitle("");
    setEventEntities("");
    setStateEntity("");
    setStateDesc("");
    setStateAffects("");
    setStateKeywords("");
    setPlateText("");
    setTensionContent("");
    setTensionEntities("");
    setError("");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!characterId || saving) return;
    setError("");
    setSaving(true);

    try {
      const nowIso = new Date().toISOString();

      if (kind === "event") {
        const content = eventContent.trim();
        if (!content) {
          setError("请填写记忆内容。");
          setSaving(false);
          return;
        }
        const entities = splitTokens(eventEntities);
        const indexText = content.slice(0, 80);
        let contentEmbedding: number[] | undefined;
        let indexEmbedding: number[] | undefined;

        const cfgEmb = loadPalaceConfig().vectorRecallEnabled
          ? resolveAuxiliaryApiConfig("embeddingApiConfigId")
          : null;
        if (cfgEmb && resolveEmbeddingModel(cfgEmb)) {
          const [ce, ie] = await Promise.all([
            generateEmbedding(content, cfgEmb).catch(() => null),
            generateEmbedding(`${indexText} ${entities.join(" ")}`, cfgEmb).catch(() => null),
          ]);
          if (ce) contentEmbedding = ce;
          if (ie) indexEmbedding = ie;
        }

        const safeDate = eventDate.trim() || dateString(0);
        const importance = Math.max(0.1, Math.min(1, Number(eventImportance) || 0.75));
        const node: PalaceNode = {
          id: `pnode_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          characterId,
          timestamp: `${safeDate}T12:00:00.000Z`,
          date: safeDate,
          boxId: null,
          content,
          indexText,
          entities,
          tags: [],
          keywords: entities.slice(0, 6),
          emotion: { valence: 0.2, arousal: 0.35 },
          importanceScore: importance,
          contentEmbedding,
          indexEmbedding,
          links: [],
          accessCount: 0,
          lastAccessedAt: nowIso,
          createdAt: nowIso,
        };

        const existingNodes = await loadPalaceNodes(characterId);
        const boxAction =
          eventBoxChoice !== "__new__"
            ? { mode: "join" as const, boxId: eventBoxChoice }
            : {
                mode: "new" as const,
                boxTitle: eventNewBoxTitle.trim() || entities[0] || content.slice(0, 14),
              };
        await assignNodeToBoxAndMaybeCompress(
          characterId,
          characterName,
          node,
          boxAction,
          existingNodes,
        );
        await savePalaceNode(node);
        await mirrorPalaceNodeToFloat(node).catch(() => {});
        resetForms();
        await onSaved("已种下一颗事件星辰并归入事件盒。");
        onClose();
        return;
      }

      if (kind === "state") {
        const entity = stateEntity.trim();
        const desc = stateDesc.trim();
        if (!entity || !desc) {
          setError("请填写对象名称与当前现状。");
          setSaving(false);
          return;
        }
        const daysNum = Number(stateValidDays);
        await applyPalaceStateUpdates(
          characterId,
          [
            {
              action: "upsert",
              entity,
              state: desc,
              affects: splitTokens(stateAffects),
              triggerKeywords: splitTokens(stateKeywords),
              validDays: Number.isFinite(daysNum) && daysNum > 0 ? daysNum : null,
            },
          ],
          { anchorIso: nowIso },
        );
        await mirrorPalaceCoreToFloat(characterId).catch(() => {});
        resetForms();
        await onSaved(`已刻录时效状态「${entity}」。`);
        onClose();
        return;
      }

      if (kind === "plate") {
        const text = plateText.trim();
        if (!text) {
          setError("请填写常驻铭牌条目内容。");
          setSaving(false);
          return;
        }
        const allPlates = await loadPalacePlates(characterId);
        const existing = allPlates.find((p) => p.room === plateRoom);
        const entry = {
          id: `pplate_${plateRoom}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          text,
          firstLearnedAt: nowIso,
          sourceCount: 1,
          updatedAt: nowIso,
        };
        await createPalaceCoreSnapshot(characterId, dateString(0), "manual_edit").catch(() => {});
        await savePalacePlate({
          id: palacePlateId(characterId, plateRoom),
          characterId,
          room: plateRoom,
          entries: existing ? [...existing.entries, entry] : [entry],
          updatedAt: nowIso,
        });
        await mirrorPalaceCoreToFloat(characterId).catch(() => {});
        resetForms();
        await onSaved("已刻录常驻铭牌条目。");
        onClose();
        return;
      }

      // tension
      const content = tensionContent.trim();
      if (!content) {
        setError("请填写牵挂或期盼内容。");
        setSaving(false);
        return;
      }
      await savePalaceTension({
        id: `pten_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        characterId,
        kind: tensionKind,
        content,
        relatedEntities: splitTokens(tensionEntities),
        status: "active",
        intensity: Math.max(0.1, Math.min(1, Number(tensionIntensity) || 0.7)),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      resetForms();
      await onSaved(
        tensionKind === "attic" ? "已收入阁楼未落牵挂。" : "已置于窗台美好期盼。",
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "写入失败，请重试。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "rgba(5, 8, 16, 0.62)", backdropFilter: "blur(6px)" }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="mp-card w-full max-w-lg max-h-[88vh] overflow-y-auto space-y-3.5">
        <div
          className="flex items-center justify-between pb-2.5"
          style={{ borderBottom: "1px solid var(--mp-border)" }}
        >
          <div>
            <div className="mp-kicker">INSCRIBE STAR · 手动刻录</div>
            <h3 className="mp-serif text-base">记入一颗新星辰 · {characterName}</h3>
          </div>
          <button type="button" onClick={onClose} className="mp-btn py-1 px-2">
            <X className="w-4 h-4" strokeWidth={1.35} />
          </button>
        </div>

        {/* Memory Kind Segmented Picker */}
        <div className="mp-seg w-full flex">
          {(
            [
              ["event", "事件片段"],
              ["state", "时效状态"],
              ["plate", "常驻铭牌"],
              ["tension", "牵挂期盼"],
            ] as Array<[AddKind, string]>
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setKind(k);
                setError("");
              }}
              className={`mp-seg-btn flex-1 justify-center ${kind === k ? "is-active" : ""}`}
            >
              {label}
            </button>
          ))}
        </div>

        {error && (
          <div className="mp-subcard text-xs" style={{ color: "var(--mp-conflict)" }}>
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3 text-xs">
          {kind === "event" && (
            <>
              <div>
                <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                  事件经过（支持生成双向量，若已启用记忆宫殿则自动同步镜像）
                </div>
                <textarea
                  rows={4}
                  className="mp-textarea"
                  value={eventContent}
                  onChange={(e) => setEventContent(e.target.value)}
                  placeholder="例如：今晚路过校门口，发现老板贴了公告要整顿一个月，我们约好下个月一起补吃两份土豆粉。"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    归属事件盒
                  </div>
                  <select
                    className="mp-select"
                    value={eventBoxChoice}
                    onChange={(e) => setEventBoxChoice(e.target.value)}
                  >
                    <option value="__new__">新建事件盒</option>
                    {boxes.map((b) => (
                      <option key={b.id} value={b.id}>
                        并入：{b.title} ({b.nodeIds.length})
                      </option>
                    ))}
                  </select>
                </div>
                {eventBoxChoice === "__new__" ? (
                  <div>
                    <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                      新事件盒名称
                    </div>
                    <input
                      className="mp-input"
                      value={eventNewBoxTitle}
                      onChange={(e) => setEventNewBoxTitle(e.target.value)}
                      placeholder="留空则按正文/实体自动命名"
                    />
                  </div>
                ) : (
                  <div>
                    <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                      日期
                    </div>
                    <input
                      type="date"
                      className="mp-input"
                      value={eventDate}
                      onChange={(e) => setEventDate(e.target.value)}
                    />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="sm:col-span-2">
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    关键实体与线索（顿号或逗号分隔）
                  </div>
                  <input
                    className="mp-input"
                    value={eventEntities}
                    onChange={(e) => setEventEntities(e.target.value)}
                    placeholder="如：校门口小吃摊、土豆粉、老板"
                  />
                </div>
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    重要度（0.1–1.0）
                  </div>
                  <input
                    type="number"
                    min="0.1"
                    max="1"
                    step="0.05"
                    className="mp-input"
                    value={eventImportance}
                    onChange={(e) => setEventImportance(e.target.value)}
                  />
                </div>
              </div>
            </>
          )}

          {kind === "state" && (
            <>
              <div className="mp-subcard leading-relaxed" style={{ color: "var(--mp-muted)" }}>
                时效状态板专门记录会随着时间变化、能临时约束旧喜好的现实情况（例如停业、生病、出差），到期后自动退场。
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    受约束对象
                  </div>
                  <input
                    className="mp-input"
                    value={stateEntity}
                    onChange={(e) => setStateEntity(e.target.value)}
                    placeholder="例如：校门口小吃摊"
                  />
                </div>
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    预计持续天数（0 或留空为长期有效）
                  </div>
                  <input
                    type="number"
                    min="0"
                    className="mp-input"
                    value={stateValidDays}
                    onChange={(e) => setStateValidDays(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                  现状与行为约束说明
                </div>
                <textarea
                  rows={3}
                  className="mp-textarea"
                  value={stateDesc}
                  onChange={(e) => setStateDesc(e.target.value)}
                  placeholder="例如：因管控暂停出摊一个月，近期不要推荐去那里买土豆粉。"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    影响哪些旧记忆/喜好（顿号分隔）
                  </div>
                  <input
                    className="mp-input"
                    value={stateAffects}
                    onChange={(e) => setStateAffects(e.target.value)}
                    placeholder="如：土豆粉、蛋炒饭、晚饭"
                  />
                </div>
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    触发关键词（顿号分隔）
                  </div>
                  <input
                    className="mp-input"
                    value={stateKeywords}
                    onChange={(e) => setStateKeywords(e.target.value)}
                    placeholder="如：晚饭、吃什么、夜宵"
                  />
                </div>
              </div>
            </>
          )}

          {kind === "plate" && (
            <>
              <div>
                <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                  铭牌房间
                </div>
                <select
                  className="mp-select"
                  value={plateRoom}
                  onChange={(e) => setPlateRoom(e.target.value as PalacePlateRoom)}
                >
                  <option value="self_notes">我亲手记下的事（爱人自留地，不受后台消化影响）</option>
                  <option value="user">关于你（偏好、作息、禁忌与敏感点）</option>
                  <option value="self">关于我（自我习惯、小毛病与承诺）</option>
                  <option value="bond">我们之间（相处节奏与关系默契）</option>
                  <option value="shared_jokes">共同梗与约定（暗号与专属回忆）</option>
                </select>
              </div>
              <div>
                <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                  铭牌条文
                </div>
                <textarea
                  rows={4}
                  className="mp-textarea"
                  value={plateText}
                  onChange={(e) => setPlateText(e.target.value)}
                  placeholder="例如：偏好微辣加麻酱的热土豆粉，熬夜时不喜欢被说教，更需要安静陪伴。"
                />
              </div>
            </>
          )}

          {kind === "tension" && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    安放位置
                  </div>
                  <select
                    className="mp-select"
                    value={tensionKind}
                    onChange={(e) => setTensionKind(e.target.value as "attic" | "windowsill")}
                  >
                    <option value="windowsill">窗台 · 美好期盼与约定</option>
                    <option value="attic">阁楼 · 未落牵挂与隐忧</option>
                  </select>
                </div>
                <div>
                  <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                    情绪分量（0.1–1.0）
                  </div>
                  <input
                    type="number"
                    min="0.1"
                    max="1"
                    step="0.05"
                    className="mp-input"
                    value={tensionIntensity}
                    onChange={(e) => setTensionIntensity(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                  细节描述
                </div>
                <textarea
                  rows={3}
                  className="mp-textarea"
                  value={tensionContent}
                  onChange={(e) => setTensionContent(e.target.value)}
                  placeholder="例如：说好下个月解封那天牵手去买双倍麻酱。"
                />
              </div>
              <div>
                <div className="mb-1" style={{ color: "var(--mp-muted)" }}>
                  关联线索（顿号分隔）
                </div>
                <input
                  className="mp-input"
                  value={tensionEntities}
                  onChange={(e) => setTensionEntities(e.target.value)}
                  placeholder="如：解封、土豆粉、约定"
                />
              </div>
            </>
          )}

          <div
            className="flex items-center justify-end gap-2 pt-2.5"
            style={{ borderTop: "1px solid var(--mp-border)" }}
          >
            <button type="button" onClick={onClose} className="mp-btn">
              取消
            </button>
            <button type="submit" disabled={saving} className="mp-btn mp-btn-primary">
              {saving ? (
                <span>刻录中...</span>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>确认刻录</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function AddStarTriggerButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="mp-btn mp-btn-primary">
      <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
      <span>记入星辰</span>
    </button>
  );
}
