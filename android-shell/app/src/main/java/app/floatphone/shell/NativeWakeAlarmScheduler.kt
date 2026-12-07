package app.floatphone.shell

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build

/**
 * 无音频省电模式下的系统级准点唤醒调度器：
 * 只使用 AlarmManager.setExactAndAllowWhileIdle / setAndAllowWhileIdle 在后台无声叫醒，
 * 绝不调用 setAlarmClock（不会进系统时钟 App，也不会响铃或挂闹钟状态栏图标）。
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

    /**
     * 计算所有未完成后台任务中最近的一个 fireAt 并注册系统唤醒闹钟。
     * 仅在开启无音频保活模式时挂载；切回静音音频保活或无待触发任务时撤销。
     */
    fun scheduleNext(ctx: Context) {
        if (!FloatCompanionStore.isNoAudioKeepAlive(ctx)) {
            cancel(ctx)
            return
        }

        val nextAt = findEarliestPendingFireAt(ctx)
        if (nextAt <= 0L) {
            cancel(ctx)
            return
        }

        val am = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val pi = buildPendingIntent(ctx)
        val triggerAt = maxOf(nextAt, System.currentTimeMillis() + 1_000L)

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
        var earliest = Long.MAX_VALUE

        val bundle = FloatCompanionStore.getNativeBgBundle(appCtx)
        val tasks = bundle.optJSONArray("tasks")
        if (tasks != null) {
            for (i in 0 until tasks.length()) {
                val item = tasks.optJSONObject(i) ?: continue
                val id = item.optString("id")
                val fireAt = item.optLong("fireAt", 0L)
                if (id.isBlank() || fireAt <= 0L) continue
                if (KeepAliveService.isTaskFiring(id)) continue
                if (FloatCompanionStore.hasCompletedBgTask(appCtx, id)) continue
                if (fireAt < earliest) earliest = fireAt
            }
        }

        val legacyWakes = FloatCompanionStore.getNativeTimedWakes(appCtx)
        for (i in 0 until legacyWakes.length()) {
            val item = legacyWakes.optJSONObject(i) ?: continue
            val id = item.optString("id")
            val fireAt = item.optLong("fireAt", 0L)
            if (id.isBlank() || fireAt <= 0L) continue
            if (KeepAliveService.isTaskFiring(id)) continue
            if (fireAt < earliest) earliest = fireAt
        }

        val petPro = bundle.optJSONObject("petProactive")
        if (petPro != null && petPro.optBoolean("enabled", false)) {
            val intervalMin = petPro.optInt("intervalMinutes", 10).coerceAtLeast(1)
            val intervalMs = intervalMin * 60_000L
            val lastChatAt = petPro.optLong("lastChatActivityAt", 0L)
            val lastNativeAt = FloatCompanionStore.getLastNativeProactiveAt(appCtx)
            val anchor = maxOf(lastChatAt, lastNativeAt)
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

        return if (earliest == Long.MAX_VALUE) 0L else earliest
    }
}
