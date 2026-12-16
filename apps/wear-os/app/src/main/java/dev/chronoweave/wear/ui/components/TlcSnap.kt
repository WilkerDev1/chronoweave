package dev.chronoweave.wear.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnItemScope
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnState
import androidx.wear.compose.foundation.rotary.RotaryScrollableBehavior
import androidx.wear.compose.foundation.rotary.RotaryScrollableDefaults
import androidx.wear.compose.foundation.rotary.RotarySnapLayoutInfoProvider
import androidx.wear.compose.material3.SurfaceTransformation
import androidx.wear.compose.material3.lazy.TransformationSpec
import kotlin.math.abs

/**
 * Snap-to-center info for [TransformingLazyColumnState], so each bezel detent lands the next chip on the widest
 * chord (same semantics as ScalingLazyListState.centerItemScrollOffset: positive = item scrolled above center).
 */
class TransformingLazyColumnSnapInfo(private val state: TransformingLazyColumnState) : RotarySnapLayoutInfoProvider {

    private fun findCenterItem(): androidx.wear.compose.foundation.lazy.TransformingLazyColumnVisibleItemInfo? {
        val info = state.layoutInfo
        val items = info.visibleItems
        if (items.isEmpty()) return null
        val center = info.viewportSize.height / 2f
        var best = items[0]
        var bestDist = abs(best.offset + best.transformedHeight / 2f - center)
        for (i in 1 until items.size) {
            val item = items[i]
            val dist = abs(item.offset + item.transformedHeight / 2f - center)
            if (dist < bestDist) {
                bestDist = dist
                best = item
            }
        }
        return best
    }

    override val averageItemSize: Float
        get() {
            val items = state.layoutInfo.visibleItems
            if (items.isEmpty()) return 0f
            var sum = 0
            for (i in items.indices) sum += items[i].transformedHeight
            return sum.toFloat() / items.size
        }

    override val currentItemIndex: Int
        get() = findCenterItem()?.index ?: 0

    override val currentItemOffset: Float
        get() {
            val item = findCenterItem() ?: return 0f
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

/** Caches [SurfaceTransformation] per [TransformingLazyColumnItemScope] so items never allocate it on recomposition. */
@Composable
fun TransformingLazyColumnItemScope.rememberSurfaceTransformation(spec: TransformationSpec): SurfaceTransformation =
    remember(this, spec) { SurfaceTransformation(spec) }

/** Key of the list item currently sitting on the center chord, or null. */
fun TransformingLazyColumnState.centerItemKey(): Any? {
    val info = layoutInfo
    val items = info.visibleItems
    if (items.isEmpty()) return null
    val center = info.viewportSize.height / 2f
    var best = items[0]
    var bestDist = abs(best.offset + best.transformedHeight / 2f - center)
    for (i in 1 until items.size) {
        val item = items[i]
        val dist = abs(item.offset + item.transformedHeight / 2f - center)
        if (dist < bestDist) {
            bestDist = dist
            best = item
        }
    }
    return best.key
}
