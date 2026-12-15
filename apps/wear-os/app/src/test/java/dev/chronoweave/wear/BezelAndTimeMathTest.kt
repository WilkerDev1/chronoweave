package dev.chronoweave.wear

import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.ui.components.BezelStepper
import dev.chronoweave.wear.ui.dial.nearestNode
import dev.chronoweave.wear.ui.settings.sanitizePairCode
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.ui.theme.ChronoPalette
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BezelAndTimeMathTest {

    @Test
    fun bezelDetentsMapToOneStepEach() {
        val s = BezelStepper()
        assertEquals(1, s.feed(96f))
        assertEquals(-1, s.feed(-96f))
        assertEquals(1, s.feed(24f))
    }

    @Test
    fun highResCrownAccumulatesAndResetsOnReverse() {
        val s = BezelStepper(thresholdPx = 48f, detentMinPx = 20f)
        assertEquals(0, s.feed(10f))
        assertEquals(0, s.feed(19f))
        assertEquals(0, s.feed(18f))
        assertEquals(1, s.feed(5f)) // 52 px -> one step, 4 px remainder
        assertEquals(0, s.feed(-10f)) // direction change drops remainder
        assertEquals(0, s.feed(-19f))
        assertEquals(-1, s.feed(-19f))
    }

    @Test
    fun formats() {
        assertEquals("4:09", TimeMath.clock(249_000))
        assertEquals("1:04:09", TimeMath.clock(3_849_000))
        assertEquals("1:04", TimeMath.hm(3_849_000))
        assertEquals("1h 24m", TimeMath.compact(84 * 60_000L))
        assertEquals("2h", TimeMath.compact(120 * 60_000L))
        assertEquals("+10m", TimeMath.signedMinutes(10 * 60_000L))
        assertEquals("-5m", TimeMath.signedMinutes(-5 * 60_000L))
        assertEquals("±0m", TimeMath.signedMinutes(0))
    }

    @Test
    fun pacingBadges() {
        val h = 3_600_000L
        assertEquals(Pacing.MET, TimeMath.pacing(2 * h, 2 * h, 0.1))
        assertEquals(Pacing.AHEAD, TimeMath.pacing(h, 2 * h, 0.25))
        assertEquals(Pacing.ON_TRACK, TimeMath.pacing(h, 2 * h, 0.5))
        assertEquals(Pacing.BEHIND, TimeMath.pacing(h / 2, 2 * h, 0.75))
        assertEquals(0.5f, TimeMath.fraction(h, 2 * h))
        assertEquals(1f, TimeMath.fraction(3 * h, 2 * h))
    }

    @Test
    fun radialDialHitTesting() {
        assertEquals(0, nearestNode(10f, 4))
        assertEquals(1, nearestNode(80f, 4))
        assertEquals(3, nearestNode(350f, 4))
        assertEquals(2, nearestNode(181f, 4))
        // No node sits under TimeText (top) or under the EdgeButton (bottom wedge).
        for (n in 1..12) for (i in 0 until n) {
            val a = dev.chronoweave.wear.ui.dial.nodeAngleDeg(i, n)
            org.junit.Assert.assertTrue("n=$n i=$i a=$a", a in 22f..120f || a in 240f..338f)
            assertEquals(i, nearestNode(a, n))
        }
    }

    @Test
    fun pairingInputs() {
        assertEquals("123456", sanitizePairCode("12 34-56"))
        assertEquals("http://10.0.0.88:4311", DirectSyncClient.normalizeBaseUrl(" 10.0.0.88:4311/ "))
        assertEquals("https://pve01.lan", DirectSyncClient.normalizeBaseUrl("https://pve01.lan"))
        assertEquals("https://pve01.tail70ad2d.ts.net", DirectSyncClient.normalizeBaseUrl(" pve01.tail70ad2d.ts.net/ "))
        assertEquals("http://10.0.0.160:4311", DirectSyncClient.normalizeBaseUrl("10.0.0.160:4311"))
    }

    @Test
    fun activityColorsAreLiftedForTheDarkUi() {
        for (hex in listOf("#943B20", "#165879", "#315F4B", "#765000", "#000000")) {
            val lifted = ChronoPalette.legibleOnDark(ChronoPalette.parse(hex))
            assertTrue("$hex too dark", ChronoPalette.luminance(lifted) >= 0.25)
        }
        // Already light colors are untouched.
        assertEquals(ChronoPalette.primary, ChronoPalette.legibleOnDark(ChronoPalette.primary))
    }
}
