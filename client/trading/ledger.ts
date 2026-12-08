import type { SimAccount, SimSnapshot, SimTrade } from './api'
import { pairCurrencies } from './metrics'

// The account through time, from its trades. PURE (ledger.test.ts).
//
// The engine moves the balance in exactly one way: a trade closing adds its realised P&L
// (wdashboard_server/sim/engine.py `_close`; a partial close carves the closed units into a
// trade of their own first, so every change is one closed trade). So the balance at any instant
// is today's balance less what has closed since -- anchored on the balance the server reports,
// never re-summed forward from the initial deposit, so the newest figure always agrees with the
// account strip.
//
// Equity is the balance plus what the trades open at that instant were worth, marked on the
// closing side by the engine. Here a past mark is a stored bar's close (the mid) -- the bars carry
// no spread -- so a past equity figure is the engine's less half a spread per open trade; the
// newest is the engine's own.

/** The trades that have closed, oldest close first; ties keep the snapshot's order. */
export function closedTrades(snapshot: Pick<SimSnapshot, 'trades'>): SimTrade[] {
  return snapshot.trades
    .map((trade, index) => ({ trade, index }))
    .filter(({ trade }) => trade.closedAt !== null)
    .sort((a, b) => (a.trade.closedAt as number) - (b.trade.closedAt as number) || a.index - b.index)
    .map(({ trade }) => trade)
}

/** The deepest fall of a balance from an earlier high, over realised P&L in close order from
 * `start`: the fall that is the largest FRACTION of the high it fell from -- what a max drawdown in
 * percent means -- with that same fall in money. Null with no closes; 0 and 0 when the balance
 * never fell. Where two falls are the same fraction (or the high was not positive), the larger in
 * money.
 *
 * The one definition the bar replay's Results and the Strategy Lab both report. They used to
 * pick different falls -- the largest in money against the largest as a fraction -- so one curve
 * read 25% in one and 30% in the other (10,000 to 7,000, then 20,000 to 15,000). */
export function maxDrawdown(start: number, pnls: readonly number[]): { amount: number; fraction: number } | null {
  if (pnls.length === 0) return null
  let balance = start
  let peak = start
  let deepest = { amount: 0, fraction: 0 }
  for (const pnl of pnls) {
    balance += pnl
    if (balance > peak) peak = balance
    const amount = peak - balance
    const fraction = peak > 0 ? amount / peak : 0
    if (fraction > deepest.fraction || (fraction === deepest.fraction && amount > deepest.amount)) deepest = { amount, fraction }
  }
  return deepest
}

/** The balance each closed trade was realised against -- the balance just before it closed --
 * by trade id. */
export function balancesBefore(snapshot: Pick<SimSnapshot, 'trades' | 'account'>): Map<string, number> {
  const out = new Map<string, number>()
  let running = snapshot.account.balance
  const closed = closedTrades(snapshot)
  for (let i = closed.length - 1; i >= 0; i--) {
    running -= bookedAmount(closed[i])
    out.set(closed[i].id, running)
  }
  return out
}

/** What a closed trade moved the balance by: its realised P&L at the rate the engine booked it at
 * (`closeRate`), or as it stands where the close had none -- unconverted, which is also how every
 * trade closed before the engine converted (2026-12-08) was booked. Exactly the engine's step, so
 * a balance walked back by it lands on the balance before the close. */
export function bookedAmount(trade: SimTrade): number {
  return (trade.realizedPnl ?? 0) * (trade.closeRate ?? 1)
}

/** A closed trade's realised P&L in the account currency: at the rate the engine booked it at
 * (`closeRate`). A trade closed with no rate, or before the engine converted, falls back on what
 * its own close says: the account IS the quote (1:1), IS the base (at the close price), or the
 * ticker names no currency (the engine books it in the account's). A cross has no rate of its own
 * at the time it closed, so it gets none -- the open-trade rule (metrics.ts) borrows a held quote,
 * which is a rate for NOW, not for then. */
