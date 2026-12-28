package com.autodrops.android.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val BgCanvas = Color(0xFF0B0E14)
val BgSidebar = Color(0xFF0E131D)
val BgSurface = Color(0xFF121824)
val BgCard = Color(0xFF171F2E)
val BgInput = Color(0xFF0E141F)
val BorderSubtle = Color(0x2494A3B8)
val BorderStrong = Color(0x4794A3B8)

val TextPrimary = Color(0xFFF1F5F9)
val TextSecondary = Color(0xFF94A3B8)
val TextMuted = Color(0xFF64748B)

val Emerald = Color(0xFF10B981)
val EmeraldBright = Color(0xFF34D399)
val EmeraldSoft = Color(0x2410B981)
val EmeraldBorder = Color(0x6110B981)

val TwitchPurple = Color(0xFF9146FF)
val TwitchBright = Color(0xFFD8B4FE)
val TwitchSoft = Color(0x299146FF)
val TwitchBorder = Color(0x6B9146FF)

val TarkovAmber = Color(0xFFF59E0B)
val AmberBright = Color(0xFFFCD34D)
val AmberSoft = Color(0x24F59E0B)
val AmberBorder = Color(0x6BF59E0B)

val DangerRed = Color(0xFFEF4444)
val DangerBright = Color(0xFFFCA5A5)
val DangerSoft = Color(0x24EF4444)
val DangerBorder = Color(0x61EF4444)

val InfoBlue = Color(0xFF38BDF8)
val InfoSoft = Color(0x2438BDF8)

private val AutoDropsDarkColors = darkColorScheme(
    primary = Emerald,
    onPrimary = Color(0xFF032218),
    primaryContainer = EmeraldSoft,
    onPrimaryContainer = EmeraldBright,
    secondary = TwitchPurple,
    onSecondary = Color.White,
    secondaryContainer = TwitchSoft,
    onSecondaryContainer = TwitchBright,
    tertiary = TarkovAmber,
    onTertiary = Color(0xFF1F1300),
    background = BgCanvas,
    onBackground = TextPrimary,
    surface = BgSurface,
    onSurface = TextPrimary,
    surfaceVariant = BgCard,
    onSurfaceVariant = TextSecondary,
    error = DangerRed,
    onError = Color.White,
    outline = BorderSubtle,
)

@Composable
fun AutoDropsTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = AutoDropsDarkColors,
        content = content,
    )
}
