// PURE. Interval algebra and candle-boundary math for the replay, mirroring wmarkettypes'
// `Interval` (get_interval_start / get_interval_end / get_next_interval_start /
// is_market_open) on the instrument's wall clock. No DOM, no chart, no network.
//
// Parity with the server is asserted by `timeframes.test.ts` against
// `fixtures/boundaries.json`, generated from wmarkettypes itself (wdashboard-server
// tests/sim/fixtures/gen_boundaries.py): every open, close and next-open the replay
// computes must be the one `/getbars` labels a candle with, on both backends, or the chart
// drops the bar.
//
// The rules (workspace CLAUDE.md, "Candle boundary rules"): 17:00 in the instrument's own
// timezone is the anchor; candles are half-open; a daily candle opens 17:00 the evening before
// its session and closes 17:00; a week opens Sunday 17:00 and closes Friday 17:00; a month
// opens 17:00 the evening before its FIRST MARKET DAY; a market day is a weekday; a candle's
// close is not the next candle's open (the weekend belongs to neither).

// The pure module rather than the '../../src' barrel: this module is pure, and the barrel loads
// klinecharts, which reads `window` at import.
import { zoneReading } from '../../src/utils/wallclock'
import { type IntervalSpec, isIntraday, nominalMs, parseInterval, unitMs } from './intervals'

/** Daily-and-coarser bars are dated on the wire by their canonical date (00:00 of the session
 * in the instrument's own zone). For the FX week that is open + 7h. (`services/wiredate.py`.)
 *
 * **This constant is the forex value**, and `toWireDate` below is its unparameterised form --
 * correct for every OANDA instrument and wrong for the others: a crypto day is already dated by
 * its open (0h) and a US equity day opens 9h into its date (-9h). `scheduleWireShift` is the
 * schedule-aware form, and what a `CandleGrid`'s `toWire`/`fromWire` and the tile fold use;
 * `toWireDate` is left for the tests' FX fixtures. */
const SESSION_DATE_OFFSET_MS = 7 * 3_600_000

export function sessionDated(code: string): boolean {
  return !isIntraday(code)
}

export function toWireDate(code: string, openMs: number): number {
  return sessionDated(code) ? openMs + SESSION_DATE_OFFSET_MS : openMs
}

// --- the wall clock ---------------------------------------------------------------------------

const MARKET_TZ = 'America/New_York'
const SESSION_ANCHOR_HOUR = 17
const HOUR = 3_600_000
const DAY = 86_400_000
const SESSION_SHIFT = (24 - SESSION_ANCHOR_HOUR) * HOUR // 7h: wall + 7h floors to the session date
const SESSION_CLOSE = SESSION_ANCHOR_HOUR * HOUR

/** An instant as a "naive wall-clock" number: the wall-clock reading re-encoded as if it were
 * UTC (`Date.UTC(y, m, d, h, mi, s)` + the sub-second part), which is what makes floor/day
 * arithmetic on it plain integer arithmetic -- the same trick wmarkettypes' `to_wall_clock`
 * plays with a naive pandas Timestamp. Exact to the millisecond at every instant, uncached: not
 * the library's `zoneOffsetMinutes` (src/indicators/sessions.ts), which is whole minutes resolved
 * per quarter hour -- the same wherever a zone's offset is whole minutes, but a boundary here
 * must be the server's to the millisecond (src/utils/wallclock.ts says where the two part). */
export function toWall(ms: number, tz: string = MARKET_TZ): number {
  return zoneReading(tz, ms) + (((ms % 1000) + 1000) % 1000)
}

/** The zone's offset (ms east of UTC) in force at an instant. */
function offsetAt(ms: number, tz: string): number {
  return toWall(ms, tz) - ms
}

/** The instant a naive wall-clock reading names. On a repeated hour (fall-back) the EARLIER
 * reading; on a skipped hour (spring-forward) the next wall time that exists -- both as
 * wmarkettypes' `from_wall_clock` resolves them, so a boundary computed here lands where the
 * server's does. */
export function fromWall(wall: number, tz: string = MARKET_TZ): number {
  // The two offsets that could apply are the ones in force a day either side.
  const before = offsetAt(wall - DAY, tz)
  const after = offsetAt(wall + DAY, tz)
  const candidates = [wall - before, wall - after]
  const valid = candidates.filter((ms) => toWall(ms, tz) === wall)
  if (valid.length > 0) return Math.min(...valid)
  // Skipped hour: the later offset shifts it onto a wall time that exists.
  return wall - before
}

// --- session-date helpers (naive wall clock) ---------------------------------------------------

function floorDay(wall: number): number {
  return Math.floor(wall / DAY) * DAY
}

/** Midnight of the session date: the day whose 17:00 close ends this session. */
function sessionDate(wall: number): number {
  return floorDay(wall + SESSION_SHIFT)
}

