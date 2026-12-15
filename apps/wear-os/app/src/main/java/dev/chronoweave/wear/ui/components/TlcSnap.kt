package dev.chronoweave.wear.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnState
import androidx.wear.compose.foundation.rotary.RotaryScrollableBehavior
import androidx.wear.compose.foundation.rotary.RotaryScrollableDefaults
import androidx.wear.compose.foundation.rotary.RotarySnapLayoutInfoProvider
import kotlin.math.abs

/**
 * Snap-to-center info for [TransformingLazyColumnState], so each bezel detent lands the next chip on the widest
 * chord (same semantics as ScalingLazyListState.centerItemScrollOffset: positive = item scrolled above center).
 */
class TransformingLazyColumnSnapInfo(private val state: TransformingLazyColumnState) : RotarySnapLayoutInfoProvider {

    private fun centerItem() = state.layoutInfo.let { info ->
        val center = info.viewportSize.height / 2f
        info.visibleItems.minByOrNull { abs(it.offset + it.transformedHeight / 2f - center) }
    }

    override val averageItemSize: Float
        get() = state.layoutInfo.visibleItems.takeIf { it.isNotEmpty() }?.map { it.transformedHeight }?.average()?.toFloat() ?: 0f

    override val currentItemIndex: Int
        get() = centerItem()?.index ?: 0

    override val currentItemOffset: Float
        get() {
            val item = centerItem() ?: return 0f
            val center = state.layoutInfo.viewportSize.height / 2f
            return center - (item.offset + item.transformedHeight / 2f)
        }

    override val totalItemCount: Int
        get() = state.layoutInfo.totalItemsCount
}

@Composable
fun rememberBezelSnapBehavior(state: TransformingLazyColumnState): RotaryScrollableBehavior {
    val info = remember(state) { TransformingLazyColumnSnapInfo(state) }
    return RotaryScrollableDefaults.snapBehavior(state, info)
}

/** Key of the list item currently sitting on the center chord, or null. */
fun TransformingLazyColumnState.centerItemKey(): Any? {
    val info = layoutInfo
    val center = info.viewportSize.height / 2f
    return info.visibleItems.minByOrNull { abs(it.offset + it.transformedHeight / 2f - center) }?.key
}
