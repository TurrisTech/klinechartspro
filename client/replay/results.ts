import type { SimSnapshot } from '../trading/api'
import { formatDuration, formatMoney, formatShare } from '../trading/format'
import { bookedAmount, maxDrawdown } from '../trading/ledger'
import { closedPositions, type StatRow, type StatTone } from '../trading/stats'

// PURE. How a replay session has gone, worked out from its snapshot: the closed trades' realised
// P&L, the open ones' marked-to-market, and the curve the closes draw. The replay is practice,
// and practice needs a score -- the account window lists every trade, this says what they add up
// to. Drawn by the controls' Results panel (controls.ts) through the trading kit's FigureList.
//
// Every figure is in the account's own currency, as the engine keeps balance and realised P&L.
//
// A TRADE is a position: a winner closed in quarters is one trade, not four (trading/stats.ts
// `closedPositions`), and it is counted once all of it has closed. The win rate, the averages,
// best and worst, the profit factor and the expectancy are over those; the totals -- realised P&L,
// the drawdown along the balance -- are over every close, each of which moved the balance.

export interface ReplayResults {
  currency: string
  initialBalance: number
  equity: number
  /** Equity against the starting balance: realised plus what is still open. */
  net: number
  netPct: number | null
  realised: number
  unrealised: number
  /** Closed trades -- positions, however many closes each took -- and how they split. A trade
   * closed at exactly zero is neither. */
  closed: number
  /** The closes those took, and any part of a position still open: more than `closed` when a
   * position was closed in parts. */
  closes: number
  wins: number
  losses: number
  winRate: number | null
  avgWin: number | null
  avgLoss: number | null
  /** Gross profit over gross loss: Infinity with wins and no loss, null with no closed trade. */
  profitFactor: number | null
  /** P&L per closed trade. */
  expectancy: number | null
  best: number | null
  worst: number | null
  /** The deepest fall of the balance from a previous high, over the closes in order -- the
   * realised curve, so a drawdown is one the account actually took. Deepest as a percentage of
   * that high, as the Strategy Lab reports it (`trading/ledger.ts` `maxDrawdown`); `amount` is
   * the same fall in money. */
  maxDrawdown: { amount: number; pct: number } | null
  open: number
  /** How much market time the session has replayed. */
  span: number
}

export function replayResults(snapshot: SimSnapshot, startedAt: number, cursor: number): ReplayResults {
  const { account } = snapshot
  // What one close counts for: what it moved the balance by, in the account currency (the engine
  // books it at the close's rate; a close from before that was booked as it stood).
  const amount = bookedAmount
  const closes = snapshot.trades.filter((t) => t.closedAt !== null).sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0))
  const closesPnl = closes.map(amount)
  const positions = closedPositions(snapshot.trades, amount)
  const pnls = positions.map((p) => p.pnl)
  const wins = pnls.filter((p) => p > 0)
  const losses = pnls.filter((p) => p < 0)
  const grossWin = sum(wins)
  const grossLoss = -sum(losses)
  const realised = sum(closesPnl)

  const drawdown = maxDrawdown(account.initialBalance, closesPnl)

  const net = account.equity - account.initialBalance
  return {
    currency: account.currency,
    initialBalance: account.initialBalance,
    equity: account.equity,
    net,
    netPct: account.initialBalance > 0 ? (net / account.initialBalance) * 100 : null,
    realised,
    unrealised: account.unrealizedPnl,
    closed: positions.length,
    closes: closes.length,
    wins: wins.length,
    losses: losses.length,
    winRate: positions.length > 0 ? (wins.length / positions.length) * 100 : null,
    avgWin: wins.length > 0 ? grossWin / wins.length : null,
    avgLoss: losses.length > 0 ? -grossLoss / losses.length : null,
    profitFactor: positions.length === 0 ? null : grossLoss > 0 ? grossWin / grossLoss : wins.length > 0 ? Number.POSITIVE_INFINITY : null,
    expectancy: positions.length > 0 ? sum(pnls) / positions.length : null,
    best: pnls.length > 0 ? Math.max(...pnls) : null,
    worst: pnls.length > 0 ? Math.min(...pnls) : null,
    maxDrawdown: drawdown && { amount: drawdown.amount, pct: drawdown.fraction * 100 },
    open: snapshot.trades.length - closes.length,
    span: Math.max(0, cursor - startedAt)
  }
}

/** The figure under the panel's title: net P&L, in the account's currency and as a return. */
export function resultHeadline(r: ReplayResults): { text: string; tone: StatTone } {
  return { text: `${formatMoney(r.net, r.currency)} · ${formatShare(r.netPct)}`, tone: tone(r.net) }
}

/** The rows, in pairs that read across the two columns. Money without the currency -- the
 * headline carries it -- so a value fits its half of a narrow card. Before the first close only
 * what exists is shown: ten dashes for figures no trade has produced yet are noise. */
export function resultRows(r: ReplayResults): StatRow[] {
  const money = (v: number | null): string => formatMoney(v)
  const open: StatRow = { label: 'Open', value: r.open === 0 ? '0' : `${r.open} · ${money(r.unrealised)}`, tone: r.open === 0 ? '' : tone(r.unrealised) }
  const replayed: StatRow = { label: 'Replayed', value: formatDuration(r.span) }
  if (r.closed === 0) return [open, replayed]
  return [
    { label: 'Closed', value: r.closes === r.closed ? String(r.closed) : `${r.closed} · ${r.closes} closes` },
    { label: 'Win rate', value: r.winRate === null ? '—' : `${r.winRate.toFixed(0)}% · ${r.wins}W ${r.losses}L` },
    { label: 'Profit factor', value: profitFactorText(r.profitFactor), tone: r.profitFactor === null ? '' : r.profitFactor >= 1 ? 'up' : 'down' },
    { label: 'Expectancy', value: money(r.expectancy), tone: tone(r.expectancy) },
    { label: 'Avg win', value: money(r.avgWin), tone: tone(r.avgWin) },
    { label: 'Avg loss', value: money(r.avgLoss), tone: tone(r.avgLoss) },
    { label: 'Best', value: money(r.best), tone: tone(r.best) },
    { label: 'Worst', value: money(r.worst), tone: tone(r.worst) },
    {
      label: 'Max drawdown',
      value: r.maxDrawdown === null ? '—' : r.maxDrawdown.amount === 0 ? '0' : `${money(-r.maxDrawdown.amount)} · ${r.maxDrawdown.pct.toFixed(2)}%`,
      tone: r.maxDrawdown && r.maxDrawdown.amount > 0 ? 'down' : ''
    },
    open,
    { label: 'Realised', value: money(r.realised), tone: tone(r.realised) },
    replayed
  ]
}

function profitFactorText(pf: number | null): string {
  if (pf === null) return '—'
  return Number.isFinite(pf) ? pf.toFixed(2) : '∞'
}

function tone(value: number | null): StatTone {
  if (value === null || !Number.isFinite(value) || value === 0) return ''
  return value > 0 ? 'up' : 'down'
}

function sum(values: number[]): number {
  return values.reduce((s, v) => s + v, 0)
}
