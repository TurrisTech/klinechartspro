import { OhlcvApiError } from '../config'
import { Arming } from '../ui/arming'
import { button, el } from '../ui/dom'
import type { SimSnapshot } from './api'
import { formatMoney, formatShare, formatPips, formatPnl, formatPrice, formatUnits, toPips, tradePips, tradePnl } from './format'
import { amendmentRefusal, describeAmendment, type ProposedChange } from './amend'
import { closeReasonWords } from './exits'
import type { InstrumentInfo } from './instrument'
import { armKey, CONFIRM_MS, ConfirmBar, kbtn } from './kit'
import { closeOnce } from './manage'
import { balancesBefore, bookedAmount, closedMove, closedShareOfBalance, closedTrades, realisedInAccount } from './ledger'
import { type Amendment, applyAmendment } from './lines'
import { pricingContext, tradeFigures } from './metrics'
import { type PerfContext, PerformanceView } from './perfview'
import { setTradePrefs, subscribeTradePrefs, tradePrefs } from './prefs'
import { closedPositions } from './stats'
import { movingRefusal, type TradingSession } from './session'
import { formatInstant } from '../time/format'
import { tickerOf } from '../instrumentkey'

// The trading panel: an account strip and the working-orders / open-positions / history tables.
// It reads and acts ONLY through the `TradingSession` interface, so the same panel serves a
// replay unchanged. The order ticket is NOT in here: it is the trade box, a window of its own
// (dock.ts), which "New order" in the account strip opens.
//
// A click on a row -- anywhere but its inputs and buttons -- selects that position on every pane
// and opens its stats in the position popup (inspector.ts); the selected row is marked.
//
// It does not own its chrome: the title bar, close, dock/float and the drag live on the
// window it is mounted in (../chrome/window.ts). What it does own is its own SHAPE -- the
// three-area grid needs width, so below `NARROW_PANEL` (a floating window dragged small, or
// a narrow screen) it stacks into one column instead. That is measured from the panel's own
// box, not the viewport's, because the two now differ.
//
// EDITS IN THE TABLES are confirmed, like every other change to a working stop, target or pending
// price (user, 2026-09-15): leaving an edited cell proposes the change through `amendments` -- the
// same waiting change the chart shows -- and a bar above the table asks the question; Confirm sends
// it. And a table is NOT rebuilt while one of its cells has focus: the panel re-renders on every
// session notification (every two seconds while anything is working), which used to replace the
// input under the cursor. It catches up when the focus leaves the table.
//
// CLOSE, CANCEL and FLATTEN ALL take a second press, as they do on the pane and in the popup (Close
// and Cancel one press with one-click trading on; Flatten all always two), and its buttons and its
// confirm bar are the trading kit's (kit.ts), so the account window reads like the rest.
//
// PERCENT beside pips and P&L (user, 2026-11-13): the `% bal` columns state a position's P&L as a
// share of the balance -- an open one's of the balance now (metrics.ts `outcome().ofBalance`), a
// closed one's of the balance it was realised against (ledger.ts) -- the same unit the trade box
// states a stop in. Blank where the P&L does not convert to the account currency exactly.
//
// HISTORY ON THE CHART: the History tab's "Show on chart" draws every closed trade on the panes of
// its instrument (overlays.ts), one preference for every pane and tab. PERFORMANCE, beside it, is
// the balance or equity per period over a chosen range (perfview.ts).
//
// Hand-built plain DOM, the house style for app-side chrome (client/plugins/settings/settings.ts):
// the library owns Svelte, the app owns the chrome around it.

interface PanelContext {
  /** Instrument facts (precision + pip size) for a key, from the config cache. */
  instrumentFor: (key: string) => InstrumentInfo
  /** The waiting change shared with the chart (TradingOverlays). */
  amendments: PanelAmendments
  /** The wall's selection, and a click on a row (TradingOverlays.inspect). */
  selected(): string | null
  onSelectionChange(listener: () => void): () => void
  inspect(id: string): void
  /** Show the trade box. */
  openTicket(): void
  /** The Performance tab's clock, grid and bars. */
  perf: PerfContext
}

export interface PanelAmendments {
  current(): Amendment | null
  sending(): boolean
  propose(change: ProposedChange): boolean
  confirm(): Promise<void>
  cancel(): void
  onChange(listener: () => void): () => void
}

/** Below this width the account strip wraps tighter and the tables scroll sideways. */
const NARROW_PANEL = 620