function sessionOpen(sessionDay: number): number {
  return sessionDay - SESSION_SHIFT
}

function sessionClose(sessionDay: number): number {
  return sessionDay + SESSION_CLOSE
}

/** 0 = Monday .. 6 = Sunday, of a naive day number. */
function weekday(day: number): number {
  return (((Math.floor(day / DAY) + 3) % 7) + 7) % 7 // 1970-01-01 was a Thursday (3)
}

function daysSinceEpoch(day: number): number {
  return Math.floor(day / DAY)
}

/** Weekdays since the epoch for a weekday `day` (Monday..Friday); mirrors wmarkettypes'
 * `timestamp_to_weekdays_since_epoch`. */
function weekdaysSinceEpoch(day: number): number {
  const days = daysSinceEpoch(day)
  // Align to a Monday: 1970-01-05 is day 4, a Monday.
  const since = days - 4
  const weeks = Math.floor(since / 7)
  const rem = since - weeks * 7
  return weeks * 5 + Math.min(rem, 4)
}

function weekdaysSinceEpochToDay(n: number): number {
  const weeks = Math.floor(n / 5)
  const rem = n - weeks * 5
  return (4 + weeks * 7 + rem) * DAY
}

function floorToWeekday(sessionDay: number): number {
  const wd = weekday(sessionDay)
  return wd >= 5 ? sessionDay - (wd - 4) * DAY : sessionDay
}

function weekMonday(sessionDay: number): number {
  return sessionDay - weekday(sessionDay) * DAY
}

function firstWeekdayOfMonth(year: number, month: number): number {
  let day = Date.UTC(year, month - 1, 1)
  const wd = weekday(day)
  if (wd >= 5) day += (7 - wd) * DAY
  return day
}

function lastWeekdayOfMonth(year: number, month: number): number {
  let day = Date.UTC(year, month, 1) - DAY
  const wd = weekday(day)
  if (wd >= 5) day -= (wd - 4) * DAY
  return day
}

function effectiveMonth(sessionDay: number): [number, number] {
  const date = new Date(sessionDay)
  let year = date.getUTCFullYear()
  let month = date.getUTCMonth() + 1
  if (sessionDay < firstWeekdayOfMonth(year, month)) {
    month -= 1
    if (month === 0) {
      year -= 1
      month = 12
    }
  }
  return [year, month]
}

function effectiveYear(sessionDay: number): number {
  let year = new Date(sessionDay).getUTCFullYear()
  if (sessionDay < firstWeekdayOfMonth(year, 1)) year -= 1
  return year
}

function unitStartForSessionDate(iv: IntervalSpec, sessionDay: number, number: number): number {
  switch (iv.unit) {
    case 'D': {
      const n = weekdaysSinceEpoch(floorToWeekday(sessionDay))
      return sessionOpen(weekdaysSinceEpochToDay(n - (n % number)))
    }
    case 'W': {
      let monday = weekMonday(sessionDay)
      if (number > 1) {
        const weeks = Math.floor(daysSinceEpoch(monday) / 7)
        monday -= 7 * (weeks % number) * DAY
      }
      return sessionOpen(monday)
    }
    case 'M': {
      const [year, month] = effectiveMonth(sessionDay)
      let index = year * 12 + (month - 1)
      index -= index % number
      return sessionOpen(firstWeekdayOfMonth(Math.floor(index / 12), (index % 12) + 1))
    }
    case 'Y': {
      let year = effectiveYear(sessionDay)
      year -= year % number
      return sessionOpen(firstWeekdayOfMonth(year, 1))
    }
    default:
      throw new Error(`not a session-date unit: ${iv.unit}`)
  }
}

// --- the public boundary functions --------------------------------------------------------

/** Open of the candle containing `ms` -- a floor: inside the closed window, the candle that
 * most recently opened. */
export function intervalStart(code: string, ms: number, tz: string = MARKET_TZ): number {
  const iv = parseInterval(code)
  if (iv.unit === 'D' || iv.unit === 'W' || iv.unit === 'M' || iv.unit === 'Y') {
    const day = sessionDate(toWall(ms, tz))
    return fromWall(unitStartForSessionDate(iv, day, iv.number), tz)
  }
  // Single-unit floor on the wall clock by absolute subtraction: the wall reading is floored
  // to the unit and the same delta taken off the instant, so the second reading of a repeated
  // hour stays distinct from the first (a 1h grid really is regular in absolute time).
  const wall = toWall(ms, tz)
  const len = unitMs(iv.unit)
  const start = ms - (wall - Math.floor(wall / len) * len)
  if (iv.number === 1) return start
  if (iv.unit === 's' || iv.unit === 'm') {
    const wallStart = toWall(start, tz)
    const within = iv.unit === 's' ? Math.floor(wallStart / 1000) % 60 : Math.floor(wallStart / 60_000) % 60
    return start - (within % iv.number) * len
  }
  // Hours: anchored so a candle always opens at 17:00 wall clock. Step back on the naive wall
  // clock and re-localize, so the grid is DST-safe in both directions.
  const wallStart = toWall(start, tz)
  const hour = Math.floor(wallStart / HOUR) % 24
  const past = (((hour - SESSION_ANCHOR_HOUR) % iv.number) + iv.number) % iv.number
  return fromWall(wallStart - past * HOUR, tz)
}

