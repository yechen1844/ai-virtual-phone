"use client";

import { useEffect, useState } from "react";
import { XMarkIcon } from "@heroicons/react/24/solid";
import type { StoryExportFormat, StoryExportOptions } from "@/lib/story-export";
import type { StorySessionMode } from "@/lib/story-storage";

type ModalShellProps = {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
};

function StoryModalShell({ title, onClose, children }: ModalShellProps) {
  return (
    <div className="story-modal-backdrop" onClick={onClose}>
      <div className="story-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="story-modal-header">
          <span className="story-modal-title">{title}</span>
          <button type="button" className="story-top-btn story-modal-close" onClick={onClose} aria-label="关闭弹窗">
            <XMarkIcon width={16} height={16} />
          </button>
        </div>
        <div className="story-modal-body">{children}</div>
      </div>
    </div>
  );
}

export function StoryNewSessionModal({
  defaultMode,
  onClose,
  onConfirm,
}: {
  defaultMode: StorySessionMode;
  onClose: () => void;
  onConfirm: (payload: { mode: StorySessionMode; title: string; branchLabel: string }) => void;
}) {
  const [mode, setMode] = useState<StorySessionMode>(defaultMode);
  const [title, setTitle] = useState("");
  const [branchLabel, setBranchLabel] = useState("");

  useEffect(() => {
    setMode(defaultMode);
  }, [defaultMode]);

  return (
    <StoryModalShell title={mode === "extra" ? "新建番外" : "新建主线"} onClose={onClose}>
      <div className="story-modal-field">
        <label className="story-modal-label">模式</label>
        <div className="story-modal-segmented">
          <button
            type="button"
            className="story-modal-seg-btn"
            data-active={mode === "extra" ? "true" : undefined}
            onClick={() => setMode("extra")}
          >
            番外（不进记忆）
          </button>
          <button
            type="button"
            className="story-modal-seg-btn"
            data-active={mode === "main" ? "true" : undefined}
            onClick={() => setMode("main")}
          >
            主线
          </button>
        </div>
        <div className="story-modal-hint">
          {mode === "extra"
            ? "单向隔离：可以看到主线记忆、其他 App 上下文和本分支自己的对话，但绝不写入短期时间线、长期记忆、记忆宫殿或复杂记忆。"
            : "主线会话可通过侧栏设为「当前主线」，仅当前主线会向记忆系统投影。"}
        </div>
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">标题（可选）</label>
        <input
          type="text"
          className="story-modal-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={mode === "extra" ? "例如：雨夜平行线" : "例如：第二幕"}
        />
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">分支标签（可选）</label>
        <input
          type="text"
          className="story-modal-input"
          value={branchLabel}
          onChange={(e) => setBranchLabel(e.target.value)}
          placeholder="例如：IF线 / HE分支"
        />
      </div>
      <div className="story-modal-actions">
        <button type="button" className="story-modal-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="story-modal-btn story-modal-btn-primary"
          onClick={() => onConfirm({ mode, title: title.trim(), branchLabel: branchLabel.trim() })}
        >
          创建
        </button>
      </div>
    </StoryModalShell>
  );
}

export function StoryForkModal({
  sourceIsExtra,
  defaultLabel,
  floorNumber,
  onClose,
  onConfirm,
}: {
  sourceIsExtra: boolean;
  defaultLabel: string;
  floorNumber: number;
  onClose: () => void;
  onConfirm: (payload: { mode: StorySessionMode; branchLabel: string }) => void;
}) {
  const [mode, setMode] = useState<StorySessionMode>("extra");
  const [branchLabel, setBranchLabel] = useState(defaultLabel);

  return (
    <StoryModalShell title="从这里开分支" onClose={onClose}>
      <div className="story-modal-hint" style={{ marginTop: 0 }}>
        将保留第 1 至第 {floorNumber} 条消息并复制为独立新分支，原会话完全不受影响。
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">分支名称</label>
        <input
          type="text"
          className="story-modal-input"
          value={branchLabel}
          onChange={(e) => setBranchLabel(e.target.value)}
          placeholder={defaultLabel}
        />
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">分支模式</label>
        {sourceIsExtra ? (
          <div className="story-modal-locked-note">
            当前来源是番外，分叉出的分支自动保持为「番外（不进记忆）」。
          </div>
        ) : (
          <div className="story-modal-segmented">
            <button
              type="button"
              className="story-modal-seg-btn"
              data-active={mode === "extra" ? "true" : undefined}
              onClick={() => setMode("extra")}
            >
              番外分支（推荐）
            </button>
            <button
              type="button"
              className="story-modal-seg-btn"
              data-active={mode === "main" ? "true" : undefined}
              onClick={() => setMode("main")}
            >
              主线分支
            </button>
          </div>
        )}
        <div className="story-modal-hint">
          {sourceIsExtra || mode === "extra"
            ? "番外分支可以看到本分支继承与新增的全部上下文及主线记忆，但绝不写入记忆系统。"
            : "主线分支不会自动替换「当前主线」；如需切换到主线记忆投影，可在侧栏手动设定。"}
        </div>
      </div>
      <div className="story-modal-actions">
        <button type="button" className="story-modal-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="story-modal-btn story-modal-btn-primary"
          onClick={() => onConfirm({
            mode: sourceIsExtra ? "extra" : mode,
            branchLabel: branchLabel.trim() || defaultLabel,
          })}
        >
          创建分支
        </button>
      </div>
    </StoryModalShell>
  );
}

