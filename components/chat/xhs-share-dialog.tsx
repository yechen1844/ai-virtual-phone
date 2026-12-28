"use client";

import { useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";
import {
    extractXhsUrl,
    fetchAndBuildXhsSharePayload,
    loadXhsCustomProxy,
    saveXhsCustomProxy,
    type XhsNote,
} from "@/lib/xhs-share";
import { loadXhsLiteConfig } from "@/lib/xhs-lite/client";

type XhsShareDialogProps = {
    onClose: () => void;
    onSend: (payload: { mediaData: Record<string, unknown>; content: string }) => void;
};

/** 小红书链接分享：粘贴链接/口令 → 抓取帖子与全部配图 → 预览 → 以分享卡片发给角色 */
export function XhsShareDialog({ onClose, onSend }: XhsShareDialogProps) {
    const [urlText, setUrlText] = useState("");
    const [customProxy, setCustomProxy] = useState("");
    const [showProxyInput, setShowProxyInput] = useState(false);
    const [fetching, setFetching] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [note, setNote] = useState<XhsNote | null>(null);
    const [imageUrls, setImageUrls] = useState<string[]>([]);
    const [payloadCache, setPayloadCache] = useState<{ mediaData: Record<string, unknown>; content: string } | null>(null);
    const [imageProgress, setImageProgress] = useState<{ done: number; total: number } | null>(null);
    const liteEnabled = loadXhsLiteConfig().enabled;

    useEffect(() => {
        setCustomProxy(loadXhsCustomProxy());
    }, []);

    async function handleFetch() {
        if (fetching) return;
        setError(null);
        setNote(null);
        setImageUrls([]);
        setPayloadCache(null);
        setImageProgress(null);
        const url = extractXhsUrl(urlText);
        if (!url) {
            setError("未识别到小红书链接，请粘贴分享口令或完整链接");
            return;
        }
        saveXhsCustomProxy(customProxy);
        setFetching(true);
        try {
            const res = await fetchAndBuildXhsSharePayload(url, (done, total) => {
                setImageProgress({ done, total });
            });
            setNote(res.note);
            setImageUrls(res.imageUrls);
            setPayloadCache({ mediaData: res.mediaData, content: res.content });
            setImageProgress(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : "抓取失败");
        } finally {
            setFetching(false);
        }
    }

    function handleSend() {
        if (!payloadCache) return;
        onSend(payloadCache);
    }

    return (
        <div className="modal-overlay" data-ui="modal" role="dialog" aria-modal="true" aria-label="分享小红书帖子" onClick={onClose}>
            <div className="modal-dialog chat-xhs-dialog" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-between w-full">
                    <h3 className="modal-title">分享小红书帖子</h3>
                    <button type="button" className="ui-bare-btn text-[var(--c-icon)]" onClick={onClose} aria-label="关闭">
                        <X size={18} strokeWidth={2} />
                    </button>
                </div>

                <textarea
                    className="chat-xhs-dialog-input"
                    placeholder="粘贴小红书 App 分享口令或网页链接，如：https://xhslink.com/xxxx"
                    value={urlText}
                    onChange={(e) => setUrlText(e.target.value)}
                    rows={3}
                />

                {showProxyInput && (
                    <input
                        className="chat-xhs-dialog-input"
                        placeholder="备用 CF Worker 地址（未开启「轨迹」真实小红书时使用）"
                        value={customProxy}
                        onChange={(e) => setCustomProxy(e.target.value)}
                    />
                )}

                <div className="flex items-center justify-between w-full">
                    <button type="button" className="ui-bare-btn ts-12 text-[var(--c-icon)]" onClick={() => setShowProxyInput(v => !v)}>
                        {showProxyInput ? "收起备用代理" : (liteEnabled ? "已优先走真实小红书通道" : "备用代理设置")}
                    </button>
                    <button
                        type="button"
                        className="ui-btn ui-btn-outline"
                        onClick={handleFetch}
                        disabled={fetching || !urlText.trim()}
                    >
                        {fetching ? <Loader2 size={14} className="animate-spin" /> : null}
                        {fetching
                            ? (imageProgress ? `下载配图 ${imageProgress.done}/${imageProgress.total}` : "抓取中…")
                            : "获取帖子"}
                    </button>
                </div>

                {error && <div className="chat-xhs-dialog-error">{error}</div>}

                {note && (
                    <div className="chat-xhs-dialog-preview">
                        <div className="chat-xhs-dialog-preview-card">
                            <div className="chat-xhs-share-cover chat-xhs-share-cover--blush">
                                {imageUrls[0] ? <img src={imageUrls[0]} alt="" /> : <span>{note.type === "video" ? "▶" : "小"}</span>}
                            </div>
                            <div className="chat-xhs-share-info">
                                <div className="chat-xhs-share-title">{note.title || "（无标题）"}</div>
                                <div className="chat-xhs-share-author">{note.authorName || "小红书用户"}</div>
                                <div className="chat-xhs-share-desc">{note.desc || "（无正文）"}</div>
                            </div>
                        </div>

                        {imageUrls.length > 0 && (
                            <div className="space-y-1.5">
                                <div className="chat-xhs-dialog-imagecount">
                                    已获取全部 {imageUrls.length} 张配图（TA 回复时可直接看到）
                                </div>
                                <div className="flex gap-1.5 overflow-x-auto pb-1">
                                    {imageUrls.map((src, i) => (
                                        <img
                                            key={i}
                                            src={src}
                                            alt={`配图${i + 1}`}
                                            className="h-14 w-14 shrink-0 rounded-lg object-cover border border-black/10"
                                        />
                                    ))}
                                </div>
                            </div>
                        )}

                        {note.tags.length > 0 && (
                            <div className="chat-xhs-share-tags">
                                {note.tags.slice(0, 5).map(tag => <span key={tag}>#{tag}</span>)}
                            </div>
                        )}
                        {note.comments.length > 0 && (
                            <div className="chat-xhs-dialog-comments">
                                <div className="chat-xhs-dialog-comments-title">热评 {note.comments.length} 条</div>
                                {note.comments.slice(0, 3).map((c, i) => (
                                    <div key={i} className="chat-xhs-dialog-comment">
                                        <b>{c.nickname || "匿名用户"}</b>
                                        <span>{c.content}</span>
                                    </div>
                                ))}
                            </div>
                        )}
                        <button
                            type="button"
                            className="ui-btn ui-btn-primary w-full"
                            onClick={handleSend}
                        >
                            发送给 TA
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
