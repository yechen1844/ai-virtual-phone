package app.floatphone.shell

import org.json.JSONArray
import org.json.JSONObject

/**
 * 原生端回复拆条 & 双语 & 表情包解析器（对齐前端 parseAIResponse + splitBilingualText）：
 *  - 剥离 <think>、<state>、<status>、<inner_monologue>、[状态栏]、[内心]、[获取指令/执行动作] 等隐藏块
 *  - 按 \n\n+ 分段，并把夹在文中的 [表情包:名字] / [表情:名字] / [语音条:...] / [照片:...] 拆成独立气泡
 *  - 对含 "|" 且右侧含中文的句子拆分为双语结构 { original, translated }
 *  - 查 synced stickersMap 把表情包映射成真实 imageUrl 或大号 emoji，避免退化成纯文字
 */
object PetReplyParser {

    data class OutputRegexRule(
        val pattern: String,
        val flags: String = "",
        val replace: String = "",
        val trimStrings: List<String> = emptyList(),
    )

    private val STICKER_TAG_RE = Regex("""\[(?:表情包|表情)\s*[:：]\s*([^\]\n]+)\]""")
    private val VOICE_TAG_RE = Regex("""\[语音条\s*[:：]\s*([^\]\n]+)\]""")
    private val PHOTO_TAG_RE = Regex("""\[(?:照片|拍照|使用参考图)\s*[:：]\s*([^\]\n]+)\]""")
    private val QUOTE_PREFIX_RE = Regex("""^\[引用\s*[:：][^\]]+\]\s*""")
    private val CJK_RE = Regex("""[\u3400-\u9FFF]""")
    private val REPLACE_REF_RE = Regex("""\$(\d+)|\$<([^>]+)>""")

