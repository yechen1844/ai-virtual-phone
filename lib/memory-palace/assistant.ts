// lib/memory-palace/assistant.ts
// 记忆助手 · 对话式记忆核查与修改提案引擎（支持「客观助手」与「爱人本人」双口吻）。
// 采用结构化 JSON 工具循环（最多 3 步只读检索），兼容任意 OpenAI/Anthropic/Gemini 中转站。

import { simpleLLMCall } from "../api-helpers";
import { loadApiConfigs, resolveAuxiliaryApiConfig } from "../settings-storage";
import type { ApiConfig } from "../settings-types";
import {
  buildLastInjectionContextText,
  toolGetChatByDate,
  toolGetLastInjection,
  toolSearchChatLog,
  toolSearchMemory,
} from "./assistant-tools";
import { buildPalaceCharacterContext, buildPalaceCoreMemoryContext } from "./context-builder";
import { pushPalaceFeedAudit } from "./feed-audit";
import type {
  PalaceAssistantChatExcerpt,
  PalaceAssistantMessage,
  PalaceAssistantProposal,
  PalaceAssistantProposalOp,
  PalaceAssistantRef,
  PalaceAssistantStep,
  PalaceAssistantStepCall,
  PalaceAssistantVoice,
  PalaceLintIssue,
} from "./types";
import { dateString, getUserName, parseJsonSafe } from "./utils";

export const OPEN_MEMORY_ASSISTANT_EVENT = "float:open-memory-assistant";

export type OpenMemoryAssistantDetail = {
  characterId?: string;
  tab?: "injected" | "discuss" | "lint";
  lintIssue?: PalaceLintIssue;
  focusPrompt?: string;
  autoSend?: boolean;
};

export function openMemoryAssistant(detail: OpenMemoryAssistantDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_MEMORY_ASSISTANT_EVENT, { detail }));
}

type ToolCallSpec = {
  name?: "search_memory" | "search_chat_log" | "get_chat_by_date" | "get_last_injection";
  args?: Record<string, unknown>;
};

type AssistantStepJson = {
  action?: "tool" | "reply";
  thought?: string;
  calls?: ToolCallSpec[];
  reply?: string;
  referencedItems?: Array<{
    kind?: PalaceAssistantRef["kind"];
    id?: string;
    room?: PalaceAssistantRef["room"];
  }>;
  chatExcerpts?: Array<{ date?: string; snippet?: string }>;
  proposals?: Array<{
    op?: PalaceAssistantProposalOp;
    targetId?: string;
    room?: PalaceAssistantProposal["room"];
    entity?: string;
    title?: string;
    monthDay?: string;
    tensionKind?: PalaceAssistantProposal["tensionKind"];
    tensionStatus?: PalaceAssistantProposal["tensionStatus"];
    originalText?: string;
    newText?: string;
    reason?: string;
  }>;
};

const VALID_OPS = new Set<PalaceAssistantProposalOp>([
  "update_plate",
  "add_plate",
  "demote_plate",
  "update_state",
  "expire_state",
  "add_state",
  "update_box",
  "update_node",
  "add_node",
  "update_tension",
  "archive_tension",
  "update_daily",
  "update_anchor",
]);

function resolveAssistantApiConfig(selectedApiConfigId?: string): ApiConfig | null {
  if (selectedApiConfigId) {
    const found = loadApiConfigs().find((c) => c.id === selectedApiConfigId);
    if (found) return found;
  }
  return resolveAuxiliaryApiConfig("complexMemoryApiConfigId");
}

