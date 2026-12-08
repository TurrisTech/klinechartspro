import { describe, expect, test } from 'bun:test'
import type { SimSnapshot, SimTrade } from './api'
import {
  balanceSeries,
  balancesBefore,
  bookedAmount,
  closedMove,
  closedShareOfBalance,
  closedTrades,
  equitySeries,
  markInAccount,
  maxDrawdown,
  markToMarket,
  openAt,
  realisedInAccount
} from './ledger'

const HOUR = 3_600_000

function trade(over: Partial<SimTrade> = {}): SimTrade {
  return {
    id: 't1',
    symbol: 'oanda:EURUSD',
    side: 'buy',
    units: 10_000,
    entryPrice: 1.1,
    openedAt: 0,
    orderId: 'o1',
    stopLoss: null,
    takeProfit: null,
    closedAt: null,
    closePrice: null,
    closeReason: null,
    realizedPnl: null,
    label: null,
    ...over
  }
}

function closed(id: string, openedAt: number, closedAt: number, pnl: number, over: Partial<SimTrade> = {}): SimTrade {
  return trade({ id, openedAt, closedAt, realizedPnl: pnl, closePrice: 1.1 + pnl / 10_000, closeReason: 'manual', ...over })
}

function snapshot(trades: SimTrade[], balance: number, equity = balance): Pick<SimSnapshot, 'trades' | 'account'> {
  return { trades, account: { currency: 'USD', initialBalance: 10_000, balance, unrealizedPnl: equity - balance, equity } }
}

describe('the balance through time', () => {
  // +100 at 2h, −40 at 5h, +10 at 5h (a partial close at the same instant): 10,000 -> 10,070.
  const trades = [closed('a', 0, 2 * HOUR, 100), closed('b', HOUR, 5 * HOUR, -40), closed('c', HOUR, 5 * HOUR, 10), trade({ id: 'open', openedAt: 6 * HOUR })]
  const s = snapshot(trades, 10_070)

  test('closed trades in the order they closed, ties as the snapshot lists them', () => {
    expect(closedTrades(s).map((t) => t.id)).toEqual(['a', 'b', 'c'])
  })

  test('each close is measured against the balance just before it, anchored on the balance now', () => {
    const before = balancesBefore(s)
    expect(before.get('a')).toBe(10_000)
    expect(before.get('b')).toBe(10_100)
    expect(before.get('c')).toBe(10_060)
    expect(before.has('open')).toBe(false)
  })

  test('the series is the balance now less every close after each instant; a close AT an instant counts', () => {
    expect(balanceSeries(s, [0, 2 * HOUR - 1, 2 * HOUR, 4 * HOUR, 5 * HOUR, 9 * HOUR])).toEqual([10_000, 10_000, 10_100, 10_100, 10_070, 10_070])
  })

  test('a server balance that does not re-add from the deposit is still the newest figure', () => {
    // The anchor is the reported balance, so the first figure moves with it, not the last.
    expect(balanceSeries(snapshot(trades, 10_075), [0, 9 * HOUR])).toEqual([10_005, 10_075])
  })
})

describe('max drawdown', () => {
  test('the deepest fall as a fraction of its high, with that fall in money', () => {
    // 10,000 -> 7,000 is 30% (3,000); 20,000 -> 15,000 is more money (5,000) but 25%.
    expect(maxDrawdown(10_000, [-3_000, 13_000, -5_000])).toEqual({ amount: 3_000, fraction: 0.3 })
    // The other way round, the later fall is the deeper one.
    expect(maxDrawdown(10_000, [-1_000, 11_000, -8_000])).toEqual({ amount: 8_000, fraction: 0.4 })
  })

  test('no closes is no figure; a balance that never fell is 0', () => {
    expect(maxDrawdown(10_000, [])).toBeNull()
    expect(maxDrawdown(10_000, [500, 0, 250])).toEqual({ amount: 0, fraction: 0 })
  })
})

