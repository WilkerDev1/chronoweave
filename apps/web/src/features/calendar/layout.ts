// Collision layout for concurrent blocks inside one lane.
// Group connected overlaps, sort by start then longest first, reuse the first
// free column and divide the lane by the group's peak concurrency. Touching
// endpoints (a.end === b.start) do not overlap, so they share a column.

export interface LayoutItem {
  id: string
  start: number
  end: number
}

export interface Placement {
  col: number
  cols: number
}

export function layoutColumns(items: LayoutItem[]): Map<string, Placement> {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
  const out = new Map<string, Placement>()
  let group: Array<{ id: string; col: number }> = []
  let colEnds: number[] = []
  let groupEnd = -Infinity

  const flush = () => {
    const cols = Math.max(1, colEnds.length)
    for (const g of group) out.set(g.id, { col: g.col, cols })
    group = []
    colEnds = []
  }

  for (const it of sorted) {
    if (it.start >= groupEnd) {
      flush()
      groupEnd = -Infinity
    }
    let col = colEnds.findIndex((end) => end <= it.start)
    if (col < 0) {
      col = colEnds.length
      colEnds.push(it.end)
    } else colEnds[col] = it.end
    group.push({ id: it.id, col })
    groupEnd = Math.max(groupEnd, it.end)
  }
  flush()
  return out
}

export const SNAP_MIN = 15
export const snap = (min: number, step = SNAP_MIN) => Math.round(min / step) * step