type Tab = 'positions' | 'orders' | 'history' | 'performance'

export class TradingPanel {
  readonly element: HTMLElement
  private body: HTMLElement
  private accountStrip: HTMLElement
  private tablesHost: HTMLElement
  private tableContent: HTMLElement
  private confirmBar: ConfirmBar
  private arming: Arming
  private tablesNotice: HTMLElement
  private noticeTimer: ReturnType<typeof setTimeout> | null = null
  private renderTimer: ReturnType<typeof setTimeout> | null = null
  private unsubAmendments: () => void
  private unsubSelection: () => void
  private tabsBar: HTMLElement
  private tab: Tab = 'positions'
  private unsub: () => void
  private unsubPrefs: () => void
  private shape: ResizeObserver
  private perf: PerformanceView

  constructor(
    private session: TradingSession,
    private ctx: PanelContext
  ) {
    this.element = el('div', 'wd-tk wd-trade-panel')
    this.arming = new Arming(() => this.render(), CONFIRM_MS)
    this.body = el('div', 'wd-trade-panel-body')
    this.element.appendChild(this.body)

    this.accountStrip = el('div', 'wd-trade-account')
    this.body.appendChild(this.accountStrip)

    this.tabsBar = this.buildTabs()
    this.tablesHost = el('div', 'wd-trade-tables')
    this.confirmBar = new ConfirmBar(
      () => ctx.amendments.confirm().catch((err) => this.notice(err instanceof OhlcvApiError ? err.message : 'Request failed')),
      () => ctx.amendments.cancel()
    )
    this.tablesNotice = el('div', 'kc-field-error wd-trade-tables-notice')
    this.tablesNotice.hidden = true
    this.tableContent = el('div', 'wd-trade-table-content')
    this.tablesHost.append(this.confirmBar.element, this.tablesNotice, this.tableContent)
    this.body.appendChild(this.tabsBar)
    this.body.appendChild(this.tablesHost)
    // The focus leaving a table settles whatever was skipped while it was there.
    this.tablesHost.addEventListener('focusout', () => this.scheduleRender())

    this.perf = new PerformanceView(session, ctx.perf)
    this.unsub = session.subscribe(() => this.render())
    // "Show on chart" is one preference for every pane and tab; another tab may change it.
    this.unsubPrefs = subscribeTradePrefs(() => this.scheduleRender())
    this.unsubAmendments = ctx.amendments.onChange(() => this.scheduleRender())
    this.unsubSelection = ctx.onSelectionChange(() => this.scheduleRender())
    // The panel is as wide as whatever window it is in, which the user can resize; the
    // layout follows the box rather than the page.
    this.shape = new ResizeObserver(() => this.syncShape())
    this.shape.observe(this.element)
    this.render()
  }

  /** Re-read the panel's own width and lay out for it. Driven by the observer above in a
   * painting tab, and called outright by the window on a resize or a mode change -- an
   * occluded tab delivers no observer callbacks, and a panel stuck in the wrong layout is
   * worse than one that measures twice. */
  syncShape(): void {
    const width = this.element.offsetWidth
    if (width > 0) this.element.classList.toggle('is-narrow', width < NARROW_PANEL)
  }

  /** Switch to a tab (the replay scrolls a stop's event into view). */
  showTab(tab: Tab): void {
    this.tab = tab
    this.render()
  }

  /** Called when the active pane's instrument changes. */
  syncInstrument(): void {
    this.render()
  }

  private buildTabs(): HTMLElement {
    const tabs = el('div', 'wd-trade-tabs')
    const make = (id: Tab, label: string): HTMLButtonElement => {
      const b = button('wd-trade-tab', label, () => {
        this.tab = id
        this.render()
      })
      b.dataset.tab = id
      return b
    }
    tabs.append(
      make('positions', 'Positions'),
      make('orders', 'Orders'),
      make('history', 'History'),
      make('performance', 'Performance')
    )
    return tabs
  }

