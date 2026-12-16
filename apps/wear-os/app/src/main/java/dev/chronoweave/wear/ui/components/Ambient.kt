package dev.chronoweave.wear.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.services.GlanceText
import dev.chronoweave.wear.ui.theme.ChronoType
import kotlinx.coroutines.delay
import java.text.DateFormat
import java.util.Date

@Immutable
data class AmbientUi(
    val isAmbient: Boolean = false,
    val burnInProtection: Boolean = false,
    val lowBit: Boolean = false,
    /** Wall-clock time of the last ambient minute update (drives the static ambient frame). */
    val updateEpochMs: Long = 0L,
)

val LocalAmbient = staticCompositionLocalOf { AmbientUi() }

/**
 * Shared 1-second clock holder provided as a stable [State] so root containers (NavHost, HorizontalPager,
 * DeckScreen, TransformingLazyColumn, TimerRow containers) NEVER recompose on the 1-second tick.
 * Only tiny leaf Text composables and Draw-phase Canvas lambdas read `LocalNowState.current.value`.
 */
val LocalNowState = staticCompositionLocalOf<State<Long>> { mutableLongStateOf(0L) }

/**
 * The single shared clock for the interactive UI, returned as a stable [State] without reading its value
 * during composition. Ticks once per second ONLY while the activity is RESUMED, not ambient, and a visible
 * timer is running; otherwise it is frozen (zero wakeups).
 */
@Composable
fun rememberNowState(ticking: Boolean): State<Long> {
    val ambient = LocalAmbient.current
    val nowState = remember { mutableLongStateOf(System.currentTimeMillis()) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(ticking, ambient.isAmbient, ambient.updateEpochMs) {
        if (ambient.isAmbient && ambient.updateEpochMs > 0) {
            nowState.longValue = ambient.updateEpochMs
            return@LaunchedEffect
        }
        nowState.longValue = System.currentTimeMillis()
        if (!ticking || ambient.isAmbient) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val t = System.currentTimeMillis()
                nowState.longValue = t
                delay(1_000L - t % 1_000L) // align to the second boundary: one wakeup per second, no drift
            }
        }
    }
    return nowState
}

@Composable
fun rememberNow(ticking: Boolean): Long = rememberNowState(ticking).value

/**
 * Ambient frame: pure black, no filled shapes, no seconds, no motion. A small static time + active count +
 * focused timer in h:mm. Shifts a few px each minute when burn-in protection is required.
 */
@Composable
fun AmbientScreen(state: WearState?, ambient: AmbientUi) {
    val context = LocalContext.current
    val now = ambient.updateEpochMs.takeIf { it > 0 } ?: System.currentTimeMillis()
    val shift = if (ambient.burnInProtection) ((now / 60_000L) % 5 - 2).toInt() * 2 else 0
    val fg = if (ambient.lowBit) Color.White else Color(0xFFD4C3B8)
    Box(
        Modifier
            .fillMaxSize()
            .background(Color.Black)
            .padding(if (ambient.burnInProtection) 12.dp else 0.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier.offset(x = shift.dp, y = shift.dp).padding(horizontal = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(now)),
                style = ChronoType.meta,
                color = fg,
            )
            Spacer(Modifier.height(8.dp))
            if (state != null) {
                val focused = state.focusedTimer
                Text(GlanceText.countLabel(context, state), style = ChronoType.meta, color = fg, textAlign = TextAlign.Center)
                // Static Pomodoro phase (no seconds, no ring fill) so the wrist still tells focus from break.
                GlanceText.pomodoroLabel(context, state)?.let { Text(it, style = ChronoType.meta, color = fg, maxLines = 1) }
                if (focused != null) {
                    val title = GlanceText.title(context, state, focused)
                    val hm = TimeMath.hm(focused.currentElapsedMs(now))
                    Spacer(Modifier.height(4.dp))
                    Text(title, style = ChronoType.name, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        hm,
                        style = ChronoType.elapsedHero,
                        color = Color.White,
                        modifier = Modifier.semantics { contentDescription = "$title $hm" },
                    )
                }
                if (state.pendingActions.isNotEmpty()) {
                    Text("⟳ ${state.pendingActions.size}", style = ChronoType.meta, color = fg)
                }
            }
        }
    }
}
