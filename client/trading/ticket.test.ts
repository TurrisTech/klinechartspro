import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { SymbolInfo } from '../../src'
import type { OrderRequest, SimSnapshot } from './api'
import type { InstrumentInfo } from './instrument'
import type { SessionListener, TradingSession } from './session'

// THE TRADE BOX (ticket.ts), rendered into a real DOM (happy-dom, this file only) over a fake
// session that records what it is sent and answers when the test says. What order.ts's pure plan
// cannot show on its own: that what is TYPED is what is sent (or why nothing is), that a press
// while an order is on its way sends nothing more, and that moving to another instrument leaves
// nothing of the last one's order behind that would mean something else here.

GlobalRegistrator.register({ url: 'http://test/' })
afterAll(() => GlobalRegistrator.unregister())

const { OrderTicket } = await import('./ticket')
const { DEFAULT_PREFS, setTradePrefs } = await import('./prefs')
const { MOVING_REFUSAL } = await import('./session')

const EURUSD: InstrumentInfo = { precision: 5, pipSize: 0.0001, assetClass: 'forex', marginRate: 0.0333, unitsPrecision: 0, timezone: 'America/New_York' }
const SPX: InstrumentInfo = { precision: 1, pipSize: null, assetClass: 'cfd', marginRate: 0.05, unitsPrecision: 1, timezone: 'America/New_York' }

function info(ticker: string): SymbolInfo {
  return { ticker, exchange: 'oanda', pricePrecision: 5 } as unknown as SymbolInfo
}