/** The next instant strictly after `ms` at which the zone's wall clock reads 17:00 -- the
 * session anchor every daily-and-coarser candle opens and closes on.
 *
 * This is the coarsest true statement about when a daily, weekly, monthly or yearly book can
 * change: every such boundary is a 17:00, so nothing that keys off one can move between two
 * consecutive returns of this. Not every 17:00 IS a boundary (Saturday's is not), so it errs
 * towards asking again, never towards missing a change -- which is the direction a cache
 * validity horizon has to err in. */
export function nextSessionAnchor(ms: number, tz: string = MARKET_TZ): number {
  const wall = toWall(ms, tz)
  const anchor = floorDay(wall) + SESSION_ANCHOR_HOUR * HOUR
  return fromWall(anchor > wall ? anchor : anchor + DAY, tz)
}

/** Is the 24/5 FX week open at `ms` on the zone's wall clock? Friday from 17:00, all
 * Saturday and Sunday before 17:00 are closed. */
export function isMarketOpen(ms: number, tz: string = MARKET_TZ): boolean {
  const wall = toWall(ms, tz)
  const wd = weekday(floorDay(wall))
  const hour = Math.floor((wall - floorDay(wall)) / HOUR)
  if (wd === 4 && hour >= SESSION_ANCHOR_HOUR) return false
  if (wd === 5) return false
  if (wd === 6 && hour < SESSION_ANCHOR_HOUR) return false
  return true
}

function previousIntradayStart(code: string, start: number, tz: string, day: DayGeometry): number {
  return scheduleIntervalStart(code, start - 1, tz, day)
}

/** The next open on `day`'s OWN intraday grid after the open `start`, closed window or not.
 *
 * The grid is the schedule's: until 2026-10-29 this floored on the FX week's (17:00-anchored)
 * `intervalStart` whatever schedule was being walked. That is the same grid for every hourly
 * length dividing 8 (17 and 9 are 8 apart), so 2h/4h/8h on New York equities were right -- they
 * are what `fixtures/boundaries.json` pins -- but 3h and 6h stepped onto the FX grid (from 09:00
 * the next 3h open came out 11:00, wmarkettypes says 12:00) and 12h never stepped onto the equity
 * session at all (the FX grid's 05:00 and 17:00 both fall in its overnight), so the walk in
 * `scheduleNextIntervalStart` never returned. */
function nextIntradayStart(code: string, start: number, tz: string, day: DayGeometry = FX_DAY): number {
  const delta = nominalMs(code)
  const stepped = start + delta
  let candidate = scheduleIntervalStart(code, stepped, tz, day)
  if (candidate === stepped) return candidate
  if (candidate <= start) candidate = scheduleIntervalStart(code, fromWall(toWall(start, tz) + delta, tz), tz, day)
  if (candidate <= start) throw new Error(`no ${code} candle opens after ${start}`)
  let previous = previousIntradayStart(code, candidate, tz, day)
  while (previous > start) {
    candidate = previous
    previous = previousIntradayStart(code, previous, tz, day)
  }
  return candidate
}

function shiftStart(iv: IntervalSpec, startWall: number, count: number): number {
  const day = sessionDate(startWall)
  switch (iv.unit) {
    case 'D': {
      const n = weekdaysSinceEpoch(day)
      return sessionOpen(weekdaysSinceEpochToDay(n + count * iv.number))
    }
    case 'W':
      return sessionOpen(day + 7 * count * iv.number * DAY)
    case 'M': {
      const date = new Date(day)
      const index = date.getUTCFullYear() * 12 + date.getUTCMonth() + count * iv.number
      return sessionOpen(firstWeekdayOfMonth(Math.floor(index / 12), (index % 12) + 1))
    }
    case 'Y':
      return sessionOpen(firstWeekdayOfMonth(new Date(day).getUTCFullYear() + count * iv.number, 1))
    default:
      throw new Error(`not a session-date unit: ${iv.unit}`)
  }
}

/** Open of the candle after the one containing `ms`; intraday candles that would open inside
 * the closed window are skipped (from Friday 16:00 the next 1h candle opens Sunday 17:00). */
