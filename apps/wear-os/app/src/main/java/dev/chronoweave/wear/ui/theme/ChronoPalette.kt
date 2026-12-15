package dev.chronoweave.wear.ui.theme

/**
 * Raw ARGB values of `ChronoColors` from DESIGN_WEAR.md. Shared by Compose (app), ProtoLayout (Tile) and
 * complications so every surface uses the same explicit palette (no dynamic recoloring).
 */
object ChronoPalette {
    const val primary = 0xFFFFAF91.toInt()
    const val primaryDim = 0xFFF29170.toInt()
    const val primaryContainer = 0xFF763015.toInt()
    const val onPrimary = 0xFF552009.toInt()
    const val onPrimaryContainer = 0xFFFFDCCC.toInt()
    const val secondary = 0xFFA5D3B7.toInt()
    const val secondaryDim = 0xFF8BB79E.toInt()
    const val secondaryContainer = 0xFF254D3B.toInt()
    const val onSecondary = 0xFF0D3727.toInt()
    const val onSecondaryContainer = 0xFFD0EFDA.toInt()
    const val tertiary = 0xFFF7C464.toInt()
    const val tertiaryDim = 0xFFDDA94F.toInt()
    const val tertiaryContainer = 0xFF594000.toInt()
    const val onTertiary = 0xFF412B00.toInt()
    const val onTertiaryContainer = 0xFFFFE4AC.toInt()
    const val error = 0xFFFFB4AB.toInt()
    const val errorDim = 0xFFFF897E.toInt()
    const val errorContainer = 0xFF850C12.toInt()
    const val onError = 0xFF690005.toInt()
    const val onErrorContainer = 0xFFFFDAD6.toInt()
    const val surfaceContainerLow = 0xFF201C19.toInt()
    const val surfaceContainer = 0xFF26211D.toInt()
    const val surfaceContainerHigh = 0xFF302A25.toInt()
    const val onSurface = 0xFFF5EAE1.toInt()
    const val onSurfaceVariant = 0xFFD4C3B8.toInt()
    const val outline = 0xFFAC9B90.toInt()
    const val outlineVariant = 0xFF574B43.toInt()
    const val background = 0xFF000000.toInt()
    const val onBackground = 0xFFF5EAE1.toInt()

    /** Parses `#RRGGBB` / `#AARRGGBB` activity colors, falling back to copper. */
    fun parse(hex: String?, fallback: Int = primary): Int = runCatching {
        val h = hex!!.removePrefix("#")
        when (h.length) {
            6 -> (0xFF000000 or h.toLong(16)).toInt()
            8 -> h.toLong(16).toInt()
            else -> fallback
        }
    }.getOrDefault(fallback)

    /** WCAG relative luminance of an opaque ARGB color (0 = black, 1 = white). */
    fun luminance(argb: Int): Double {
        fun ch(v: Int): Double {
            val c = v / 255.0
            return if (c <= 0.03928) c / 12.92 else Math.pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * ch((argb shr 16) and 0xFF) + 0.7152 * ch((argb shr 8) and 0xFF) + 0.0722 * ch(argb and 0xFF)
    }

    /**
     * Activity colors come from the web palette, where most are deep tones meant for light backgrounds
     * (#943B20, #165879, ...). On the watch they sit on OLED black and dark containers, so lift them toward white,
     * keeping the hue, until luminance reaches [minLuminance] (about 3:1 against primaryContainer).
     */
    fun legibleOnDark(argb: Int, minLuminance: Double = 0.25): Int {
        var c = argb or 0xFF000000.toInt()
        var steps = 0
        while (luminance(c) < minLuminance && steps < 20) {
            fun mix(v: Int) = v + ((255 - v) * 0.12).toInt().coerceAtLeast(1)
            val r = mix((c shr 16) and 0xFF).coerceAtMost(255)
            val g = mix((c shr 8) and 0xFF).coerceAtMost(255)
            val b = mix(c and 0xFF).coerceAtMost(255)
            c = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
            steps++
        }
        return c
    }
}