class FakeSession implements TradingSession {
  readonly ready = true
  /** A replay advancing or playing (`moving`), told the way a session tells it (`emit`). */
  moving = false
  private listeners = new Set<SessionListener>()
  sent: OrderRequest[] = []
  /** Each order's answer, released by the test: an order on its way until then. */
  answers: Array<() => void> = []
  snapshot: SimSnapshot = {
    id: 'p1',
    mode: 'paper',
    name: 'Paper',
    createdAt: 0,
    rev: 1,
    account: { currency: 'USD', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 },
    quotes: {
      'oanda:EURUSD': { time: 0, bid: 1.1, ask: 1.1002 },
      'oanda:GBPUSD': { time: 0, bid: 1.25, ask: 1.2502 },
      'oanda:SPX500_USD': { time: 0, bid: 5000, ask: 5000.5 }
    },
    orders: [],
    trades: [],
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
  placeOrder(order: OrderRequest): Promise<void> {
    this.sent.push(order)
    return new Promise((resolve) => this.answers.push(resolve))
  }
  async cancelOrder(): Promise<void> {}
  async modifyOrder(): Promise<void> {}
  async modifyTrade(): Promise<void> {}
  async closeTrade(): Promise<void> {}
  async flatten(): Promise<void> {}
}

let made: Array<InstanceType<typeof OrderTicket>> = []

function ticket(initial = 'EURUSD') {
  const session = new FakeSession()
  let active = info(initial)
  const t = new OrderTicket(session, {
    activeSymbol: () => active,
    instrumentFor: (key) => (key === 'oanda:SPX500_USD' ? SPX : EURUSD)
  })
  document.body.appendChild(t.element)
  made.push(t)
  const q = <T extends HTMLElement>(selector: string): T => t.element.querySelector(selector) as T
  const input = (role: string): HTMLInputElement => q<HTMLInputElement>(`[data-role="${role}"] input`)
  const type = (field: HTMLInputElement, text: string): void => {
    field.focus()
    field.value = text
    field.dispatchEvent(new Event('input'))
  }
  return {
    t,
    session,
    submit: () => q<HTMLButtonElement>('.wd-tk-submit'),
    sizeInput: () => input('size'),
    sizeProblem: () => q('[data-role="size"] > .wd-tk-problem'),
    stopInput: () => input('stop'),
    /** A trail's distance, a breakeven's trigger, the "Notify at" list. */
    exitInput: (role: 'trail' | 'breakeven' | 'notify') => input(role),
    type,
    moveTo(ticker: string) {
      active = info(ticker)
      t.syncInstrument()
    }
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  setTradePrefs({ ...DEFAULT_PREFS })
})

afterEach(() => {
  for (const t of made) t.dispose()
  made = []
  document.body.innerHTML = ''
})

describe('the size', () => {
  for (const [text, problem] of [
    ['', 'Type a size'],
    ['0', 'The size must be more than 0'],
    ['abc', 'The size must be a number']
  ] as const) {
    test(`"${text}" is not a size: it says so, and the order cannot be sent with the size before it`, async () => {
      const b = ticket()
      b.type(b.sizeInput(), text)
      expect(b.sizeProblem().textContent).toBe(problem)
      expect(b.sizeProblem().hidden).toBe(false)
      expect(b.submit().disabled).toBe(true)
      expect(b.submit().title).toBe(problem)
      // Enter takes the focus to the size, and sends nothing.
      b.sizeInput().blur()
      b.stopInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
      await flush()
      expect(b.session.sent).toEqual([])
      expect(document.activeElement).toBe(b.sizeInput())
      // What is typed stays in the field: it is not put back to the stored size behind the user.
      expect(b.sizeInput().value).toBe(text)
      // A size again: it is the one sent.
      b.type(b.sizeInput(), '2000')
      expect(b.submit().disabled).toBe(false)
    })
  }

  test('a percentage past its cap is not a size', () => {
    setTradePrefs({ sizeMode: 'margin' })
    const b = ticket()
    b.type(b.sizeInput(), '150')
    expect(b.sizeProblem().textContent).toBe('At most 100% margin')
    expect(b.submit().disabled).toBe(true)
  })

  test('units on an instrument that trades whole units: a fraction is not sent', () => {
    const b = ticket()
    b.type(b.sizeInput(), '1500.5')
    expect(b.sizeProblem().textContent).toBe('Whole units only')
    expect(b.submit().disabled).toBe(true)
  })
})

describe('placing', () => {
  test('a second press while the order is on its way sends nothing more', async () => {
    setTradePrefs({ oneClick: true })
    const b = ticket()
    b.submit().click()
    // The button says it is sending, and a double click -- or Enter -- is not a second order.
    expect(b.submit().disabled).toBe(true)
    expect(b.submit().title).toBe('Sending…')
    b.submit().click()
    b.stopInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    // The chart's Place on the draft joins the one on its way.
    void b.t.place()
    await flush()
    expect(b.session.sent.length).toBe(1)
    b.session.answers[0]()
    await flush()
    expect(b.submit().disabled).toBe(false)
    b.submit().click()
    await flush()
    expect(b.session.sent.length).toBe(2)
  })

  test('with Confirm: the second press sends, and a third while it is on its way does not arm another', async () => {
    const b = ticket()
    b.submit().click()
    expect(b.submit().textContent).toStartWith('Confirm:')
    b.submit().click()
    b.submit().click()
    await flush()
    expect(b.session.sent.length).toBe(1)
    expect(b.submit().textContent).not.toStartWith('Confirm:')
  })
})

describe('while a replay moves', () => {
  test('the order cannot be sent, and the button says why: by a press, by Enter or from the chart', async () => {
    const b = ticket()
    b.session.moving = true
    b.session.emit()
    expect(b.submit().disabled).toBe(true)
    expect(b.submit().textContent).toBe('Wait: the replay is moving')
    expect(b.submit().title).toBe(MOVING_REFUSAL)
    b.stopInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await expect(b.t.place()).rejects.toThrow(MOVING_REFUSAL)
    await flush()
    expect(b.session.sent).toEqual([])
    // Writing the next order is not held up.
    b.type(b.stopInput(), '20')
    expect(b.stopInput().value).toBe('20')
    // Stopped: as it was.
    b.session.moving = false
    b.session.emit()
    expect(b.submit().disabled).toBe(false)
    expect(b.submit().textContent).toStartWith('Buy')
  })

  test('a Confirm armed before it moved is dropped: it was a Confirm at the old price', async () => {
    const b = ticket()
    b.submit().click()
    expect(b.submit().textContent).toStartWith('Confirm:')
    b.session.moving = true
    b.session.emit()
    b.session.moving = false
    b.session.emit()
    expect(b.submit().textContent).not.toStartWith('Confirm:')
    b.submit().click()
    await flush()
    expect(b.session.sent).toEqual([])
  })
})

describe('moving to another instrument', () => {
  test('a stop or target stated as a price is cleared: it is a price of the other market', () => {
    setTradePrefs({ protectMode: 'price' })
    const b = ticket()
    b.type(b.stopInput(), '1.09800')
    b.stopInput().blur()
    b.moveTo('GBPUSD')
    expect(b.stopInput().value).toBe('')
    expect(b.submit().disabled).toBe(false)
  })

  test('pips carry -- unless the new instrument has none, when they would be read as a price', () => {
    const b = ticket()
    b.type(b.stopInput(), '20')
    b.stopInput().blur()
    b.moveTo('GBPUSD')
    expect(b.stopInput().value).toBe('20')
    b.moveTo('SPX500_USD')
    expect(b.stopInput().value).toBe('')
  })

  test('a trail, a breakeven or a "Notify at" stated as a price difference is cleared: it is a move of the other market', async () => {
    setTradePrefs({ trailUnit: 'price', breakevenUnit: 'price', notifyUnit: 'price', oneClick: true })
    const b = ticket()
    b.type(b.exitInput('trail'), '0.005')
    b.type(b.exitInput('breakeven'), '0.003')
    b.type(b.exitInput('notify'), '0.01')
    b.moveTo('GBPUSD')
    expect(b.exitInput('trail').value).toBe('')
    expect(b.exitInput('breakeven').value).toBe('')
    expect(b.exitInput('notify').value).toBe('')
    // Nothing of them is sent either.
    b.submit().click()
    await flush()
    expect(b.session.sent).toHaveLength(1)
    expect(b.session.sent[0]).toMatchObject({ symbol: 'oanda:GBPUSD', trailingStop: undefined, breakeven: undefined, milestones: undefined })
  })

  test('a trail, a breakeven or a "Notify at" in pips carries -- unless the new instrument has none', () => {
    setTradePrefs({ trailUnit: 'pips', breakevenUnit: 'pips', notifyUnit: 'pips' })
    const b = ticket()
    b.type(b.exitInput('trail'), '15')
    b.type(b.exitInput('breakeven'), '10')
    b.type(b.exitInput('notify'), '20')
    b.moveTo('GBPUSD')
    expect(b.exitInput('trail').value).toBe('15')
    expect(b.exitInput('breakeven').value).toBe('10')
    expect(b.exitInput('notify').value).toBe('20')
    // An index has no pips: "15" would be read as 15 points.
    b.moveTo('SPX500_USD')
    expect(b.exitInput('trail').value).toBe('')
    expect(b.exitInput('breakeven').value).toBe('')
    expect(b.exitInput('notify').value).toBe('')
  })

  test('a Confirm armed for the last instrument is not a Confirm of this one', async () => {
    const b = ticket()
    b.submit().click()
    expect(b.submit().textContent).toStartWith('Confirm:')
    b.moveTo('GBPUSD')
    expect(b.submit().textContent).not.toStartWith('Confirm:')
    // The next press arms again; it does not send.
    b.submit().click()
    await flush()
    expect(b.session.sent).toEqual([])
  })
})
