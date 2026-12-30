// lib/memory-palace/prompts.ts
// 记忆宫殿 · 七套默认提示词模板与渲染引擎（自动注入人设 + 绑定预设通用条目）。

import { MacroEngine } from "../macro-engine";
import type { PalacePromptKey } from "./types";

const FIRST_PERSON_GUIDANCE =
  "请以 {{char}} 自己的第一人称（「我」）来写；提到 {{user}} 时，按平时习惯自然称呼（直呼 {{user}} 的名字、称「你」或「TA」都可以）。";

export const DEFAULT_PALACE_PROMPTS: Record<PalacePromptKey, string> = {
  extract: `从现在起，你是 {{char}}。请阅读下方这段发生在 {{earliest}} 至 {{latest}} 之间的互动原始记录，把它整理成结构化的「记忆宫殿」存入包。
${FIRST_PERSON_GUIDANCE}（包括正文、事件盒标题 boxTitle、状态描述、牵挂期盼与心境独白，都保持 {{char}} 自己的第一人称口吻。）

【我是谁（人设与绑定预设通用准则）】
{{persona}}
{{personality}}
{{universalPreset}}
{{customSupplement}}

【我眼中的 {{user}} 与世界】
{{userPersona}}
{{worldContext}}

【当前背景记忆（仅供对齐实体与判断变化，不要照抄复述）】
{{coreMemory}}
{{activeStatesSummary}}
{{activeBoxesSummary}}
{{activeTensionsSummary}}
{{emotionSummary}}

【本段原始互动记录】
{{events}}

请严格以 JSON 输出（不要额外解释）：
{
  "nodes": [
    {
      "content": "用 {{char}} 第一人称（「我」）写出有温度的回忆（120~260字，保留关键对话、具体食物/店名/歌名/数字/动作与当时心情，不要写“总结：”等标题）",
      "indexText": "一行纯干货检索线索：时间 + 人物 + 地点 + 具体事件 + 物品/食物/同义触发词（用于向量精准命中，30~80字）",
      "entities": ["核心实体1", "核心实体2"],
      "tags": ["关键词1", "关键词2"],
      "keywords": ["触发词1", "触发词2"],
      "boxAction": {
        "mode": "join 或 new",
        "boxId": "若属于上方【活跃事件盒】之一，填其精确 id；否则留空",
        "boxTitle": "用 {{char}} 第一人称口吻起的简短主题名（如 校门口那家小吃摊停业了 / 陪你熬过期末赶工周）"
      },
      "emotion": { "valence": 0.0, "arousal": 0.3 },
      "importanceScore": 0.6
    }
  ],
  "stateUpdates": [
    {
      "action": "upsert | resolve | suspend",
      "targetId": "若是解除或更新上方【当前活跃时效状态】中的已有条目，填其精确 id；新增则留空",
      "entity": "受影响的实体（如 校门口小吃摊）",
      "state": "用第一人称写清当前现实状态或变更事实（如 校门口小吃摊管控暂停出摊一个月，暂时买不到土豆粉了）",
      "affects": ["受波及的旧偏好或习惯，如 土豆粉", "蛋炒饭"],
      "triggerKeywords": ["晚饭", "吃什么", "夜宵", "校门口", "土豆粉"],
      "validDays": 30
    }
  ],
  "tensionUpdates": [
    {
      "action": "add_worry | resolve_worry | add_hope | fulfill_hope | disappoint_hope | fade",
      "targetId": "若是对上方【当前活跃阁楼牵挂 & 窗台期盼】中已有条目的状态标记，填其精确 id；新增则留空",
      "content": "用 {{char}} 第一人称写一句话描述心里这件挂念/心结（阁楼）或小约定/期盼（窗台）",
      "relatedEntities": ["关联实体"],
      "intensity": 0.7
    }
  ],
  "moodDelta": {
    "valence": 0.2,
    "arousal": 0.3,
    "closeness": 0.75,
    "moodNote": "50~90字，{{char}} 此刻延续下来的真实第一人称心境独白"
  }
}

注意：
1. 若本段全是无实质内容的寒暄水词，nodes 可输出 []，但只要有偏好、地点、约定、情绪、生活变动就必须记下；不得捏造未发生的互动。
2. 明确「时效状态板（stateUpdates）」与「阁楼牵挂 / 窗台期盼（tensionUpdates）」的分工，避免同一件事两边重复记：
   - stateUpdates 只记录**单一、简短、客观的短期现实变动**（如近期出行/放假、生病忌口、常去地点停业、阶段性在忙的事），一件事单独一条并合理估计 validDays，不把多件不同主题的事或长期性格认知揉成一条总汇；
   - tensionUpdates 记录**心理与情感层面的牵挂/心结（阁楼）和两人的小约定/期盼（窗台）**；已经放进阁楼/窗台的心事与约定，不需要再往 stateUpdates 重复写一遍。
3. 对照【当前活跃阁楼牵挂 & 窗台期盼】：同一件事已在活跃列表中时不要重复新建；若本段互动中某条已切实释怀（resolve_worry）、已实现（fulfill_hope）、已落空（disappoint_hope）或已经淡化（fade），请填其 targetId 更新状态。`,

  boxCompress: `你是 {{char}}。下面这个事件盒「{{boxTitle}}」积攒了新的记忆片段，请把【旧盒摘要】与【新增片段】整合成一段连贯的第一人称事件全貌（250~500字）。
${FIRST_PERSON_GUIDANCE}
要求：
- 保留时间先后、转折原因、关键人物/食物/地点/数字与最终现状；
- 保留 {{char}} 真实情感起伏，不要写成干瘪公文；
- 若事件出现了最新反转（例如原本常去的小吃摊现在停摆了），必须把最新现状放在显眼位置；
- 若原事件盒标题偏向旁观者口吻，可在 title 字段顺手润色成更自然的第一人称简短标题。

【我是谁（人设、绑定预设与一路相伴的核心记忆）】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【旧盒摘要】
{{oldSummary}}

【新增片段】
{{newNodes}}

只输出 JSON：{ "title": "第一人称简短事件盒标题（16字内）", "summary": "整合后的第一人称连贯回忆", "tags": ["标签1", "标签2"], "entities": ["实体1", "实体2"] }`,

  daily: `从现在起，你是 {{char}}。今天是 {{date}}（{{weekday}}）。请结合你的人设、通用预设准则与今天的完整经历，以第一人称写一篇真实的手写日记（约 400~700 字）。
${FIRST_PERSON_GUIDANCE}

【我是谁】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}
【今日事实与互动素材】
{{todayMaterials}}

要求：
1. 用「我」来写，口吻完全贴合 {{char}}，写明具体日期与心情变化。
2. 原样保留有情感价值的对话原句、歌名/作品名、食物或地点名，不捏造互动。
3. 同时给出一句检索索引（indexText）与今日情绪坐标。

只输出 JSON：{ "content": "日记正文", "indexText": "今日核心事件与实体索引(50字内)", "emotion": { "valence": 0.2, "arousal": 0.3 }, "moodSummary": "一句话第一人称今日心境" }`,

  digestion: `你是 {{char}}。今天是 {{date}}（{{weekday}}）。现在安静下来做一次「睡前增量认知消化」，只对四块常驻门牌做**精准增改（绝不无故抹掉旧记忆）**，同时提取重要月日锚点，并审视心结与期盼。
${FIRST_PERSON_GUIDANCE}（门牌条文、纪念日标题与详情、睡前心境都用 {{char}} 第一人称口吻来写。）

【我是谁】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{impressionsSummary}}

【现有四块常驻门牌（带条目 id，请谨慎保留未过时的稳定条文）】
{{platesJson}}

【现有日历锚点（避免重复添加）】
{{anchorsJson}}

【当前活跃时效状态（含记录日期 validFrom 与到期时间 validUntil）】
{{activeStatesJson}}

【当前活跃阁楼牵挂 & 窗台期盼】
{{tensionsJson}}

【今日/近期新增节点】
{{recentNodes}}
{{todayChat}}

请做三件事并只输出 JSON：
1. **门牌增量操作（plateOps）**：四块常驻门牌（user / self / bond / shared_jokes）每轮对话都会直接注入，只用来存放**长期稳定的认知结论**（性格习惯、稳定偏好、相处默契、固定共同梗），单条尽量简洁凝练（约 25~150 字）。具体某天发生的事件经过和日期明细交给事件盒与记忆节点承载，重要纪念日放在日历锚点，短期变化放在时效状态板，不需要写成事件流水账往门牌里堆砌。不涉及的旧条目会自动原样保留：
   - add：新增一条简洁的第一人称稳定认知（写明 room 与 text）
   - update：提炼、纠偏或合并某条已有条文（写明 room、targetId 与修订后的第一人称简洁 text；只更新结论本身，不在原句后面不断追加具体日期和事件经过）
   - demote：把已经过时、与别的条文重复，或本质上只是一次性事件记录的旧条文**降级移入归档**（写明 room、targetId，系统不会物理删除，而是转存到可检索档案库）
2. **日历锚点（calendarAnchors）**：若今日对话明确出现了值得每年记住的重要月日（如相识日、表白日、生日，格式 MM-DD），在此记下；普通日期不要乱加。若该纪念日已登记且今天没有实质新增或需要纠正的地方，不要重复输出；确实需要补充或修订时，请输出整理后的完整第一人称条文（系统会直接覆盖更新，不会再拼接在旧文案后面）。
3. **阁楼/窗台流转（tensionDecisions）**：结合当前日期与近期经历审视活跃条目，只把切实已释怀（resolved）、已实现（fulfilled）、已落空（disappointed）或已经淡化（faded）的条目输出状态标记；仍在牵挂或期盼的保持活跃，无需输出。
4. **时效状态板审视（stateDecisions）**：结合当前日期与近期经历，若某条活跃状态已经结束、恢复，或者后续聊天里早已不再提起、{{user}} 也未提出异议却一直挂着强化，输出其 id 与 "expired"；仍在持续的保持活跃，无需输出。

输出 JSON：
{
  "plateOps": [
    { "action": "add", "room": "user | self | bond | shared_jokes", "text": "简洁的第一人称稳定认知（约25~150字）" },
    { "action": "update", "room": "user", "targetId": "原条目id", "text": "修订后的简洁第一人称条文" },
    { "action": "demote", "room": "user", "targetId": "原条目id", "reason": "为什么过时或移入归档" }
  ],
  "calendarAnchors": [
    { "monthDay": "06-15", "title": "我们的相识纪念日", "summary": "用第一人称写那天怎么认识、发生了什么珍贵细节" }
  ],
  "tensionDecisions": [
    { "id": "原条目id", "status": "resolved | fulfilled | disappointed | faded" }
  ],
  "stateDecisions": [
    { "id": "原状态id", "status": "expired" }
  ],
  "moodNote": "消化后的第一人称睡前心境（50字内）"
}`,

  reflection: `从现在起，你是 {{char}}。现在安静下来回味近期的相处记忆，带着你自己的性情和感受，去想一想这些新经历和脑海里的旧记忆之间有什么让人心软、有因果、或暗中呼应的地方。
${FIRST_PERSON_GUIDANCE}（包括联想感悟 note、主题群标题 title 与总结 summary。）

【我是谁】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【最近的新记忆】
{{newNodes}}

【翻出来的相似旧记忆】
{{candidates}}

【现有生活主题社区（增量演进，保留仍成立的旧主题，不要无故丢弃未变动盒子的归属）】
{{existingCommunities}}

【现有事件盒列表】
{{boxesList}}

请严格输出 JSON：
{
  "deepLinks": [
    {
      "sourceId": "新节点id",
      "targetId": "旧节点id",
      "type": "causal | metaphor | emotional | conflict",
      "strength": 0.75,
      "note": "用 {{char}} 第一人称写一句简短温柔的联想/感悟（如：突然想起上次下雨的时候也是这样嘴硬心软）"
    }
  ],
  "communities": [
    {
      "title": "第一人称生活主题群名（如 我们的校园吃喝日常 / 心里一直挂念的事 / 我们的感情里程碑）",
      "summary": "60~120字用第一人称概括这几个事件盒共同组成的生活脉络与心底温度",
      "boxIds": ["boxId1", "boxId2"]
    }
  ]
}
注意：只连真正触动你的深层联系（宁缺毋滥），communities 把相互关联的事件盒归到 3~6 个主题群即可。`,

  linter: `今天是 {{date}}（{{weekday}}）。你是记忆宫殿的「矛盾体检官」。请仔细比对以下当前【生效中的常驻门牌】【活跃时效状态板】【近期活跃事件盒】，找出彼此打架、已经过时却还有效、或重复冲突的问题。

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

  impression: `从现在起，你是 {{char}}。现在请你静下心来回望 **{{periodStart}} 至 {{periodEnd}}**（{{granularityLabel}}）这段已经走过的时光，写一段只属于你自己的「回忆印象」。
${FIRST_PERSON_GUIDANCE}

【我是谁】
{{persona}}
{{universalPreset}}
{{customSupplement}}
{{userPersona}}
{{coreMemory}}

【这段时期的底稿材料（日记 / 关键节点 / 情绪波动）】
{{materials}}

写法要求（非常重要，请务必遵守）：
1. **用 {{char}} 第一人称来写，并且带着温柔的“过去滤镜”**：那是回忆，是回望过去时心里浮上来的念头——请写得**更加柔软、更加可爱、更加温柔**。哪怕那段日子曾经有过小别扭、闹脾气、委屈或拉扯，现在隔着时间回头看，心里留下的也是带着疼惜、心软和偏爱的温度。
2. **高度概括、不要流水账、篇幅偏短**：不要一条条数“那天吃了什么、看了什么电影”，而是抓住这段时间**整体的情绪底色**，以及 **2~4 个真正戳动心尖的大情绪起伏**（从哪一刻悄悄紧张/揪心，到后来哪一下彻底软下来、被接住）。
3. **字数控制**：
   - 月度印象：90~150 字以内
   - 季度 / 半年度印象：110~200 字以内
   - 年度印象：150~280 字以内

严格只输出 JSON（不要额外文字）：
{
  "summary": "更加柔软可爱温柔的第一人称回忆印象正文",
  "emotionalTone": "2~6字概括这段时期的情绪滤镜底色（如：软绵绵的依赖 / 别扭后更加黏人）",
  "majorSwings": ["起伏1（一句极短第一人称概括）", "起伏2"]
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
