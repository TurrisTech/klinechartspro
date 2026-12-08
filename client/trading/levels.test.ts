import { describe, expect, test } from 'bun:test'
import type { SimAccount, SimOrder, SimQuote, SimTrade } from './api'
import type { InstrumentInfo } from './instrument'
import type { LevelBasis } from './levels'
import { installWindow } from '../plugins/testing'

// levels.ts -> format.ts -> symbols.ts -> config.ts reads `window` at import, so the DOM stub has
// to exist before those load (as in trading.test.ts).
installWindow()
const {
  amountText,
  defaultRestingPrice,
  fractionUnits,
  levelModeRefusal,
  levelReadout,
  levelRefusal,
  levelText,
  parseLevel,
  restingDistance,
  restingRefusal,
  reverseOrder,
  stepLevelText,
  usableMode
} = await import('./levels')
const { pricingContext } = await import('./metrics')

const ACCOUNT: SimAccount = { currency: 'USD', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 }
const EURUSD: InstrumentInfo = { precision: 5, pipSize: 0.0001, assetClass: 'forex', marginRate: 0.0333, unitsPrecision: 0, timezone: 'America/New_York' }
const SPX: InstrumentInfo = { precision: 1, pipSize: null, assetClass: 'cfd', marginRate: 0.05, unitsPrecision: 1, timezone: 'America/New_York' }
const QUOTE: SimQuote = { time: 0, bid: 1.1, ask: 1.1002 }

const eurusd = (over: Partial<LevelBasis> = {}): LevelBasis => ({
  side: 'buy',
  entry: 1.1,
  units: 10_000,
  ctx: pricingContext('oanda:EURUSD', EURUSD, ACCOUNT, QUOTE),
  ...over
})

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

/** The order that opened `trade()`, placed with `stopLoss`. */
function opening(stopLoss: number | null): SimOrder {
  return {
    id: 'o1',
    symbol: 'oanda:EURUSD',
    side: 'buy',
    type: 'market',
    units: 10_000,
    price: null,
    stopLoss,
    takeProfit: null,
    status: 'filled',
    createdAt: 0,
    filledAt: 0,
    fillPrice: 1.1,
    tradeId: 't1',
    label: null
  }
}

