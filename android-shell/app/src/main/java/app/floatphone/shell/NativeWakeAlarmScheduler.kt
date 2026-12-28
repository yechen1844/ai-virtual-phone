package app.floatphone.shell

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build

/**
 * 系统级息屏定时唤醒调度器：
 * 使用 AlarmManager.setExactAndAllowWhileIdle / setAndAllowWhileIdle 在息屏休眠时无声叫醒 CPU，
 * 绝不调用 setAlarmClock（不会进系统时钟 App，也不响铃/不挂状态栏闹钟图标）。
 */
object NativeWakeAlarmScheduler {

    const val ACTION_ALARM_WAKEUP = "app.floatphone.shell.ACTION_NATIVE_WAKE_ALARM"
    private const val REQUEST_CODE = 8102

    fun canScheduleExactAlarms(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
        return runCatching { am.canScheduleExactAlarms() }.getOrDefault(false)
    }

    private fun buildPendingIntent(ctx: Context): PendingIntent {
        val intent = Intent(ctx.applicationContext, NativeWakeAlarmReceiver::class.java).apply {
            action = ACTION_ALARM_WAKEUP
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(ctx.applicationContext, REQUEST_CODE, intent, flags)
    }

    fun cancel(ctx: Context) {
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        runCatching { am.cancel(buildPendingIntent(ctx)) }
    }

    fun scheduleNext(ctx: Context) {
        val nextAt = findEarliestPendingFireAt(ctx)
        if (nextAt <= 0L) {
            cancel(ctx)
            return
        }
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val pi = buildPendingIntent(ctx)
        val now = System.currentTimeMillis()
        // 避免过期但当前条件不满足的任务每 1 秒重复轰炸闹钟：若已过期且未被标记完成，至少推迟 60 秒再复查
        val triggerAt = if (nextAt <= now) {
            now + 60_000L
        } else {
            maxOf(nextAt, now + 5_000L)
        }

        runCatching {
            if (canScheduleExactAlarms(ctx)) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
            }
        }
    }

    private fun findEarliestPendingFireAt(ctx: Context): Long {
        val appCtx = ctx.applicationContext
        val now = System.currentTimeMillis()
        var earliest = Long.MAX_VALUE
        var hasImminentTask = false

        val bundle = FloatCompanionStore.getNativeBgBundle(appCtx)
        val bundleBuiltAt = bundle.optLong("builtAt", 0L)
        val tasks = bundle.optJSONArray("tasks")
        if (tasks != null) {
            for (i in 0 until tasks.length()) {
                val item = tasks.optJSONObject(i) ?: continue
                val id = item.optString("id")
                val fireAt = item.optLong("fireAt", 0L)
                if (id.isBlank() || fireAt <= 0L) continue
                if (KeepAliveService.isTaskFiring(id)) continue
                if (FloatCompanionStore.hasCompletedBgTask(appCtx, id)) continue
                if (item.optJSONObject("requestSpec") == null) continue
                val kind = item.optString("kind", "timed_wake")
                val sessionId = item.optString("sessionId")
                if ((kind == "idle_reconnect" || kind == "follow_up") && sessionId.isNotBlank()) {
                    val lastNativeUserAt = FloatCompanionStore.getLastNativeUserChatAt(appCtx, sessionId)
                    val mainAct = FloatCompanionStore.getMainChatActivity(appCtx, sessionId)
                    if ((lastNativeUserAt > 0L && (bundleBuiltAt <= 0L || lastNativeUserAt > bundleBuiltAt))
                        || (mainAct.lastUserAt > 0L && bundleBuiltAt > 0L && mainAct.lastUserAt > bundleBuiltAt)
                    ) {
                        continue
                    }
                }
                var candidate = fireAt
                if (kind == "idle_reconnect") {
                    val cooldownMs = item.optLong("cooldownMs", 60_000L).coerceAtLeast(60_000L)
                    val idleIntervalMs = item.optLong("intervalMs", cooldownMs).coerceAtLeast(60_000L)
                    val mainAct = FloatCompanionStore.getMainChatActivity(appCtx, sessionId)
                    if (mainAct.lastAt > bundleBuiltAt && candidate < mainAct.lastAt + idleIntervalMs) {
                        candidate = mainAct.lastAt + idleIntervalMs
                    }
                }
                if (candidate <= now + 60_000L) hasImminentTask = true
                if (candidate < earliest) earliest = candidate
            }
        }

        val legacyWakes = FloatCompanionStore.getNativeTimedWakes(appCtx)
        for (i in 0 until legacyWakes.length()) {
            val item = legacyWakes.optJSONObject(i) ?: continue
            val id = item.optString("id")
            val fireAt = item.optLong("fireAt", 0L)
            if (id.isBlank() || fireAt <= 0L) continue
            if (KeepAliveService.isTaskFiring(id)) continue
            if (fireAt <= now + 60_000L) hasImminentTask = true
            if (fireAt < earliest) earliest = fireAt
        }

        val petPro = bundle.optJSONObject("petProactive")
        if (
            petPro != null &&
            petPro.optBoolean("enabled", false) &&
            petPro.optJSONObject("requestSpec") != null &&
            !FloatCompanionStore.isInQuietPeriod(appCtx) &&
            !hasImminentTask
        ) {
            val sessionId = petPro.optString("sessionId")
            val intervalMin = petPro.optInt("intervalMinutes", 10).coerceAtLeast(1)
            val intervalMs = intervalMin * 60_000L
            val mainAct = FloatCompanionStore.getMainChatActivity(appCtx, sessionId)
            val lastChatAt = maxOf(petPro.optLong("lastChatActivityAt", 0L), mainAct.lastAt)
            val lastSharedAt = FloatCompanionStore.getLastSharedProactiveAt(appCtx, sessionId)
            val lastNativeAt = FloatCompanionStore.getLastNativeProactiveAt(appCtx)
            val anchor = maxOf(lastChatAt, lastSharedAt, lastNativeAt)
            if (anchor > 0L) {
                val candidate = anchor + intervalMs
                val proId = "pet_proactive:${anchor / 60_000L}"
                if (!KeepAliveService.isTaskFiring(proId)
                    && !FloatCompanionStore.hasCompletedBgTask(appCtx, proId)
                    && candidate < earliest
                ) {
                    earliest = candidate
                }
            }
        }

        if (earliest == Long.MAX_VALUE) return 0L
        // Float 正在前台时不会执行后台任务，若已过期则推迟复查避免 1s 空转
        if (MainActivity.isActivityForeground && earliest <= now) {
            return now + 60_000L
        }
        return earliest
    }
}