function buildSystemPrompt(params: {
  characterName: string;
  userName: string;
  voice: PalaceAssistantVoice;
  persona: string;
  universalPreset: string;
  userPersona: string;
  coreMemory: string;
  lastInjectionContext: string;
  today: string;
}): string {
  const { characterName, userName, voice, persona, universalPreset, userPersona, coreMemory, lastInjectionContext, today } = params;

  const voiceIntro =
    voice === "partner"
      ? `你是 ${characterName}。现在请你以自己的第一人称（「我」）和 ${userName} 一起翻看你的记忆宫殿和过去的聊天记录，自然、温柔地核对细节、解释当时的记录情况，并一起商量要不要修改某条记忆。`
      : `你是一个清爽、平实、客观的「记忆助手」，专门协助 ${userName} 核查和整理 ${characterName} 的记忆宫殿。讨论时用客观清晰的助手口吻讲明记忆里写了什么、原始聊天记录里是怎么说的、漏了哪句过渡解释或哪里可以精简补全。`;

  return `${voiceIntro}
今天是 ${today}。

【${characterName} 的人设与背景（拟定写入记忆的新条文时请保持 ${characterName} 第一人称口吻）】
${persona || "（暂未填写角色人设）"}
${universalPreset ? `\n【绑定预设通用条目】\n${universalPreset}` : ""}
${userPersona ? `\n【关于 ${userName}】\n${userPersona}` : ""}
${coreMemory ? `\n【当前核心记忆（门牌 · 纪念日 · 岁月印象）】\n${coreMemory}` : ""}
${lastInjectionContext ? `\n【上一轮主聊天实际注入的记忆（状态板 · 牵挂期盼 · 最近片段 · 昨日日记 · 召回命中）】\n${lastInjectionContext}` : ""}

【可用只读工具（检索全库和聊天记录，绝不会擅自改动数据）】
1. search_memory: { "query": "关键词或问题", "kinds": ["plate","state","box","node","tension","daily","anchor","impression"], "includeArchived": true, "limit": 15 }
2. search_chat_log: { "query": "关键词", "limit": 12 } —— 在全部历史聊天记录里搜原话，返回前后上下文
3. get_chat_by_date: { "startDate": "YYYY-MM-DD", "endDate": "YYYY-MM-DD（最多连续3天）", "keyword": "可选" } —— 查看某天的真实聊天记录
4. get_last_injection: {} —— 查看最近一轮主聊天到底注入了哪些记忆

【工作方式】
- 遇到关于某件事的疑问或疑似矛盾时，先调工具查清记忆条目和对应日期的原始聊天记录，再下结论（不要只凭摘要臆测）。
- 只有用户确认过、或者事实已经很明确适合提出修改建议时，才在 proposals 里给出待确认建议卡；不确定时先列出证据和想法询问 ${userName}。
- 所有写入记忆库的 newText（无论是哪种讨论口吻）都请写成 ${characterName} 自己的第一人称（「我」），提到 ${userName} 时按平时习惯自然称呼（直呼名字、称「你」或「TA」均可），不编造聊天记录里没有发生的事。

【输出格式（每次只输出一段合法 JSON，不要多余解释或代码块外文字）】
当你需要继续查阅工具时：
{
  "action": "tool",
  "thought": "简短说明要查什么",
  "calls": [
    { "name": "search_memory", "args": { "query": "..." } },
    { "name": "search_chat_log", "args": { "query": "..." } }
  ]
}

当你已经准备好回复 ${userName} 时：
{
  "action": "reply",
  "reply": "给 ${userName} 的自然回复（支持换行分段）",
  "referencedItems": [
    { "kind": "plate | state | box | node | tension | daily | anchor | impression", "id": "精确id", "room": "仅plate填写" }
  ],
  "chatExcerpts": [
    { "date": "YYYY-MM-DD", "snippet": "摘录的关键原始聊天片段" }
  ],
  "proposals": [
    {
      "op": "update_plate | add_plate | demote_plate | update_state | expire_state | add_state | update_box | update_node | add_node | update_tension | archive_tension | update_daily | update_anchor",
      "targetId": "已有条目精确id（新增时留空）",
      "room": "self_notes | user | self | bond | shared_jokes（仅门牌操作填）",
      "entity": "仅状态操作填",
      "title": "仅事件盒或纪念日操作填",
      "monthDay": "MM-DD（仅纪念日填）",
      "tensionKind": "attic | windowsill（仅牵挂操作填）",
      "tensionStatus": "resolved | fulfilled | disappointed | faded（仅归档牵挂填）",
      "originalText": "被修改或归档条目的原句摘要（可选）",
      "newText": "建议的新条文（${characterName} 第一人称）",
      "reason": "简短说明依据"
    }
  ]
}`;
}