describe('stating a level', () => {
  test('pips are the distance from the entry, on the side the role usually lies', () => {
    expect(levelText(1.098, 'pips', 'stop', eurusd())).toBe('20.0')
    expect(levelText(1.104, 'pips', 'target', eurusd())).toBe('40.0')
    expect(levelText(1.102, 'pips', 'stop', eurusd({ side: 'sell' }))).toBe('20.0')
  })

  test('percent is the share of the balance realised there, at the size', () => {
    // 10K units, 20 pips: 20 USD of a 10,000 balance.
    expect(levelText(1.098, 'percent', 'stop', eurusd())).toBe('0.20')
    expect(levelText(1.102, 'percent', 'target', eurusd())).toBe('0.20')
  })

  test('falls back to the price where the unit cannot be worked out', () => {
    expect(levelText(1.098, 'pips', 'stop', eurusd({ entry: null }))).toBe('1.09800')
    expect(levelText(1.098, 'percent', 'stop', eurusd({ units: null }))).toBe('1.09800')
  })

  // A trail or a breakeven moves a trade's stop past its entry, into profit; an open trade may be
  // given a target in loss. Stated unsigned, such a level read back on the usual side: a long's
  // stop trailed to 1.10300 showed 30.0 pips, and + proposed 31 pips below the entry, 1.09690.
  test('a level past the entry is negative, and reads back to itself in pips and in % of balance', () => {
    for (const [mode, text] of [
      ['pips', '-30.0'],
      ['percent', '-0.30']
    ] as const) {
      expect(levelText(1.103, mode, 'stop', eurusd())).toBe(text)
      expect(parseLevel(text, mode, 'stop', eurusd())).toBeCloseTo(1.103, 9)
    }
    // A short's stop trailed below its entry; a long's target below its entry.
    expect(levelText(1.097, 'pips', 'stop', eurusd({ side: 'sell' }))).toBe('-30.0')
    expect(parseLevel('-30.0', 'pips', 'stop', eurusd({ side: 'sell' }))).toBe(1.097)
    expect(levelText(1.095, 'pips', 'target', eurusd())).toBe('-50.0')
    expect(parseLevel('-50.0', 'pips', 'target', eurusd())).toBe(1.095)
    expect(levelText(1.095, 'percent', 'target', eurusd())).toBe('-0.50')
    expect(parseLevel('-0.50', 'percent', 'target', eurusd())).toBeCloseTo(1.095, 9)
    // At the entry: 0, either way.
    expect(levelText(1.1, 'pips', 'stop', eurusd())).toBe('0.0')
    expect(parseLevel('0.0', 'pips', 'stop', eurusd())).toBe(1.1)
    expect(parseLevel('0', 'percent', 'stop', eurusd())).toBe(1.1)
  })

  test('reads back to the same price, on the side the role and side put it', () => {
    expect(parseLevel('20', 'pips', 'stop', eurusd())).toBe(1.098)
    expect(parseLevel('20', 'pips', 'target', eurusd())).toBe(1.102)
    expect(parseLevel('20', 'pips', 'stop', eurusd({ side: 'sell' }))).toBe(1.102)
    expect(parseLevel('0.20', 'percent', 'stop', eurusd())).toBeCloseTo(1.098, 5)
    expect(parseLevel('1.09750', 'price', 'stop', eurusd())).toBe(1.0975)
  })

  test('an empty field is no level; nonsense is a sentence', () => {
    expect(parseLevel('  ', 'pips', 'stop', eurusd())).toBeNull()
    expect(() => parseLevel('abc', 'pips', 'stop', eurusd())).toThrow('Invalid stop loss')
    expect(() => parseLevel('-3', 'price', 'target', eurusd())).toThrow('Invalid take profit')
    expect(() => parseLevel('20', 'pips', 'stop', eurusd({ entry: null }))).toThrow('No price to measure')
    expect(() => parseLevel('1', 'percent', 'stop', eurusd({ units: null }))).toThrow('needs a size')
  })

  test('the modes an instrument allows', () => {
    const spx = pricingContext('oanda:SPX500_USD', SPX, ACCOUNT, { time: 0, bid: 5000, ask: 5000.5 })
    expect(levelModeRefusal('pips', spx)).toBe('This instrument is not priced in pips')
    expect(usableMode('pips', spx)).toBe('price')
    expect(levelModeRefusal('percent', eurusd().ctx, true)).toContain('Sizing by risk')
    expect(usableMode('percent', eurusd().ctx, true)).toBe('pips')
    // EURGBP on a USD account with no GBPUSD quote held: no rate, so no percent.
    const cross = pricingContext('oanda:EURGBP', EURUSD, ACCOUNT, { time: 0, bid: 0.85, ask: 0.8502 })
    expect(levelModeRefusal('percent', cross)).toBe('No USD rate for GBP')
  })
})

describe('stepping a level', () => {
  test('up makes the number in the field bigger, in its own unit', () => {
    expect(stepLevelText('20.0', 'pips', 'stop', 1, false, eurusd())).toBe('21.0')
    expect(stepLevelText('20.0', 'pips', 'stop', -1, true, eurusd())).toBe('10.0')
    expect(stepLevelText('1.09800', 'price', 'stop', 1, false, eurusd())).toBe('1.09810')
    expect(stepLevelText('0.20', 'percent', 'stop', 1, false, eurusd())).toBe('0.30')
  })

  test('never steps a distance to nothing', () => {
    expect(stepLevelText('0.5', 'pips', 'stop', -1, false, eurusd())).toBe('0.1')
  })

  test('a stop past the entry steps on the profit side: never over to the losing one', () => {
    // The review's case: long from 1.10000, the stop trailed to 1.10300, + pressed.
    const up = stepLevelText(levelText(1.103, 'pips', 'stop', eurusd()), 'pips', 'stop', 1, false, eurusd())
    expect(up).toBe('-29.0')
    expect(parseLevel(up, 'pips', 'stop', eurusd())).toBe(1.1029)
    expect(stepLevelText('-30.0', 'pips', 'stop', -1, false, eurusd())).toBe('-31.0')
    expect(stepLevelText('-0.5', 'pips', 'stop', 1, false, eurusd())).toBe('-0.1')
    expect(stepLevelText('-0.30', 'percent', 'stop', 1, false, eurusd())).toBe('-0.20')
    expect(parseLevel('-0.20', 'percent', 'stop', eurusd())).toBeCloseTo(1.102, 9)
    // From the entry itself, either way.
    expect(stepLevelText('0.0', 'pips', 'stop', 1, false, eurusd())).toBe('1.0')
    expect(stepLevelText('0.0', 'pips', 'stop', -1, false, eurusd())).toBe('-1.0')
  })

  test('an empty field starts ten pips out, on the right side', () => {
    expect(stepLevelText('', 'price', 'stop', 1, false, eurusd())).toBe('1.09900')
    expect(stepLevelText('', 'price', 'target', 1, false, eurusd({ side: 'sell' }))).toBe('1.09900')
    expect(stepLevelText('', 'pips', 'stop', 1, false, eurusd())).toBe('10.0')
  })
})

