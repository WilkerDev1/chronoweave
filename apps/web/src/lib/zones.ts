// Readable time-zone options: «America/Santo_Domingo» → «Santo Domingo» · «América» · «GMT-4».
// Pure helpers (no DOM) so Settings and tests share one formatting.

/** Spanish names for the IANA top-level areas. */
const REGIONS: Record<string, string> = {
  Africa: 'África',
  America: 'América',
  Antarctica: 'Antártida',
  Arctic: 'Ártico',
  Asia: 'Asia',
  Atlantic: 'Atlántico',
  Australia: 'Australia',
  Europe: 'Europa',
  Indian: 'Índico',
  Pacific: 'Pacífico',
  Etc: 'Otras',
}

export interface ZoneParts {
  /** Last path segment with spaces: «Santo Domingo». */
  city: string
  /** Area and intermediate segments: «América» or «América · Argentina». Empty for bare ids such as «UTC». */
  region: string
}

/** Splits an IANA id into a city and a Spanish region line. */
export function zoneParts(zone: string): ZoneParts {
  const segs = zone.split('/').map((s) => s.replace(/_/g, ' '))
  if (segs.length === 1) return { city: segs[0] === 'UTC' ? 'UTC' : segs[0], region: segs[0] === 'UTC' ? 'Tiempo universal coordinado' : '' }
  const [area, ...rest] = segs
  const city = rest[rest.length - 1]
  const middle = rest.slice(0, -1)
  return { city, region: [REGIONS[area] ?? area, ...middle].join(' · ') }
}

/**
 * Compact current offset of a zone: «GMT-4», «GMT+5:30», «GMT+0» for UTC. Undefined when
 * the runtime does not know the zone.
 */
export function zoneOffset(zone: string, at: Date = new Date()): string | undefined {
  try {
    const raw = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value
    if (!raw) return undefined
    return raw === 'GMT' || raw === 'UTC' ? 'GMT+0' : raw.replace(/^UTC/, 'GMT')
  } catch {
    return undefined
  }
}

export interface ZoneOption {
  value: string
  label: string
  subtitle?: string
  badge?: string
  /** Extra search text: the raw IANA id, so «santo_domingo» or «america/» still match. */
  keywords: string
}

/** One select option per zone: city as the label, region below, offset as a right-hand badge. */
export function zoneOption(zone: string, at?: Date): ZoneOption {
  const { city, region } = zoneParts(zone)
  return { value: zone, label: city, subtitle: region || undefined, badge: zoneOffset(zone, at), keywords: zone }
}
