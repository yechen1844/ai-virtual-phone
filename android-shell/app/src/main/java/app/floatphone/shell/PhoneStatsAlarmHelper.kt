package app.floatphone.shell

import android.Manifest
import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorManager
import android.net.Uri
import android.os.Build
import android.os.Process
import android.provider.AlarmClock
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

/**
 * 手机日常状态与系统能力辅助类：
 *  - 今日各应用使用时长统计（UsageStatsManager / UsageEvents）
 *  - 今日运动步数检测（Sensor.TYPE_STEP_COUNTER + ACTIVITY_RECOGNITION）
 *  - 手机系统闹钟设置（AlarmClock.ACTION_SET_ALARM）
 */
object PhoneStatsAlarmHelper {

    fun hasUsageStatsPermission(ctx: Context): Boolean {
        val appOps = ctx.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun openUsageAccessSettings(ctx: Context) {
        val withPkg = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
            data = Uri.parse("package:${ctx.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (runCatching { ctx.startActivity(withPkg) }.isSuccess) return
        runCatching {
            ctx.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    fun getTodayAppUsageJson(ctx: Context): String {
        if (!hasUsageStatsPermission(ctx)) {
            return JSONObject().apply {
                put("ok", false)
                put("error", "未开启「应用使用情况访问」权限，请先在「身旁」App 中授权。")
                put("totalMinutes", 0)
                put("apps", JSONArray())
            }.toString()
        }

        val usm = ctx.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
            ?: return JSONObject().apply {
                put("ok", false)
                put("error", "当前设备不支持应用使用情况统计。")
                put("totalMinutes", 0)
                put("apps", JSONArray())
            }.toString()

        val now = System.currentTimeMillis()
        val cal = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val startOfDay = cal.timeInMillis

        val events = runCatching { usm.queryEvents(startOfDay, now) }.getOrNull()
        val activeStartByPkg = mutableMapOf<String, Long>()
        val totalMsByPkg = mutableMapOf<String, Long>()

        if (events != null) {
            val evt = UsageEvents.Event()
            while (events.hasNextEvent()) {
                events.getNextEvent(evt)
                val pkg = evt.packageName ?: continue
                when (evt.eventType) {
                    UsageEvents.Event.ACTIVITY_RESUMED -> {
                        if (!activeStartByPkg.containsKey(pkg)) {
                            activeStartByPkg[pkg] = evt.timeStamp
                        }
                    }
                    UsageEvents.Event.ACTIVITY_PAUSED,
                    UsageEvents.Event.ACTIVITY_STOPPED -> {
                        val startedAt = activeStartByPkg.remove(pkg)
                        if (startedAt != null && evt.timeStamp > startedAt) {
                            totalMsByPkg[pkg] = (totalMsByPkg[pkg] ?: 0L) + (evt.timeStamp - startedAt)
                        }
                    }
                }
            }
            for ((pkg, startedAt) in activeStartByPkg) {
                if (now > startedAt) {
                    totalMsByPkg[pkg] = (totalMsByPkg[pkg] ?: 0L) + (now - startedAt)
                }
            }
        }

        val pm = ctx.packageManager
        val launcherNames = FloatCompanionStore.getInstalledLauncherApps(ctx).toMap()
        val entries = totalMsByPkg.entries
            .mapNotNull { (pkg, ms) ->
                val minutes = (ms / 60_000L).toInt()
                if (minutes <= 0) return@mapNotNull null
                val name = launcherNames[pkg] ?: runCatching {
                    val info = pm.getApplicationInfo(pkg, 0)
                    pm.getApplicationLabel(info).toString()
                }.getOrNull() ?: pkg
                Triple(pkg, name, minutes)
            }
            .sortedByDescending { it.third }
            .take(30)

        val arr = JSONArray()
        var totalMinutes = 0
        for ((pkg, name, minutes) in entries) {
            totalMinutes += minutes
            arr.put(JSONObject().apply {
                put("packageName", pkg)
                put("name", name)
                put("minutes", minutes)
            })
        }

        return JSONObject().apply {
            put("ok", true)
            put("totalMinutes", totalMinutes)
            put("apps", arr)
        }.toString()
    }

    fun hasStepPermission(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true
        return ctx.checkSelfPermission(Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED
    }

    fun isStepSensorSupported(ctx: Context): Boolean {
        val sm = ctx.getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return false
        return sm.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) != null
    }

    fun getTodayStepsJson(ctx: Context): String {
        val supported = isStepSensorSupported(ctx)
        if (!supported) {
            return JSONObject().apply {
                put("ok", false)
                put("error", "当前设备暂未提供硬件计步传感器。")
                put("steps", 0)
                put("supported", false)
            }.toString()
        }
        if (!hasStepPermission(ctx)) {
            return JSONObject().apply {
                put("ok", false)
                put("error", "未授予「健身运动/步数」权限，请先在「身旁」App 中授权。")
                put("steps", 0)
                put("supported", true)
            }.toString()
        }
        KeepAliveService.instance?.ensureStepSensorRegistered()
        val steps = FloatCompanionStore.getTodayRecordedSteps(ctx)
        return JSONObject().apply {
            put("ok", true)
            put("steps", steps)
            put("supported", true)
        }.toString()
    }

    fun setPhoneAlarmJson(ctx: Context, hour: Int, minutes: Int, label: String, daysJson: String): String {
        if (hour !in 0..23 || minutes !in 0..59) {
            return JSONObject().apply {
                put("ok", false)
                put("error", "闹钟时间超出合法范围（hour 0-23，minutes 0-59）。")
            }.toString()
        }

        val dayList = ArrayList<Int>()
        val rawDays = runCatching { JSONArray(daysJson) }.getOrNull()
        if (rawDays != null) {
            for (i in 0 until rawDays.length()) {
                val calDay = when (rawDays.optInt(i)) {
                    1 -> Calendar.MONDAY
                    2 -> Calendar.TUESDAY
                    3 -> Calendar.WEDNESDAY
                    4 -> Calendar.THURSDAY
                    5 -> Calendar.FRIDAY
                    6 -> Calendar.SATURDAY
                    7 -> Calendar.SUNDAY
                    else -> -1
                }
                if (calDay != -1 && !dayList.contains(calDay)) dayList.add(calDay)
            }
        }

        val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(AlarmClock.EXTRA_HOUR, hour)
            putExtra(AlarmClock.EXTRA_MINUTES, minutes)
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            if (label.isNotBlank()) putExtra(AlarmClock.EXTRA_MESSAGE, label.trim())
            if (dayList.isNotEmpty()) putIntegerArrayListExtra(AlarmClock.EXTRA_DAYS, dayList)
        }

        val resolved = intent.resolveActivity(ctx.packageManager)
        if (resolved == null) {
            return JSONObject().apply {
                put("ok", false)
                put("error", "当前手机未找到可响应闹钟设置的系统时钟应用。")
            }.toString()
        }

        return runCatching {
            ctx.startActivity(intent)
            val hhmm = String.format(Locale.US, "%02d:%02d", hour, minutes)
            val labelTip = if (label.isNotBlank()) "（「${label.trim()}」）" else ""
            JSONObject().apply {
                put("ok", true)
                put("message", "已触发系统时钟设置 $hhmm$labelTip 的闹钟。")
            }.toString()
        }.getOrElse { err ->
            JSONObject().apply {
                put("ok", false)
                put("error", "拉起系统闹钟失败：${err.message ?: "权限不足或系统限制"}")
            }.toString()
        }
    }
}
