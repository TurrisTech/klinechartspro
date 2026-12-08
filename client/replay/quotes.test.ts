import { describe, expect, test } from 'bun:test'
import { installWindow } from '../plugins/testing'
import type { BarSource, ReplayBar } from '../bars/cache'
import { CONTINUOUS_DAY, gridOf } from '../time/timeframes'

// quotes.ts: the pair a cross's P&L is converted by, and its quote as of an instant, read from
// stored bars with nothing from later.

// quotes.ts -> ../trading/metrics -> ../instrumentkey is window-free, but ../bars/cache's neighbours
// are not all: as in session.test.ts.
installWindow()
const { JoiningRate, joiningPairs } = await import('./quotes')

const H = 3_600_000
const M = 60_000
/** A market that never closes, so every hour and minute is a bar. */
const GRID = gridOf({ timezone: 'UTC', day: CONTINUOUS_DAY, sessions: [] } as never)
const T0 = Date.UTC(2024, 2, 4)

/** `symbol`'s bars: a minute's bid is 1 + i / 10,000 from T0, the ask two pips above, and an hour
 * is its sixty minutes. Records what it was asked for. */
function source(held: readonly string[]): BarSource & { asked: Array<{ symbol: string; interval: string; from: number; to: number }> } {
  const asked: Array<{ symbol: string; interval: string; from: number; to: number }> = []
  const bar = (open: number, end: number): ReplayBar => {
    const first = (open - T0) / M
    const last = (end - T0) / M - 1
    const bid = (i: number) => 1 + i / 10_000
    const side = (lift: number) => ({ o: bid(first) + lift, h: bid(last) + lift, l: bid(first) + lift, c: bid(last) + lift })
    return { open, end, date: open, o: 0, h: 0, l: 0, c: 0, v: 1, bid: side(0), ask: side(0.0002) }
  }
  return {
    asked,
    async fetch(symbol, interval, from, to) {
      asked.push({ symbol, interval, from, to })
      if (!held.includes(symbol) || (interval !== '1m' && interval !== '1h')) return []
      const step = interval === '1h' ? H : M
      const out: ReplayBar[] = []
      for (let open = Math.max(T0, Math.ceil((from - T0) / step) * step + T0); open < to && open < T0 + 10 * 24 * H; open += step) out.push(bar(open, open + step))
      return out
    }
  }
}

function rate(held: readonly string[], symbol = 'oanda:EURGBP') {
  const s = source(held)
  const r = new JoiningRate({ source: s, symbol, currency: 'USD', probeInterval: '1h', grid: async () => GRID })
  return { rate: r, asked: s.asked }
}

describe('which pair joins an instrument to the account', () => {
  test('a cross: QUOTE+ACCOUNT first, then ACCOUNT+QUOTE, on its vendor, spelt as a pair is here', () => {
    expect(joiningPairs('oanda:EURGBP', 'USD')).toEqual(['oanda:GBPUSD', 'oanda:USDGBP'])
    expect(joiningPairs('oanda:EURJPY', 'USD')).toEqual(['oanda:JPYUSD', 'oanda:USDJPY'])
    // A CFD quoted in euros, in a dollar account: the FX pair, not the CFD's spelling.
    expect(joiningPairs('oanda:DE30_EUR', 'USD')).toEqual(['oanda:EURUSD', 'oanda:USDEUR'])
    expect(joiningPairs('coinbase:ETHBTC', 'USD')).toEqual(['coinbase:BTCUSD', 'coinbase:USDBTC'])
  })

  test('none for what converts by itself, or names no currency', () => {
    expect(joiningPairs('oanda:EURUSD', 'USD')).toEqual([])
    expect(joiningPairs('oanda:USDJPY', 'USD')).toEqual([])
    expect(joiningPairs('oanda:SPX500_USD', 'USD')).toEqual([])
    expect(joiningPairs('schwab:SPY', 'USD')).toEqual([])
  })
})

