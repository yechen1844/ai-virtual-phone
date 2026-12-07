package app.floatphone.shell

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/**
 * 接收 AlarmManager 到点广播，在无音频省电模式下短暂拉起 CPU 并触发 KeepAliveService 执行到期任务。
 */
class NativeWakeAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != NativeWakeAlarmScheduler.ACTION_ALARM_WAKEUP) return
        if (!FloatCompanionStore.isNoAudioKeepAlive(context)) return

        // 在广播返回前先短暂锁住 CPU，防止进入 KeepAliveService 处理之前系统瞬间睡回去
        KeepAliveService.acquireWakeHandoff(context)

        val alive = KeepAliveService.instance
        if (alive != null) {
            alive.onWakeAlarmFired()
            return
        }

        val svcIntent = Intent(context, KeepAliveService::class.java).apply {
            action = NativeWakeAlarmScheduler.ACTION_ALARM_WAKEUP
        }
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(svcIntent)
            } else {
                context.startService(svcIntent)
            }
        }
    }
}
