import { cycleWindow } from "@/lib/billing";
import { dayLabel, roundPhp } from "@/lib/earnings";
import { energyRows, type AppDb } from "@/lib/repo";
import { zonedParts } from "@/lib/time";
import type { DataSource } from "@/lib/types";

const DAY_MS = 86_400_000;

export type GridImportSource = "deye" | "demo" | "bridge" | "unavailable";

export type GridImportPeriod = {
  startYmd: string;
  /** Inclusive last day. */
  endYmd: string;
  label: string;
  importKwh: number | null;
  costPhp: number | null;
  source: GridImportSource;
  complete: boolean;
  daysAvailable: number;
  daysTotal: number;
};

export type GridImportReport = {
  source: DataSource;
  tariffPhp: number;
  previousCycle: GridImportPeriod;
  previousMonth: GridImportPeriod & { period: string };
  months: Record<string, GridImportPeriod>;
};

export function shiftDate(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function eachDate(start: string, endInclusive: string): string[] {
  const result: string[] = [];
  for (let day = start; day <= endInclusive; day = shiftDate(day, 1)) result.push(day);
  return result;
}

function nextMonth(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
}

function previousMonthKey(period: string): string {
  return shiftDate(`${period}-01`, -1).slice(0, 10).slice(0, 7);
}

export function previousCycleWindow(now: number, timeZone: string, startDay: number) {
  const current = cycleWindow(now, timeZone, startDay);
  const previous = cycleWindow(current.startTs - 1, timeZone, startDay);
  return {
    startYmd: previous.startYmd,
    endYmd: shiftDate(current.startYmd, -1),
  };
}

function rangeLabel(start: string, end: string): string {
  const from = start.slice(0, 4) !== end.slice(0, 4) ? `${dayLabel(start)}, ${start.slice(0, 4)}` : dayLabel(start);
  return `${from} – ${dayLabel(end)}, ${end.slice(0, 4)}`;
}

function roundKwh(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

export function saveDeyeHistoryImport(
  db: AppDb,
  grain: "day" | "month",
  period: string,
  importKwh: number | undefined,
): void {
  if (importKwh == null || !Number.isFinite(importKwh) || importKwh < 0) return;
  db.prepare(
    `INSERT INTO deye_history_imports (period, grain, import_kwh) VALUES (?, ?, ?)
     ON CONFLICT(period, grain) DO UPDATE SET import_kwh = excluded.import_kwh`,
  ).run(period, grain, importKwh);
}

export function buildGridImportReport(
  db: AppDb,
  input: { source: DataSource; now: number; timeZone: string; cycleStartDay: number; tariffPhp: number; monthPeriods?: string[] },
): GridImportReport {
  const { source, now, timeZone } = input;
  const tariffPhp = Math.max(0, input.tariffPhp);
  const today = zonedParts(now, timeZone).ymd;
  const days = new Map<string, number>();
  const months = new Map<string, number>();

  if (source === "deye") {
    const rows = db.prepare("SELECT period, grain, import_kwh AS importKwh FROM deye_history_imports").all() as {
      period: string;
      grain: "day" | "month";
      importKwh: number;
    }[];
    for (const row of rows) (row.grain === "day" ? days : months).set(row.period, row.importKwh);
  } else {
    for (const row of energyRows(db, source, "day", "0000-01-01")) days.set(row.period, row.importKwh);
    for (const row of energyRows(db, source, "month", "0000-01")) months.set(row.period, row.importKwh);
  }

  const make = (
    startYmd: string,
    endYmd: string,
    value: number | null,
    daysAvailable: number,
    daysTotal: number,
    complete: boolean,
  ): GridImportPeriod => {
    const kwh = value == null ? null : roundKwh(value);
    return {
      startYmd,
      endYmd,
      label: rangeLabel(startYmd, endYmd),
      importKwh: kwh,
      costPhp: kwh == null ? null : roundPhp(kwh * tariffPhp),
      source: kwh == null ? "unavailable" : source,
      complete: kwh != null && complete,
      daysAvailable,
      daysTotal,
    };
  };

  const summarize = (startYmd: string, endYmd: string): GridImportPeriod => {
    const all = eachDate(startYmd, endYmd);
    const needed = all.filter((day) => day <= today);
    let total = 0;
    let available = 0;
    for (const day of needed) {
      const value = days.get(day);
      if (value != null) {
        total += value;
        available += 1;
      }
    }
    if (available === needed.length && needed.length > 0) {
      return make(startYmd, endYmd, total, available, needed.length, true);
    }

    // Derive a missing segment of a completed month from Deye's monthly total
    // when every other day of that month is available.
    let derivedTotal = 0;
    let derivedAvailable = 0;
    let derivedComplete = needed.length > 0;
    const segments = new Map<string, string[]>();
    for (const day of needed) {
      const key = day.slice(0, 7);
      const segment = segments.get(key) ?? [];
      segment.push(day);
      segments.set(key, segment);
    }
    for (const [month, segment] of segments) {
      const present = segment.filter((day) => days.has(day));
      if (present.length === segment.length) {
        for (const day of segment) derivedTotal += days.get(day)!;
        derivedAvailable += segment.length;
        continue;
      }
      const monthEnd = shiftDate(`${nextMonth(month)}-01`, -1);
      const monthly = months.get(month);
      const outside = eachDate(`${month}-01`, monthEnd).filter((day) => !segment.includes(day));
      if (monthly != null && monthEnd < today && outside.every((day) => days.has(day))) {
        const remainder = monthly - outside.reduce((sum, day) => sum + days.get(day)!, 0);
        if (remainder >= -0.2) {
          derivedTotal += Math.max(0, remainder);
          derivedAvailable += segment.length;
          continue;
        }
      }
      derivedComplete = false;
      for (const day of present) derivedTotal += days.get(day)!;
      derivedAvailable += present.length;
    }
    if (derivedComplete) return make(startYmd, endYmd, derivedTotal, derivedAvailable, needed.length, true);
    return make(startYmd, endYmd, available > 0 ? total : null, available, needed.length, false);
  };

  const calendar = (period: string): GridImportPeriod => {
    const start = `${period}-01`;
    const end = shiftDate(`${nextMonth(period)}-01`, -1);
    const monthly = months.get(period);
    if (monthly != null) {
      const count = eachDate(start, end < today ? end : today).length;
      return make(start, end, monthly, count, count, true);
    }
    return summarize(start, end);
  };

  const previous = previousCycleWindow(now, timeZone, input.cycleStartDay);
  const currentPeriod = today.slice(0, 7);
  const lastMonth = previousMonthKey(currentPeriod);
  const alignedMonth =
    previous.startYmd.endsWith("-01") && shiftDate(previous.endYmd, 1).endsWith("-01")
      ? previous.startYmd.slice(0, 7)
      : null;
  const previousCycle =
    alignedMonth && months.has(alignedMonth) ? calendar(alignedMonth) : summarize(previous.startYmd, previous.endYmd);

  const periods = new Set<string>([...(input.monthPeriods ?? []), ...Array.from(months.keys()), lastMonth, currentPeriod]);
  const monthReports: Record<string, GridImportPeriod> = {};
  for (const period of Array.from(periods).sort()) {
    if (/^\d{4}-\d{2}$/.test(period) && period <= currentPeriod) monthReports[period] = calendar(period);
  }

  return {
    source,
    tariffPhp,
    previousCycle,
    previousMonth: { period: lastMonth, ...calendar(lastMonth) },
    months: monthReports,
  };
}
