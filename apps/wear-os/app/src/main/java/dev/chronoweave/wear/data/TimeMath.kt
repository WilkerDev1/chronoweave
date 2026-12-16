package dev.chronoweave.wear.data

import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters

/** Formatting + goal pacing. Pure, locale-neutral numerics (tabular figures are applied by the UI). */
object TimeMath {

    /** `1:04:09` or `4:09` (with seconds) — for the foreground, interactive clock only. */
    fun clock(ms: Long): String {
        val total = ms.coerceAtLeast(0L) / 1000L
        val h = total / 3600L
        val m = (total % 3600L) / 60L
        val s = total % 60L
        return buildString(8) {
            if (h > 0L) {
                append(h)
                append(':')
                appendTwoDigits(m)
            } else {
                append(m)
            }
            append(':')
            appendTwoDigits(s)
        }
    }

    /** Pomodoro countdown: `25:00`, `04:09`, `1:00:00`. Rounds up so a fresh block reads its full length. */
    fun countdown(ms: Long): String {
        val total = (ms.coerceAtLeast(0L) + 999L) / 1000L
        val h = total / 3600L
        val m = (total % 3600L) / 60L
        val s = total % 60L
        return buildString(8) {
            if (h > 0L) {
                append(h)
                append(':')
            }
            appendTwoDigits(m)
            append(':')
            appendTwoDigits(s)
        }
    }

    /** `1:04` hours:minutes — ambient, Tile, anything that must not show seconds. */
    fun hm(ms: Long): String {
        val totalMin = ms.coerceAtLeast(0L) / 60_000L
        return buildString(6) {
            append(totalMin / 60L)
            append(':')
            appendTwoDigits(totalMin % 60L)
        }
    }

    private fun StringBuilder.appendTwoDigits(v: Long) {
        append(('0'.code + (v / 10L).toInt()).toChar())
        append(('0'.code + (v % 10L).toInt()).toChar())
    }

    /** `1h 24m`, `24m`, `0m` — compact for complications and metadata. */
    fun compact(ms: Long): String {
        val totalMin = ms.coerceAtLeast(0) / 60_000
        val h = totalMin / 60
        val m = totalMin % 60
        return when {
            h > 0 && m > 0 -> "${h}h ${m}m"
            h > 0 -> "${h}h"
            else -> "${m}m"
        }
    }

    /** Signed minutes delta for the bezel scrubber: `+10m`, `-5m`, `±0m`. */
    fun signedMinutes(deltaMs: Long): String {
        val min = deltaMs / 60_000
        return when {
            min > 0 -> "+${compact(deltaMs)}"
            min < 0 -> "-${compact(-deltaMs)}"
            else -> "±0m"
        }
    }

    /** Longest change a single «Empecé hace…» may carry, in minutes either way. */
    const val MAX_ADJUST_MIN = 1440

    /** Next delta of the editor: within ±24 h and never taking the clock below zero. */
    fun stepAdjust(deltaMin: Int, stepMin: Int, elapsedMs: Long): Int {
        val lowest = -minOf(elapsedMs.coerceAtLeast(0L) / 60_000L, MAX_ADJUST_MIN.toLong()).toInt()
        return (deltaMin + stepMin).coerceIn(lowest, MAX_ADJUST_MIN)
    }

    /** Goal elapsed including running clocks that count towards it since the snapshot (see [GoalMath.elapsedNow]). */
    fun goalElapsedNow(goal: WearGoalSummary, timers: List<WearTimer>, now: Long): Long = GoalMath.elapsedNow(goal, timers, now)

    /**
     * Fraction (0..1) of the goal period that has passed. Days use an active window of 07:00–23:00 so a
     * morning check does not read "Atrasado"; weeks start on Monday, months on day 1.
     */
    fun periodProgress(period: GoalPeriod, now: Long, zone: ZoneId = ZoneId.systemDefault()): Double {
        val t = Instant.ofEpochMilli(now).atZone(zone)
        val dayStart = t.truncatedTo(ChronoUnit.DAYS)
        val windowStart = dayStart.plusHours(7)
        val windowEnd = dayStart.plusHours(23)
        val dayFraction = when {
            t.isBefore(windowStart) -> 0.0
            t.isAfter(windowEnd) -> 1.0
            else -> ChronoUnit.SECONDS.between(windowStart, t).toDouble() / ChronoUnit.SECONDS.between(windowStart, windowEnd)
        }
        return when (period) {
            GoalPeriod.DAY -> dayFraction
            GoalPeriod.WEEK -> {
                val monday = t.with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY)).truncatedTo(ChronoUnit.DAYS)
                val fullDays = ChronoUnit.DAYS.between(monday, dayStart).toDouble()
                ((fullDays + dayFraction) / 7.0).coerceIn(0.0, 1.0)
            }
            GoalPeriod.MONTH -> {
                val fullDays = (t.dayOfMonth - 1).toDouble()
                ((fullDays + dayFraction) / t.toLocalDate().lengthOfMonth()).coerceIn(0.0, 1.0)
            }
            // The watch does not know a custom goal's range: 0 keeps the local fallback neutral ("En ritmo") until
            // the server's own pacing arrives (it always sends one).
            GoalPeriod.CUSTOM -> 0.0
        }
    }

    fun pacing(elapsedMs: Long, targetMs: Long, periodProgress: Double): Pacing {
        if (targetMs <= 0) return Pacing.ON_TRACK
        if (elapsedMs >= targetMs) return Pacing.MET
        val expected = targetMs * periodProgress
        return when {
            expected <= 0.0 -> Pacing.ON_TRACK
            elapsedMs >= expected * 1.10 -> Pacing.AHEAD
            elapsedMs >= expected * 0.90 -> Pacing.ON_TRACK
            else -> Pacing.BEHIND
        }
    }

    fun fraction(elapsedMs: Long, targetMs: Long): Float =
        if (targetMs <= 0) 0f else (elapsedMs.toFloat() / targetMs).coerceIn(0f, 1f)
}
