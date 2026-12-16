import { useEffect, useRef, type RefObject } from 'react'

/** Local animation time freezes outside the viewport, including hidden tabs. */
export function useMotion<T extends SVGElement>(ref: RefObject<T>, draw: (node: T, time: number) => void, running = true) {
  const time = useRef(0)
  const speed = useRef(0)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let visible = false
    let frame = 0
    let last = 0
    function tick(now: number) {
      const dt = Math.min((now - last) / 1000, .05)
      last = now
      speed.current = Math.max(0, Math.min(1, speed.current + (running ? 4 : -4) * dt))
      time.current += dt * speed.current
      draw(node!, time.current)
      frame = speed.current || running ? requestAnimationFrame(tick) : 0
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
  }, [ref, draw, running])
}
