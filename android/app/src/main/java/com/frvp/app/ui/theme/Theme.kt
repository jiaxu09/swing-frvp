package com.frvp.app.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

object FrvpColors {
    val Background = Color(0xFF0D1117)
    val Surface = Color(0xFF161B22)
    val SurfaceVariant = Color(0xFF21262D)
    val Border = Color(0xFF30363D)
    val TextPrimary = Color(0xFFC9D1D9)
    val TextSecondary = Color(0xFF8B949E)
    val Accent = Color(0xFF58A6FF)

    val CandleUp = Color(0xFF3FB950)
    val CandleDown = Color(0xFFF85149)

    val Tf4hUpper = Color(0xFFFF8A80)
    val Tf4hLower = Color(0xFF80CBC4)
    val Tf1dUpper = Color(0xFFF4433C)
    val Tf1dLower = Color(0xFF26A69A)
    val Tf1wUpper = Color(0xFF8B0000)
    val Tf1wLower = Color(0xFF00695C)

    val Frvp4h = Color(0xFFF59E0B)
    val Frvp1d = Color(0xFF38BDF8)
    val Frvp1w = Color(0xFFC084FC)
}

private val DarkScheme = darkColorScheme(
    primary = FrvpColors.Accent,
    background = FrvpColors.Background,
    surface = FrvpColors.Surface,
    surfaceVariant = FrvpColors.SurfaceVariant,
    onBackground = FrvpColors.TextPrimary,
    onSurface = FrvpColors.TextPrimary,
    onSurfaceVariant = FrvpColors.TextSecondary,
    outline = FrvpColors.Border,
)

@Composable
fun FrvpTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = DarkScheme,
        content = content,
    )
}
