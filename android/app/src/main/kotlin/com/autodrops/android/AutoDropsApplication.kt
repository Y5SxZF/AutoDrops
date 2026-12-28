package com.autodrops.android

import android.app.Application
import com.autodrops.android.engine.DropsEngine
import com.autodrops.android.service.DropsForegroundService

class AutoDropsApplication : Application() {
    lateinit var engine: DropsEngine
        private set

    override fun onCreate() {
        super.onCreate()
        DropsForegroundService.ensureChannels(this)
        engine = DropsEngine(
            context = this,
            onClaimSuccess = { gameName, dropName ->
                DropsForegroundService.showClaimNotification(this, gameName, dropName)
            },
        )
    }
}
