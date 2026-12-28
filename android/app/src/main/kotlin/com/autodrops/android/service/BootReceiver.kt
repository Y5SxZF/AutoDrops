package com.autodrops.android.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.autodrops.android.AutoDropsApplication

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val app = context.applicationContext as? AutoDropsApplication ?: return
        if (app.engine.shouldAutoStartOnBoot()) {
            runCatching { DropsForegroundService.start(context) }
        }
    }
}