export function nextIntervalStart(code: string, ms: number, tz: string = MARKET_TZ): number {
  const iv = parseInterval(code)
  let start = intervalStart(code, ms, tz)
  if (iv.unit === 'D' || iv.unit === 'W' || iv.unit === 'M' || iv.unit === 'Y') {
    return fromWall(shiftStart(iv, toWall(start, tz), 1), tz)
  }
  for (;;) {
    start = nextIntradayStart(code, start, tz, FX_DAY)
    if (isMarketOpen(start, tz)) return start
    start = lastStartBeforeReopening(code, start, tz, FX_DAY)
  }
}

/** Where a walk of `code`'s candles, at `shut` inside a closed window, resumes: the last of them
 * to open before the market reopens, so the next step is the first one after it does.
 *
 * Without it the walk stepped through the closed window a candle at a time -- 34,560 5s candles
 * from Friday's close to Sunday's FX open, 46,800 across an equity weekend, each a timezone
 * conversion or several: a quarter of a second per call, and a parity test over a few hundred of
 * them that outran bun's five-second limit under load. Nothing can open in between, so skipping
 * it changes no answer; the grid is still walked the same way on either side, across DST. */
function lastStartBeforeReopening(code: string, shut: number, tz: string, day: DayGeometry): number {
  const resume = scheduleIntervalStart(code, fromWall(reopening(toWall(shut, tz), day), tz) - 1, tz, day)
  return resume > shut ? resume : shut
}

/** Close of the candle containing `ms` -- exclusive, and NOT the next candle's open: a week
 * closes Friday 17:00, a month 17:00 on its last market day; intraday is open + length. */
export function intervalEnd(code: string, ms: number, tz: string = MARKET_TZ): number {
  const iv = parseInterval(code)
  const start = intervalStart(code, ms, tz)
  if (iv.unit === 's' || iv.unit === 'm' || iv.unit === 'h') return start + nominalMs(code)
  const day = sessionDate(toWall(start, tz))
  let last: number
  switch (iv.unit) {
    case 'D':
      last = weekdaysSinceEpochToDay(weekdaysSinceEpoch(day) + iv.number - 1)
      break
    case 'W':
      last = day + 7 * (iv.number - 1) * DAY + 4 * DAY
      break
    case 'M': {
      const date = new Date(day)
      const index = date.getUTCFullYear() * 12 + date.getUTCMonth() + iv.number - 1
      last = lastWeekdayOfMonth(Math.floor(index / 12), (index % 12) + 1)
      break
    }
    default:
      last = lastWeekdayOfMonth(new Date(day).getUTCFullYear() + iv.number - 1, 12)
  }
  return fromWall(sessionClose(last), tz)
}

/** The instant `count` whole `code` candles after `cursor` have completed: the close of the
 * candle containing the cursor (when it lies strictly inside one), then each following
 * candle's close -- computed on the boundary rules, never by adding a timedelta, so a step
 * out of a Friday evening lands on the Sunday session and a 1D step on the next market day. */
export function advanceTarget(code: string, cursor: number, count: number, tz: string = MARKET_TZ): number {
  let t = cursor
  for (let i = 0; i < count; i++) {
    const end = intervalEnd(code, t, tz)
    if (end > t && intervalStart(code, t, tz) <= t && isMarketOpen(t, tz)) t = end
    else t = intervalEnd(code, nextIntervalStart(code, t, tz), tz)
  }
  return t
}


// --- schedules ------------------------------------------------------------------------------
//
// Everything above is the FX week: 17:00 New York, shut from Friday 17:00 to Sunday 17:00.
// That is one of three schedules the store carries, and the boundary rules differ between
// them -- so anything folding one interval out of another has to be told which it is walking.
//
// It is told as **data, not as a name**. A schedule's day is two offsets from the midnight
// that dates a session, plus whether every calendar day is a market day, and every rule below
// is built from those three values (wmarkettypes' `DayGeometry`, published on each tile
// manifest). The three the store holds today:
//
//   forex       (-7, +17)  the day opens 17:00 the evening before its date, closes 17:00 on it
//   crypto      ( 0, +24)  every day trades; the close IS the next open
//   equities    (+9, +16)  opens 09:00, closes 16:00 -- the overnight belongs to no candle
//
// The equity anchor is 09:00 while the market opens at 09:30, because the anchor is the hour
// containing the session open. The first candle of the day is a real candle carrying half an
// hour less data; an 09:30 anchor would put every later boundary on the half hour too.
//
// A market with another anchor needs no change here at all -- which is the point of carrying
// the geometry rather than a list of asset classes.

export interface DayGeometry {
  /** Hours from the midnight that dates a session to that day's open. */
  openOffset: number
  /** Hours from that midnight to the day's close. */
  closeOffset: number
  /** Whether every calendar day is a market day (a continuous market only). */
  everyDayTrades: boolean
}

