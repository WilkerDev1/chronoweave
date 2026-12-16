// Pomodoro chime: three soft notes synthesized with Web Audio (no asset, no
// network), plus its on/off preference (`localStorage['cw.pomodoro.sound']`,
// on by default). Browsers only allow audio after a gesture, so the Pomodoro
// controls call `primeChime()`; without support or permission it stays silent.

import { useSyncExternalStore } from 'react'

const KEY = 'cw.pomodoro.sound'
const subs = new Set<() => void>()
let enabled: boolean | null = null

export function isChimeEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(KEY) !== 'false'
    } catch {
      enabled = true
    }
  }
  return enabled
}

export function setChimeEnabled(on: boolean) {
  enabled = on
  try {
    localStorage.setItem(KEY, on ? 'true' : 'false')
  } catch {
    /* blocked storage: applies for this session */
  }
  subs.forEach((s) => s())
  if (on) playChime('focus')
}

export function useChimeEnabled(): boolean {
  return useSyncExternalStore((cb) => {
    subs.add(cb)
    return () => subs.delete(cb)
  }, isChimeEnabled)
}

let ctx: AudioContext | null = null
let playingUntil = 0

function context(): AudioContext | null {
  if (ctx) return ctx
  try {
    ctx = new AudioContext()
  } catch {
    ctx = null
  }
  return ctx
}

/** Frees the audio hardware between chimes (a block lasts 25 minutes or more). */
function rest(c: AudioContext) {
  if (Date.now() >= playingUntil && c.state === 'running') void c.suspend().catch(() => undefined)
}

/** Unlocks audio from a user gesture so a later chime may sound. */
export function primeChime() {
  if (!isChimeEnabled()) return
  const c = context()
  if (c && c.state !== 'running') void c.resume().then(() => rest(c), () => undefined)
}

const NOTES = {
  /** Focus finished: rising. */
  focus: [523.25, 659.25, 783.99],
  /** Break finished: falling. */
  break: [783.99, 659.25, 523.25],
} as const

export function playChime(kind: keyof typeof NOTES) {
  if (!isChimeEnabled()) return
  const c = context()
  if (!c) return
  playingUntil = Date.now() + 1800
  c.resume()
    .then(() => {
      NOTES[kind].forEach((hz, i) => {
        const at = c.currentTime + 0.04 + i * 0.2
        const osc = c.createOscillator()
        const gain = c.createGain()
        osc.type = 'sine'
        osc.frequency.value = hz
        gain.gain.setValueAtTime(0.0001, at)
        gain.gain.exponentialRampToValueAtTime(0.22, at + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.95)
        osc.connect(gain).connect(c.destination)
        osc.start(at)
        osc.stop(at + 1)
      })
      setTimeout(() => rest(c), 1900)
    })
    .catch(() => undefined)
}
