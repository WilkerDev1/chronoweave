package dev.chronoweave.wear.complication

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationText
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.CountUpTimeReference
import androidx.wear.watchface.complications.data.LongTextComplicationData
import androidx.wear.watchface.complications.data.MonochromaticImage
import androidx.wear.watchface.complications.data.MonochromaticImageComplicationData
import androidx.wear.watchface.complications.data.NoDataComplicationData
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.RangedValueComplicationData
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.data.TimeDifferenceComplicationText
import androidx.wear.watchface.complications.data.TimeDifferenceStyle
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.services.GlanceText
import dev.chronoweave.wear.ui.DeepLinks
import dev.chronoweave.wear.ui.MainActivity
import java.time.Instant
import java.util.concurrent.TimeUnit

/**
 * Watch-face complications. Running clocks use [TimeDifferenceComplicationText] + [CountUpTimeReference]
 * anchored at the rebased effective start, so the watch face renders a ticking value with zero app wakeups.
 * `UPDATE_PERIOD_SECONDS = 0`: updates are pushed only on state changes.
 */
class ChronoComplicationService : SuspendingComplicationDataSourceService() {

    override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
        val state = applicationContext.graph.store.current()
        return build(applicationContext, request.complicationType, state, System.currentTimeMillis())
    }

    override fun getPreviewData(type: ComplicationType): ComplicationData? {
        val now = System.currentTimeMillis()
        val preview = WearState(
            serverUrl = "",
            activeTimers = listOf(
                WearTimer("p1", "Lectura", "#FFAF91", dev.chronoweave.wear.data.TimerState.RUNNING, 0, now - 84 * 60_000L),
            ),
            dailyGoalMs = 4 * 3_600_000L,
            todayTotalMs = 84 * 60_000L,
            todayTotalAtEpochMs = now,
        )
        return build(applicationContext, type, preview, now)
    }

    companion object {

        fun build(context: Context, type: ComplicationType, state: WearState, now: Long): ComplicationData? = when (type) {
            ComplicationType.SHORT_TEXT -> shortText(context, state, now)
            ComplicationType.LONG_TEXT -> longText(context, state, now)
            ComplicationType.RANGED_VALUE -> rangedGoal(context, state, now)
            ComplicationType.MONOCHROMATIC_IMAGE -> monochrome(context, state)
            else -> null
        }

        private fun elapsedText(timer: WearTimer, now: Long, style: TimeDifferenceStyle, template: String? = null): ComplicationText =
            if (timer.isRunning) {
                TimeDifferenceComplicationText.Builder(style, CountUpTimeReference(Instant.ofEpochMilli(timer.effectiveStartEpochMs(now))))
                    .setMinimumTimeUnit(TimeUnit.MINUTES) // minute granularity: watch face never re-renders per second for us
                    .apply { template?.let { setText(it) } }
                    .build()
            } else {
                val value = TimeMath.compact(timer.currentElapsedMs(now))
                PlainComplicationText.Builder(template?.replace("^1", value) ?: value).build()
            }

        private fun shortText(context: Context, state: WearState, now: Long): ComplicationData {
            val timer = state.focusedTimer
            val tap = tap(context, DeepLinks.ACTION_OPEN_DECK, null)
            if (timer == null) {
                return ShortTextComplicationData.Builder(
                    PlainComplicationText.Builder(context.getString(R.string.action_start)).build(),
                    PlainComplicationText.Builder(context.getString(R.string.comp_idle_desc)).build(),
                ).setMonochromaticImage(mono(context, running = false)).setTapAction(tap).build()
            }
            val count = state.activeTimers.size
            return ShortTextComplicationData.Builder(
                // "1h 24m" — dual unit keeps the DESIGN_WEAR compact format.
                elapsedText(timer, now, TimeDifferenceStyle.SHORT_DUAL_UNIT),
                PlainComplicationText.Builder(stateDescription(context, state, timer)).build(),
            ).apply {
                if (count > 1) setTitle(PlainComplicationText.Builder("×$count").build())
                setMonochromaticImage(mono(context, timer.isRunning))
            }.setTapAction(tap).build()
        }

        private fun longText(context: Context, state: WearState, now: Long): ComplicationData {
            val timer = state.focusedTimer
            if (timer == null) {
                return LongTextComplicationData.Builder(
                    PlainComplicationText.Builder(context.getString(R.string.nothing_running)).build(),
                    PlainComplicationText.Builder(context.getString(R.string.comp_idle_desc)).build(),
                ).setTapAction(tap(context, DeepLinks.ACTION_OPEN_DECK, null)).build()
            }
            val others = state.activeTimers.size - 1
            val title = GlanceText.title(context, state, timer).replace("^", "")
            // "Lectura · 1h 24m · +2" — ^1 is replaced by the platform with the live time difference.
            val template = buildString {
                append(title).append(" · ^1")
                if (others > 0) append(" · +").append(others)
            }
            return LongTextComplicationData.Builder(
                elapsedText(timer, now, TimeDifferenceStyle.SHORT_DUAL_UNIT, template),
                PlainComplicationText.Builder(stateDescription(context, state, timer)).build(),
            )
                .setMonochromaticImage(mono(context, timer.isRunning))
                .setTapAction(tap(context, DeepLinks.ACTION_OPEN_DETAIL, timer.id))
                .build()
        }

        /** Daily goal only, 0–100 clamped; text shows the actual elapsed. No data without a positive goal. */
        private fun rangedGoal(context: Context, state: WearState, now: Long): ComplicationData {
            val goal = state.dailyGoalMs ?: return NoDataComplicationData()
            if (goal <= 0) return NoDataComplicationData()
            val total = state.todayTotalNow(now)
            val percent = (total * 100f / goal).coerceIn(0f, 100f)
            val running = state.runningTimers.isNotEmpty()
            val text: ComplicationText = if (running) {
                TimeDifferenceComplicationText.Builder(
                    TimeDifferenceStyle.SHORT_DUAL_UNIT,
                    CountUpTimeReference(Instant.ofEpochMilli(now - total)),
                ).setMinimumTimeUnit(TimeUnit.MINUTES).build()
            } else {
                PlainComplicationText.Builder(TimeMath.compact(total)).build()
            }
            return RangedValueComplicationData.Builder(
                value = percent,
                min = 0f,
                max = 100f,
                contentDescription = PlainComplicationText.Builder(context.getString(R.string.comp_goal_desc, percent.toInt())).build(),
            )
                .setText(text)
                .setMonochromaticImage(mono(context, running))
                .setTapAction(tap(context, DeepLinks.ACTION_OPEN_GOALS, null))
                .build()
        }

        private fun monochrome(context: Context, state: WearState): ComplicationData {
            val timer = state.focusedTimer
            val running = timer?.isRunning == true
            val desc = when {
                timer == null -> context.getString(R.string.comp_idle_desc)
                else -> stateDescription(context, state, timer)
            }
            return MonochromaticImageComplicationData.Builder(mono(context, running), PlainComplicationText.Builder(desc).build())
                .setTapAction(tap(context, if (timer != null) DeepLinks.ACTION_OPEN_DETAIL else DeepLinks.ACTION_OPEN_DECK, timer?.id))
                .build()
        }

        /** Single-colour silhouette; the watch face applies its own tint. Pause bars while running, play otherwise. */
        private fun mono(context: Context, running: Boolean): MonochromaticImage =
            MonochromaticImage.Builder(Icon.createWithResource(context, if (running) R.drawable.ic_comp_pause else R.drawable.ic_comp_play)).build()

        private fun stateDescription(context: Context, state: WearState, timer: WearTimer): String {
            val title = GlanceText.title(context, state, timer)
            return context.getString(if (timer.isRunning) R.string.comp_running_desc else R.string.comp_paused_desc, title)
        }

        private fun tap(context: Context, action: String, timerId: String?): PendingIntent {
            val intent = Intent(context, MainActivity::class.java)
                .putExtra(DeepLinks.EXTRA_ACTION, action)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            timerId?.let { intent.putExtra(DeepLinks.EXTRA_TIMER_ID, it) }
            return PendingIntent.getActivity(
                context, (action + timerId).hashCode(), intent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }
    }
}
