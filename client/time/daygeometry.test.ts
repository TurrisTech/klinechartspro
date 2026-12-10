import { describe, expect, test } from 'bun:test'

import { dayGeometryOf, tradingWeekOf } from './daygeometry'

const session = (openDay: string, openTime: string, closeDay: string, closeTime: string) => ({
  openDay,
  openTime,
  closeDay,
  closeTime
})

// The three answers wmarkettypes' `day_geometry` gives for the schedules the store holds.
describe('dayGeometryOf', () => {
  test('forex: one Sunday-17:00-to-Friday-17:00 span', () => {
    const hours = { timezone: 'America/New_York', sessions: [session('sun', '17:00', 'fri', '17:00')] }
    expect(dayGeometryOf(hours)).toEqual({ openOffset: -7, closeOffset: 17, everyDayTrades: false })
  })

  test('crypto: a span covering the whole week', () => {
    const hours = { timezone: 'UTC', sessions: [session('mon', '00:00', 'mon', '00:00')] }
    expect(dayGeometryOf(hours)).toEqual({ openOffset: 0, closeOffset: 24, everyDayTrades: true })
  })

  test('US equities: five 09:30-16:00 days anchor on 09:00', () => {
    const days = ['mon', 'tue', 'wed', 'thu', 'fri']
    const hours = { timezone: 'America/New_York', sessions: days.map((d) => session(d, '09:30', d, '16:00')) }
    expect(dayGeometryOf(hours)).toEqual({ openOffset: 9, closeOffset: 16, everyDayTrades: false })
  })

  test('a close past the hour rounds up', () => {
    const hours = { timezone: 'America/New_York', sessions: [session('mon', '09:30', 'mon', '16:15')] }
    expect(dayGeometryOf(hours)?.closeOffset).toBe(17)
  })

  test('no schedule, no geometry', () => {
    expect(dayGeometryOf(undefined)).toBeNull()
    expect(dayGeometryOf({ timezone: 'UTC', sessions: [] })).toBeNull()
  })
})

// wmarkettypes' `trading_hours`: the schedule's `trading` block where it has one, its own sessions
// otherwise -- never the grid's geometry, which floors a 09:30 open to 09:00.
describe('tradingWeekOf', () => {
  const fxGrid = [session('sun', '17:00', 'fri', '17:00')]

  test('a US equity trades its own sessions: 09:30, not the 09:00 its grid anchors on', () => {
    const days = ['mon', 'tue', 'wed', 'thu', 'fri']
    const hours = { timezone: 'America/New_York', sessions: days.map((d) => session(d, '09:30', d, '16:00')), trading: null }
    expect(tradingWeekOf(hours)).toEqual({ timezone: 'America/New_York', sessions: hours.sessions })
  })

  test('a lira cross trades its `trading` block, on its own clock', () => {
    const trading = { timezone: 'Europe/Istanbul', sessions: [session('mon', '09:00', 'mon', '18:00')] }
    expect(tradingWeekOf({ timezone: 'America/New_York', sessions: fxGrid, trading })).toEqual(trading)
    // The grid is still the FX week: the two questions have two answers.
    expect(dayGeometryOf({ timezone: 'America/New_York', sessions: fxGrid, trading })).toEqual({ openOffset: -7, closeOffset: 17, everyDayTrades: false })
  })

  test('no schedule, or one this port cannot read, is no trading week -- never a guess', () => {
    expect(tradingWeekOf(undefined)).toBeNull()
    expect(tradingWeekOf({ timezone: 'UTC', sessions: [] })).toBeNull()
    expect(tradingWeekOf({ timezone: 'UTC', sessions: [session('monday', '00:00', 'mon', '00:00')] })).toBeNull()
    expect(tradingWeekOf({ timezone: 'America/New_York', sessions: fxGrid, trading: { timezone: 'UTC', sessions: [] } })).toBeNull()
  })

  // wmarkettypes' `trading_before`: the lira crosses traded their whole grid until the week of
  // 2025-08-11 and a New York session since (wmarketdata migration 0016).
  const newYork = { timezone: 'America/New_York', sessions: ['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => session(d, '02:00', d, '11:00')) }
  const until = Date.UTC(2025, 7, 10, 21)

  test('a dated week carries its history, a null era resolved to the grid', () => {
    const hours = { timezone: 'America/New_York', sessions: fxGrid, trading: newYork, tradingBefore: [{ until: '2025-08-10T21:00:00Z', trading: null }] }
    expect(tradingWeekOf(hours)).toEqual({ ...newYork, before: [{ until, timezone: 'America/New_York', sessions: fxGrid }] })
    // The grid has no history: the geometry is the FX week's on both sides.
    expect(dayGeometryOf(hours)).toEqual({ openOffset: -7, closeOffset: 17, everyDayTrades: false })
  })

  test("an era's own week is kept, and a week that stopped narrowing is the grid now", () => {
    const istanbul = { timezone: 'Europe/Istanbul', sessions: [session('mon', '09:00', 'mon', '18:00')] }
    const ended = { timezone: 'America/New_York', sessions: fxGrid, trading: null, tradingBefore: [{ until: '2025-08-10T17:00:00-04:00', trading: istanbul }] }
    expect(tradingWeekOf(ended)).toEqual({ timezone: 'America/New_York', sessions: fxGrid, before: [{ until, ...istanbul }] })
  })

  test('an empty or null history is no history', () => {
    for (const tradingBefore of [null, []]) {
      expect(tradingWeekOf({ timezone: 'America/New_York', sessions: fxGrid, trading: newYork, tradingBefore })).toEqual(newYork)
    }
  })

  test('a history this port cannot read is no trading week -- never a guess', () => {
    const base = { timezone: 'America/New_York', sessions: fxGrid, trading: newYork }
    expect(tradingWeekOf({ ...base, tradingBefore: [{ until: 'not a date', trading: null }] })).toBeNull()
    // A naive instant would be read on whatever clock the browser keeps.
    expect(tradingWeekOf({ ...base, tradingBefore: [{ until: '2025-08-10T21:00:00', trading: null }] })).toBeNull()
    expect(tradingWeekOf({ ...base, tradingBefore: [{ until: '2025-08-10T21:00:00Z', trading: { timezone: 'UTC', sessions: [] } }] })).toBeNull()
    // Out of order, an era would cover a negative span.
    const late = { until: '2026-01-04T22:00:00Z', trading: null }
    expect(tradingWeekOf({ ...base, tradingBefore: [late, { until: '2025-08-10T21:00:00Z', trading: null }] })).toBeNull()
  })
})