async function executeReadOnlyTool(characterId: string, call: ToolCallSpec): Promise<unknown> {
  const args = call.args ?? {};
  if (call.name === "search_memory") {
    return toolSearchMemory(characterId, {
      query: typeof args.query === "string" ? args.query : "",
      kinds: Array.isArray(args.kinds) ? args.kinds.map(String) : undefined,
      includeArchived: typeof args.includeArchived === "boolean" ? args.includeArchived : true,
      limit: typeof args.limit === "number" ? args.limit : 15,
    });
  }
  if (call.name === "search_chat_log") {
    return toolSearchChatLog(characterId, {
      query: typeof args.query === "string" ? args.query : "",
      limit: typeof args.limit === "number" ? args.limit : 12,
    });
  }
  if (call.name === "get_chat_by_date") {
    return toolGetChatByDate(characterId, {
      startDate: typeof args.startDate === "string" ? args.startDate : "",
      endDate: typeof args.endDate === "string" ? args.endDate : undefined,
      keyword: typeof args.keyword === "string" ? args.keyword : undefined,
    });
  }
  if (call.name === "get_last_injection") {
    return toolGetLastInjection(characterId);
  }
  return { error: `未知工具：${String(call.name)}` };
}

function summarizeToolResult(name: string, result: unknown): string {
  if (result && typeof result === "object" && "error" in result) {
    return `出错：${String((result as { error: unknown }).error)}`;
  }
  if (name === "search_memory" && Array.isArray(result)) {
    return `命中 ${result.length} 条记忆`;
  }
  if (name === "search_chat_log" && Array.isArray(result)) {
    return `命中 ${result.length} 处聊天记录`;
  }
  if (name === "get_chat_by_date" && result && typeof result === "object") {
    const r = result as { totalCount?: number; shownCount?: number; startDate?: string; endDate?: string };
    return `读取 ${r.startDate || ""}${r.endDate && r.endDate !== r.startDate ? `~${r.endDate}` : ""} 共 ${r.shownCount ?? r.totalCount ?? 0} 条消息`;
  }
  if (name === "get_last_injection" && result && typeof result === "object") {
    const r = result as { found?: boolean; recalledItems?: unknown[] };
    return r.found ? `已读取回执（含 ${r.recalledItems?.length ?? 0} 条召回）` : "暂无主聊天回执";
  }
  return "已完成";
}

export async function runPalaceAssistantTurn(params: {
  characterId: string;
  characterName: string;
  voice: PalaceAssistantVoice;
  history: PalaceAssistantMessage[];
  userText: string;
  apiConfigId?: string;
  includeLastInjection?: boolean;
  onStep?: (step: PalaceAssistantStep) => void;
}): Promise<
  | { ok: true; message: PalaceAssistantMessage }
  | { ok: false; error: string; steps: PalaceAssistantStep[] }
