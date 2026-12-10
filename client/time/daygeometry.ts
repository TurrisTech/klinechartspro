import type { DayGeometry, TradingWeek } from '../../src'
import type { MarketHours } from './markethours'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const WEEK_SECONDS = 7 * 86_400

/** Seconds after local midnight of an 'HH:MM' / 'HH:MM:SS' reading. */
function secondsOf(time: string): number {
  const [h = 0, m = 0, s = 0] = time.split(':').map(Number)
  return h * 3600 + m * 60 + s
}

/** The day geometry a schedule's candle grid describes -- a port of wmarkettypes'
 * `day_geometry`, which is where the rule lives: continuous (a session spanning the whole
 * week) is (0, +24) on every day; otherwise the anchor is the hour containing the earliest
 * session open (past noon reads as the evening before), and the day closes at the latest
 * session close rounded up to the hour, or a whole day after the open when the two coincide.
 * Read off the grid (`sessions`), never `trading`. Null for a schedule with no sessions. */
export function dayGeometryOf(hours: MarketHours | null | undefined): DayGeometry | null {
  const sessions = hours?.sessions ?? []
  if (sessions.length === 0) return null
  const continuous = sessions.some((session) => {
    const open = DAYS.indexOf(session.openDay) * 86_400 + secondsOf(session.openTime)
    const close = DAYS.indexOf(session.closeDay) * 86_400 + secondsOf(session.closeTime)
    return (((close - open) % WEEK_SECONDS) + WEEK_SECONDS) % WEEK_SECONDS === 0
  })
  if (continuous) return { openOffset: 0, closeOffset: 24, everyDayTrades: true }
  const opens = Math.min(...sessions.map((session) => secondsOf(session.openTime)))
  const closes = Math.max(...sessions.map((session) => secondsOf(session.closeTime)))
  const anchor = Math.floor(opens / 3600)
  const openOffset = anchor >= 12 ? anchor - 24 : anchor
  if (opens === closes) return { openOffset, closeOffset: openOffset + 24, everyDayTrades: false }
  return { openOffset, closeOffset: Math.ceil(closes / 3600), everyDayTrades: false }
}

/** The week an instrument's ROWS count in -- a port of wmarkettypes' `MarketHours.trading_hours`:
 * the schedule's `trading` block where it carries one, its own sessions otherwise. The other
 * half of the split `dayGeometryOf` reads the grid half of: `dayGeometryOf` says where a candle
 * may open, this says which rows go into it (`MarketHours.is_open`, the filter every
 * server-side fold applies -- `aggregate_ohlcv`'s `market_open_mask`).
 *
 * The two coincide for forex and crypto, and differ everywhere else this store has: a US
 * equity's grid is anchored at 09:00 while its sessions open at 09:30, with no `trading` block
 * at all (the half hour is in the sessions, which the geometry floors away); the lira crosses
 * trade 02:00-11:00 New York on New York's FX grid since 2025-08-11 and traded the whole grid
 * before (`before`, wmarkettypes' `trading_before`), and the metals stop for an hour at 17:00.
 * Null for a schedule with no sessions, or one naming a day this port cannot read -- a filter
 * built on a guess drops real rows. */
export function tradingWeekOf(hours: MarketHours | null | undefined): TradingWeek | null {
  if (!hours) return null
  const current = plainWeek(hours.trading ?? hours)
  if (!current) return null
  const history = hours.tradingBefore ?? []
  if (history.length === 0) return current
  // wmarkettypes' `trading_before`: each era in force before its `until`, a null week meaning the
  // grid. Every era must read, in order, on an explicit offset -- a filter built on a guess (or on
  // the browser's own clock) drops real rows.
  const before: NonNullable<TradingWeek['before']> = []
  for (const era of history) {
    const until = /(Z|[+-]\d\d:\d\d)$/.test(era.until) ? Date.parse(era.until) : Number.NaN
    const week = plainWeek(era.trading ?? hours)
    if (!Number.isFinite(until) || !week) return null
    if (before.length > 0 && until <= before[before.length - 1].until) return null
    before.push({ until, ...week })
  }
  return { ...current, before }
}

/** One plain week -- `timezone` and `sessions`, nothing nested -- or null if this port cannot read it. */
function plainWeek(week: MarketHours): TradingWeek | null {
  const sessions = week.sessions ?? []
  if (!week.timezone || sessions.length === 0) return null
  if (sessions.some((s) => !DAYS.includes(s.openDay) || !DAYS.includes(s.closeDay))) return null
  return {
    timezone: week.timezone,
    sessions: sessions.map(({ openDay, openTime, closeDay, closeTime }) => ({ openDay, openTime, closeDay, closeTime }))
  }
}