export function StoryRenameModal({
  initialTitle,
  initialBranchLabel,
  onClose,
  onConfirm,
}: {
  initialTitle: string;
  initialBranchLabel: string;
  onClose: () => void;
  onConfirm: (payload: { title: string; branchLabel: string }) => void;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [branchLabel, setBranchLabel] = useState(initialBranchLabel);

  return (
    <StoryModalShell title="重命名会话 / 分支" onClose={onClose}>
      <div className="story-modal-field">
        <label className="story-modal-label">标题</label>
        <input
          type="text"
          className="story-modal-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="留空则使用默认名称"
        />
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">分支标签</label>
        <input
          type="text"
          className="story-modal-input"
          value={branchLabel}
          onChange={(e) => setBranchLabel(e.target.value)}
          placeholder="例如：雨夜线 / HE分支"
        />
      </div>
      <div className="story-modal-actions">
        <button type="button" className="story-modal-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="story-modal-btn story-modal-btn-primary"
          onClick={() => onConfirm({ title: title.trim(), branchLabel: branchLabel.trim() })}
        >
          保存
        </button>
      </div>
    </StoryModalShell>
  );
}

export function StoryExportModal({
  sessionLabel,
  messageCount,
  favoriteOnly,
  onClose,
  onConfirm,
}: {
  sessionLabel: string;
  messageCount: number;
  favoriteOnly?: boolean;
  onClose: () => void;
  onConfirm: (format: StoryExportFormat, options: Omit<StoryExportOptions, "foldTags" | "summaryTag">) => void;
}) {
  const [format, setFormat] = useState<StoryExportFormat>("md");
  const [excludeFoldTags, setExcludeFoldTags] = useState(true);
  const [includeSummary, setIncludeSummary] = useState(false);
  const [includeSystem, setIncludeSystem] = useState(false);

  return (
    <StoryModalShell title={favoriteOnly ? "下载收藏片段" : "下载当前剧情"} onClose={onClose}>
      <div className="story-modal-hint" style={{ marginTop: 0 }}>
        {favoriteOnly ? `收藏片段：${sessionLabel}` : `${sessionLabel}（共 ${messageCount} 条消息）`}
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">导出格式</label>
        <div className="story-modal-segmented">
          <button
            type="button"
            className="story-modal-seg-btn"
            data-active={format === "md" ? "true" : undefined}
            onClick={() => setFormat("md")}
          >
            Markdown (.md)
          </button>
          <button
            type="button"
            className="story-modal-seg-btn"
            data-active={format === "txt" ? "true" : undefined}
            onClick={() => setFormat("txt")}
          >
            纯文本 (.txt)
          </button>
          {!favoriteOnly ? (
            <button
              type="button"
              className="story-modal-seg-btn"
              data-active={format === "json" ? "true" : undefined}
              onClick={() => setFormat("json")}
            >
              备份 (.json)
            </button>
          ) : null}
        </div>
      </div>
      {!favoriteOnly && format !== "json" ? (
        <div className="story-modal-field story-modal-checks">
          <label className="story-modal-check">
            <input
              type="checkbox"
              checked={excludeFoldTags}
              onChange={(e) => setExcludeFoldTags(e.target.checked)}
            />
            <span>排除思考与折叠标签（推荐）</span>
          </label>
          <label className="story-modal-check">
            <input
              type="checkbox"
              checked={includeSummary}
              onChange={(e) => setIncludeSummary(e.target.checked)}
            />
            <span>包含每轮摘要</span>
          </label>
          <label className="story-modal-check">
            <input
              type="checkbox"
              checked={includeSystem}
              onChange={(e) => setIncludeSystem(e.target.checked)}
            />
            <span>包含系统提示消息</span>
          </label>
        </div>
      ) : null}
      {format === "json" ? (
        <div className="story-modal-hint">JSON 会保留完整原文、模式标记、分支信息与每轮摘要。</div>
      ) : null}
      <div className="story-modal-actions">
        <button type="button" className="story-modal-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="story-modal-btn story-modal-btn-primary"
          onClick={() => onConfirm(format, { excludeFoldTags, includeSummary, includeSystem })}
        >
          下载
        </button>
      </div>
    </StoryModalShell>
  );
}

export function StoryShelfModal({
  defaultTitle,
  defaultCompanionId,
  characters,
  isFavoriteExcerpt,
  onClose,
  onConfirm,
}: {
  defaultTitle: string;
  defaultCompanionId: string;
  characters: Array<{ id: string; name: string }>;
  isFavoriteExcerpt?: boolean;
  onClose: () => void;
  onConfirm: (payload: {
    title: string;
    companionCharacterId: string;
    splitMode: "per_assistant" | "single";
    excludeFoldTags: boolean;
    includeSummary: boolean;
  }) => void;
}) {
  const [title, setTitle] = useState(defaultTitle);
  const [companionCharacterId, setCompanionCharacterId] = useState(defaultCompanionId || characters[0]?.id || "");
  const [splitMode, setSplitMode] = useState<"per_assistant" | "single">("per_assistant");
  const [excludeFoldTags, setExcludeFoldTags] = useState(true);
  const [includeSummary, setIncludeSummary] = useState(false);

  return (
    <StoryModalShell title="加入共读书架" onClose={onClose}>
      <div className="story-modal-hint" style={{ marginTop: 0 }}>
        将生成一份快照书放进现有「共读」App 书架，不改变当前剧情。打开「共读」即可一起阅读和批注。
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">书名</label>
        <input
          type="text"
          className="story-modal-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={defaultTitle}
        />
      </div>
      <div className="story-modal-field">
        <label className="story-modal-label">邀请共读的角色</label>
        <select
          className="story-modal-input"
          value={companionCharacterId}
          onChange={(e) => setCompanionCharacterId(e.target.value)}
        >
          {characters.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      </div>
      {!isFavoriteExcerpt ? (
        <>
          <div className="story-modal-field">
            <label className="story-modal-label">分章方式</label>
            <div className="story-modal-segmented">
              <button
                type="button"
                className="story-modal-seg-btn"
                data-active={splitMode === "per_assistant" ? "true" : undefined}
                onClick={() => setSplitMode("per_assistant")}
              >
                每轮一章
              </button>
              <button
                type="button"
                className="story-modal-seg-btn"
                data-active={splitMode === "single" ? "true" : undefined}
                onClick={() => setSplitMode("single")}
              >
                合并成一章
              </button>
            </div>
          </div>
          <div className="story-modal-field story-modal-checks">
            <label className="story-modal-check">
              <input
                type="checkbox"
                checked={excludeFoldTags}
                onChange={(e) => setExcludeFoldTags(e.target.checked)}
              />
              <span>去除思考与折叠标签（推荐）</span>
            </label>
            <label className="story-modal-check">
              <input
                type="checkbox"
                checked={includeSummary}
                onChange={(e) => setIncludeSummary(e.target.checked)}
              />
              <span>保留每轮摘要</span>
            </label>
          </div>
        </>
      ) : null}
      <div className="story-modal-actions">
        <button type="button" className="story-modal-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="story-modal-btn story-modal-btn-primary"
          onClick={() => onConfirm({
            title: title.trim() || defaultTitle,
            companionCharacterId,
            splitMode,
            excludeFoldTags,
            includeSummary,
          })}
        >
          加入书架
        </button>
      </div>
    </StoryModalShell>
  );
}
