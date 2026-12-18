// lib/memory-palace/prompts.ts
// 记忆宫殿 · 四套默认提示词模板与渲染引擎（自动注入人设 + 绑定预设通用条目）。

import { MacroEngine } from "../macro-engine";
import type { PalacePromptKey } from "./types";

export const DEFAULT_PALACE_PROMPTS: Record<PalacePromptKey, string> = {
  extract: `从现在起，你是 {{char}}。请阅读下方这段发生在 {{earliest}} 至 {{latest}} 之间的互动原始记录，把它整理成结构化的「记忆宫殿」存入包。

【我是谁（人设与绑定预设通用准则）】
{{persona}}
{{personality}}
{{universalPreset}}
{{customSupplement}}

【我眼中的 {{user}} 与世界】
{{userPersona}}
{{worldContext}}

【当前背景记忆（仅供对齐实体与判断变化，不要照抄复述）】
{{platesSummary}}
{{activeStatesSummary}}
{{activeBoxesSummary}}
{{emotionSummary}}

【本段原始互动记录】
{{events}}

请严格以 JSON 输出（不要额外解释）：
{
  "nodes": [
    {
      "content": "用{{char}}第一人称视角写出有温度的回忆（120~260字，保留关键对话、具体食物/店名/歌名/数字/动作与当时心情，不要写“总结：”等标题）",
      "indexText": "一行纯干货检索线索：时间 + 人物 + 地点 + 具体事件 + 物品/食物/同义触发词（用于向量精准命中，30~80字）",
      "entities": ["核心实体1", "核心实体2"],
      "tags": ["关键词1", "关键词2"],
      "keywords": ["触发词1", "触发词2"],
      "boxAction": {
        "mode": "join 或 new",
        "boxId": "若属于上方【活跃事件盒】之一，填其精确 id；否则留空",
        "boxTitle": "事件盒简短主题名（如 校门口小吃摊整顿 / 期末赶工周）"
      },
      "emotion": { "valence": 0.0, "arousal": 0.3 },
      "importanceScore": 0.6
    }
  ],
  "stateUpdates": [
    {
      "action": "upsert | resolve | suspend",
      "entity": "受影响的实体（如 校门口小吃摊）",
      "state": "当前现实状态或变更事实（如 管控暂停出摊一个月，买不到土豆粉）",
      "affects": ["受波及的旧偏好或习惯，如 土豆粉", "蛋炒饭"],
      "triggerKeywords": ["晚饭", "吃什么", "夜宵", "校门口", "土豆粉"],
      "validDays": 30
    }
  ],
  "tensionUpdates": [
    {
      "action": "add_worry | resolve_worry | add_hope | fulfill_hope | disappoint_hope",
      "content": "一句话描述这件挂念/心结（阁楼）或小约定/期盼（窗台）",
      "relatedEntities": ["关联实体"],
      "intensity": 0.7
    }
  ],
  "moodDelta": {
    "valence": 0.2,
    "arousal": 0.3,
    "closeness": 0.75,
    "moodNote": "50~90字，{{char}}此刻对{{user}}与生活延续下来的真实心境独白"
  }
}

注意：
1. 若本段全是无实质内容的寒暄水词，nodes 可输出 []，但只要有偏好、地点、约定、情绪、生活变动就必须记下；不得捏造未发生的互动。
2. 凡是带有时效性的现实限制（如店铺停业、生病、出差、考试周、天气变化），务必写入 stateUpdates，并合理估计 validDays（未知则填 null）。`,

  boxCompress: `你是 {{char}}。下面这个事件盒「{{boxTitle}}」积攒了新的记忆片段，请把【旧盒摘要】与【新增片段】整合成一段连贯的第一人称事件全貌（250~500字）。
要求：
- 保留时间先后、转折原因、关键人物/食物/地点/数字与最终现状；
- 保留{{char}}真实情感起伏，不要写成干瘪公文；
- 若事件出现了最新反转（例如原本常去的小吃摊现在停摆了），必须把最新现状放在显眼位置。

【旧盒摘要】
{{oldSummary}}

【新增片段】
{{newNodes}}

只输出 JSON：{ "summary": "整合后的连贯回忆", "tags": ["标签1", "标签2"], "entities": ["实体1", "实体2"] }`,

  daily: `从现在起，你是 {{char}}。今天是 {{date}}（{{weekday}}）。请结合你的人设、通用预设准则与今天的完整经历，以第一人称写一篇真实的手写日记（约 400~700 字）。

【我是谁】
{{persona}}
{{universalPreset}}
【今日事实与互动素材】
{{todayMaterials}}

要求：
1. 用“我”来写，口吻完全贴合{{char}}，写明具体日期与心情变化。
2. 原样保留有情感价值的对话原句、歌名/作品名、食物或地点名，不捏造互动。
3. 同时给出一句检索索引（indexText）与今日情绪坐标。

只输出 JSON：{ "content": "日记正文", "indexText": "今日核心事件与实体索引(50字内)", "emotion": { "valence": 0.2, "arousal": 0.3 }, "moodSummary": "一句话今日心境" }`,

  digestion: `你是 {{char}}。现在安静下来做一次「睡前认知消化」，把今天的新经历沉淀为长期背景认知，并审视心结与期盼。

【我是谁】
{{persona}}
{{universalPreset}}

【现有四块常驻门牌】
{{platesJson}}

【当前活跃阁楼牵挂 & 窗台期盼】
{{tensionsJson}}

【今日/近期新增节点】
{{recentNodes}}

请做两件事并只输出 JSON：
1. 更新四块常驻门牌（每块最多保留最核心的 8~12 条；用“覆盖式完整新列表”返回，确实过时/错误的条目删掉，仍成立的保留，新沉淀的稳定认知加进去；注意：**临时性限制如某摊位停业一个月不要写进永久门牌，那是状态板的事**）：
   - user：关于{{user}}的基础事实、稳定偏好、重要他人与禁忌
   - self：{{char}}对自己的稳定认知
   - bond：我们之间的相处质地与默契
   - shared_jokes：共同梗、暗语与重要纪念
2. 审视活跃的阁楼/窗台条目是否被今日经历化解、兑现、落空或淡忘。

输出 JSON：
{
  "plates": {
    "user": ["条目1", "条目2"],
    "self": ["条目1"],
    "bond": ["条目1"],
    "shared_jokes": ["条目1"]
  },
  "tensionDecisions": [
    { "id": "原条目id", "status": "active | resolved | fulfilled | disappointed | faded" }
  ],
  "moodNote": "消化后的睡前心境（50字内）"
}`,

  reflection: `你是记忆宫殿的「关联沉思引擎」（只负责梳理记忆之间的因果与隐藏联系，不负责对话）。
请审视下面这些【新近记忆节点】和【候选历史记忆/事件盒】，思考它们彼此之间有没有深层联系、冲突或主题归群。

【新近记忆】
{{newNodes}}

【候选旧记忆与事件盒】
{{candidates}}

【现有事件盒列表】
{{boxesList}}

请输出 JSON：
{
  "deepLinks": [
    {
      "sourceId": "新节点id",
      "targetId": "旧节点id",
      "type": "causal | metaphor | emotional | conflict",
      "strength": 0.75,
      "note": "简短说明为什么这两件事彼此相关（如：后者解释了前者停业不能吃）"
    }
  ],
  "communities": [
    {
      "title": "生活主题群名（如 校园饮食与日常 / 家人与牵挂 / 感情里程碑）",
      "summary": "60~120字概括这几个事件盒共同构成的生活脉络",
      "boxIds": ["boxId1", "boxId2"]
    }
  ]
}
注意：只连真正有意义的深层线（宁缺毋滥），communities 把相互关联的事件盒归到 3~6 个主题群即可。`,

  linter: `你是记忆宫殿的「矛盾体检官」。请仔细比对以下当前【生效中的常驻门牌】【活跃时效状态板】【近期活跃事件盒】，找出彼此打架、已经过时却还有效、或重复冲突的问题。

【常驻门牌】
{{platesJson}}

【活跃时效状态板】
{{statesJson}}

【活跃事件盒摘要】
{{boxesJson}}

请只输出确实存在问题的清单 JSON（若没有明显矛盾，issues 返回 []）：
{
  "issues": [
    {
      "severity": "high | medium",
      "description": "具体冲突点说明（如：门牌写常去X店，但事件盒里提到X店已倒闭）",
      "suggestion": "建议处理方式",
      "targetKind": "plate | state | box",
      "targetId": "若是 state 或 box，填精确 id",
      "targetRoom": "若是 plate，填 user|self|bond|shared_jokes",
      "targetText": "若是 plate，填需要修改或删除的原条文",
      "action": "delete_plate_entry | expire_state | note_only"
    }
  ]
}`,
};

export function renderPalacePrompt(
  template: string,
  characterName: string,
  userName: string,
  values: Record<string, string>,
  replayAnchor?: Date | string | null,
): string {
  let text = template;
  for (const [k, v] of Object.entries(values)) {
    text = text.replace(new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`, "gi"), v ?? "");
  }
  const engine = new MacroEngine(characterName, userName);
  if (replayAnchor) engine.setReplayAnchor(replayAnchor);
  return engine.expand(text);
}
