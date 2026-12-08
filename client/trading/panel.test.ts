import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { SimOrder, SimSnapshot, SimTrade } from './api'
import type { InstrumentInfo } from './instrument'
import type { PanelAmendments } from './panel'
import type { SessionListener, TradingSession } from './session'

// THE ACCOUNT WINDOW (panel.ts), rendered into a real DOM (happy-dom, this file only) over a fake
// session: which of its actions are open, and what they say when they are not.

GlobalRegistrator.register({ url: 'http://test/' })
afterAll(() => GlobalRegistrator.unregister())

const { TradingPanel } = await import('./panel')
const { MOVING_REFUSAL } = await import('./session')

const EURUSD: InstrumentInfo = { precision: 5, pipSize: 0.0001, assetClass: 'forex', marginRate: 0.0333, unitsPrecision: 0, timezone: 'America/New_York' }

const TRADE: SimTrade = {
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

const ORDER: SimOrder = {
  id: 'o2',
  symbol: 'oanda:EURUSD',
  side: 'buy',
  type: 'limit',
  units: 10_000,
  price: 1.09,
  stopLoss: null,
  takeProfit: null,
  status: 'pending',
  createdAt: 0,
  filledAt: null,
  fillPrice: null,
  tradeId: null,
  label: null
}

class FakeSession implements TradingSession {
  readonly ready = true
  readonly mode = 'replay' as const
  /** A replay advancing or playing, told the way a session tells it (`emit`). */
  moving = false
  flattened = 0
  private listeners = new Set<SessionListener>()
  snapshot: SimSnapshot = {
    id: 'r1',
    mode: 'replay',
    name: 'Replay',
    createdAt: 0,
    rev: 1,
    account: { currency: 'USD', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 },
    quotes: { 'oanda:EURUSD': { time: 0, bid: 1.1, ask: 1.1002 } },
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
  async placeOrder(): Promise<void> {}
  async cancelOrder(): Promise<void> {}
  async modifyOrder(): Promise<void> {}
  async modifyTrade(): Promise<void> {}
  async closeTrade(): Promise<void> {}
  async flatten(): Promise<void> {
    this.flattened++
  }
}

const amendments: PanelAmendments = {
  current: () => null,
  sending: () => false,
  propose: () => false,
  confirm: async () => {},
  cancel: () => {},
  onChange: () => () => {}
}

let made: Array<InstanceType<typeof TradingPanel>> = []

function panel() {
  const session = new FakeSession()
  const p = new TradingPanel(session, {
    instrumentFor: () => EURUSD,
    amendments,
    selected: () => null,
    onSelectionChange: () => () => {},
    inspect: () => {},
    openTicket: () => {},
    perf: { grid: () => null, now: () => 0, fetchBars: async () => [] }
  })
  document.body.appendChild(p.element)
  made.push(p)
  const button = (text: string): HTMLButtonElement => {
    const found = [...p.element.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text)
    if (!found) throw new Error(`no ${text} button`)
    return found
  }
  /** The Close or Cancel at the end of the table's one row. */
  const rowAction = (): HTMLButtonElement => p.element.querySelector('.wd-trade-close') as HTMLButtonElement
  return { session, panel: p, button, rowAction }
}

afterEach(() => {
  for (const p of made) p.dispose()
  made = []
  document.body.innerHTML = ''
})

describe('while a replay moves', () => {
  test('Flatten all, and each row\'s Close and Cancel, are disabled and say why', async () => {
    const p = panel()
    p.session.moving = true
    p.session.emit()
    expect(p.button('Flatten all').disabled).toBe(true)
    expect(p.button('Flatten all').title).toBe(MOVING_REFUSAL)
    expect(p.rowAction().textContent).toBe('Close')
    expect(p.rowAction().disabled).toBe(true)
    expect(p.rowAction().title).toBe(MOVING_REFUSAL)
    p.button('Orders').click()
    expect(p.rowAction().textContent).toBe('Cancel')
    expect(p.rowAction().disabled).toBe(true)
    expect(p.rowAction().title).toBe(MOVING_REFUSAL)
    // Opening the trade box is not an action on the account.
    expect(p.button('New order').disabled).toBe(false)
    p.session.moving = false
    p.session.emit()
    expect(p.rowAction().disabled).toBe(false)
    expect(p.button('Flatten all').disabled).toBe(false)
    p.button('Positions').click()
    expect(p.rowAction().disabled).toBe(false)
  })

  test('a Flatten all armed before it moved is dropped', async () => {
    const p = panel()
    p.button('Flatten all').click()
    expect(p.button('Confirm flatten all').disabled).toBe(false)
    p.session.moving = true
    p.session.emit()
    p.session.moving = false
    p.session.emit()
    // One press again arms it; nothing was flattened.
    p.button('Flatten all').click()
    expect(p.session.flattened).toBe(0)
  })
})
