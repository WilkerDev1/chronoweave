package dev.chronoweave.wear.tile

import android.content.Context
import androidx.concurrent.futures.CallbackToFutureAdapter
import androidx.wear.protolayout.ActionBuilders
import androidx.wear.protolayout.LayoutElementBuilders
import androidx.wear.protolayout.ModifiersBuilders
import androidx.wear.protolayout.ResourceBuilders
import androidx.wear.protolayout.TimelineBuilders
import androidx.wear.protolayout.TypeBuilders
import androidx.wear.protolayout.expression.DynamicBuilders.DynamicInstant
import androidx.wear.protolayout.expression.DynamicBuilders.DynamicInt32
import androidx.wear.protolayout.expression.DynamicBuilders.DynamicString
import androidx.wear.protolayout.material3.ButtonColors
import androidx.wear.protolayout.material3.ColorScheme
import androidx.wear.protolayout.material3.MaterialScope
import androidx.wear.protolayout.material3.Typography
import androidx.wear.protolayout.material3.materialScope
import androidx.wear.protolayout.material3.primaryLayout
import androidx.wear.protolayout.material3.text
import androidx.wear.protolayout.material3.textEdgeButton
import androidx.wear.protolayout.modifiers.clickable
import androidx.wear.protolayout.types.LayoutColor
import androidx.wear.protolayout.types.LayoutString
import androidx.wear.tiles.RequestBuilders
import androidx.wear.tiles.TileBuilders
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.OledAccent
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.services.GlanceText
import dev.chronoweave.wear.ui.DeepLinks
import dev.chronoweave.wear.ui.MainActivity
import dev.chronoweave.wear.ui.theme.ChronoPalette
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.time.Instant

/**
 * Three-slot ProtoLayout Material 3 Tile (DESIGN_WEAR.md › Glance surfaces):
 * - top: active count ("2 activas · 1 pausada") or "Favoritos";
 * - middle: focused timer name + elapsed h:mm driven by a platform [DynamicInstant] (ticks with zero app wakeups),
 *   or the first favorite; tap opens its detail;
 * - bottom: one edge-hugging button (Pausar / Reanudar / Iniciar) that opens the app to revalidate + execute.
 * Freshness interval is 0: the tile is only rebuilt when [dev.chronoweave.wear.services.SurfaceRefresher] asks.
 */