export const FX_DAY: DayGeometry = {
  openOffset: SESSION_ANCHOR_HOUR - 24,
  closeOffset: SESSION_ANCHOR_HOUR,
  everyDayTrades: false
}
export const CONTINUOUS_DAY: DayGeometry = { openOffset: 0, closeOffset: 24, everyDayTrades: true }

/** The anchor hour the intraday grid runs on: 17, 0 or 9. */
function anchorHour(day: DayGeometry): number {
  return ((day.openOffset % 24) + 24) % 24
}

/** Does a day's close sit exactly on the next day's open? True for a whole-day market
 * (forex within its week, crypto always); false for a partial-day one, whose overnight
 * belongs to neither candle -- the FX weekend's rule applied nightly. */
function contiguous(day: DayGeometry): boolean {
  return day.closeOffset - day.openOffset >= 24
}

/** Midnight (naive wall clock) of the session date this instant belongs to. One expression
 * for every schedule: subtract the day's open offset and floor. An equity 08:00 lands on the
 * previous trading day, which has closed -- not on the one that has not opened. */
function sessionDateFor(wall: number, day: DayGeometry): number {
  return floorDay(wall - day.openOffset * HOUR)
}

function dayOpen(sessionDay: number, day: DayGeometry): number {
  return sessionDay + day.openOffset * HOUR
}

function dayClose(sessionDay: number, day: DayGeometry): number {
  return sessionDay + day.closeOffset * HOUR
}

/** The naive wall clock at which a market shut at `wall` next opens -- the BOUNDARY notion, as
 * `scheduleIsMarketOpen` has it: the open of the first weekday session after the one `wall`
 * belongs to. A session date never lies after its own open (`sessionDateFor`), so an instant
 * shut on a weekday is past that day's close and the next weekday's open is the answer, and one
 * shut over a weekend reopens on Monday's session -- Sunday 17:00 for the FX week. Only for an
 * instant that IS shut on a market that closes. */
function reopening(wall: number, day: DayGeometry): number {
  let next = sessionDateFor(wall, day) + DAY
  while (weekday(next) >= 5) next += DAY
  return dayOpen(next, day)
}

/** The session date that NAMES the bucket `sessionDay` falls in, for a market-day market.
 * `unitStartForSessionDate` answers with that bucket's FOREX open, so adding the FX offset
 * back off it leaves the midnight the bucket is named for -- the half of the answer that is
 * the same for every weekday market. The schedule's own open is then applied to it. */
function bucketSessionDay(iv: IntervalSpec, sessionDay: number): number {
  return unitStartForSessionDate(iv, sessionDay, iv.number) - FX_DAY.openOffset * HOUR
}

function unitStartFor(iv: IntervalSpec, sessionDay: number, day: DayGeometry): number {
  if (day.everyDayTrades) {
    switch (iv.unit) {
      case 'D':
        return sessionDay - (daysSinceEpoch(sessionDay) % iv.number) * DAY
      case 'W': {
        let monday = weekMonday(sessionDay)
        if (iv.number > 1) monday -= 7 * (Math.floor(daysSinceEpoch(monday) / 7) % iv.number) * DAY
        return monday
      }
      case 'M': {
        const at = new Date(sessionDay)
        let index = at.getUTCFullYear() * 12 + at.getUTCMonth()
        index -= index % iv.number
        return Date.UTC(Math.floor(index / 12), index % 12, 1)
      }
      default: {
        const year = new Date(sessionDay).getUTCFullYear()
        return Date.UTC(year - (year % iv.number), 0, 1)
      }
    }
  }
  // Market-day buckets -- shared by forex and equities, which differ only in where the day
  // opens within the date that names the bucket.
  return dayOpen(bucketSessionDay(iv, sessionDay), day)
}

function unitStepFor(iv: IntervalSpec, sessionDay: number, count: number, day: DayGeometry): number {
  if (day.everyDayTrades) {
    switch (iv.unit) {
      case 'D':
        return sessionDay + count * iv.number * DAY
      case 'W':
        return sessionDay + count * iv.number * 7 * DAY
      case 'M': {
        const at = new Date(sessionDay)
        const index = at.getUTCFullYear() * 12 + at.getUTCMonth() + count * iv.number
        return Date.UTC(Math.floor(index / 12), index % 12, 1)
      }
      default:
        return Date.UTC(new Date(sessionDay).getUTCFullYear() + count * iv.number, 0, 1)
    }
  }
  const stepped = shiftStart(iv, dayOpen(sessionDay, FX_DAY), count)
  return dayOpen(stepped - FX_DAY.openOffset * HOUR, day)
}