export function realisedInAccount(trade: SimTrade, account: Pick<SimAccount, 'currency'>): number | null {
  if (trade.realizedPnl === null) return null
  if (trade.closeRate !== undefined && trade.closeRate !== null) return trade.realizedPnl * trade.closeRate
  const pair = pairCurrencies(trade.symbol)
  if (!pair || pair.quote === account.currency) return trade.realizedPnl
  if (pair.base === account.currency && trade.closePrice !== null && trade.closePrice > 0) {
    return trade.realizedPnl / trade.closePrice
  }
  return null
}

/** A closed trade's realised P&L as a percentage of the balance it was realised against, or null
 * where it does not convert (see `realisedInAccount`). */
export function closedShareOfBalance(trade: SimTrade, before: number | undefined, account: Pick<SimAccount, 'currency'>): number | null {
  const amount = realisedInAccount(trade, account)
  if (amount === null || before === undefined || !(before > 0)) return null
  return (amount / before) * 100
}

/** The price a closed trade moved in its favour, in pips (null off the pip instruments). */
export function closedMove(trade: SimTrade): number | null {
  if (trade.closePrice === null) return null
  return trade.side === 'buy' ? trade.closePrice - trade.entryPrice : trade.entryPrice - trade.closePrice
}

/** The balance at each instant of `times` (ascending): today's balance less every close after
 * it. A trade closing exactly at an instant has closed by it. */
export function balanceSeries(snapshot: Pick<SimSnapshot, 'trades' | 'account'>, times: readonly number[]): number[] {
  const closed = closedTrades(snapshot)
  const out = new Array<number>(times.length)
  let running = snapshot.account.balance
  let j = closed.length - 1
  for (let i = times.length - 1; i >= 0; i--) {
    while (j >= 0 && (closed[j].closedAt as number) > times[i]) {
      running -= bookedAmount(closed[j])
      j--
    }
    out[i] = running
  }
  return out
}

/** Whether a trade was open at instant `t`: filled at or before it, not closed by it. */
export function openAt(trade: SimTrade, t: number): boolean {
  return trade.openedAt <= t && (trade.closedAt === null || trade.closedAt > t)
}

/** A trade's worth at a mark: the move times the units, in the quote currency. */
export function markToMarket(trade: SimTrade, mark: number): number {
  return (trade.side === 'buy' ? mark - trade.entryPrice : trade.entryPrice - mark) * trade.units
}

/** `markToMarket` in the account currency, as the engine converts an open trade: 1:1 when the
 * account is the quote (or the ticker names no currency), over the mark itself when it is the
 * base. A cross needs another pair's price at that instant, which a past mark does not carry, so
 * it is left unconverted -- the one approximation left in a past equity figure. */
export function markInAccount(trade: SimTrade, mark: number, currency: string): number {
  const amount = markToMarket(trade, mark)
  const pair = pairCurrencies(trade.symbol)
  if (pair && pair.quote !== currency && pair.base === currency && mark > 0) return amount / mark
  return amount
}

/** Where an instrument stood at an instant: the close of the last bar that had closed by then,
 * or null when none had. */
export type MarkAt = (symbol: string, t: number) => number | null

interface EquityPoint {
  equity: number
  /** Open trades at that instant with no bar to mark them by, counted at their entry. */
  unmarked: number
}

/** Equity at each instant of `times` (ascending), from the balance then and the open trades
 * marked by `markAt`. */
export function equitySeries(
  snapshot: Pick<SimSnapshot, 'trades' | 'account'>,
  times: readonly number[],
  markAt: MarkAt
): EquityPoint[] {
  const balances = balanceSeries(snapshot, times)
  return times.map((t, i) => {
    let equity = balances[i]
    let unmarked = 0
    for (const trade of snapshot.trades) {
      if (!openAt(trade, t)) continue
      const mark = markAt(trade.symbol, t)
      if (mark === null) unmarked += 1
      else equity += markInAccount(trade, mark, snapshot.account.currency)
    }
    return { equity, unmarked }
  })
}