describe('the readout', () => {
  test('gives every figure the field does not state', () => {
    const text = (mode: 'pips' | 'price' | 'percent') => levelReadout(1.098, mode, eurusd()).map((p) => p.text)
    expect(text('pips')).toEqual(['1.09800', '−20.00 USD', '−0.20%'])
    expect(text('price')).toEqual(['−20.0p', '−20.00 USD', '−0.20%'])
    expect(text('percent')).toEqual(['1.09800', '−20.0p', '−20.00 USD'])
  })

  test('a target reads as a gain, a stop as a loss', () => {
    expect(levelReadout(1.102, 'pips', eurusd())[1].tone).toBe('up')
    expect(levelReadout(1.098, 'pips', eurusd())[1].tone).toBe('down')
  })

  test('with no size yet, only the price and the distance', () => {
    expect(levelReadout(1.098, 'pips', eurusd({ units: null })).map((p) => p.text)).toEqual(['1.09800'])
    expect(levelReadout(1.098, 'price', eurusd({ units: null })).map((p) => p.text)).toEqual(['−20.0p'])
  })

  test('an amount in another currency carries the account figure only where it converts', () => {
    const jpy: InstrumentInfo = { precision: 3, pipSize: 0.01, assetClass: 'forex', marginRate: 0.04, unitsPrecision: 0, timezone: 'America/New_York' }
    const ctx = pricingContext('oanda:USDJPY', jpy, ACCOUNT, { time: 0, bid: 150, ask: 150.02 })
    expect(amountText(-3000, -20, ctx)).toBe('−3,000 JPY ≈ −20.00 USD')
    expect(amountText(-20, -20, eurusd().ctx)).toBe('−20.00 USD')
  })

  test('a level on the wrong side says which side it belongs on, one way for every owner', () => {
    expect(levelRefusal('market', 'buy', 'stop', 1.101, 1.1002, 5)).toBe("A buy order's stop must be below the ask (1.10020)")
    expect(levelRefusal('market', 'sell', 'target', 1.1001, 1.1, 5)).toBe("A sell order's target must be below the bid (1.10000)")
    expect(levelRefusal('order', 'buy', 'target', 1.094, 1.095, 5)).toBe("A buy order's target must be above its price (1.09500)")
    expect(levelRefusal('trade', 'buy', 'stop', 1.1001, 1.1, 5)).toBe("A long's stop must be below the bid (1.10000)")
    expect(levelRefusal('trade', 'sell', 'stop', 1.1001, 1.1002, 5)).toBe("A short's stop must be above the ask (1.10020)")
    expect(levelRefusal('order', 'sell', 'target', 1.099, 1.1, 5)).toBeNull()
    expect(levelRefusal('trade', 'buy', 'stop', 1.2, null, 5)).toBeNull()
  })
})

