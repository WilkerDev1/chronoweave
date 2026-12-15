package dev.chronoweave.wear.ui.components

import androidx.wear.compose.foundation.ScrollInfoProvider

/**
 * ScrollInfoProvider for fixed (non-scrolling) screens that still want a ScreenScaffold EdgeButton.
 *
 * ScreenScaffold sizes the EdgeButton from [lastItemOffset], the free space below the last item. The stock
 * `ScrollInfoProvider(ScrollState)` always reports 0 there, which collapses the EdgeButton to nothing (the Stop and
 * Confirm buttons on the detail screen, and Start on the radial dial, were invisible). A fixed screen has all of
 * that space free, so report a large offset: the EdgeButton then always renders at full size.
 */
object FixedScreenScrollInfo : ScrollInfoProvider {
    override val isScrollAwayValid: Boolean get() = false
    override val isScrollable: Boolean get() = false
    override val isScrollInProgress: Boolean get() = false
    override val anchorItemOffset: Float get() = 0f
    override val lastItemOffset: Float get() = 100_000f
}
