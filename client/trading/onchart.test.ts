import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Chart } from 'klinecharts'
import type { ChartProPane, SymbolInfo } from '../../src'
import type { SimOrder, SimSnapshot, SimTrade } from './api'
import type { InstrumentInfo } from './instrument'
import type { DraftOrder } from './lines'
import type { SessionListener, TradingSession } from './session'

// THE PRICE PANE'S TRADING LAYER (onchart.ts) -- the labels on the lines and the order card --
// rendered into a real DOM (happy-dom, this file only) over a stub chart that only places prices,
// and a fake session: which of the controls that send something are open.

GlobalRegistrator.register({ url: 'http://test/' })
afterAll(() => GlobalRegistrator.unregister())

const { OnChartLayer } = await import('./onchart')
const { DEFAULT_COLORS } = await import('./lines')
const { DEFAULT_PREFS, setTradePrefs } = await import('./prefs')
const { MOVING_REFUSAL } = await import('./session')

const KEY = 'oanda:EURUSD'
const EURUSD: InstrumentInfo = { precision: 5, pipSize: 0.0001, assetClass: 'forex', marginRate: 0.0333, unitsPrecision: 0, timezone: 'America/New_York' }

const TRADE: SimTrade = {
  id: 't1',
  symbol: KEY,
  side: 'buy',
  units: 10_000,
  entryPrice: 1.1,
  openedAt: 0,
  orderId: 'o1',
  stopLoss: 1.098,
  takeProfit: null,
  closedAt: null,
  closePrice: null,
  closeReason: null,
  realizedPnl: null,
  label: null
}

const ORDER: SimOrder = {
  id: 'o2',
  symbol: KEY,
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

/** The trade box's order: a buy limit with a stop, so it is drawn. */
const DRAFT: DraftOrder = { symbol: KEY, side: 'buy', type: 'limit', units: 10_000, entry: 1.095, stop: 1.093, target: null, problem: null, riskPercent: null }

class FakeSession implements TradingSession {
  readonly ready = true
  readonly mode = 'replay' as const
  moving = false
  closed: string[] = []
  private listeners = new Set<SessionListener>()
  snapshot: SimSnapshot = {
    id: 'r1',
    mode: 'replay',
    name: 'Replay',
    createdAt: 0,
    rev: 1,
    account: { currency: 'USD', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 },
    quotes: { [KEY]: { time: 0, bid: 1.1, ask: 1.1002 } },
    orders: [ORDER],
    trades: [TRADE],
    symbols: []
  }
  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  async watch(): Promise<void> {}
  async placeOrder(): Promise<void> {}
  async cancelOrder(): Promise<void> {}
  async modifyOrder(): Promise<void> {}
  async modifyTrade(): Promise<void> {}
  async closeTrade(id: string): Promise<void> {
    this.closed.push(id)
  }
  async flatten(): Promise<void> {}
}

let made: Array<InstanceType<typeof OnChartLayer>> = []

function layer() {
  const session = new FakeSession()
  const main = document.createElement('div')
  document.body.appendChild(main)
  // Only what the layer asks of a chart: where to mount, and where a price is.
  const chart = {
    getDom: () => main,
    convertToPixel: () => ({ y: 100 }),
    convertFromPixel: () => [{ value: 1.1 }],
    getDataList: () => [],
    executeAction: () => {}
  } as unknown as Chart
  const pane = {
    getSymbol: () => ({ ticker: 'EURUSD', exchange: 'oanda', pricePrecision: 5 }) as unknown as SymbolInfo,
    getPeriod: () => ({ text: '1H' })
  } as unknown as ChartProPane
  const l = new OnChartLayer(pane, chart, {
    tag: 'test',
    session,
    colors: DEFAULT_COLORS,
    instrumentFor: () => EURUSD,
    selected: () => 't1',
    select: () => {},
    inspect: () => {},
    previewLine: () => {},
    hold: () => {},
    release: () => {},
    amendment: () => null,
    sending: () => false,
    propose: () => false,
    confirmAmendment: async () => {},
    cancelAmendment: () => {},
    realSnapshot: () => session.snapshot,
    draft: { draft: () => DRAFT, setLevel: () => {}, clearLevel: () => {}, place: async () => {} },
    isCollapsed: () => false,
    setCollapsed: () => {}
  })
  made.push(l)
  const labelButton = (label: string): HTMLButtonElement => main.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement
  const cardButton = (text: string): HTMLButtonElement => {
    const found = [...main.querySelectorAll<HTMLButtonElement>('.wd-oc-card button')].find((b) => b.textContent === text && !b.closest('[hidden]'))
    if (!found) throw new Error(`no ${text} button on the card`)
    return found
  }
  return { session, layer: l, main, labelButton, cardButton }
}

afterEach(() => {
  for (const l of made) l.dispose()
  made = []
  document.body.innerHTML = ''
  setTradePrefs({ ...DEFAULT_PREFS })
})

describe('while a replay moves', () => {
  test('closing, cancelling and placing are disabled and say why, on the labels and the card', () => {
    const l = layer()
    l.session.moving = true
    l.layer.render(l.session.snapshot)
    const sending = [
      l.labelButton('Close this trade'),
      l.labelButton('Cancel this order'),
      l.labelButton('Place this order'),
      l.cardButton('Reverse'),
      l.cardButton('All'),
      l.cardButton('Flatten'),
      l.cardButton('Cancel orders')
    ]
    for (const b of sending) {
      expect(b.disabled).toBe(true)
      expect(b.title).toBe(MOVING_REFUSAL)
    }
    const place = [...l.main.querySelectorAll<HTMLButtonElement>('.wd-oc-card button')].find((b) => b.textContent?.startsWith('Place buy'))
    expect(place?.disabled).toBe(true)
    expect(place?.title).toBe(MOVING_REFUSAL)
    // A stop's × only proposes its removal, which waits for a Confirm: it stays open.
    expect(l.labelButton('Remove the stop loss').disabled).toBe(false)

    l.session.moving = false
    l.layer.render(l.session.snapshot)
    for (const b of [l.labelButton('Close this trade'), l.labelButton('Cancel this order'), l.labelButton('Place this order'), l.cardButton('Reverse')]) {
      expect(b.disabled).toBe(false)
    }
  })

  test('a close armed before it moved is dropped, and none is sent', async () => {
    setTradePrefs({ ...DEFAULT_PREFS, oneClick: false })
    const l = layer()
    l.layer.render(l.session.snapshot)
    l.labelButton('Close this trade').click()
    expect(l.labelButton('Confirm closing this trade')).not.toBeNull()
    l.session.moving = true
    l.layer.render(l.session.snapshot)
    l.session.moving = false
    l.layer.render(l.session.snapshot)
    expect(l.labelButton('Confirm closing this trade')).toBeNull()
    l.labelButton('Close this trade').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(l.session.closed).toEqual([])
  })
})