  private render(): void {
    // A Confirm armed before the replay moved is not a Confirm of what it stops at. The disarm
    // redraws, so this one is done.
    if (movingRefusal(this.session) !== null && this.arming.key !== null) {
      this.arming.disarm()
      return
    }
    const s = this.session.snapshot
    if (!this.session.ready) {
      this.accountStrip.innerHTML = ''
      const failed = this.session.loadError
      if (failed) {
        // Said, with a way to try again -- not "Connecting…" for good.
        const row = emptyRow(`Could not reach your ${this.session.mode ?? 'paper'} account (${failed}).`)
        row.classList.add('wd-trade-load-error')
        const retry = button('kc-button kc-button-outline wd-trade-retry', 'Try again', () => this.session.retry?.())
        retry.title = 'Load the account again'
        row.appendChild(retry)
        this.accountStrip.appendChild(row)
      } else this.accountStrip.appendChild(emptyRow(`Connecting to your ${this.session.mode ?? 'paper'} account…`))
      this.tabsBar.style.display = 'none'
      this.tableContent.innerHTML = ''
      this.confirmBar.update(null)
      return
    }
    this.tabsBar.style.display = ''
    this.renderAccount(s)
    for (const b of this.tabsBar.querySelectorAll<HTMLElement>('.wd-trade-tab')) {
      b.classList.toggle('is-active', b.dataset.tab === this.tab)
    }
    this.renderConfirm(s)
    // The histogram is kept, not rebuilt: it redraws itself, and keeps what is hovered.
    if (this.tab === 'performance') {
      if (this.tableContent.firstChild !== this.perf.element || this.tableContent.childNodes.length !== 1) {
        this.tableContent.innerHTML = ''
        this.tableContent.appendChild(this.perf.element)
      }
      this.perf.render()
      return
    }
    // Never under the cursor: while a cell is being edited the table waits for the focus to leave.
    const active = document.activeElement
    if (active instanceof HTMLInputElement && this.tableContent.contains(active)) return
    // The tables show the waiting change as if confirmed, marked -- as the chart does.
    const view = applyAmendment(s, this.ctx.amendments.current())
    this.tableContent.innerHTML = ''
    if (this.tab === 'positions') this.tableContent.appendChild(this.renderPositions(view))
    else if (this.tab === 'orders') this.tableContent.appendChild(this.renderOrders(view))
    else this.tableContent.appendChild(this.renderHistory(s))
  }

