package app.floatphone.shell

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * 身旁 & 桌宠本地规则共享仓库（SharedPreferences 持久化），
 * 供 MainActivity、FloatAccessibilityService、KeepAliveService 三方同步读取。
 */
object FloatCompanionStore {
    private const val PREFS_NAME = "float_companion_prefs"
    private const val KEY_RULES_JSON = "companion_rules_json"
    private const val KEY_PAUSED_READING = "privacy_paused_reading"
    private const val KEY_MANUAL_CLASS_MUTE = "manual_class_mute"
    private const val KEY_NO_AUDIO_KEEPALIVE = "no_audio_keepalive"
    private const val KEY_SCREEN_OFF_SINCE = "screen_off_since_ms"
    private const val KEY_APP_LOCKS_JSON = "app_locks_json"
    private const val KEY_EMERGENCY_BYPASS_JSON = "emergency_bypass_json"
    private const val KEY_EMERGENCY_BYPASS_LOG_JSON = "emergency_bypass_log_json"
    private const val KEY_PET_CONFIG_JSON = "pet_config_json"
    private const val KEY_TIMED_WAKES_JSON = "native_timed_wakes_json"
    private const val KEY_LLM_CONFIG_JSON = "native_llm_config_json"
    private const val KEY_DELIVERED_WAKES_JSON = "delivered_timed_wakes_json"
    private const val KEY_BG_BUNDLE_JSON = "native_bg_bundle_json"
    private const val KEY_LAST_PROACTIVE_AT = "last_native_proactive_at"
    private const val KEY_PENDING_NATIVE_TURNS_JSON = "pending_native_pet_turns_json"
    private const val KEY_NATIVE_TURN_SEQ = "native_turn_seq"
    private const val KEY_COMPLETED_BG_TASK_IDS_JSON = "completed_native_bg_task_ids_json"
    private const val KEY_LAST_NATIVE_USER_CHAT_MAP_JSON = "last_native_user_chat_map_json"
    private const val KEY_STEP_DAY = "step_counter_day"
    private const val KEY_STEP_BASELINE = "step_counter_baseline"
    private const val KEY_STEP_LAST_RAW = "step_counter_last_raw"
    private const val KEY_STEP_CARRY_OFFSET = "step_counter_carry_offset"
    private const val KEY_LAST_REPORTED_STEP_DAY = "last_reported_step_day"
    private const val KEY_LAST_REPORTED_STEPS = "last_reported_steps"
    private const val KEY_PROACTIVE_IN_FLIGHT_MAP_JSON = "proactive_in_flight_map_json"
    private const val KEY_LAST_PROACTIVE_MAP_JSON = "last_proactive_map_json"
    private const val KEY_MAIN_CHAT_ACTIVITY_MAP_JSON = "main_chat_activity_map_json"
    private const val KEY_MAIN_CHAT_TAIL_TURNS_JSON = "main_chat_tail_turns_json"
    // 进行中占位的有效期：要盖住一次慢模型的完整请求（700 秒超时 + 余量），
    // 否则生成时间一长会被误判过期，同一会话又发起第二次主动消息。
    private const val PROACTIVE_IN_FLIGHT_TTL_MS = 720_000L

    data class MainChatActivity(
        val lastAt: Long = 0L,
        val lastUserAt: Long = 0L,
        val lastAssistantAt: Long = 0L,
    )

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isPausedReading(ctx: Context): Boolean =
        prefs(ctx).getBoolean(KEY_PAUSED_READING, false)

    fun setPausedReading(ctx: Context, paused: Boolean) {
        prefs(ctx).edit().putBoolean(KEY_PAUSED_READING, paused).apply()
    }

    fun isManualClassMute(ctx: Context): Boolean =
        prefs(ctx).getBoolean(KEY_MANUAL_CLASS_MUTE, false)

    fun setManualClassMute(ctx: Context, muted: Boolean) {
        prefs(ctx).edit().putBoolean(KEY_MANUAL_CLASS_MUTE, muted).apply()
    }

    fun isNoAudioKeepAlive(ctx: Context): Boolean =
        prefs(ctx).getBoolean(KEY_NO_AUDIO_KEEPALIVE, false)

    fun setNoAudioKeepAlive(ctx: Context, enabled: Boolean) {
        prefs(ctx).edit().putBoolean(KEY_NO_AUDIO_KEEPALIVE, enabled).apply()
    }

    // ── 息屏时长：记录进入"息屏/锁屏"的时刻，亮屏解锁后清除 ──

    /** 读取有效的息屏起点；负数、未来时间或超过 7 天都视为无效 */
    fun getScreenOffSince(ctx: Context): Long {
        val since = prefs(ctx).getLong(KEY_SCREEN_OFF_SINCE, 0L)
        val now = System.currentTimeMillis()
        if (since <= 0L || since > now || now - since > 7L * 24 * 3600 * 1000L) return 0L
        return since
    }

    /** 进入息屏/锁屏：只在还没有有效起点时记一次，持久化保存，服务重启后继续算 */
    fun markScreenOff(ctx: Context, now: Long = System.currentTimeMillis()) {
        val sp = prefs(ctx)
        val existing = sp.getLong(KEY_SCREEN_OFF_SINCE, 0L)
        val valid = existing > 0L && existing <= now && now - existing <= 7L * 24 * 3600 * 1000L
        if (!valid) sp.edit().putLong(KEY_SCREEN_OFF_SINCE, now).apply()
    }

    /** 亮屏解锁：清掉息屏起点 */
    fun clearScreenOffSince(ctx: Context) {
        val sp = prefs(ctx)
        if (sp.getLong(KEY_SCREEN_OFF_SINCE, 0L) != 0L) {
            sp.edit().putLong(KEY_SCREEN_OFF_SINCE, 0L).apply()
        }
    }

    /** 当前已息屏多少秒；无有效起点时返回 0 */
    fun getScreenOffSeconds(ctx: Context): Long {
        val since = getScreenOffSince(ctx)
        if (since <= 0L) return 0L
        return ((System.currentTimeMillis() - since) / 1000L).coerceAtLeast(0L)
    }

    @Volatile private var cachedRulesRaw: String? = null
    @Volatile private var cachedPrivacyPackages: Set<String> = emptySet()
    @Volatile private var cachedAppLocksRaw: String? = null
    @Volatile private var cachedEmergencyBypassRaw: String? = null
    @Volatile private var cachedCompletedBgTaskIds: MutableSet<String>? = null
    private const val MAX_DELIVERED_WAKES = 100

    fun getRulesJson(ctx: Context): String =
        cachedRulesRaw ?: (prefs(ctx).getString(KEY_RULES_JSON, "{}") ?: "{}").also { cachedRulesRaw = it }

