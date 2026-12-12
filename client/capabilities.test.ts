import { afterAll, describe, expect, test } from 'bun:test'
import type { CapabilityLimits } from './capabilities'

// config.ts reads `window` at import, so the module is loaded behind a stand-in for it.
const hadWindow = 'window' in globalThis
if (!hadWindow) {
  ;(globalThis as Record<string, unknown>).window = {
    location: { href: 'http://localhost/', origin: 'http://localhost' }
  }
}
const { capabilities, indicatorSubscriptionLimit, pluginSubscriptionLimit } = await import('./capabilities')

afterAll(() => {
  if (!hadWindow) delete (globalThis as Record<string, unknown>).window
})

// The indicator and plugin caps are stated by servers from 0.67.0. An older server's silence
// means different things for the two: it caps no indicator series and holds plugin
// subscriptions to 64 without saying so.
const older: CapabilityLimits = {
  maxBarsPerRequest: 5000,
  maxBatchRequests: 12,
  maxBackfillBarCount: 500,
  maxSubscriptionsPerConnection: 32
}

describe('the per-connection subscription limits', () => {
  test('are the numbers the server states', () => {
    const stated = { ...older, maxIndicatorSubscriptionsPerConnection: 300, maxPluginSubscriptionsPerConnection: 80 }
    expect(indicatorSubscriptionLimit(stated)).toBe(300)
    expect(pluginSubscriptionLimit(stated)).toBe(80)
  })

  test('from an older server: no indicator cap, and its unstated plugin cap of 64', () => {
    expect(indicatorSubscriptionLimit(older)).toBe(Number.POSITIVE_INFINITY)
    expect(pluginSubscriptionLimit(older)).toBe(64)
  })

  test('without discovery: the fallback document, which states the servers own numbers', () => {
    expect(capabilities().version).toBe('unknown')
    expect(indicatorSubscriptionLimit()).toBe(256)
    expect(pluginSubscriptionLimit()).toBe(64)
  })
})