/** `intervalStart` under `day`. */
export function scheduleIntervalStart(code: string, ms: number, tz: string, day: DayGeometry): number {
  const iv = parseInterval(code)
  if (iv.unit === 'D' || iv.unit === 'W' || iv.unit === 'M' || iv.unit === 'Y') {
    return fromWall(unitStartFor(iv, sessionDateFor(toWall(ms, tz), day), day), tz)
  }
  const wall = toWall(ms, tz)
  const len = unitMs(iv.unit)
  const start = ms - (wall - Math.floor(wall / len) * len)
  if (iv.number === 1) return start
  if (iv.unit === 's' || iv.unit === 'm') {
    const wallStart = toWall(start, tz)
    const within = iv.unit === 's' ? Math.floor(wallStart / 1000) % 60 : Math.floor(wallStart / 60_000) % 60
    return start - (within % iv.number) * len
  }
  // Hours, anchored on the schedule's own open hour; stepped on the wall clock so the grid
  // is DST-safe in both directions.
  const wallStart = toWall(start, tz)
  const hour = Math.floor(wallStart / HOUR) % 24
  const past = (((hour - anchorHour(day)) % iv.number) + iv.number) % iv.number
  return fromWall(wallStart - past * HOUR, tz)
}

/** `intervalEnd` under `day`: the day's own close for a partial-day market, the next open
 * for a whole-day one. */
export function scheduleIntervalEnd(code: string, ms: number, tz: string, day: DayGeometry): number {
  const iv = parseInterval(code)
  const start = scheduleIntervalStart(code, ms, tz, day)
  if (iv.unit === 's' || iv.unit === 'm' || iv.unit === 'h') return start + nominalMs(code)
  if (day.everyDayTrades) {
    return fromWall(unitStepFor(iv, sessionDateFor(toWall(start, tz), day), 1, day), tz)
  }
  // Market-day units: the period's LAST market day, closed where this schedule's day closes.
  // Which day that is -- the last weekday of the month, Friday of the week -- is schedule
  // independent, so the FX path computes it and only the closing instant differs. Its answer
  // is that day's 17:00, and the instant before it is inside the day itself.
  const asFx = fromWall(dayOpen(sessionDateFor(toWall(start, tz), day), FX_DAY), tz)
  const lastDay = sessionDateFor(toWall(intervalEnd(code, asFx, tz), tz) - 1, FX_DAY)
  return fromWall(dayClose(lastDay, day), tz)
}

/** How far past its starting candle `scheduleNextIntervalStart` looks for the next open before it
 * gives up: longer than any closed window a weekday market has (the FX weekend is two days, an
 * equity one under three), so only a schedule the walk cannot meet at all reaches it. */
const NEXT_START_SEARCH_MS = 8 * DAY

/** `nextIntervalStart` under `day`.
 *
 * The walk always ends: it steps `day`'s own grid, every intraday grid opens at the day's anchor
 * (`scheduleIntervalStart` counts from it), and the anchor is the day's open -- so the first
 * weekday session after any instant holds an open. The search is bounded all the same, and
 * throws past `NEXT_START_SEARCH_MS`, as `nextIntradayStart` does on a grid that will not step:
 * an unbounded `for (;;)` here hung a tab for good (12h on NY equities, before the walk used
 * the schedule's own grid), where an error is reported and the caller carries on. */
export function scheduleNextIntervalStart(code: string, ms: number, tz: string, day: DayGeometry): number {
  if (day.everyDayTrades) return scheduleIntervalEnd(code, ms, tz, day)
  const iv = parseInterval(code)
  const start = scheduleIntervalStart(code, ms, tz, day)
  if (iv.unit === 'D' || iv.unit === 'W' || iv.unit === 'M' || iv.unit === 'Y') {
    return fromWall(unitStepFor(iv, sessionDateFor(toWall(start, tz), day), 1, day), tz)
  }
  let cursor = start
  while (cursor - start <= NEXT_START_SEARCH_MS) {
    cursor = nextIntradayStart(code, cursor, tz, day)
    if (scheduleIsMarketOpen(cursor, tz, day)) return cursor
    cursor = lastStartBeforeReopening(code, cursor, tz, day)
  }
  throw new Error(`no ${code} candle opens within ${NEXT_START_SEARCH_MS / DAY} days of ${new Date(start).toISOString()} on ${tz} (${day.openOffset}, ${day.closeOffset})`)
}

/** `isMarketOpen` under `day` -- the BOUNDARY notion, which is not the schedule's own: an
 * equity day is boundary-open from 09:00 because that is where its grid is anchored, while
 * the session (and therefore the rows) starts at 09:30. */
export function scheduleIsMarketOpen(ms: number, tz: string, day: DayGeometry): boolean {
  if (day.everyDayTrades) return true
  const wall = toWall(ms, tz)
  const sessionDay = sessionDateFor(wall, day)
  if (weekday(sessionDay) >= 5) return false
  if (contiguous(day)) return true
  return dayOpen(sessionDay, day) <= wall && wall < dayClose(sessionDay, day)
}