  /** After the focus has moved (a Tab from one cell to the next), not in the middle of it. */
  private scheduleRender(): void {
    if (this.renderTimer) return
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null
      this.render()
    }, 0)
  }

  private renderConfirm(s: SimSnapshot): void {
    const a = this.ctx.amendments.current()
    const position = a ? (a.owner === 'trade' ? s.trades.find((t) => t.id === a.id) : s.orders.find((o) => o.id === a.id)) : undefined
    const info = position ? this.ctx.instrumentFor(position.symbol) : null
    const words = a && info ? describeAmendment(a, s, info) : null
    this.confirmBar.update(
      a && info && words
        ? { ...words, refusal: movingRefusal(this.session) ?? amendmentRefusal(a, s, info), sending: this.ctx.amendments.sending() }
        : null
    )
  }

  private notice(message: string): void {
    this.tablesNotice.textContent = message
    this.tablesNotice.hidden = false
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null
      this.tablesNotice.hidden = true
    }, 5_000)
  }

  /** Whether a cell is the one the waiting change is about: 'move', 'remove', or null. */
  private proposedState(owner: 'trade' | 'order', id: string, role: 'stop' | 'target' | 'order'): 'move' | 'remove' | null {
    const a = this.ctx.amendments.current()
    if (!a || a.owner !== owner || a.id !== id || a.role !== role) return null
    return a.price === null ? 'remove' : 'move'
  }

  private renderAccount(s: SimSnapshot): void {
    this.accountStrip.innerHTML = ''
    const stat = (label: string, value: string, cls = ''): HTMLElement => {
      const wrap = el('div', 'wd-trade-stat')
      const l = el('span', 'wd-trade-stat-label')
      l.textContent = label
      const v = el('span', `wd-trade-stat-value ${cls}`)
      v.textContent = value
      wrap.append(l, v)
      return wrap
    }
    const c = s.account.currency
    const upnlCls =
      s.account.unrealizedPnl > 0 ? 'is-up' : s.account.unrealizedPnl < 0 ? 'is-down' : ''
    const share = s.account.balance > 0 ? (s.account.unrealizedPnl / s.account.balance) * 100 : null
    const unrealized = stat('Unrealized', `${formatPnl(s.account.unrealizedPnl)} ${c} · ${formatShare(share)}`, upnlCls)
    unrealized.title = 'The open trades’ P&L, and that as a share of the balance'
    if (this.session.unsaved) {
      const warn = el('div', 'wd-trade-unsaved')
      warn.textContent = 'Your last change is in effect, but the server could not save it. It will be saved with your next change.'
      warn.title = 'Until then, a server restart would lose it'
      this.accountStrip.appendChild(warn)
    }
    this.accountStrip.append(
      stat('Balance', `${s.account.balance.toFixed(2)} ${c}`),
      stat('Equity', `${s.account.equity.toFixed(2)} ${c}`),
      unrealized,
      stat('Open', String(s.trades.filter((t) => t.closedAt === null).length))
    )
    const newOrder = kbtn('New order', () => this.ctx.openTicket(), ['primary'], 'Open the trade box')
    newOrder.classList.add('wd-trade-new-order')
    // Every instrument at once: always a second press, one-click or not.
    const armed = this.arming.key === 'flattenAll'
    const flatten = kbtn(armed ? 'Confirm flatten all' : 'Flatten all', () => {
      if (!this.arming.press('flattenAll', false)) return
      void this.session.flatten().catch((err) => this.reportError(err))
    }, armed ? ['danger', 'armed'] : ['danger'])
    flatten.title = 'Close every trade and cancel every order, on every instrument'
    if (s.trades.every((t) => t.closedAt !== null) && s.orders.every((o) => o.status !== 'pending')) {
      flatten.disabled = true
    }
    const moving = movingRefusal(this.session)
    if (moving !== null) {
      flatten.disabled = true
      flatten.title = moving
    }
    this.accountStrip.append(newOrder, flatten)
  }

  private renderPositions(s: SimSnapshot): HTMLElement {
    const open = s.trades.filter((t) => t.closedAt === null)
    if (open.length === 0) return emptyRow('No open positions')
    const table = tableEl(['', 'Instrument', 'Units', 'Entry', 'Price', 'SL', 'TP', 'Pips', 'P&L', PERCENT_HEADER, ''])
    const tbody = table.tBodies[0]
    for (const trade of open) {
      const key = trade.symbol
      const info = this.ctx.instrumentFor(key)
      const prec = info.precision
      const quote = s.quotes[key]
      const mark = quote ? (trade.side === 'buy' ? quote.bid : quote.ask) : null
      const pnl = tradePnl(trade, quote)
      const pips = tradePips(trade, quote, info.pipSize)
      const share = tradeFigures(trade, pricingContext(key, info, s.account, quote, s.quotes)).pnl?.ofBalance ?? null
      const dir = pnl !== null && pnl > 0 ? 'is-up' : pnl !== null && pnl < 0 ? 'is-down' : ''
      const row = this.row(trade.id)
      row.append(
        cell(sideBadge(trade.side)),
        cell(tickerOf(key)),
        cell(formatUnits(trade.units)),
        cell(formatPrice(trade.entryPrice, prec)),
        cell(formatPrice(mark, prec)),
        editableCell(formatPrice(trade.stopLoss, prec), (raw) => this.edit('trade', trade.id, 'stop', raw), this.proposedState('trade', trade.id, 'stop')),
        editableCell(formatPrice(trade.takeProfit, prec), (raw) => this.edit('trade', trade.id, 'target', raw), this.proposedState('trade', trade.id, 'target')),
        cell(formatPips(pips), dir),
        cell(formatPnl(pnl), dir),
        cell(formatShare(share), dir),
        cell(this.armedButton(armKey.close(trade.id, 1), 'Close', 'Confirm close', () => closeOnce(this.session, trade.id)))
      )
      if (trade.label) row.title = `${trade.label} — show this position`
      tbody.appendChild(row)
    }
    return table
  }

  private renderOrders(s: SimSnapshot): HTMLElement {
    const pending = s.orders.filter((o) => o.status === 'pending')
    if (pending.length === 0) return emptyRow('No working orders')
    const table = tableEl(['', 'Instrument', 'Type', 'Units', 'Price', 'SL', 'TP', ''])
    const tbody = table.tBodies[0]
    for (const order of pending) {
      const prec = this.ctx.instrumentFor(order.symbol).precision
      const row = this.row(order.id)
      row.append(
        cell(sideBadge(order.side)),
        cell(tickerOf(order.symbol)),
        cell(order.type.toUpperCase()),
        cell(formatUnits(order.units)),
        editableCell(formatPrice(order.price, prec), (raw) => this.edit('order', order.id, 'order', raw), this.proposedState('order', order.id, 'order')),
        editableCell(formatPrice(order.stopLoss, prec), (raw) => this.edit('order', order.id, 'stop', raw), this.proposedState('order', order.id, 'stop')),
        editableCell(formatPrice(order.takeProfit, prec), (raw) => this.edit('order', order.id, 'target', raw), this.proposedState('order', order.id, 'target')),
        cell(this.armedButton(armKey.cancel(order.id), 'Cancel', 'Confirm cancel', () => this.session.cancelOrder(order.id)))
      )
      if (order.label) row.title = `${order.label} — show this order`
      tbody.appendChild(row)
    }
    return table
  }

  private renderHistory(s: SimSnapshot): HTMLElement {
    const closed = closedTrades(s).reverse()
    const wrap = el('div', 'wd-trade-history')
    wrap.appendChild(this.historyBar(s, closed))
    if (closed.length === 0) {
      wrap.appendChild(emptyRow('No closed trades'))
      return wrap
    }
    const before = balancesBefore(s)
    const table = tableEl(['', 'Instrument', 'Units', 'Entry', 'Exit', 'Reason', 'Pips', 'P&L', PERCENT_HEADER, 'Opened', 'Closed'])
    const tbody = table.tBodies[0]
    for (const trade of closed) {
      const info = this.ctx.instrumentFor(trade.symbol)
      const prec = info.precision
      // In the account currency where it converts; as booked where it does not.
      const pnl = realisedInAccount(trade, s.account) ?? bookedAmount(trade)
      const dir = pnl > 0 ? 'is-up' : pnl < 0 ? 'is-down' : ''
      const move = closedMove(trade)
      const pips = move !== null ? toPips(move, info.pipSize) : null
      const share = closedShareOfBalance(trade, before.get(trade.id), s.account)
      const row = this.row(trade.id)
      row.append(
        cell(sideBadge(trade.side)),
        cell(tickerOf(trade.symbol)),
        cell(formatUnits(trade.units)),
        cell(formatPrice(trade.entryPrice, prec)),
        cell(formatPrice(trade.closePrice, prec)),
        cell(trade.closeReason ? closeReasonWords(trade).toLowerCase() : ''),
        cell(formatPips(pips), dir),
        cell(formatPnl(pnl), dir),
        cell(formatShare(share), dir),
        cell(formatInstant(trade.openedAt, info.timezone)),
        cell(formatInstant(trade.closedAt, info.timezone))
      )
      if (trade.label) row.title = `${trade.label} — show this trade`
      tbody.appendChild(row)
    }
    wrap.appendChild(table)
    return wrap
  }

  /** Above the history: whether it is drawn on the chart, and what it adds up to. */
  private historyBar(s: SimSnapshot, closed: SimSnapshot['trades']): HTMLElement {
    const bar = el('div', 'wd-trade-history-bar')
    const label = document.createElement('label')
    label.className = 'wd-trade-history-toggle'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = tradePrefs().historyOnChart
    box.addEventListener('change', () => setTradePrefs({ historyOnChart: box.checked }))
    label.append(box, document.createTextNode(' Show on chart'))
    label.title = 'Draw every closed trade on the panes of its instrument: where it opened, where it closed, and the path between'
    bar.appendChild(label)
    if (closed.length > 0) {
      // What these closes moved the balance by: one currency, the account's.
      const net = closed.reduce((sum, t) => sum + bookedAmount(t), 0)
      // Trades, not closes: a position closed in parts is one trade, won or lost as a whole.
      const trades = closedPositions(s.trades)
      const won = trades.filter((p) => p.pnl > 0).length
      // The realised total as a share of the balance before the first of these closed.
      const start = balancesBefore(s).get(closed[closed.length - 1].id)
      const share = start !== undefined && start > 0 ? (net / start) * 100 : null
      const totals = el('span', `wd-trade-history-totals ${net > 0 ? 'is-up' : net < 0 ? 'is-down' : ''}`)
      const count = trades.length === closed.length ? `${trades.length} closed` : `${trades.length} closed (${closed.length} closes)`
      totals.textContent = `${count} · ${won} won · net ${formatMoney(net, s.account.currency)} · ${formatShare(share)}`
      bar.appendChild(totals)
    }
    return bar
  }

  /** A table's Close or Cancel: the second press sends it, or the first with one-click trading. */
  private armedButton(key: string, text: string, armedText: string, send: () => Promise<void>): HTMLButtonElement {
    const armed = this.arming.key === key
    const b = kbtn(armed ? armedText : text, () => {
      if (!this.arming.press(key, tradePrefs().oneClick)) return
      void send().catch((err) => this.reportError(err))
    }, armed ? ['danger', 'armed'] : [])
    b.classList.add('wd-trade-close')
    const moving = movingRefusal(this.session)
    if (moving !== null) {
      b.disabled = true
      b.title = moving
    }
    return b
  }

  /** A table row that selects its position and shows its stats when clicked -- anywhere but on
   * one of its own inputs or buttons, which keep their clicks. */
  private row(id: string): HTMLTableRowElement {
    const row = document.createElement('tr')
    row.className = 'wd-trade-row'
    row.classList.toggle('is-selected', this.ctx.selected() === id)
    row.title = 'Show this position'
    row.addEventListener('click', (event) => {
      if ((event.target as Element).closest('input, button')) return
      this.ctx.inspect(id)
    })
    return row
  }

  /** An edited cell proposes its change; nothing is sent until it is confirmed. A value that is not
   * a price, an order left without one, or no change at all puts the cell back. */
  private edit(owner: 'trade' | 'order', id: string, role: 'stop' | 'target' | 'order', raw: string): void {
    const value = parsePriceInput(raw)
    const refused = value === undefined ? 'Not a price' : role === 'order' && value === null ? 'An order must keep a price' : null
    if (refused !== null || !this.ctx.amendments.propose({ owner, id, role, price: value ?? null })) {
      if (refused) this.notice(refused)
      this.scheduleRender()
    }
  }

  private reportError(err: unknown): void {
    const message = err instanceof OhlcvApiError ? err.message : 'Request failed'
    // A refused edit leaves the state as it was: redraw the tables so the typed value goes.
    this.render()
    this.notice(message)
  }

  dispose(): void {
    this.unsub()
    this.unsubPrefs()
    this.perf.dispose()
    this.unsubAmendments()
    this.unsubSelection()
    if (this.renderTimer) clearTimeout(this.renderTimer)
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    this.shape.disconnect()
  }
}