class ChronoTileService : TileService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun onTileRequest(requestParams: RequestBuilders.TileRequest): ListenableFuture<TileBuilders.Tile> =
        CallbackToFutureAdapter.getFuture { completer ->
            scope.launch {
                try {
                    val state = applicationContext.graph.store.current()
                    completer.set(buildTile(applicationContext, requestParams, state, System.currentTimeMillis()))
                } catch (t: Throwable) {
                    completer.setException(t)
                }
            }
            "ChronoTile"
        }

    override fun onTileResourcesRequest(requestParams: RequestBuilders.ResourcesRequest): ListenableFuture<ResourceBuilders.Resources> =
        CallbackToFutureAdapter.getFuture { completer ->
            completer.set(ResourceBuilders.Resources.Builder().setVersion(RESOURCES_VERSION).build())
            "ChronoTileResources"
        }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val RESOURCES_VERSION = "1"

        val TileColors = ColorScheme(
            primary = c(ChronoPalette.primary),
            primaryDim = c(ChronoPalette.primaryDim),
            primaryContainer = c(ChronoPalette.primaryContainer),
            onPrimary = c(ChronoPalette.onPrimary),
            onPrimaryContainer = c(ChronoPalette.onPrimaryContainer),
            secondary = c(ChronoPalette.secondary),
            secondaryDim = c(ChronoPalette.secondaryDim),
            secondaryContainer = c(ChronoPalette.secondaryContainer),
            onSecondary = c(ChronoPalette.onSecondary),
            onSecondaryContainer = c(ChronoPalette.onSecondaryContainer),
            tertiary = c(ChronoPalette.tertiary),
            tertiaryDim = c(ChronoPalette.tertiaryDim),
            tertiaryContainer = c(ChronoPalette.tertiaryContainer),
            onTertiary = c(ChronoPalette.onTertiary),
            onTertiaryContainer = c(ChronoPalette.onTertiaryContainer),
            surfaceContainerLow = c(ChronoPalette.surfaceContainerLow),
            surfaceContainer = c(ChronoPalette.surfaceContainer),
            surfaceContainerHigh = c(ChronoPalette.surfaceContainerHigh),
            onSurface = c(ChronoPalette.onSurface),
            onSurfaceVariant = c(ChronoPalette.onSurfaceVariant),
            outline = c(ChronoPalette.outline),
            outlineVariant = c(ChronoPalette.outlineVariant),
            background = c(ChronoPalette.background),
            onBackground = c(ChronoPalette.onBackground),
            error = c(ChronoPalette.error),
            errorDim = c(ChronoPalette.errorDim),
            errorContainer = c(ChronoPalette.errorContainer),
            onError = c(ChronoPalette.onError),
            onErrorContainer = c(ChronoPalette.onErrorContainer),
        )

        private fun c(argb: Int) = LayoutColor(argb)

        fun buildTile(context: Context, request: RequestBuilders.TileRequest, state: WearState, now: Long): TileBuilders.Tile {
            val root = materialScope(
                context = context,
                deviceConfiguration = request.deviceConfiguration,
                allowDynamicTheme = false,
                defaultColorScheme = TileColors,
            ) { layout(context, state, now) }
            return TileBuilders.Tile.Builder()
                .setResourcesVersion(RESOURCES_VERSION)
                .setFreshnessIntervalMillis(0) // push-only; never polls
                .setTileTimeline(TimelineBuilders.Timeline.fromLayoutElement(root))
                .build()
        }

        private fun MaterialScope.layout(context: Context, state: WearState, now: Long): LayoutElementBuilders.LayoutElement {
            val timer = state.focusedTimer
            val favorite = state.quickActivities.firstOrNull()
            // A Pomodoro in progress owns the top slot («Enfoque · 1/4»); otherwise the active count.
            val top = GlanceText.pomodoroLabel(context, state) ?: GlanceText.countLabel(context, state)

            return primaryLayout(
                titleSlot = { text(LayoutString(top)) },
                mainSlot = {
                    when {
                        timer != null -> timerMain(context, state, timer, now)
                        favorite != null -> favoriteMain(context, GlanceText.markedTitle(context, state, favorite.title, favorite.icon), favorite.id)
                        else -> text(LayoutString(context.getString(R.string.nothing_running)), typography = Typography.TITLE_MEDIUM)
                    }
                },
                bottomSlot = {
                    when {
                        timer != null && timer.isRunning -> edge(
                            context.getString(R.string.action_pause),
                            launch(context, "tile_pause", DeepLinks.ACTION_PAUSE, timerId = timer.id, expected = "RUNNING"),
                            ButtonColors(containerColor = c(ChronoPalette.primary), labelColor = c(ChronoPalette.onPrimary)),
                        )
                        timer != null -> edge(
                            context.getString(R.string.action_resume),
                            launch(context, "tile_resume", DeepLinks.ACTION_RESUME, timerId = timer.id, expected = "PAUSED"),
                            ButtonColors(containerColor = c(ChronoPalette.tertiary), labelColor = c(ChronoPalette.onTertiary)),
                        )
                        favorite != null -> edge(
                            context.getString(R.string.action_start),
                            launch(context, "tile_start", DeepLinks.ACTION_START, activityId = favorite.id),
                            ButtonColors(containerColor = c(ChronoPalette.secondary), labelColor = c(ChronoPalette.onSecondary)),
                        )
                        else -> edge(
                            context.getString(R.string.action_open),
                            launch(context, "tile_open", DeepLinks.ACTION_OPEN_DECK),
                            ButtonColors(containerColor = c(ChronoPalette.surfaceContainerHigh), labelColor = c(ChronoPalette.onSurface)),
                        )
                    }
                },
            )
        }

        private fun MaterialScope.edge(label: String, action: ActionBuilders.Action, colors: ButtonColors) =
            textEdgeButton(
                onClick = clickable(action, "edge_$label"),
                colors = colors,
                labelContent = { text(LayoutString(label)) },
            )

        private fun MaterialScope.timerMain(context: Context, state: WearState, timer: WearTimer, now: Long): LayoutElementBuilders.LayoutElement {
            val title = GlanceText.markedTitle(context, state, timer.title, timer.icon)
            val elapsedStatic = TimeMath.hm(timer.currentElapsedMs(now))
            val elapsed: LayoutString = if (timer.isRunning) {
                LayoutString(
                    elapsedStatic,
                    dynamicElapsedHm(timer.effectiveStartEpochMs(now)),
                    TypeBuilders.StringLayoutConstraint.Builder("000:00").build(),
                )
            } else {
                LayoutString(elapsedStatic)
            }
            val accent = if (timer.isRunning) OledAccent.resolve(state.accentDarkHex) else ChronoPalette.tertiary
            return LayoutElementBuilders.Column.Builder()
                .setModifiers(
                    ModifiersBuilders.Modifiers.Builder()
                        .setClickable(clickable(launch(context, "tile_detail", DeepLinks.ACTION_OPEN_DETAIL, timerId = timer.id), "tile_detail"))
                        .build(),
                )
                .addContent(text(LayoutString(title), typography = Typography.TITLE_MEDIUM, color = c(ChronoPalette.onSurface), maxLines = 1))
                .addContent(text(elapsed, typography = Typography.NUMERAL_MEDIUM, color = c(accent)))
                .build()
        }

        private fun MaterialScope.favoriteMain(context: Context, title: String, activityId: String): LayoutElementBuilders.LayoutElement =
            LayoutElementBuilders.Column.Builder()
                .setModifiers(
                    ModifiersBuilders.Modifiers.Builder()
                        .setClickable(clickable(launch(context, "tile_fav", DeepLinks.ACTION_OPEN_DECK, activityId = activityId), "tile_fav"))
                        .build(),
                )
                .addContent(text(LayoutString(title), typography = Typography.TITLE_MEDIUM, color = c(ChronoPalette.secondary), maxLines = 2))
                .build()

        /** `H:MM` evaluated by the tile renderer from platform time — no app process, no wakeups. */
        private fun dynamicElapsedHm(effectiveStartEpochMs: Long): DynamicString {
            val duration = DynamicInstant.withSecondsPrecision(Instant.ofEpochMilli(effectiveStartEpochMs))
                .durationUntil(DynamicInstant.platformTimeWithSecondsPrecision())
            val twoDigits = DynamicInt32.IntFormatter.Builder().setMinIntegerDigits(2).build()
            return duration.toIntHours().format()
                .concat(DynamicString.constant(":"))
                .concat(duration.minutesPart.format(twoDigits))
        }

        private fun launch(
            context: Context,
            id: String,
            action: String,
            timerId: String? = null,
            activityId: String? = null,
            expected: String? = null,
        ): ActionBuilders.Action {
            val activity = ActionBuilders.AndroidActivity.Builder()
                .setPackageName(context.packageName)
                .setClassName(MainActivity::class.java.name)
                .addKeyToExtraMapping(DeepLinks.EXTRA_ACTION, ActionBuilders.AndroidStringExtra.Builder().setValue(action).build())
            timerId?.let { activity.addKeyToExtraMapping(DeepLinks.EXTRA_TIMER_ID, ActionBuilders.AndroidStringExtra.Builder().setValue(it).build()) }
            activityId?.let { activity.addKeyToExtraMapping(DeepLinks.EXTRA_ACTIVITY_ID, ActionBuilders.AndroidStringExtra.Builder().setValue(it).build()) }
            expected?.let { activity.addKeyToExtraMapping(DeepLinks.EXTRA_EXPECTED_STATE, ActionBuilders.AndroidStringExtra.Builder().setValue(it).build()) }
            return ActionBuilders.LaunchAction.Builder().setAndroidActivity(activity.build()).build()
        }
    }
}