/** When an instrument trades, as `/instrument` states it (`client/daygeometry.ts`
 * `tradingWeekOf`): half-open spans of the repeating week on `timezone`'s wall clock. The same
 * shape as the library's `TradingWeek`, restated so this file keeps no imports. */
export interface TradingWeek {
  timezone: string
  sessions: ReadonlyArray<{ openDay: string; openTime: string; closeDay: string; closeTime: string }>
  /** Earlier weeks, oldest first, each in force before its `until` (epoch ms, exclusive);
   * `timezone`/`sessions` above are in force from the last `until` on (`MarketHours.trading_before`). */
  before?: ReadonlyArray<{
    until: number
    timezone: string
    sessions: ReadonlyArray<{ openDay: string; openTime: string; closeDay: string; closeTime: string }>
  }>
}

const WEEK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const WEEK = 7 * DAY

/** Milliseconds from Monday 00:00 of a session's day and time-of-day ('HH:MM[:SS]'). */
function weekPosition(dayName: string, time: string): number {
  const [h = 0, m = 0, sec = 0] = time.split(':').map(Number)
  return WEEK_DAYS.indexOf(dayName) * DAY + ((h * 60 + m) * 60 + sec) * 1000
}

/**
 * The FILTERING rule of a schedule -- wmarkettypes' `MarketHours.is_open` / `is_open_index`,
 * ported: does a row at `ms` count. Each instant is reduced to its place in the repeating week on
 * the trading week's own wall clock (where DST is handled) and tested against every
 * `[open, close)` span; a span whose close equals its open is the whole week.
 *
 * Not `scheduleIsMarketOpen`, which is the BOUNDARY rule (may a candle open here), and the two are
 * different questions wherever the trading week is not the grid: a US equity is boundary-open
 * from 09:00 and trades from 09:30; a lira cross trades 02:00-11:00 on New York's FX grid. A week
 * with a history (`before`) tests each row on the week in force at its instant. The spans are read
 * once, so the returned test costs one wall-clock conversion per row.
 */
export function tradingFilter(week: TradingWeek): (ms: number) => boolean {
  const history = week.before ?? []
  if (history.length === 0) return weekFilter(week)
  // A row counts by the week in force at its own instant: an era's `until` is exclusive to it.
  const eras = history.map((era) => ({ until: era.until, trades: weekFilter(era) }))
  const current = weekFilter(week)
  return (ms) => {
    for (const era of eras) if (ms < era.until) return era.trades(ms)
    return current(ms)
  }
}

function weekFilter(week: Omit<TradingWeek, 'before'>): (ms: number) => boolean {
  const spans = week.sessions.map((session) => {
    const open = weekPosition(session.openDay, session.openTime)
    const span = (((weekPosition(session.closeDay, session.closeTime) - open) % WEEK) + WEEK) % WEEK
    return { open, length: span === 0 ? WEEK : span }
  })
  const tz = week.timezone
  return (ms) => {
    // 1970-01-01 was a Thursday, three days after a Monday.
    const position = (((toWall(ms, tz) + 3 * DAY) % WEEK) + WEEK) % WEEK
    for (const { open, length } of spans) if ((((position - open) % WEEK) + WEEK) % WEEK < length) return true
    return false
  }
}

/** The wire offset for daily-and-coarser bars under `day`: the negation of its open offset,
 * so a bar's label is the midnight that dates its session. +7h forex, 0 crypto, -9h equities
 * -- `wdashboard_server/services/wiredate.py` computes the identical number. */
export function scheduleWireShift(code: string, day: DayGeometry): number {
  return sessionDated(code) ? -day.openOffset * HOUR : 0
}

// --- an instrument's grid ---------------------------------------------------------------------
//
// The replay asks every boundary question of ONE instrument at a time, so it carries that
// instrument's schedule as an object rather than a pair of loose arguments: a `CandleGrid` is the
// `schedule*` family above bound to one zone and one day geometry. Everything in client/replay
// that labels, floors, steps or dates a bar goes through one -- the session's for the instrument
// it walks, a pane's own for the instrument that pane shows. The unparameterised functions above
// are the forex week, and a coinbase replay walked on them would close its days at 17:00 New
// York and skip its weekends.

/** An instrument's candle schedule as `SymbolInfo` carries it (client/symbols.ts): its own zone
 * and the day geometry of its grid, resolved by the server from Postgres. */
