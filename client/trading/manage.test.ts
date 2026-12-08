import { describe, expect, test } from 'bun:test'
import { installWindow } from '../plugins/testing'
import type { OrderRequest, SimAccount, SimQuote, SimTrade } from './api'
import type { InstrumentInfo } from './instrument'
import type { TradingSession } from './session'

// Closing and reversing a trade, from the pane's card and the position popup alike (manage.ts):
// one request per trade on its way at a time, so a double click with one-click trading -- or the
// same trade closed from both surfaces at once -- does not close it twice.

installWindow()
const { closeFraction, closeOnce, reverseTrade } = await import('./manage')
const { pricingContext } = await import('./metrics')

const ACCOUNT: SimAccount = { currency: 'USD', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 }
const EURUSD: InstrumentInfo = { precision: 5, pipSize: 0.0001, assetClass: 'forex', marginRate: 0.0333, unitsPrecision: 0, timezone: 'America/New_York' }
const QUOTE: SimQuote = { time: 0, bid: 1.1, ask: 1.1002 }
const ctx = pricingContext('oanda:EURUSD', EURUSD, ACCOUNT, QUOTE)

const trade: SimTrade = {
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
  label: null
}

/** A session whose requests are answered when the test says. */
function session() {
  const sent: string[] = []
  const answers: Array<(err?: Error) => void> = []
  const pending = (what: string): Promise<void> => {
    sent.push(what)
    return new Promise((resolve, reject) => answers.push((err) => (err ? reject(err) : resolve())))
  }
  const s = {
    // Where a reverse finds the order that opened the trade (its initial risk): none here.
    snapshot: { orders: [] },
    closeTrade: (id: string, units?: number) => pending(`close ${id}${units === undefined ? '' : ` ${units}`}`),
    placeOrder: (order: OrderRequest) => pending(`${order.side} ${order.units}`)
  } as unknown as TradingSession
  return { s, sent, answers }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('one request per trade on its way', () => {
  test('a close pressed twice closes once; once it has answered, the next press is sent', async () => {
    const { s, sent, answers } = session()
    const first = closeFraction(s, trade, 0.5, ctx)
    await closeFraction(s, trade, 0.5, ctx)
    await closeFraction(s, trade, 1, ctx)
    expect(sent).toEqual(['close t1 5000'])
    answers[0]()
    await first
    void closeFraction(s, trade, 0.5, ctx)
    expect(sent).toEqual(['close t1 5000', 'close t1 5000'])
  })

  test('a close and a reverse of the same trade are one at a time, from any surface', async () => {
    const { s, sent, answers } = session()
    const close = closeOnce(s, trade.id)
    // The popup's Reverse while the panel's Close is on its way: nothing is sent, and nothing flashes.
    expect(await reverseTrade(s, trade, ctx)).toBeNull()
    expect(sent).toEqual(['close t1'])
    answers[0]()
    await close
    // Another trade is not held up by it.
    void closeOnce(s, 't2')
    expect(sent).toEqual(['close t1', 'close t2'])
  })

  test('a reverse is held until both its legs have answered', async () => {
    const { s, sent, answers } = session()
    const reversing = reverseTrade(s, trade, ctx)
    await settle()
    expect(sent).toEqual(['sell 10000'])
    void closeOnce(s, trade.id)
    answers[0]()
    await settle()
    expect(sent).toEqual(['sell 10000', 'close t1'])
    void closeOnce(s, trade.id)
    answers[1]()
    expect(await reversing).toBe('Reversed: short 10K')
    expect(sent).toEqual(['sell 10000', 'close t1'])
  })

  test('a refused close lets the next press through', async () => {
    const { s, sent, answers } = session()
    const first = closeOnce(s, trade.id)
    answers[0](new Error('refused'))
    await expect(first).rejects.toThrow('refused')
    void closeOnce(s, trade.id)
    expect(sent).toEqual(['close t1', 'close t1'])
  })
})