describe('resting orders', () => {
  test('a starting price is clear of the market on the side the type rests on', () => {
    expect(defaultRestingPrice('buy', 'limit', QUOTE, EURUSD)).toBe(1.0992) // 10p under the ask
    expect(defaultRestingPrice('buy', 'stop', QUOTE, EURUSD)).toBe(1.1012)
    expect(defaultRestingPrice('sell', 'limit', QUOTE, EURUSD)).toBe(1.101) // 10p over the bid
    expect(defaultRestingPrice('sell', 'stop', QUOTE, EURUSD)).toBe(1.099)
    expect(defaultRestingPrice('buy', 'market', QUOTE, EURUSD)).toBeNull()
    expect(defaultRestingPrice('buy', 'limit', undefined, EURUSD)).toBeNull()
  })

  test('the starting price never refuses', () => {
    for (const side of ['buy', 'sell'] as const) {
      for (const type of ['limit', 'stop'] as const) {
        const price = defaultRestingPrice(side, type, QUOTE, EURUSD) as number
        expect(restingRefusal(side, type, price, QUOTE, 5)).toBeNull()
      }
    }
  })

  test('a limit through the market is refused, in words', () => {
    expect(restingRefusal('buy', 'limit', 1.1005, QUOTE, 5)).toBe('A buy limit must be below the ask (1.10020)')
    expect(restingRefusal('sell', 'stop', 1.1001, QUOTE, 5)).toBe('A sell stop must be below the bid (1.10000)')
  })

  test('distance from where it would fill', () => {
    expect(restingDistance('buy', 1.0992, QUOTE, EURUSD)).toBe('10.0p below the ask')
    expect(restingDistance('sell', 1.101, QUOTE, EURUSD)).toBe('10.0p above the bid')
  })
})

describe('ending a trade', () => {
  test('fractions floor to whole units, and never to nothing', () => {
    const ctx = eurusd().ctx
    expect(fractionUnits(10_000, 0.25, ctx)).toBe(2500)
    expect(fractionUnits(3, 0.5, ctx)).toBe(1)
    expect(fractionUnits(1, 0.25, ctx)).toBeNull()
    expect(fractionUnits(1, 1, ctx)).toBe(1)
  })

  test('a reverse carries the stop and target across at their distances', () => {
    const r = reverseOrder(trade({ stopLoss: 1.098, takeProfit: 1.104 }), QUOTE, 5, [opening(1.098)])
    // A sell fills at the bid, 1.10000: stop 20 pips above, target 40 below.
    expect(r).toEqual({ side: 'sell', units: 10_000, fill: 1.1, stopLoss: 1.102, takeProfit: 1.096 })
  })

  test('a reverse without levels sends none', () => {
    expect(reverseOrder(trade(), QUOTE, 5, [])).toEqual({ side: 'sell', units: 10_000, fill: 1.1, stopLoss: undefined, takeProfit: undefined })
    expect(reverseOrder(trade(), undefined, 5, [])).toBeNull()
  })

  // A long from 1.10000 placed with a 20-pip stop and a 100-pip target; the market is at 1.10600.
  const UP: SimQuote = { time: 0, bid: 1.106, ask: 1.1062 }

  test('a stop trailed into profit is carried at the risk it was placed with, not its distance now', () => {
    // Trailed to +50 pips: mirrored, that was a 50-pip risk on the new short.
    const r = reverseOrder(trade({ stopLoss: 1.105, takeProfit: 1.11 }), UP, 5, [opening(1.098)])
    expect(r).toEqual({ side: 'sell', units: 10_000, fill: 1.106, stopLoss: 1.108, takeProfit: 1.096 })
  })

  test('a stop moved to the entry is carried at the risk it was placed with, not dropped', () => {
    const r = reverseOrder(trade({ stopLoss: 1.1, stopMovedBy: 'breakeven' }), UP, 5, [opening(1.098)])
    expect(r?.stopLoss).toBe(1.108)
  })

  test('a stop removed is not put back, and a trade never given a risk has none to carry', () => {
    // The order had a stop, the trade has none now: the reverse gets none.
    expect(reverseOrder(trade({ stopLoss: null }), UP, 5, [opening(1.098)])?.stopLoss).toBeUndefined()
    // No stop when placed, one at the entry now: there is no risk to carry.
    expect(reverseOrder(trade({ stopLoss: 1.1 }), UP, 5, [opening(null)])?.stopLoss).toBeUndefined()
  })
})
