import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { OrderRequest, SimOrder, SimSnapshot, SimTrade } from './api'
import type { InstrumentInfo } from './instrument'
import type { PanelAmendments } from './panel'
import type { SessionListener, TradingSession } from './session'

// THE POSITION POPUP (inspector.ts), rendered into a real DOM (happy-dom, this file only) over a
// fake session: what its buttons send, and what it says back.

GlobalRegistrator.register({ url: 'http://test/' })
afterAll(() => GlobalRegistrator.unregister())

const { PositionInspector } = await import('./inspector')
const { DEFAULT_PREFS, setTradePrefs } = await import('./prefs')
const { MOVING_REFUSAL } = await import('./session')

const EURUSD: InstrumentInfo = { precision: 5, pipSize: 0.0001, assetClass: 'forex', marginRate: 0.0333, unitsPrecision: 0, timezone: 'America/New_York' }

/** A long from 1.10000, placed with a 20-pip stop that has since trailed to +50 pips. */
const TRADE: SimTrade = {
  id: 't1',
  symbol: 'oanda:EURUSD',
  side: 'buy',
  units: 10_000,
  entryPrice: 1.1,
  openedAt: 0,
  orderId: 'o1',
  stopLoss: 1.105,
  takeProfit: 1.11,
  closedAt: null,
  closePrice: null,
  closeReason: null,
  realizedPnl: null,
  label: null,
  stopMovedBy: 'trail'
}

const ORDER: SimOrder = {
  id: 'o1',
  symbol: 'oanda:EURUSD',
  side: 'buy',
  type: 'market',
  units: 10_000,
  price: null,
  stopLoss: 1.098,
  takeProfit: 1.11,
  status: 'filled',
  createdAt: 0,
  filledAt: 0,
  fillPrice: 1.1,
  tradeId: 't1',
  label: null
}

class FakeSession implements TradingSession {
  readonly ready = true
  /** A replay advancing or playing, told the way a session tells it (`emit`). */
  moving = false
  sent: OrderRequest[] = []
  closed: string[] = []
  private listeners = new Set<SessionListener>()
  snapshot: SimSnapshot = {
    id: 'p1',
    mode: 'paper',
    name: 'Paper',
    createdAt: 0,
    rev: 1,
    account: { currency: 'USD', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 },
    quotes: { 'oanda:EURUSD': { time: 0, bid: 1.106, ask: 1.1062 } },
    orders: [ORDER],
    trades: [TRADE],
    symbols: []
  }
  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  emit(): void {
    for (const listener of [...this.listeners]) listener(this.snapshot, [])
  }
  async watch(): Promise<void> {}
  async placeOrder(order: OrderRequest): Promise<void> {
    this.sent.push(order)
  }
  async cancelOrder(): Promise<void> {}
  async modifyOrder(): Promise<void> {}
  async modifyTrade(): Promise<void> {}
  async closeTrade(id: string): Promise<void> {
    this.closed.push(id)
  }
  async flatten(): Promise<void> {}
}

const amendments: PanelAmendments = {
  current: () => null,
  sending: () => false,
  propose: () => false,
  confirm: async () => {},
  cancel: () => {},
  onChange: () => () => {}
}

let made: Array<InstanceType<typeof PositionInspector>> = []

function popup() {
  const session = new FakeSession()
  const bounds = document.createElement('div')
  document.body.appendChild(bounds)
  const inspector = new PositionInspector({
    session,
    instrumentFor: () => EURUSD,
    bounds,
    tag: 'test',
    theme: 'dark',
    selected: () => 't1',
    select: () => {},
    onSelectionChange: () => () => {},
    amendments,
    showClosed: () => false,
    showsInstrument: () => true
  })
  made.push(inspector)
  inspector.show('t1')
  const button = (text: string): HTMLButtonElement => {
    const found = [...document.querySelectorAll<HTMLButtonElement>('.wd-pos-window button')].find((b) => b.textContent === text)
    if (!found) throw new Error(`no ${text} button`)
    return found
  }
  return { session, inspector, button }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  setTradePrefs({ ...DEFAULT_PREFS, oneClick: true })
})

afterEach(() => {
  for (const inspector of made) inspector.dispose()
  made = []
  document.body.innerHTML = ''
})

describe('Reverse in the position popup', () => {
  test('says what it did, and carries the stop at the risk it was placed with', async () => {
    const p = popup()
    p.button('Reverse').click()
    await flush()
    // The short fills at the bid, 1.10600: its stop 20 pips above (the risk the long was placed
    // with), not the 50 pips the long's trailed stop now stands from its entry.
    expect(p.session.sent).toMatchObject([{ side: 'sell', units: 10_000, stopLoss: 1.108, takeProfit: 1.096 }])
    expect(p.session.closed).toEqual(['t1'])
    const notice = document.querySelector('.wd-pos-notice') as HTMLElement
    expect(notice.hidden).toBe(false)
    expect(notice.textContent).toBe('Reversed: short 10K')
  })
})

describe('while a replay moves', () => {
  test('every action is disabled and says why, and comes back when it stops', async () => {
    const p = popup()
    const actions = ['Breakeven', 'Reverse', '¼', '½', '¾', 'All']
    p.session.moving = true
    p.session.emit()
    for (const text of actions) {
      expect(p.button(text).disabled).toBe(true)
      expect(p.button(text).title).toBe(MOVING_REFUSAL)
    }
    p.button('All').click()
    await flush()
    expect(p.session.closed).toEqual([])
    p.session.moving = false
    p.session.emit()
    for (const text of ['Reverse', '¼', 'All']) expect(p.button(text).disabled).toBe(false)
  })
})
