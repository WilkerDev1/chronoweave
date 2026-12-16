package dev.chronoweave.wear.ui.theme

import android.provider.Settings
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.MaterialTheme

/** Exact DESIGN_WEAR.md palette. Explicit scheme, no dynamic recoloring. */
val ChronoColors = ColorScheme(
    primary = Color(0xFFFFAF91),
    primaryDim = Color(0xFFF29170),
    primaryContainer = Color(0xFF763015),
    onPrimary = Color(0xFF552009),
    onPrimaryContainer = Color(0xFFFFDCCC),
    secondary = Color(0xFFA5D3B7),
    secondaryDim = Color(0xFF8BB79E),
    secondaryContainer = Color(0xFF254D3B),
    onSecondary = Color(0xFF0D3727),
    onSecondaryContainer = Color(0xFFD0EFDA),
    tertiary = Color(0xFFF7C464),
    tertiaryDim = Color(0xFFDDA94F),
    tertiaryContainer = Color(0xFF594000),
    onTertiary = Color(0xFF412B00),
    onTertiaryContainer = Color(0xFFFFE4AC),
    error = Color(0xFFFFB4AB),
    errorDim = Color(0xFFFF897E),
    errorContainer = Color(0xFF850C12),
    onError = Color(0xFF690005),
    onErrorContainer = Color(0xFFFFDAD6),
    surfaceContainerLow = Color(0xFF201C19),
    surfaceContainer = Color(0xFF26211D),
    surfaceContainerHigh = Color(0xFF302A25),
    onSurface = Color(0xFFF5EAE1),
    onSurfaceVariant = Color(0xFFD4C3B8),
    outline = Color(0xFFAC9B90),
    outlineVariant = Color(0xFF574B43),
    background = Color(0xFF000000),
    onBackground = Color(0xFFF5EAE1),
)

/** System Roboto with tabular figures, sizes from DESIGN_WEAR.md (sp respects font scale). */
object ChronoType {
    private const val TNUM = "tnum"
    val elapsedHero = TextStyle(fontSize = 30.sp, lineHeight = 34.sp, fontWeight = FontWeight.Bold, fontFeatureSettings = TNUM)
    val rowTimer = TextStyle(fontSize = 18.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold, fontFeatureSettings = TNUM)
    val name = TextStyle(fontSize = 15.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
    /** EdgeButton labels: sized so «Reanudar» and «Confirmar» stay whole on a 192dp round. */
    val edge = TextStyle(fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold)
    val meta = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, fontFeatureSettings = TNUM)
}

/** Shape scale (DESIGN.md radii): running = lg 16dp, paused = sm 8dp, pills = full. */
object ChronoShapes {
    val running = 16.dp
    val paused = 8.dp
    val runningCard = RoundedCornerShape(running)
    val pausedCard = RoundedCornerShape(paused)
    val pill = RoundedCornerShape(percent = 50)
    val chip = RoundedCornerShape(12.dp)
}

val LocalReducedMotion = staticCompositionLocalOf { false }

/**
 * Synced OLED accent (`accent_dark_hex`, validated by [dev.chronoweave.wear.data.OledAccent]): drives the primary
 * bezel progress arcs and active accents. Defaults to Copper Ember.
 */
val LocalChronoAccent = compositionLocalOf { Color(0xFFFFAF91) }

/** Content color on [LocalChronoAccent]: the palette's onPrimary for Copper Ember, pure black for a synced accent. */
val LocalChronoOnAccent = compositionLocalOf { Color(0xFF552009) }

/** Provides the validated OLED accent (see [dev.chronoweave.wear.data.OledAccent]) to everything below. */
@Composable
fun ProvideChronoAccent(accentDarkHex: String?, content: @Composable () -> Unit) {
    val argb = remember(accentDarkHex) { dev.chronoweave.wear.data.OledAccent.resolve(accentDarkHex) }
    val accent = remember(argb) { Color(argb) }
    val onAccent = if (argb == dev.chronoweave.wear.data.OledAccent.COPPER_EMBER) Color(0xFF552009) else Color.Black
    CompositionLocalProvider(LocalChronoAccent provides accent, LocalChronoOnAccent provides onAccent, content = content)
}

/** Shared fast spatial spring (0.72 damping, 1200 stiffness) and critically damped ink (1.0, 1800). Snap under reduced motion. */
object ChronoMotion {
    private val snapSpec = snap<Any>()
    private val spatialSpring = spring<Any>(dampingRatio = 0.72f, stiffness = 1200f)
    private val inkSpring = spring<Any>(dampingRatio = 1.0f, stiffness = 1800f)
    private val selectSpring = spring<Any>(dampingRatio = 0.8f, stiffness = 500f)
    private val arcSpring = spring<Any>(dampingRatio = 1.0f, stiffness = 380f)

    @Suppress("UNCHECKED_CAST")
    @Composable
    fun <T> spatial(): AnimationSpec<T> =
        (if (LocalReducedMotion.current) snapSpec else spatialSpring) as AnimationSpec<T>

    @Suppress("UNCHECKED_CAST")
    @Composable
    fun <T> ink(): AnimationSpec<T> =
        (if (LocalReducedMotion.current) snapSpec else inkSpring) as AnimationSpec<T>

    /** Changing the selected clock, node or goal. */
    @Suppress("UNCHECKED_CAST")
    @Composable
    fun <T> select(): AnimationSpec<T> =
        (if (LocalReducedMotion.current) snapSpec else selectSpring) as AnimationSpec<T>

    /** Progress arcs and dial highlights: a soft, critically damped settle (no overshoot past a real value). */
    @Suppress("UNCHECKED_CAST")
    @Composable
    fun <T> arc(): AnimationSpec<T> =
        (if (LocalReducedMotion.current) snapSpec else arcSpring) as AnimationSpec<T>
}

@Composable
fun ChronoTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val reduced = remember {
        runCatching { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
            .getOrDefault(false)
    }
    CompositionLocalProvider(LocalReducedMotion provides reduced) {
        MaterialTheme(colorScheme = ChronoColors, content = content)
    }
}