> {
  const {
    characterId,
    characterName,
    voice,
    history,
    userText,
    apiConfigId,
    includeLastInjection = true,
    onStep,
  } = params;
  const apiConfig = resolveAssistantApiConfig(apiConfigId);
  if (!apiConfig) {
    return {
      ok: false,
      error: "未找到可用的 API 模型配置，请在顶部下拉框中选择或配置记忆生成模型。",
      steps: [],
    };
  }

  const userName = getUserName(characterId);
  const charCtx = buildPalaceCharacterContext(characterId);
  const [coreMemory, lastInjectionContext] = await Promise.all([
    buildPalaceCoreMemoryContext(characterId),
    includeLastInjection ? buildLastInjectionContextText(characterId) : Promise.resolve(""),
  ]);
  const systemPrompt = buildSystemPrompt({
    characterName,
    userName,
    voice,
    persona: charCtx.persona,
    universalPreset: charCtx.universalPresetText,
    userPersona: charCtx.userPersona,
    coreMemory,
    lastInjectionContext,
    today: dateString(0),
  });

  const conversation: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    ...history
      .filter((m) => !m.isError)
      .map((m) => ({
        role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant",
        content: m.content,
      })),
    { role: "user", content: userText },
  ];

  const MAX_TOOL_ROUNDS = 3;
  const nowIso = new Date().toISOString();
  const steps: PalaceAssistantStep[] = [];

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const res = await simpleLLMCall(apiConfig, conversation, {
      temperature: voice === "partner" ? 0.45 : 0.25,
      label: `记忆助手·${voice === "partner" ? "爱人视角" : "客观助手"}`,
    });

    const lastPromptText = conversation.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
    pushPalaceFeedAudit({
      characterId,
      characterName,
      kind: "tool_write",
      sourceLabel: `记忆助手(${round === 0 ? "首轮" : `工具轮${round}`})`,
      date: dateString(0),
      prompt: lastPromptText,
      response: res.content || res.error || "",
      model: apiConfig.defaultModel,
      usage: res.usage,
      ok: Boolean(res.content) && !res.wasTruncated,
      error: res.error,
    });

    if (!res.content) {
      return { ok: false, error: res.error || "记忆助手请求失败", steps };
    }
    if (res.wasTruncated) {
      return { ok: false, error: "记忆助手返回疑似截断，请重试或精简提问", steps };
    }

    const parsed = parseJsonSafe<AssistantStepJson>(res.content);
    if (!parsed) {
      // 模型直接输出自然语言时兜底成纯文本回复
      return {
        ok: true,
        message: {
          id: `massist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          role: "assistant",
          content: res.content.trim(),
          timestamp: nowIso,
          voice,
          ...(steps.length > 0 ? { steps } : {}),
        },
      };
    }

    if (
      parsed.action === "tool" &&
      Array.isArray(parsed.calls) &&
      parsed.calls.length > 0 &&
      round < MAX_TOOL_ROUNDS
    ) {
      const limitedCalls = parsed.calls.slice(0, 4);
      const toolResults = await Promise.all(
        limitedCalls.map(async (call) => ({
          name: call.name,
          args: call.args,
          result: await executeReadOnlyTool(characterId, call),
        })),
      );
      const stepCalls: PalaceAssistantStepCall[] = toolResults.map((tr) => ({
        name: String(tr.name || "unknown"),
        args: tr.args,
        summary: summarizeToolResult(String(tr.name || ""), tr.result),
      }));
      const step: PalaceAssistantStep = {
        round: round + 1,
        thought: typeof parsed.thought === "string" && parsed.thought.trim() ? parsed.thought.trim() : undefined,
        calls: stepCalls,
      };
      steps.push(step);
      onStep?.(step);

      conversation.push({ role: "assistant", content: res.content });
      conversation.push({
        role: "user",
        content: `【只读工具查询结果】\n${JSON.stringify(toolResults, null, 2)}\n${
          round + 1 >= MAX_TOOL_ROUNDS
            ? "已达到本轮最大工具步数，请现在直接输出 action 为 reply 的最终回复 JSON。"
            : "请基于上述查询结果继续查其他必要信息，或直接输出 action 为 reply 的最终回复 JSON。"
        }`,
      });
      continue;
    }

    const referencedItems: PalaceAssistantRef[] = Array.isArray(parsed.referencedItems)
      ? parsed.referencedItems
          .filter((r): r is PalaceAssistantRef => Boolean(r && r.kind && r.id))
          .slice(0, 12)
      : [];
    const chatExcerpts: PalaceAssistantChatExcerpt[] = Array.isArray(parsed.chatExcerpts)
      ? parsed.chatExcerpts
          .filter((c) => Boolean(c && typeof c.snippet === "string" && c.snippet.trim()))
          .map((c) => ({ date: String(c.date || ""), snippet: String(c.snippet).trim() }))
          .slice(0, 8)
      : [];
    const proposals: PalaceAssistantProposal[] = Array.isArray(parsed.proposals)
      ? parsed.proposals
          .filter((p) => Boolean(p && p.op && VALID_OPS.has(p.op)))
          .map((p, idx) => ({
            id: `mprop_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
            op: p.op!,
            targetId: p.targetId || undefined,
            room: p.room,
            entity: p.entity,
            title: p.title,
            monthDay: p.monthDay,
            tensionKind: p.tensionKind,
            tensionStatus: p.tensionStatus,
            originalText: p.originalText,
            newText: (p.newText || "").trim(),
            reason: p.reason?.trim() || undefined,
            status: "pending" as const,
          }))
          .slice(0, 10)
      : [];

    return {
      ok: true,
      message: {
        id: `massist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        role: "assistant",
        content: (parsed.reply || parsed.thought || res.content).trim(),
        timestamp: nowIso,
        voice,
        ...(steps.length > 0 ? { steps } : {}),
        ...(referencedItems.length > 0 ? { referencedItems } : {}),
        ...(chatExcerpts.length > 0 ? { chatExcerpts } : {}),
        ...(proposals.length > 0 ? { proposals } : {}),
      },
    };
  }

  return { ok: false, error: "工具查询步数超出上限，请缩小问题范围再试", steps };
}