    fun saveRulesJson(ctx: Context, json: String) {
        cachedRulesRaw = json
        cachedPrivacyPackages = parsePrivacyPackages(json)
        prefs(ctx).edit().putString(KEY_RULES_JSON, json).apply()
    }

    private fun parsePrivacyPackages(json: String): Set<String> {
        val arr = runCatching { JSONObject(json) }.getOrNull()?.optJSONArray("privacyPackages") ?: return emptySet()
        val set = HashSet<String>(arr.length())
        for (i in 0 until arr.length()) {
            val s = arr.optString(i)
            if (s.isNotBlank()) set.add(s)
        }
        return set
    }

    fun getPetConfigJson(ctx: Context): String =
        prefs(ctx).getString(KEY_PET_CONFIG_JSON, "{}") ?: "{}"

    fun savePetConfigJson(ctx: Context, json: String) {
        prefs(ctx).edit().putString(KEY_PET_CONFIG_JSON, json).apply()
    }

    fun getRulesObject(ctx: Context): JSONObject {
        return runCatching { JSONObject(getRulesJson(ctx)) }.getOrElse { JSONObject() }
    }

    /** 检查某包名是否在“隐私免读名单”内（走内存集合缓存，避免主线程反复 JSON.parse） */
    fun isPrivacyPackage(ctx: Context, pkg: String): Boolean {
        if (pkg.isBlank()) return false
        if (cachedRulesRaw == null) {
            cachedPrivacyPackages = parsePrivacyPackages(getRulesJson(ctx))
        }
        return cachedPrivacyPackages.contains(pkg)
    }

    /** 检查当前是否处于“上课/静音免打扰时段”（固定课表或手动开关） */
    fun isInQuietPeriod(ctx: Context): Boolean {
        if (isManualClassMute(ctx)) return true
        val schedules = getRulesObject(ctx).optJSONArray("quietSchedules") ?: return false
        val cal = Calendar.getInstance()
        val rawDow = cal.get(Calendar.DAY_OF_WEEK)
        val dayOfWeek = if (rawDow == Calendar.SUNDAY) 7 else rawDow - 1
        val nowMinutes = cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)

