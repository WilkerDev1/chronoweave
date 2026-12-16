// node --test apps/web/src/lib/zones.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zoneOffset, zoneOption, zoneParts } from './zones.ts'

test('zoneParts: city label, Spanish region line, nested areas', () => {
  assert.deepEqual(zoneParts('America/Santo_Domingo'), { city: 'Santo Domingo', region: 'América' })
  assert.deepEqual(zoneParts('America/Argentina/Buenos_Aires'), { city: 'Buenos Aires', region: 'América · Argentina' })
  assert.deepEqual(zoneParts('Europe/Madrid'), { city: 'Madrid', region: 'Europa' })
  assert.deepEqual(zoneParts('Indian/Maldives'), { city: 'Maldives', region: 'Índico' })
  assert.deepEqual(zoneParts('UTC'), { city: 'UTC', region: 'Tiempo universal coordinado' })
})

test('zoneOffset: compact GMT badge, GMT+0 for UTC, undefined for unknown zones', () => {
  const winter = new Date('2026-01-15T12:00:00Z')
  assert.equal(zoneOffset('America/Santo_Domingo', winter), 'GMT-4')
  assert.equal(zoneOffset('Asia/Kolkata', winter), 'GMT+5:30')
  assert.equal(zoneOffset('UTC', winter), 'GMT+0')
  assert.equal(zoneOffset('Not/AZone', winter), undefined)
})

test('zoneOption: label = city, subtitle = region, badge = offset, IANA id searchable', () => {
  const o = zoneOption('America/Santo_Domingo', new Date('2026-01-15T12:00:00Z'))
  assert.deepEqual(o, { value: 'America/Santo_Domingo', label: 'Santo Domingo', subtitle: 'América', badge: 'GMT-4', keywords: 'America/Santo_Domingo' })
  assert.equal(zoneOption('UTC').subtitle, 'Tiempo universal coordinado')
})