describe('a closed trade in the account currency', () => {
  test('quoted in the account currency: as booked', () => {
    expect(realisedInAccount(closed('a', 0, 1, 25), { currency: 'USD' })).toBe(25)
  })

  test('based in it: at the close price, its own rate then', () => {
    const t = closed('a', 0, 1, 1_500, { symbol: 'oanda:USDJPY', closePrice: 150 })
    expect(realisedInAccount(t, { currency: 'USD' })).toBeCloseTo(10, 10)
  })

  test('the rate the engine booked it at, whatever the pair', () => {
    const cross = closed('a', 0, 1, 48, { symbol: 'oanda:EURGBP', closeRate: 1.2501 })
    expect(realisedInAccount(cross, { currency: 'USD' })).toBeCloseTo(60.0048, 10)
    expect(bookedAmount(cross)).toBeCloseTo(60.0048, 10)
  })

  test('a trade closed before the engine converted moved the balance unconverted', () => {
    const old = closed('a', 0, 1, 9_800, { symbol: 'oanda:USDJPY', closePrice: 151 })
    expect(bookedAmount(old)).toBe(9_800)
    const now = 10_000 + 9_800 + 9_800 / 151.01
    const s = snapshot([old, closed('b', 0, 2, 9_800, { symbol: 'oanda:USDJPY', closePrice: 151, closeRate: 1 / 151.01 })], now)
    expect(balancesBefore(s).get('b')).toBeCloseTo(19_800, 6)
    expect(balancesBefore(s).get('a')).toBeCloseTo(10_000, 6)
  })

  test('a cross has no rate of its own at the close, and none is invented', () => {
    expect(realisedInAccount(closed('a', 0, 1, 25, { symbol: 'oanda:EURGBP' }), { currency: 'USD' })).toBeNull()
  })

  test('a ticker naming no currency is booked in the account currency', () => {
    expect(realisedInAccount(closed('a', 0, 1, 25, { symbol: 'schwab:SPY' }), { currency: 'USD' })).toBe(25)
  })

  test('share of the balance before it closed; null without a rate or a balance', () => {
    const t = closed('a', 0, 1, 50)
    expect(closedShareOfBalance(t, 10_000, { currency: 'USD' })).toBeCloseTo(0.5, 10)
    expect(closedShareOfBalance(t, undefined, { currency: 'USD' })).toBeNull()
    expect(closedShareOfBalance(t, 0, { currency: 'USD' })).toBeNull()
    expect(closedShareOfBalance(closed('x', 0, 1, 50, { symbol: 'oanda:EURGBP' }), 10_000, { currency: 'USD' })).toBeNull()
  })

  test('the move is in the position’s favour, side-aware', () => {
    expect(closedMove(trade({ side: 'buy', entryPrice: 1.1, closePrice: 1.102, closedAt: 1 }))).toBeCloseTo(0.002, 10)
    expect(closedMove(trade({ side: 'sell', entryPrice: 1.1, closePrice: 1.102, closedAt: 1 }))).toBeCloseTo(-0.002, 10)
    expect(closedMove(trade())).toBeNull()
  })
})

describe('equity through time', () => {
  test('open at an instant: filled at or before it, not yet closed by it', () => {
    const t = trade({ openedAt: HOUR, closedAt: 3 * HOUR })
    expect([0, HOUR, 2 * HOUR, 3 * HOUR].map((at) => openAt(t, at))).toEqual([false, true, true, false])
  })

  test('a past mark in the account currency: over the mark where the account is the base', () => {
    const jpy = trade({ symbol: 'oanda:USDJPY', side: 'buy', units: 10_000, entryPrice: 150 })
    expect(markInAccount(jpy, 151, 'USD')).toBeCloseTo(10_000 / 151, 8)
    expect(markInAccount(trade({ units: 10_000, entryPrice: 1.1 }), 1.101, 'USD')).toBeCloseTo(10, 8)
  })

  test('mark to market: the move times the units, side-aware', () => {
    expect(markToMarket(trade({ side: 'buy', units: 10_000, entryPrice: 1.1 }), 1.101)).toBeCloseTo(10, 8)
    expect(markToMarket(trade({ side: 'sell', units: 10_000, entryPrice: 1.1 }), 1.101)).toBeCloseTo(-10, 8)
  })

  test('the balance then plus each open trade at its mark; one with no mark is counted at entry', () => {
    const s = snapshot(
      [
        closed('a', 0, 2 * HOUR, 100, { symbol: 'oanda:GBPUSD' }),
        trade({ id: 'long', openedAt: HOUR, units: 10_000, entryPrice: 1.1 }),
        trade({ id: 'jpy', symbol: 'oanda:USDJPY', openedAt: 3 * HOUR, entryPrice: 150, units: 1 })
      ],
      10_100
    )
    // EURUSD has a price; GBPUSD and USDJPY have none.
    const marks: Record<string, number> = { 'oanda:EURUSD': 1.102 }
    const points = equitySeries(s, [0, HOUR, 2 * HOUR, 3 * HOUR], (symbol) => marks[symbol] ?? null)
    expect(points.map((p) => Math.round(p.equity * 100) / 100)).toEqual([10_000, 10_020, 10_120, 10_120])
    expect(points.map((p) => p.unmarked)).toEqual([1, 1, 0, 1])
  })
})