describe('the joining quote as of an instant', () => {
  test('is the last bar to have closed by then, never the one still open, wherever the instant falls', async () => {
    const { rate: r } = rate(['oanda:GBPUSD'])
    // Forward a minute at a time, then back, then a jump past a page.
    const instants = [...Array.from({ length: 150 }, (_, i) => T0 + 2 * H + i * M + (i % 3) * 20_000), T0 + 3 * H + 7 * M, T0 + 9 * 24 * H + 30 * M]
    for (const at of instants) {
      const q = await r.quoteAt(at, '1m')
      const closed = Math.floor((at - T0) / M) * M + T0
      expect(q?.symbol).toBe('oanda:GBPUSD')
      expect(q?.time).toBe(closed)
      expect(q?.bid).toBeCloseTo(1 + ((closed - T0) / M - 1) / 10_000, 12)
      expect(q?.ask).toBeCloseTo((q?.bid ?? 0) + 0.0002, 12)
    }
  })

  test('at a coarser interval, from that interval\'s bars: a skim\'s hour asks for hours', async () => {
    const { rate: r, asked } = rate(['oanda:GBPUSD'])
    const q = await r.quoteAt(T0 + 5 * H + 30 * M, '1h')
    expect(q?.time).toBe(T0 + 5 * H)
    expect(asked.every((a) => a.interval === '1h')).toBe(true)
  })

  test('read a page at a time: a day of minutes asked one by one is a few requests', async () => {
    const { rate: r, asked } = rate(['oanda:GBPUSD'])
    for (let at = T0 + H; at < T0 + 25 * H; at += M) await r.quoteAt(at, '1m')
    expect(asked.length).toBeLessThan(6)
  })

  test('the inverse pair where the direct one is not stored; nothing where neither is', async () => {
    const inverse = rate(['oanda:USDGBP'])
    expect((await inverse.rate.quoteAt(T0 + 2 * H, '1m'))?.symbol).toBe('oanda:USDGBP')
    const none = rate([])
    expect(await none.rate.quoteAt(T0 + 2 * H, '1m')).toBeNull()
    // Decided once: asked again, the store is not.
    const asked = none.asked.length
    expect(await none.rate.quoteAt(T0 + 3 * H, '1m')).toBeNull()
    expect(none.asked.length).toBe(asked)
  })

  test('an interval the pair has no bars at is asked once, then the probe interval\'s bars answer', async () => {
    const { rate: r, asked } = rate(['oanda:GBPUSD'])
    // The fake store serves minutes and hours only.
    const q = await r.quoteAt(T0 + 5 * H + 30 * M, '5s')
    expect(q?.time).toBe(T0 + 5 * H)
    const fiveSeconds = asked.filter((a) => a.interval === '5s').length
    for (let i = 1; i <= 30; i++) expect((await r.quoteAt(T0 + 5 * H + 30 * M + i * 6 * H, '5s'))?.time).toBe(T0 + 5 * H + i * 6 * H)
    expect(asked.filter((a) => a.interval === '5s').length).toBe(fiveSeconds)
  })

  test('a failed read is said once and not tried again until the next advance', async () => {
    let down = true
    let reads = 0
    const s = source(['oanda:GBPUSD'])
    const r = new JoiningRate({
      source: {
        fetch: (...args) => {
          reads++
          return down ? Promise.reject(new Error('network down')) : s.fetch(...args)
        }
      },
      symbol: 'oanda:EURGBP',
      currency: 'USD',
      probeInterval: '1h',
      grid: async () => GRID
    })
    expect(await r.quoteAt(T0 + 2 * H, '1m')).toBeNull()
    const failed = reads
    expect(await r.quoteAt(T0 + 2 * H + M, '1m')).toBeNull()
    expect(reads).toBe(failed)
    down = false
    r.retry()
    expect((await r.quoteAt(T0 + 2 * H + M, '1m'))?.time).toBe(T0 + 2 * H + M)
  })
})