// -- small DOM helpers ---------------------------------------------------------------------

/** The percent column's header: a share of the balance, the unit the trade box calls "% bal". */
const PERCENT_HEADER = '% bal'

function tableEl(headers: string[]): HTMLTableElement {
  const table = document.createElement('table')
  table.className = 'wd-trade-table'
  const thead = document.createElement('thead')
  const tr = document.createElement('tr')
  for (const h of headers) {
    const th = document.createElement('th')
    th.textContent = h
    if (h === PERCENT_HEADER) th.title = 'The P&L as a share of the balance: now for an open trade, before it closed for a closed one'
    tr.appendChild(th)
  }
  thead.appendChild(tr)
  table.appendChild(thead)
  table.appendChild(document.createElement('tbody'))
  return table
}

function cell(content: string | HTMLElement, cls = ''): HTMLTableCellElement {
  const td = document.createElement('td')
  if (cls) td.className = cls
  if (typeof content === 'string') td.textContent = content
  else td.appendChild(content)
  return td
}

function editableCell(
  value: string,
  onCommit: (raw: string) => void,
  proposed: 'move' | 'remove' | null = null
): HTMLTableCellElement {
  const td = document.createElement('td')
  td.className = 'wd-trade-editable'
  const input = document.createElement('input')
  input.type = 'text'
  input.inputMode = 'decimal'
  input.className = `wd-trade-cell-input ${proposed ? 'is-proposed' : ''}`
  input.value = value === '—' || proposed === 'remove' ? '' : value
  input.placeholder = proposed === 'remove' ? 'remove?' : '—'
  if (proposed) input.title = 'Waiting for confirmation'
  const original = input.value
  const commit = (): void => {
    if (input.value !== original) onCommit(input.value)
  }
  input.addEventListener('blur', commit)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur()
    if (e.key === 'Escape') {
      input.value = original
      input.blur()
    }
  })
  td.appendChild(input)
  return td
}

function sideBadge(side: 'buy' | 'sell'): HTMLElement {
  const span = el('span', `wd-trade-side-badge ${side === 'buy' ? 'is-buy' : 'is-sell'}`)
  span.textContent = side === 'buy' ? 'L' : 'S'
  return span
}

function emptyRow(text: string): HTMLElement {
  const div = el('div', 'wd-trade-empty')
  div.textContent = text
  return div
}

/** '' -> null (clear), a number -> that number, unparsable -> undefined (ignore). */
function parsePriceInput(raw: string): number | null | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  return Number.isFinite(value) && value > 0 ? value : undefined
}
