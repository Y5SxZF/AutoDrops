package com.autodrops.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.autodrops.android.ui.AutoDropsApp
import com.autodrops.android.ui.theme.AutoDropsTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val engine = (application as AutoDropsApplication).engine
        setContent {
            AutoDropsTheme {
                AutoDropsApp(engine = engine)
            }
        }
    }
}