        for (i in 0 until schedules.length()) {
            val item = schedules.optJSONObject(i) ?: continue
            if (!item.optBoolean("enabled", true)) continue
            val days = item.optJSONArray("days")
            var dayMatch = true
            if (days != null && days.length() > 0) {
                dayMatch = false
                for (d in 0 until days.length()) {
                    if (days.optInt(d) == dayOfWeek) {
                        dayMatch = true
                        break
                    }
                }
            }
            if (!dayMatch) continue

            val startMin = parseHhMm(item.optString("start", ""))
            val endMin = parseHhMm(item.optString("end", ""))
            if (startMin < 0 || endMin < 0) continue

            val matched = if (startMin <= endMin) {
                nowMinutes in startMin until endMin
            } else {
                nowMinutes >= startMin || nowMinutes < endMin
            }
            if (matched) return true
        }
        return false
    }

    private fun parseHhMm(str: String): Int {
        val parts = str.trim().split(":")
        if (parts.size != 2) return -1
        val h = parts[0].toIntOrNull() ?: return -1
        val m = parts[1].toIntOrNull() ?: return -1
        if (h !in 0..23 || m !in 0..59) return -1
        return h * 60 + m
    }

    // ── 应用约定锁定记录（packageName -> 解锁时间戳 ms） ──

    // 仅用于「回到 Float / 桌面」后留出 5 秒手动关闭悬浮小屏，不计入应急放行次数
    private val gateDismissGraceMap = ConcurrentHashMap<String, Long>()

    fun grantGateDismissGrace(packageName: String, seconds: Int = 5) {
        if (packageName.isBlank() || seconds <= 0) return
        gateDismissGraceMap[packageName] = System.currentTimeMillis() + seconds * 1000L
    }

    private fun isInGateDismissGrace(packageName: String): Boolean {
        val until = gateDismissGraceMap[packageName] ?: return false
        if (until > System.currentTimeMillis()) return true
        gateDismissGraceMap.remove(packageName)
        return false
    }

    fun getAppLocks(ctx: Context): JSONObject {
        val raw = cachedAppLocksRaw ?: (prefs(ctx).getString(KEY_APP_LOCKS_JSON, "{}") ?: "{}").also { cachedAppLocksRaw = it }
        if (raw == "{}") return JSONObject()
        return runCatching { JSONObject(raw) }.getOrElse { JSONObject() }
    }

    /** 绝对禁止锁定的系统核心包名，防止变砖 */
    fun isProtectedPackage(ctx: Context, pkg: String): Boolean {
        if (pkg.isBlank() || pkg == ctx.packageName) return true
        val lower = pkg.lowercase()
        if (lower == "com.android.settings" ||
            lower == "com.android.systemui" ||
            lower == "com.android.phone" ||
            lower == "com.android.server.telecom" ||
            lower == "com.android.packageinstaller" ||
            lower == "com.google.android.packageinstaller" ||
            lower.contains("launcher") ||
            lower.contains("home") && lower.startsWith("com.android")
        ) {
            return true
        }
        return false
    }

    data class BypassGrantResult(
        val lockId: String,
        val sessionCount: Int,
        val todayTotal: Int,
        val label: String,
    )

    data class ActiveLockBypassInfo(
        val packageName: String,
        val label: String,
        val lockId: String,
        val sessionCount: Int,
        val unlockAt: Long,
    )

    data class BypassSummary(
        val todayTotal: Int,
        val activeLocks: List<ActiveLockBypassInfo>,
    )

    private fun resolveAppLabelFallback(ctx: Context, pkg: String, explicitLabel: String): String {
        val trimmed = explicitLabel.trim()
        if (trimmed.isNotEmpty()) return trimmed
        return runCatching {
            val ai = ctx.packageManager.getApplicationInfo(pkg, 0)
            ctx.packageManager.getApplicationLabel(ai).toString().trim()
        }.getOrDefault("").ifEmpty { pkg }
    }

    /** 读取当前锁定会话内已使用「应急放行 1 分钟」的次数 */
    @Synchronized
    fun getLockBypassCount(ctx: Context, packageName: String): Int {
        val locks = getAppLocks(ctx)
        val info = locks.optJSONObject(packageName) ?: return 0
        val unlockAt = info.optLong("unlockAt", 0L)
        if (unlockAt <= System.currentTimeMillis()) return 0
        return info.optInt("bypassCount", 0).coerceAtLeast(0)
    }

    /** 授予某应用 1 分钟应急放行，并按「本次锁定」独立计数 + 记录自然日总参考数 */
    @Synchronized
    fun grantEmergencyBypass(
        ctx: Context,
        packageName: String,
        seconds: Int = 60,
        appLabel: String = "",
    ): BypassGrantResult {
        val now = System.currentTimeMillis()
        val label = resolveAppLabelFallback(ctx, packageName, appLabel)

        val bypassRaw = prefs(ctx).getString(KEY_EMERGENCY_BYPASS_JSON, "{}") ?: "{}"
        val bypassObj = runCatching { JSONObject(bypassRaw) }.getOrElse { JSONObject() }
        bypassObj.put(packageName, now + seconds * 1000L)

        // 1) 更新本次锁定会话计数
        val locks = getAppLocks(ctx)
        val lockInfo = locks.optJSONObject(packageName)
        var lockId = ""
        var sessionCount = 0
        if (lockInfo != null && lockInfo.optLong("unlockAt", 0L) > now) {
            lockId = lockInfo.optString("lockId", "").ifBlank {
                "lock_${lockInfo.optLong("unlockAt", now)}".also { lockInfo.put("lockId", it) }
            }
            sessionCount = lockInfo.optInt("bypassCount", 0).coerceAtLeast(0) + 1
            lockInfo.put("bypassCount", sessionCount)
            lockInfo.put("lastBypassAt", now)
            if (lockInfo.optString("label").isBlank()) lockInfo.put("label", label)
            locks.put(packageName, lockInfo)
        }

        // 2) 更新自然日累计汇总（仅作爱人参考，不用于阈值触发）
        val today = todayDateKey()
        val logRaw = prefs(ctx).getString(KEY_EMERGENCY_BYPASS_LOG_JSON, "{}") ?: "{}"
        val parsedLog = runCatching { JSONObject(logRaw) }.getOrElse { JSONObject() }
        val logObj = if (parsedLog.optString("day") == today) parsedLog else JSONObject().apply {
            put("day", today)
            put("totalCount", 0)
            put("byPackage", JSONObject())
            put("events", JSONArray())
        }
        val todayTotal = logObj.optInt("totalCount", 0).coerceAtLeast(0) + 1
        logObj.put("totalCount", todayTotal)

        val byPkg = logObj.optJSONObject("byPackage") ?: JSONObject().also { logObj.put("byPackage", it) }
        val entry = byPkg.optJSONObject(packageName) ?: JSONObject()
        entry.put("label", label)
        entry.put("count", entry.optInt("count", 0).coerceAtLeast(0) + 1)
        entry.put("lastAt", now)
        byPkg.put(packageName, entry)

        val events = logObj.optJSONArray("events") ?: JSONArray()
        events.put(
            JSONObject().apply {
                put("pkg", packageName)
                put("label", label)
                put("at", now)
                put("lockId", lockId)
            },
        )
        val trimmedEvents = JSONArray()
        val startIdx = (events.length() - 20).coerceAtLeast(0)
        for (i in startIdx until events.length()) {
            trimmedEvents.put(events.opt(i))
        }
        logObj.put("events", trimmedEvents)

        val bypassJsonStr = bypassObj.toString()
        val locksJsonStr = locks.toString()
        cachedEmergencyBypassRaw = bypassJsonStr
        cachedAppLocksRaw = locksJsonStr
        prefs(ctx).edit()
            .putString(KEY_EMERGENCY_BYPASS_JSON, bypassJsonStr)
            .putString(KEY_APP_LOCKS_JSON, locksJsonStr)
            .putString(KEY_EMERGENCY_BYPASS_LOG_JSON, logObj.toString())
            .apply()

        return BypassGrantResult(
            lockId = lockId,
            sessionCount = sessionCount,
            todayTotal = todayTotal,
            label = label,
        )
    }

    /** 检查并原子占位本次锁定的超限放行提醒（防连点重复发消息） */
    @Synchronized
    fun tryClaimBypassAlert(
        ctx: Context,
        packageName: String,
        lockId: String,
        cooldownMs: Long = 60_000L,
    ): Boolean {
        val now = System.currentTimeMillis()
        val locks = getAppLocks(ctx)
        val lockInfo = locks.optJSONObject(packageName) ?: return false
        if (lockInfo.optLong("unlockAt", 0L) <= now) return false
        val currentLockId = lockInfo.optString("lockId", "")
        if (lockId.isNotBlank() && currentLockId.isNotBlank() && currentLockId != lockId) return false
        val lastAlertAt = lockInfo.optLong("lastBypassAlertAt", 0L)
        if (lastAlertAt > 0L && now - lastAlertAt < cooldownMs) return false
        lockInfo.put("lastBypassAlertAt", now)
        locks.put(packageName, lockInfo)
        saveAppLocksJson(ctx, locks.toString())
        return true
    }

    /** 读取当前生效锁定的放行次数与今日累计参考数 */
    @Synchronized
    fun getBypassSummary(ctx: Context): BypassSummary {
        val now = System.currentTimeMillis()
        val today = todayDateKey()
        val logRaw = prefs(ctx).getString(KEY_EMERGENCY_BYPASS_LOG_JSON, "{}") ?: "{}"
        val logObj = runCatching { JSONObject(logRaw) }.getOrElse { JSONObject() }
        val todayTotal = if (logObj.optString("day") == today) {
            logObj.optInt("totalCount", 0).coerceAtLeast(0)
        } else {
            0
        }

        val locks = getAppLocks(ctx)
        val activeList = mutableListOf<ActiveLockBypassInfo>()
        val keys = locks.keys()
        while (keys.hasNext()) {
            val pkg = keys.next()
            val info = locks.optJSONObject(pkg) ?: continue
            val unlockAt = info.optLong("unlockAt", 0L)
            if (unlockAt <= now) continue
            val count = info.optInt("bypassCount", 0).coerceAtLeast(0)
            if (count <= 0) continue
            val label = resolveAppLabelFallback(ctx, pkg, info.optString("label", ""))
            activeList.add(
                ActiveLockBypassInfo(
                    packageName = pkg,
                    label = label,
                    lockId = info.optString("lockId", ""),
                    sessionCount = count,
                    unlockAt = unlockAt,
                ),
            )
        }
        activeList.sortByDescending { it.sessionCount }
        return BypassSummary(todayTotal = todayTotal, activeLocks = activeList)
    }

    private fun isInEmergencyBypass(ctx: Context, packageName: String): Boolean {
        val raw = cachedEmergencyBypassRaw
            ?: (prefs(ctx).getString(KEY_EMERGENCY_BYPASS_JSON, "{}") ?: "{}").also { cachedEmergencyBypassRaw = it }
        if (raw == "{}") return false
        val obj = runCatching { JSONObject(raw) }.getOrElse { return false }
        val until = obj.optLong(packageName, 0L)
        return until > System.currentTimeMillis()
    }

    private fun saveAppLocksJson(ctx: Context, json: String) {
        cachedAppLocksRaw = json
        prefs(ctx).edit().putString(KEY_APP_LOCKS_JSON, json).apply()
    }

    @Synchronized
    fun lockApp(ctx: Context, packageName: String, minutes: Int, reason: String = ""): Boolean {
        if (isProtectedPackage(ctx, packageName)) return false
        val now = System.currentTimeMillis()
        val locks = getAppLocks(ctx)
        val unlockAt = now + minutes.coerceAtLeast(1) * 60_000L
        val lockId = "lock_${now}_${(Math.random() * 100000).toInt()}"
        val label = resolveAppLabelFallback(ctx, packageName, "")
        val info = JSONObject().apply {
            put("lockId", lockId)
            put("label", label)
            put("unlockAt", unlockAt)
            put("reason", reason)
            put("bypassCount", 0)
            put("lastBypassAt", 0L)
            put("lastBypassAlertAt", 0L)
        }
        locks.put(packageName, info)
        saveAppLocksJson(ctx, locks.toString())
        return true
    }

    @Synchronized
    fun unlockApp(ctx: Context, packageName: String) {
        val locks = getAppLocks(ctx)
        locks.remove(packageName)
        saveAppLocksJson(ctx, locks.toString())
    }

    @Synchronized
    fun unlockAllApps(ctx: Context): Int {
        val locks = getAppLocks(ctx)
        val count = locks.length()
        if (count > 0) {
            saveAppLocksJson(ctx, "{}")
        }
        return count
    }

    fun getInstalledLauncherApps(ctx: Context): List<Pair<String, String>> {
        val pm = ctx.packageManager
        val mainIntent = Intent(Intent.ACTION_MAIN, null).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
        }
        val resolveInfos = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(mainIntent, PackageManager.ResolveInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(mainIntent, 0)
            }
        }.getOrElse { emptyList() }
        val seen = HashSet<String>()
        val result = mutableListOf<Pair<String, String>>()
        for (ri in resolveInfos) {
            val pkg = ri.activityInfo?.packageName ?: continue
            if (pkg == ctx.packageName || !seen.add(pkg)) continue
            val label = ri.loadLabel(pm)?.toString()?.trim().orEmpty().ifEmpty { pkg }
            result.add(pkg to label)
        }
        return result
    }

    fun resolveInstalledAppPackage(ctx: Context, query: String): String? {
        val q = query.trim()
        if (q.isEmpty()) return null
        if (q.contains(".") && !q.contains(" ")) return q
        val apps = getInstalledLauncherApps(ctx)
        apps.firstOrNull { (_, label) -> label.equals(q, ignoreCase = true) }?.let { return it.first }
        apps.firstOrNull { (_, label) -> label.contains(q, ignoreCase = true) || q.contains(label, ignoreCase = true) }?.let { return it.first }
        return null
    }

    fun unlockAppByName(ctx: Context, query: String): Pair<Boolean, String> {
        val q = query.trim()
        if (q.isEmpty()) return Pair(false, "缺少应用名称")
        val lower = q.lowercase()
        if (lower == "全部" || lower == "all" || lower == "*" || lower == "所有") {
            val count = unlockAllApps(ctx)
            return Pair(true, if (count > 0) "已解锁全部 $count 个已锁定应用" else "当前没有被锁定的应用")
        }
        val pkg = resolveInstalledAppPackage(ctx, q)
        if (pkg != null) {
            val locks = getAppLocks(ctx)
            val wasLocked = locks.has(pkg)
            unlockApp(ctx, pkg)
            return if (wasLocked) Pair(true, "已解除「$q」的约定锁定") else Pair(true, "「$q」当前未处于锁定状态（已确认放行）")
        }
        return Pair(false, "未在手机上找到名为「$q」的应用")
    }

    /** 若当前包名在约定锁定中且未过期、且未处于应急放行期或关窗缓冲期，返回锁定详情；否则返回 null */
    fun getActiveLockFor(ctx: Context, packageName: String): JSONObject? {
        if (isProtectedPackage(ctx, packageName)) return null
        if (isInEmergencyBypass(ctx, packageName)) return null
        if (isInGateDismissGrace(packageName)) return null
        val locks = getAppLocks(ctx)
        val info = locks.optJSONObject(packageName) ?: return null
        val unlockAt = info.optLong("unlockAt", 0L)
        if (unlockAt <= System.currentTimeMillis()) {
            unlockApp(ctx, packageName)
            return null
        }
        return info
    }

    // ── 今日步数基线持久化（硬件 TYPE_STEP_COUNTER 累计值按自然日换算，内存高频更新 + 节流落盘省电） ──
    @Volatile private var memStepDay: String = ""
    @Volatile private var memStepBaseline: Int = 0
    @Volatile private var memStepLastRaw: Int = 0
    @Volatile private var memStepCarryOffset: Int = 0
    @Volatile private var lastStepPersistAtMs: Long = 0L
    @Volatile private var lastStepPersistedRaw: Int = -1
    private const val STEP_PERSIST_MIN_DELTA = 10
    private const val STEP_PERSIST_MIN_INTERVAL_MS = 30_000L

    private fun todayDateKey(): String =
        SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    @Synchronized
    fun recordStepCounterSensorValue(ctx: Context, rawCumulativeSteps: Int): Int {
        if (rawCumulativeSteps < 0) return getTodayRecordedSteps(ctx)
        val sp = prefs(ctx)
        val today = todayDateKey()
        val now = System.currentTimeMillis()
        if (memStepDay.isEmpty()) {
            memStepDay = sp.getString(KEY_STEP_DAY, "") ?: ""
            memStepBaseline = sp.getInt(KEY_STEP_BASELINE, rawCumulativeSteps)
            memStepLastRaw = sp.getInt(KEY_STEP_LAST_RAW, rawCumulativeSteps)
            memStepCarryOffset = sp.getInt(KEY_STEP_CARRY_OFFSET, 0)
            lastStepPersistedRaw = memStepLastRaw
        }
        if (memStepDay != today) {
            memStepDay = today
            memStepBaseline = rawCumulativeSteps
            memStepLastRaw = rawCumulativeSteps
            memStepCarryOffset = 0
            lastStepPersistedRaw = rawCumulativeSteps
            lastStepPersistAtMs = now
            sp.edit()
                .putString(KEY_STEP_DAY, today)
                .putInt(KEY_STEP_BASELINE, rawCumulativeSteps)
                .putInt(KEY_STEP_LAST_RAW, rawCumulativeSteps)
                .putInt(KEY_STEP_CARRY_OFFSET, 0)
                .apply()
            return 0
        }
        var rolledBack = false
        if (rawCumulativeSteps < memStepLastRaw) {
            memStepCarryOffset += (memStepLastRaw - memStepBaseline).coerceAtLeast(0)
            memStepBaseline = rawCumulativeSteps
            rolledBack = true
        }
        memStepLastRaw = rawCumulativeSteps
        if (
            rolledBack ||
            Math.abs(rawCumulativeSteps - lastStepPersistedRaw) >= STEP_PERSIST_MIN_DELTA ||
            now - lastStepPersistAtMs >= STEP_PERSIST_MIN_INTERVAL_MS
        ) {
            lastStepPersistedRaw = rawCumulativeSteps
            lastStepPersistAtMs = now
            sp.edit()
                .putInt(KEY_STEP_BASELINE, memStepBaseline)
                .putInt(KEY_STEP_LAST_RAW, memStepLastRaw)
                .putInt(KEY_STEP_CARRY_OFFSET, memStepCarryOffset)
                .apply()
        }
        return memStepCarryOffset + (memStepLastRaw - memStepBaseline).coerceAtLeast(0)
    }

    @Synchronized
    fun getTodayRecordedSteps(ctx: Context): Int {
        val today = todayDateKey()
        if (memStepDay == today) {
            return memStepCarryOffset + (memStepLastRaw - memStepBaseline).coerceAtLeast(0)
        }
        val sp = prefs(ctx)
        if (sp.getString(KEY_STEP_DAY, "") != today) return 0
        val baseline = sp.getInt(KEY_STEP_BASELINE, 0)
        val lastRaw = sp.getInt(KEY_STEP_LAST_RAW, baseline)
        val carryOffset = sp.getInt(KEY_STEP_CARRY_OFFSET, 0)
        memStepDay = today
        memStepBaseline = baseline
        memStepLastRaw = lastRaw
        memStepCarryOffset = carryOffset
        return carryOffset + (lastRaw - baseline).coerceAtLeast(0)
    }

    @Synchronized
    fun peekStepDelta(ctx: Context, currentSteps: Int): Int {
        if (currentSteps < 0) return 0
        val sp = prefs(ctx)
        val today = todayDateKey()
        val savedDay = sp.getString(KEY_LAST_REPORTED_STEP_DAY, "") ?: ""
        val prevSteps = if (savedDay == today) sp.getInt(KEY_LAST_REPORTED_STEPS, 0) else 0
        return (currentSteps - prevSteps).coerceAtLeast(0)
    }

    @Synchronized
    fun commitReportedSteps(ctx: Context, currentSteps: Int) {
        if (currentSteps < 0) return
        prefs(ctx).edit()
            .putString(KEY_LAST_REPORTED_STEP_DAY, todayDateKey())
            .putInt(KEY_LAST_REPORTED_STEPS, currentSteps)
            .apply()
    }

    @Synchronized
    fun consumeStepDelta(ctx: Context, currentSteps: Int, commit: Boolean): Int {
        val delta = peekStepDelta(ctx, currentSteps)
        if (commit) commitReportedSteps(ctx, currentSteps)
        return delta
    }

    // ── 原生后台主动消息队列 & 桌宠状态 ──

    fun saveNativeTimedWakesJson(ctx: Context, json: String) {
        prefs(ctx).edit().putString(KEY_TIMED_WAKES_JSON, json).apply()
    }

    fun getNativeTimedWakes(ctx: Context): JSONArray {
        val raw = prefs(ctx).getString(KEY_TIMED_WAKES_JSON, "[]") ?: "[]"
        return runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
    }

    fun removeNativeTimedWake(ctx: Context, id: String) {
        val arr = getNativeTimedWakes(ctx)
        val next = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optString("id") != id) next.put(item)
        }
        saveNativeTimedWakesJson(ctx, next.toString())
    }

    fun saveLlmConfigJson(ctx: Context, json: String) {
        prefs(ctx).edit().putString(KEY_LLM_CONFIG_JSON, json).apply()
    }

    fun getLlmConfig(ctx: Context): JSONObject {
        val raw = prefs(ctx).getString(KEY_LLM_CONFIG_JSON, "{}") ?: "{}"
        return runCatching { JSONObject(raw) }.getOrElse { JSONObject() }
    }

    fun savePetScreenshotFile(ctx: Context, dataUrl: String): String {
        if (!dataUrl.startsWith("data:image/", ignoreCase = true) || !dataUrl.contains(";base64,")) return ""
        return runCatching {
            val b64 = dataUrl.substringAfter(";base64,")
            val bytes = Base64.decode(b64, Base64.DEFAULT)
            if (bytes.isEmpty()) return ""
            val dir = File(ctx.cacheDir, "pet_shots").apply { if (!exists()) mkdirs() }
            val file = File(dir, "shot_${System.currentTimeMillis()}_${nextTurnSeq(ctx)}.jpg")
            file.writeBytes(bytes)
            pruneOldPetScreenshots(ctx, dir)
            file.absolutePath
        }.getOrDefault("")
    }

    fun readPetScreenshotDataUrl(path: String): String {
        if (path.isBlank()) return ""
        return runCatching {
            val f = File(path)
            if (!f.exists() || !f.isFile) return ""
            val bytes = f.readBytes()
            if (bytes.isEmpty()) return ""
            "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
        }.getOrDefault("")
    }

    private fun pruneOldPetScreenshots(ctx: Context, dir: File) {
        val referenced = HashSet<String>()
        val delivered = runCatching { JSONArray(prefs(ctx).getString(KEY_DELIVERED_WAKES_JSON, "[]") ?: "[]") }.getOrNull()
        if (delivered != null) {
            for (i in 0 until delivered.length()) {
                delivered.optJSONObject(i)?.optString("screenshotPath")?.takeIf { it.isNotBlank() }?.let { referenced.add(it) }
            }
        }
        val pending = runCatching { JSONArray(prefs(ctx).getString(KEY_PENDING_NATIVE_TURNS_JSON, "[]") ?: "[]") }.getOrNull()
        if (pending != null) {
            for (i in 0 until pending.length()) {
                pending.optJSONObject(i)?.optString("screenshotPath")?.takeIf { it.isNotBlank() }?.let { referenced.add(it) }
            }
        }
        val cutoff = System.currentTimeMillis() - 24 * 60 * 60_000L
        dir.listFiles()?.forEach { file ->
            if (!referenced.contains(file.absolutePath) && file.lastModified() < cutoff) {
                runCatching { file.delete() }
            }
        }
    }

    @Synchronized
    fun appendDeliveredWake(
        ctx: Context,
        schedId: String,
        sessionId: String,
        characterId: String,
        replyText: String,
        kind: String = "timed_wake",
        ruleId: String = "",
        errorText: String = "",
        screenshotPath: String = "",
    ) {
        val raw = prefs(ctx).getString(KEY_DELIVERED_WAKES_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
        arr.put(JSONObject().apply {
            put("schedId", schedId)
            put("sessionId", sessionId)
            put("characterId", characterId)
            put("replyText", replyText)
            put("kind", kind)
            if (ruleId.isNotBlank()) put("ruleId", ruleId)
            if (errorText.isNotBlank()) put("errorText", errorText)
            if (screenshotPath.isNotBlank()) put("screenshotPath", screenshotPath)
            put("createdAt", System.currentTimeMillis())
        })
        // 保留最近 100 条待投递记录，防止异常堆积把 SharedPreferences XML 撑爆
        val trimmed = if (arr.length() > MAX_DELIVERED_WAKES) {
            JSONArray().apply {
                val start = arr.length() - MAX_DELIVERED_WAKES
                for (i in start until arr.length()) arr.optJSONObject(i)?.let { put(it) }
            }
        } else arr
        prefs(ctx).edit().putString(KEY_DELIVERED_WAKES_JSON, trimmed.toString()).apply()
    }

    @Synchronized
    fun nextTurnSeq(ctx: Context): Long {
        val next = prefs(ctx).getLong(KEY_NATIVE_TURN_SEQ, 0L) + 1L
        prefs(ctx).edit().putLong(KEY_NATIVE_TURN_SEQ, next).apply()
        return next
    }

    @Synchronized
    fun appendPendingNativeTurn(
        ctx: Context,
        sessionId: String,
        role: String,
        text: String,
        createdAt: Long,
        screenshotPath: String = "",
    ) {
        if (sessionId.isBlank() || (text.isBlank() && screenshotPath.isBlank())) return
        val raw = prefs(ctx).getString(KEY_PENDING_NATIVE_TURNS_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
        arr.put(JSONObject().apply {
            put("sessionId", sessionId)
            put("role", role)
            put("text", text)
            if (screenshotPath.isNotBlank()) put("screenshotPath", screenshotPath)
            put("createdAt", createdAt)
        })
        val trimmed = JSONArray()
        val start = (arr.length() - 200).coerceAtLeast(0)
        for (i in start until arr.length()) {
            arr.optJSONObject(i)?.let { trimmed.put(it) }
        }
        prefs(ctx).edit().putString(KEY_PENDING_NATIVE_TURNS_JSON, trimmed.toString()).apply()
    }

    @Synchronized
    fun getPendingNativeTurns(ctx: Context, sessionId: String): JSONArray {
        val raw = prefs(ctx).getString(KEY_PENDING_NATIVE_TURNS_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (sessionId.isBlank() || item.optString("sessionId") == sessionId) {
                out.put(item)
            }
        }
        return out
    }

    @Synchronized
    fun clearPendingNativeTurnsBefore(ctx: Context, cutoffMs: Long) {
        if (cutoffMs <= 0L) return
        val raw = prefs(ctx).getString(KEY_PENDING_NATIVE_TURNS_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
        val kept = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optLong("createdAt", 0L) > cutoffMs) {
                kept.put(item)
            }
        }
        prefs(ctx).edit().putString(KEY_PENDING_NATIVE_TURNS_JSON, kept.toString()).apply()
    }

    /** 主聊天落库时同步登记：即便切后台中断了大包重建，原生保活也立刻知道主聊天刚说过话，不再拿旧快照重答 */
    @Synchronized
    fun recordMainChatTurn(
        ctx: Context,
        sessionId: String,
        role: String,
        text: String,
        createdAt: Long,
    ) {
        if (sessionId.isBlank() || createdAt <= 0L) return
        val sp = prefs(ctx)
        val actRaw = sp.getString(KEY_MAIN_CHAT_ACTIVITY_MAP_JSON, "{}") ?: "{}"
        val actObj = runCatching { JSONObject(actRaw) }.getOrElse { JSONObject() }
        val prev = actObj.optJSONObject(sessionId) ?: JSONObject()
        val prevLastAt = prev.optLong("lastAt", 0L)
        val prevUserAt = prev.optLong("lastUserAt", 0L)
        val prevAssistantAt = prev.optLong("lastAssistantAt", 0L)
        if (createdAt > prevLastAt) prev.put("lastAt", createdAt)
        if (role == "user" && createdAt > prevUserAt) prev.put("lastUserAt", createdAt)
        if (role == "assistant" && createdAt > prevAssistantAt) prev.put("lastAssistantAt", createdAt)
        actObj.put(sessionId, prev)

        val editor = sp.edit().putString(KEY_MAIN_CHAT_ACTIVITY_MAP_JSON, actObj.toString())
        if (text.isNotBlank() && (role == "user" || role == "assistant")) {
            val turnsRaw = sp.getString(KEY_MAIN_CHAT_TAIL_TURNS_JSON, "[]") ?: "[]"
            val arr = runCatching { JSONArray(turnsRaw) }.getOrElse { JSONArray() }
            arr.put(JSONObject().apply {
                put("sessionId", sessionId)
                put("role", role)
                put("text", text)
                put("source", "main_chat")
                put("createdAt", createdAt)
            })
            val trimmed = JSONArray()
            val start = (arr.length() - 120).coerceAtLeast(0)
            for (i in start until arr.length()) {
                arr.optJSONObject(i)?.let { trimmed.put(it) }
            }
            editor.putString(KEY_MAIN_CHAT_TAIL_TURNS_JSON, trimmed.toString())
        }
        editor.apply()
    }

    @Synchronized
    fun getMainChatActivity(ctx: Context, sessionId: String): MainChatActivity {
        if (sessionId.isBlank()) return MainChatActivity()
        val raw = prefs(ctx).getString(KEY_MAIN_CHAT_ACTIVITY_MAP_JSON, "{}") ?: "{}"
        val obj = runCatching { JSONObject(raw) }.getOrNull()?.optJSONObject(sessionId) ?: return MainChatActivity()
        return MainChatActivity(
            lastAt = obj.optLong("lastAt", 0L),
            lastUserAt = obj.optLong("lastUserAt", 0L),
            lastAssistantAt = obj.optLong("lastAssistantAt", 0L),
        )
    }

    @Synchronized
    fun getMainChatTailTurns(ctx: Context, sessionId: String, afterMs: Long): JSONArray {
        val raw = prefs(ctx).getString(KEY_MAIN_CHAT_TAIL_TURNS_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (sessionId.isNotBlank() && item.optString("sessionId") != sessionId) continue
            if (item.optLong("createdAt", 0L) > afterMs) {
                out.put(item)
            }
        }
        return out
    }

    @Synchronized
    fun clearMainChatTailTurnsBefore(ctx: Context, cutoffMs: Long) {
        if (cutoffMs <= 0L) return
        val raw = prefs(ctx).getString(KEY_MAIN_CHAT_TAIL_TURNS_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrElse { JSONArray() }
        val kept = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optLong("createdAt", 0L) > cutoffMs) {
                kept.put(item)
            }
        }
        prefs(ctx).edit().putString(KEY_MAIN_CHAT_TAIL_TURNS_JSON, kept.toString()).apply()
    }

    @Volatile private var cachedBgBundleJson: String? = null
    @Volatile private var cachedBgBundleObj: JSONObject? = null
    private val bgBundleWriteLock = Any()
    private val bgBundleFileName = "native_bg_bundle.json"

    private fun bgBundleFile(ctx: Context): File = File(ctx.filesDir, bgBundleFileName)

    fun saveNativeBgBundleJson(ctx: Context, json: String) {
        // 拆出 SharedPreferences 独立文件存储，避免步数/状态等小键写入时反复重写整个大 XML（省电且防 ANR）
        // 不在此处按 builtAt 盲清 pendingNativeTurns；待合流队列只由 reconcileNativeDeliveredWakes 在吸收完 deliveredWakes 后按 maxDeliveredAt 精确清理
        val payload = json.ifBlank { "{}" }
        synchronized(bgBundleWriteLock) {
            cachedBgBundleJson = payload
            cachedBgBundleObj = runCatching { JSONObject(payload) }.getOrElse { JSONObject() }
            runCatching {
                val target = bgBundleFile(ctx)
                val tmp = File(ctx.filesDir, "$bgBundleFileName.tmp")
                tmp.writeText(payload, Charsets.UTF_8)
                if (!tmp.renameTo(target)) {
                    tmp.copyTo(target, overwrite = true)
                    tmp.delete()
                }
                val sp = prefs(ctx)
                if (sp.contains(KEY_BG_BUNDLE_JSON)) {
                    sp.edit().remove(KEY_BG_BUNDLE_JSON).apply()
                }
            }.onFailure {
                // 文件写入异常时回退旧 SharedPreferences 保证不丢包
                prefs(ctx).edit().putString(KEY_BG_BUNDLE_JSON, payload).apply()
            }
        }
    }

    fun getNativeBgBundle(ctx: Context): JSONObject {
        cachedBgBundleObj?.let { return it }
        synchronized(bgBundleWriteLock) {
            cachedBgBundleObj?.let { return it }
            val f = bgBundleFile(ctx)
            val loaded = if (f.exists() && f.isFile) {
                runCatching { f.readText(Charsets.UTF_8) }.getOrNull()
            } else {
                // 一次性平滑迁移旧 SharedPreferences 中的 bundle 到独立文件
                val legacy = prefs(ctx).getString(KEY_BG_BUNDLE_JSON, null)
                if (!legacy.isNullOrBlank()) {
                    runCatching {
                        val tmp = File(ctx.filesDir, "$bgBundleFileName.tmp")
                        tmp.writeText(legacy, Charsets.UTF_8)
                        if (!tmp.renameTo(f)) {
                            tmp.copyTo(f, overwrite = true)
                            tmp.delete()
                        }
                        prefs(ctx).edit().remove(KEY_BG_BUNDLE_JSON).apply()
                    }
                }
                legacy
            } ?: "{}"
            cachedBgBundleJson = loaded
            val parsed = runCatching { JSONObject(loaded) }.getOrElse { JSONObject() }
            cachedBgBundleObj = parsed
            return parsed
        }
    }

    fun getLastNativeProactiveAt(ctx: Context): Long =
        prefs(ctx).getLong(KEY_LAST_PROACTIVE_AT, 0L)

    fun setLastNativeProactiveAt(ctx: Context, ts: Long) {
        prefs(ctx).edit().putLong(KEY_LAST_PROACTIVE_AT, ts).apply()
    }

    /** 跨网页端与原生端的发前原子占位锁：谁先发起请求，谁就立即锁定当前会话与共用冷却时间 */
    @Synchronized
    fun tryClaimProactiveSlot(ctx: Context, sessionId: String, source: String, cooldownMs: Long): Boolean {
        val key = sessionId.ifBlank { "__global__" }
        val now = System.currentTimeMillis()
        val sp = prefs(ctx)

        val inFlightObj = runCatching {
            JSONObject(sp.getString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, "{}") ?: "{}")
        }.getOrElse { JSONObject() }

        // 先清掉超过安全阈值的陈旧占用，防止极端情况下死锁
        val expiredKeys = mutableListOf<String>()
        val keysIt = inFlightObj.keys()
        while (keysIt.hasNext()) {
            val k = keysIt.next()
            val entry = inFlightObj.optJSONObject(k)
            val startedAt = entry?.optLong("startedAt", 0L) ?: 0L
            if (startedAt <= 0L || now - startedAt >= PROACTIVE_IN_FLIGHT_TTL_MS) {
                expiredKeys.add(k)
            }
        }
        for (ek in expiredKeys) inFlightObj.remove(ek)

        if (inFlightObj.has(key)) {
            if (expiredKeys.isNotEmpty()) {
                sp.edit().putString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, inFlightObj.toString()).apply()
            }
            return false
        }

        val lastMap = runCatching {
            JSONObject(sp.getString(KEY_LAST_PROACTIVE_MAP_JSON, "{}") ?: "{}")
        }.getOrElse { JSONObject() }
        val latest = maxOf(sp.getLong(KEY_LAST_PROACTIVE_AT, 0L), lastMap.optLong(key, 0L))
        if (cooldownMs > 0L && latest > 0L && now - latest < cooldownMs) {
            if (expiredKeys.isNotEmpty()) {
                sp.edit().putString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, inFlightObj.toString()).apply()
            }
            return false
        }

        inFlightObj.put(
            key,
            JSONObject().apply {
                put("source", source)
                put("startedAt", now)
            },
        )
        lastMap.put(key, now)
        sp.edit()
            .putString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, inFlightObj.toString())
            .putString(KEY_LAST_PROACTIVE_MAP_JSON, lastMap.toString())
            .putLong(KEY_LAST_PROACTIVE_AT, now)
            .apply()
        return true
    }

    @Synchronized
    fun releaseProactiveSlot(ctx: Context, sessionId: String, source: String, succeeded: Boolean) {
        val key = sessionId.ifBlank { "__global__" }
        val sp = prefs(ctx)
        val inFlightObj = runCatching {
            JSONObject(sp.getString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, "{}") ?: "{}")
        }.getOrElse { JSONObject() }
        val cur = inFlightObj.optJSONObject(key)
        if (cur != null && (source.isBlank() || cur.optString("source") == source)) {
            inFlightObj.remove(key)
        }
        val editor = sp.edit().putString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, inFlightObj.toString())
        if (succeeded) {
            val now = System.currentTimeMillis()
            val lastMap = runCatching {
                JSONObject(sp.getString(KEY_LAST_PROACTIVE_MAP_JSON, "{}") ?: "{}")
            }.getOrElse { JSONObject() }
            lastMap.put(key, now)
            editor.putString(KEY_LAST_PROACTIVE_MAP_JSON, lastMap.toString())
            editor.putLong(KEY_LAST_PROACTIVE_AT, now)
        }
        editor.apply()
    }

    @Synchronized
    fun getLastSharedProactiveAt(ctx: Context, sessionId: String): Long {
        val key = sessionId.ifBlank { "__global__" }
        val sp = prefs(ctx)
        val lastMap = runCatching {
            JSONObject(sp.getString(KEY_LAST_PROACTIVE_MAP_JSON, "{}") ?: "{}")
        }.getOrNull()
        return maxOf(sp.getLong(KEY_LAST_PROACTIVE_AT, 0L), lastMap?.optLong(key, 0L) ?: 0L)
    }

    @Synchronized
    fun isProactiveInFlight(ctx: Context, sessionId: String = ""): Boolean {
        val now = System.currentTimeMillis()
        val sp = prefs(ctx)
        val inFlightObj = runCatching {
            JSONObject(sp.getString(KEY_PROACTIVE_IN_FLIGHT_MAP_JSON, "{}") ?: "{}")
        }.getOrNull() ?: return false
        if (sessionId.isNotBlank()) {
            val startedAt = inFlightObj.optJSONObject(sessionId)?.optLong("startedAt", 0L) ?: 0L
            return startedAt > 0L && now - startedAt < PROACTIVE_IN_FLIGHT_TTL_MS
        }
        val keysIt = inFlightObj.keys()
        while (keysIt.hasNext()) {
            val k = keysIt.next()
            val startedAt = inFlightObj.optJSONObject(k)?.optLong("startedAt", 0L) ?: 0L
            if (startedAt > 0L && now - startedAt < PROACTIVE_IN_FLIGHT_TTL_MS) return true
        }
        return false
    }

    @Synchronized
    fun hasCompletedBgTask(ctx: Context, taskId: String): Boolean {
        if (taskId.isBlank()) return false
        val set = cachedCompletedBgTaskIds ?: run {
            val raw = prefs(ctx).getString(KEY_COMPLETED_BG_TASK_IDS_JSON, "[]") ?: "[]"
            val arr = runCatching { JSONArray(raw) }.getOrNull()
            val loaded = LinkedHashSet<String>()
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val s = arr.optString(i)
                    if (s.isNotBlank()) loaded.add(s)
                }
            }
            cachedCompletedBgTaskIds = loaded
            loaded
        }
        return set.contains(taskId)
    }

    @Synchronized
    fun markCompletedBgTask(ctx: Context, taskId: String) {
        if (taskId.isBlank()) return
        val set = cachedCompletedBgTaskIds ?: run {
            hasCompletedBgTask(ctx, taskId)
            cachedCompletedBgTaskIds!!
        }
        set.remove(taskId)
        set.add(taskId)
        while (set.size > 200) {
            val it = set.iterator()
            if (it.hasNext()) { it.next(); it.remove() }
        }
        val trimmed = JSONArray()
        for (id in set) trimmed.put(id)
        prefs(ctx).edit().putString(KEY_COMPLETED_BG_TASK_IDS_JSON, trimmed.toString()).apply()
    }

    @Synchronized
    fun recordNativeUserChatAt(ctx: Context, sessionId: String, ts: Long) {
        if (sessionId.isBlank() || ts <= 0L) return
        val raw = prefs(ctx).getString(KEY_LAST_NATIVE_USER_CHAT_MAP_JSON, "{}") ?: "{}"
        val obj = runCatching { JSONObject(raw) }.getOrElse { JSONObject() }
        val prev = obj.optLong(sessionId, 0L)
        if (ts > prev) {
            obj.put(sessionId, ts)
            prefs(ctx).edit().putString(KEY_LAST_NATIVE_USER_CHAT_MAP_JSON, obj.toString()).apply()
        }
    }

    @Synchronized
    fun getLastNativeUserChatAt(ctx: Context, sessionId: String): Long {
        if (sessionId.isBlank()) return 0L
        val raw = prefs(ctx).getString(KEY_LAST_NATIVE_USER_CHAT_MAP_JSON, "{}") ?: "{}"
        val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return 0L
        return obj.optLong(sessionId, 0L)
    }

    @Synchronized
    fun hasPendingDeliveredWakes(ctx: Context): Boolean {
        val raw = prefs(ctx).getString(KEY_DELIVERED_WAKES_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return false
        return arr.length() > 0
    }

    @Synchronized
    fun peekDeliveredWakesJson(ctx: Context): String {
        val raw = prefs(ctx).getString(KEY_DELIVERED_WAKES_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return "[]"
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val shotPath = item.optString("screenshotPath", "")
            if (shotPath.isNotBlank()) {
                val dataUrl = readPetScreenshotDataUrl(shotPath)
                if (dataUrl.isNotBlank()) {
                    item.put("screenshotDataUrl", dataUrl)
                }
                item.remove("screenshotPath")
            }
        }
        return arr.toString()
    }

    @Synchronized
    fun ackDeliveredWakesJson(ctx: Context, keysJson: String) {
        val ackArr = runCatching { JSONArray(keysJson) }.getOrNull() ?: return
        if (ackArr.length() == 0) return
        val ackSet = HashSet<String>()
        for (i in 0 until ackArr.length()) {
            val k = ackArr.optString(i, "")
            if (k.isNotBlank()) ackSet.add(k)
        }
        if (ackSet.isEmpty()) return
        val raw = prefs(ctx).getString(KEY_DELIVERED_WAKES_JSON, "[]") ?: "[]"
        val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return
        val kept = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val sid = item.optString("schedId", "")
            val tsKey = "ts:${item.optLong("createdAt", 0L)}"
            val acked = (sid.isNotBlank() && ackSet.contains(sid)) || ackSet.contains(tsKey)
            if (!acked) kept.put(item)
        }
        prefs(ctx).edit().putString(KEY_DELIVERED_WAKES_JSON, kept.toString()).apply()
    }

    @Synchronized
    fun consumeDeliveredWakesJson(ctx: Context): String {
        val raw = prefs(ctx).getString(KEY_DELIVERED_WAKES_JSON, "[]") ?: "[]"
        prefs(ctx).edit().putString(KEY_DELIVERED_WAKES_JSON, "[]").apply()
        val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return "[]"
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val shotPath = item.optString("screenshotPath", "")
            if (shotPath.isNotBlank()) {
                val dataUrl = readPetScreenshotDataUrl(shotPath)
                if (dataUrl.isNotBlank()) {
                    item.put("screenshotDataUrl", dataUrl)
                }
                item.remove("screenshotPath")
            }
        }
        return arr.toString()
    }
}
