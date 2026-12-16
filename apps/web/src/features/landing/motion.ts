import { useLayoutEffect, useRef, useState } from 'react'

/** Local animation time freezes outside the viewport, including hidden tabs. */
export function useMotion<T extends SVGElement>(draw: (node: T, time: number) => void, state: 'running' | 'paused' | 'idle' = 'running') {
  // Keep the clock alive when the dial moves between the page and the dialog.
  const [node, attach] = useState<T | null>(null)
  const time = useRef(0)
  const speed = useRef(0)
  useLayoutEffect(() => {
    if (state === 'idle') time.current = speed.current = 0
    if (!node) return
    draw(node, time.current)
    const running = state === 'running'
    if (!running && !speed.current) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let visible = false
    let frame = 0
    let last = 0
    function tick(now: number) {
      const dt = Math.max(0, Math.min((now - last) / 1000, .05))
      last = now
      speed.current = Math.max(0, Math.min(1, speed.current + (running ? 4 : -4) * dt))
      time.current += dt * speed.current
      draw(node!, time.current)
      frame = time.current < 8 && (speed.current || running) ? requestAnimationFrame(tick) : 0
    }
    function update() {
      cancelAnimationFrame(frame)
      if (!visible || document.hidden || reduced.matches) return
      last = performance.now()
      if (running || speed.current) frame = requestAnimationFrame(tick)
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      update()
    })
    observer.observe(node)
    reduced.addEventListener('change', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      reduced.removeEventListener('change', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [node, draw, state])
  return attach
}