    fun parseOutputRegexRules(arr: JSONArray?): List<OutputRegexRule> {
        if (arr == null || arr.length() == 0) return emptyList()
        val out = ArrayList<OutputRegexRule>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val pattern = obj.optString("pattern", "")
            if (pattern.isEmpty()) continue
            val trimsArr = obj.optJSONArray("trimStrings")
            val trims = if (trimsArr != null) {
                (0 until trimsArr.length()).mapNotNull { trimsArr.optString(it, "").takeIf { s -> s.isNotEmpty() } }
            } else {
                emptyList()
            }
            out.add(
                OutputRegexRule(
                    pattern = pattern,
                    flags = obj.optString("flags", ""),
                    replace = obj.optString("replace", ""),
                    trimStrings = trims,
                ),
            )
        }
        return out
    }

    private fun renderRegexReplacement(match: MatchResult, rule: OutputRegexRule): String {
        if (rule.replace.isEmpty()) return ""
        return REPLACE_REF_RE.replace(rule.replace) { ref ->
            val rawCapture = if (ref.groupValues[1].isNotEmpty()) {
                val idx = ref.groupValues[1].toIntOrNull() ?: -1
                if (idx >= 0) match.groupValues.getOrNull(idx).orEmpty() else ""
            } else {
                val name = ref.groupValues[2]
                if (name.isNotEmpty()) runCatching { match.groups[name]?.value }.getOrNull().orEmpty() else ""
            }
            var trimmed = rawCapture
            for (ts in rule.trimStrings) {
                if (ts.isNotEmpty()) trimmed = trimmed.replace(ts, "")
            }
            trimmed
        }
    }

    fun applyOutputRegexRules(raw: String, rules: List<OutputRegexRule>?): String {
        if (raw.isEmpty() || rules.isNullOrEmpty()) return raw
        var s = raw
        for (rule in rules) {
            if (rule.pattern.isEmpty()) continue
            val opts = mutableSetOf<RegexOption>()
            if ('i' in rule.flags) opts.add(RegexOption.IGNORE_CASE)
            if ('m' in rule.flags) opts.add(RegexOption.MULTILINE)
            if ('s' in rule.flags) opts.add(RegexOption.DOT_MATCHES_ALL)
            val rx = runCatching { Regex(rule.pattern, opts) }.getOrNull() ?: continue
            s = runCatching {
                if ('g' in rule.flags) {
                    rx.replace(s) { m -> renderRegexReplacement(m, rule) }
                } else {
                    val m = rx.find(s)
                    if (m != null) s.replaceRange(m.range, renderRegexReplacement(m, rule)) else s
                }
            }.getOrDefault(s)
        }
        return s
    }

    fun cleanNativeTurnForPrompt(
        raw: String,
        extraThinkingTag: String? = null,
        stripTexts: List<String>? = null,
        outputRegexRules: List<OutputRegexRule>? = null,
    ): String {
        val afterRegex = applyOutputRegexRules(raw, outputRegexRules)
        return cleanHiddenBlocks(afterRegex, extraThinkingTag, stripTexts)
    }

    fun cleanHiddenBlocks(
        raw: String,
        extraThinkingTag: String? = null,
        stripTexts: List<String>? = null,
    ): String {
        var s = raw
            .replace("\r\n", "\n")
            .replace("\r", "\n")

        // 优先清理预设自定义的思维链标签，再清理默认标签（避免自定义标签内偶现 </think> 提前截断）
        val extraTag = extraThinkingTag?.trim()?.takeIf { it.isNotEmpty() }
        val thinkingTags = linkedSetOf<String>()
        if (extraTag != null) thinkingTags.add(extraTag)
        thinkingTags.addAll(listOf("think", "thinking", "thought"))
        for (tag in thinkingTags) {
            val escaped = Regex.escape(tag)
            // 先剥离成对闭合的 <tag ...>...</tag>
            s = s.replace(Regex("""<$escaped(?=[\s>])[^>]*>[\s\S]*?</$escaped\s*>""", RegexOption.IGNORE_CASE), "")
            val closeRe = Regex("""</$escaped\s*>""", RegexOption.IGNORE_CASE)
            val closeMatch = closeRe.find(s)
            if (closeMatch != null) {
                // 仅在预设显式启用该思维链标签（存在预填开始标签场景）且闭合后仍有正文时才截去前段；
                // 否则只移除孤立的闭合标签本身，防止错位/句尾的 </thinking> 把整段正常正文砍光
                if (extraTag != null && tag.equals(extraTag, ignoreCase = true)) {
                    val afterClose = s.substring(closeMatch.range.last + 1)
                    s = if (afterClose.isNotBlank()) afterClose else s.removeRange(closeMatch.range)
                } else {
                    s = s.removeRange(closeMatch.range)
                }
            }
            s = s.replace(Regex("""<$escaped(?=[\s>])[^>]*>""", RegexOption.IGNORE_CASE), "")
        }

        if (!stripTexts.isNullOrEmpty()) {
            for (token in stripTexts) {
                if (token.isNotEmpty()) s = s.replace(token, "")
            }
        }

        s = s
            .replace(Regex("""<state>[\s\S]*?</state>""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""<status>[\s\S]*?</status>""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""<inner_monologue>[\s\S]*?</inner_monologue>""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\[状态栏\][\s\S]*?\[/状态栏\]"""), "")
            .replace(Regex("""\[内心\][\s\S]*?\[/内心\]"""), "")
            .replace(Regex("""\[(?:执行动作|获取指令)\s*[:：][^\]]*\]"""), "")
            .replace(Regex("""</?(?:char_status|status_panel|state_update|action|tool_call)[^>]*>""", RegexOption.IGNORE_CASE), "")
        // 清理类似 [好感度:+1] 的方括号数值状态标签（排除表情包/语音条/照片/位置/音乐/引用）
        s = s.replace(
            Regex("""\[(?!表情包|表情|语音条|照片|拍照|使用参考图|位置|音乐|音乐分享|引用|我向)[^\]\n:：]{1,16}\s*[:：]\s*[+-]?\d+(?:\.\d+)?%?\]"""),
            "",
        )
        return s.replace(Regex("""\n{3,}"""), "\n\n").trim()
    }

    /** 通知栏与纯文本摘要用：清理掉标签并压成一句简短 preview */
    fun cleanForNotificationPreview(
        raw: String,
        maxLen: Int = 120,
        extraThinkingTag: String? = null,
        stripTexts: List<String>? = null,
        outputRegexRules: List<OutputRegexRule>? = null,
    ): String {
        val afterRegex = applyOutputRegexRules(raw, outputRegexRules)
        val cleaned = cleanHiddenBlocks(afterRegex, extraThinkingTag, stripTexts)
            .replace(STICKER_TAG_RE) { m -> "[${m.groupValues[1].trim()}]" }
            .replace(VOICE_TAG_RE) { m -> "[语音] ${m.groupValues[1].trim()}" }
            .replace(PHOTO_TAG_RE) { m -> "[照片: ${m.groupValues[1].trim()}]" }
            .replace(Regex("""\s*\n+\s*"""), " ")
            .trim()
        return if (cleaned.length > maxLen) cleaned.substring(0, maxLen) + "…" else cleaned
    }

    /** 把完整回复拆成独立的气泡 JSONArray：[{ isUser, original, translated, imageUrl, emoji }] */
    fun parseToBubbles(
        raw: String,
        stickersMap: JSONObject? = null,
        isUser: Boolean = false,
        extraThinkingTag: String? = null,
        stripTexts: List<String>? = null,
        outputRegexRules: List<OutputRegexRule>? = null,
    ): JSONArray {
        val out = JSONArray()
        val afterRegex = applyOutputRegexRules(raw, outputRegexRules)
        val cleaned = cleanHiddenBlocks(afterRegex, extraThinkingTag, stripTexts)
        if (cleaned.isBlank()) return out

        val segments = cleaned.split(Regex("""\n\n+"""))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

        for (seg in segments) {
            // 把一行里夹着的 [表情包:xx] / [语音条:xx] / [照片:xx] 全部拆开成独立气泡
            parseSegmentParts(seg, stickersMap, isUser, out)
        }
        return out
    }

    private fun parseSegmentParts(
        segment: String,
        stickersMap: JSONObject?,
        isUser: Boolean,
        out: JSONArray,
    ) {
        val tokenRe = Regex(
            """\[(?:表情包|表情)\s*[:：]\s*([^\]\n]+)\]|\[语音条\s*[:：]\s*([^\]\n]+)\]|\[(?:照片|拍照|使用参考图)\s*[:：]\s*([^\]\n]+)\]"""
        )
        var cursor = 0
        for (match in tokenRe.findAll(segment)) {
            if (match.range.first > cursor) {
                val before = segment.substring(cursor, match.range.first).trim()
                if (before.isNotEmpty()) emitTextLines(before, isUser, out)
            }
            val stickerName = match.groupValues[1].trim()
            val voiceText = match.groupValues[2].trim()
            val photoLabel = match.groupValues[3].trim()
            when {
                stickerName.isNotEmpty() -> emitStickerBubble(stickerName, stickersMap, isUser, out)
                voiceText.isNotEmpty() -> emitSingleTextBubble("🎤 $voiceText", isUser, out)
                photoLabel.isNotEmpty() -> emitSingleTextBubble("📷 [$photoLabel]", isUser, out)
            }
            cursor = match.range.last + 1
        }
        if (cursor < segment.length) {
            val tail = segment.substring(cursor).trim()
            if (tail.isNotEmpty()) emitTextLines(tail, isUser, out)
        }
    }

    private fun emitTextLines(chunk: String, isUser: Boolean, out: JSONArray) {
        // 如果一段内存在多行（且不是双语对块/代码块），按主聊天常见节奏视双语情况处理：
        // 若整块是双语（或不含换行），直接当一个气泡；若每行都是独立短句且没有成对双语，可适当保留整块或拆双语。
        val cleanChunk = QUOTE_PREFIX_RE.replace(chunk, "").trim()
        if (cleanChunk.isEmpty()) return
        emitSingleTextBubble(cleanChunk, isUser, out)
    }

    private fun emitSingleTextBubble(text: String, isUser: Boolean, out: JSONArray) {
        val bi = if (!isUser) splitBilingual(text) else null
        out.put(JSONObject().apply {
            put("isUser", isUser)
            if (bi != null) {
                put("original", bi.first)
                put("translated", bi.second)
            } else {
                put("original", text)
                put("translated", "")
            }
            put("imageUrl", "")
            put("emoji", "")
        })
    }

    private fun emitStickerBubble(
        name: String,
        stickersMap: JSONObject?,
        isUser: Boolean,
        out: JSONArray,
    ) {
        val entry = lookupStickerEntry(name, stickersMap)
        val img = entry?.optString("imageUrl")?.trim().orEmpty()
        val emoji = entry?.optString("emoji")?.trim().orEmpty()
        out.put(JSONObject().apply {
            put("isUser", isUser)
            if (img.isNotEmpty()) {
                put("original", "")
                put("translated", "")
                put("imageUrl", img)
                put("emoji", "")
            } else if (emoji.isNotEmpty()) {
                put("original", "")
                put("translated", "")
                put("imageUrl", "")
                put("emoji", emoji)
            } else {
                put("original", "[$name]")
                put("translated", "")
                put("imageUrl", "")
                put("emoji", "")
            }
        })
    }

    private fun lookupStickerEntry(name: String, stickersMap: JSONObject?): JSONObject? {
        if (stickersMap == null) return null
        stickersMap.optJSONObject(name)?.let { return it }
        val lower = name.lowercase()
        val keys = stickersMap.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            if (k.trim().equals(lower, ignoreCase = true)) {
                return stickersMap.optJSONObject(k)
            }
        }
        return null
    }

    private fun splitBilingual(raw: String): Pair<String, String>? {
        val trimmed = raw.replace("\\n", "\n").trim()
        if (trimmed.isEmpty() || trimmed.contains("```") || trimmed.contains("<script", true) || trimmed.contains("<style", true)) {
            return null
        }
        val firstPipe = trimmed.indexOf('|')
        if (firstPipe <= 0) return null
        if (firstPipe == trimmed.lastIndexOf('|')) {
            val orig = trimmed.substring(0, firstPipe).trim()
            val trans = trimmed.substring(firstPipe + 1).trim()
            if (orig.isNotEmpty() && trans.isNotEmpty() && CJK_RE.containsMatchIn(trans)) {
                return Pair(orig, trans)
            }
            return null
        }
        if (trimmed.contains('\n')) {
            val origLines = mutableListOf<String>()
            val transLines = mutableListOf<String>()
            var hits = 0
            for (rawLine in trimmed.split('\n')) {
                val line = rawLine.trim()
                if (line.isEmpty()) {
                    origLines.add("")
                    transLines.add("")
                    continue
                }
                val p = line.indexOf('|')
                if (p > 0 && p == line.lastIndexOf('|')) {
                    val o = line.substring(0, p).trim()
                    val t = line.substring(p + 1).trim()
                    if (o.isEmpty() || t.isEmpty() || !CJK_RE.containsMatchIn(t)) return null
                    origLines.add(o)
                    transLines.add(t)
                    hits++
                } else {
                    origLines.add(line)
                    transLines.add(line)
                }
            }
            if (hits > 0) {
                return Pair(origLines.joinToString("\n").trim(), transLines.joinToString("\n").trim())
            }
        }
        return null
    }
}