export interface Schedule {
  timezone: string
  day: DayGeometry
  /** When its rows count (`SymbolInfo.tradingWeek`), where the grid does not say: a US equity's
   * 09:30 open under its 09:00 anchor, a lira cross's Istanbul day. Absent, `CandleGrid.isTrading`
   * falls back to the boundary rule -- the same answer only where the trading week is the grid
   * (forex and crypto without a `trading` block). */
  trading?: TradingWeek
}

/** The FX week on New York -- what every OANDA instrument resolves to. A value for tests and
 * parity checks, never a stand-in for an instrument whose schedule is unknown. */
export const FX_SCHEDULE: Schedule = { timezone: MARKET_TZ, day: FX_DAY }

/** The schedule a `SymbolInfo` carries, or null when the server resolved none for it. */
export function scheduleOf(
  symbol: { timezone?: string; dayGeometry?: DayGeometry; tradingWeek?: TradingWeek } | null | undefined
): Schedule | null {
  if (!symbol?.timezone || !symbol.dayGeometry) return null
  const schedule: Schedule = { timezone: symbol.timezone, day: symbol.dayGeometry }
  if (symbol.tradingWeek) schedule.trading = symbol.tradingWeek
  return schedule
}

/** Every boundary question the replay asks, on one instrument's schedule. */
export interface CandleGrid {
  readonly schedule: Schedule
  /** Open of the candle containing `ms` (a floor). */
  start(code: string, ms: number): number
  /** Close of the candle containing `ms`: exclusive, and not the next open across a gap. */
  end(code: string, ms: number): number
  /** Open of the candle after the one containing `ms`, skipping the closed window. */
  nextStart(code: string, ms: number): number
  /** The BOUNDARY notion of open: may a candle open here. */
  isOpen(ms: number): boolean
  /** The FILTERING notion: is the instrument trading at `ms`, so that a row there counts in a
   * fold of rows (`tradingFilter` on the schedule's trading week; `isOpen` without one). */
  isTrading(ms: number): boolean
  /** A bar's wire label from its open (daily-and-coarser are dated by session). */
  toWire(code: string, openMs: number): number
  /** A bar's open from its wire label. */
  fromWire(code: string, wireMs: number): number
  /** Where `count` whole `code` candles after `cursor` have completed (see `advanceTarget`). */
  advanceTarget(code: string, cursor: number, count: number): number
  /** The next instant strictly after `ms` at which the wall clock reads the hour this
   * schedule's day closes at -- on EVERY calendar day, weekends included. `nextSessionAnchor`
   * generalised: 17:00 New York for the FX week, 00:00 UTC for crypto, 16:00 New York for US
   * equities. The coarsest true statement about when anything daily-or-coarser can change, and
   * it errs towards asking again (not every such instant is a close), never towards missing one. */
  nextDayAnchor(ms: number): number
}

export function gridOf(schedule: Schedule): CandleGrid {
  const { timezone: tz, day } = schedule
  const start = (code: string, ms: number): number => scheduleIntervalStart(code, ms, tz, day)
  const end = (code: string, ms: number): number => scheduleIntervalEnd(code, ms, tz, day)
  const nextStart = (code: string, ms: number): number => scheduleNextIntervalStart(code, ms, tz, day)
  const isOpen = (ms: number): boolean => scheduleIsMarketOpen(ms, tz, day)
  const isTrading = schedule.trading ? tradingFilter(schedule.trading) : isOpen
  return {
    schedule,
    start,
    end,
    nextStart,
    isOpen,
    isTrading,
    nextDayAnchor(ms) {
      const wall = toWall(ms, tz)
      const anchor = floorDay(wall) + ((((day.closeOffset % 24) + 24) % 24) * HOUR)
      return fromWall(anchor > wall ? anchor : anchor + DAY, tz)
    },
    toWire: (code, openMs) => openMs + scheduleWireShift(code, day),
    fromWire: (code, wireMs) => wireMs - scheduleWireShift(code, day),
    // `advanceTarget`'s rule on this schedule: from inside an open candle the first step is its
    // close; from a close, a gap or the closed window, the close of the next candle to open.
    advanceTarget(code, cursor, count) {
      let t = cursor
      for (let i = 0; i < count; i++) {
        const close = end(code, t)
        if (close > t && start(code, t) <= t && isOpen(t)) t = close
        else t = end(code, nextStart(code, t))
      }
      return t
    }
  }
}

/** The FX week's grid: the forex instruments' answer, and the parity reference. */
export const FX_GRID: CandleGrid = gridOf(FX_SCHEDULE)

/** The grid of the instrument a `SymbolInfo` describes -- a pane's, say -- or null when the
 * server resolved no market hours for it. */
export function gridFor(
  symbol: { timezone?: string; dayGeometry?: DayGeometry; tradingWeek?: TradingWeek } | null | undefined
): CandleGrid | null {
  const schedule = scheduleOf(symbol)
  return schedule ? gridOf(schedule) : null
}
