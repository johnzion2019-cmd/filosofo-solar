import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySettings, saveDeyeToken } from "@/lib/config";
import { openDatabase } from "@/lib/db";
import { stationDailyHistoryRange, stationMonthlyHistoryRange } from "@/lib/deye";
import { emptyEnergy } from "@/lib/integrate";
import { buildGridImportReport, eachDate, previousCycleWindow, saveDeyeHistoryImport, shiftDate } from "@/lib/grid-import";
import { upsertEnergy, type AppDb } from "@/lib/repo";
import { buildDashboard } from "@/lib/status";
import { dailyHistoryChunks, syncDeyeEnergyHistory, syncDeyeHistory } from "@/lib/sync";
import { zonedTimeToUtc } from "@/lib/time";

process.env.SETTINGS_SECRET = "unit-test-secret";

const at = (year: number, month: number, day: number, hour = 10) =>
  zonedTimeToUtc({ year, month, day, hour, minute: 0 }, "Asia/Manila");

let dir: string;
let db: AppDb;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "filosofo-grid-"));
  db = openDatabase(path.join(dir, "test.sqlite"), { seed: false });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  delete (globalThis as { filosofoDailySync?: unknown }).filosofoDailySync;
});

const imports: Record<string, number> = {
  "2026-11-30": 1.5,
  "2026-12-20": 3.2,
  "2026-12-22": 3.7,
  "2026-12-23": 0.7,
  "2026-12-25": 9.9,
  "2026-12-27": 7.3,
  "2026-12-28": 0.3,
  "2026-12-30": 2,
  "2026-12-31": 1,
};

function mockDeye() {
  const requests: { granularity: number; startAt: string; endAt: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("deyecloud.com")) return new Response("{}", { status: 503 });
    if (url.includes("/account/token")) {
      return Response.json({ success: true, accessToken: "test-token", expiresIn: 5_000_000 });
    }
    if (url.endsWith("/station/history")) {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (body.granularity === 1) return Response.json({ success: true, stationDataItems: [] });
      if (body.granularity === 2) {
        const span = (Date.parse(body.endAt) - Date.parse(body.startAt)) / 86_400_000;
        if (span > 31) return Response.json({ success: false, code: "2101019", msg: "should be within 31 days" });
        const now = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 7);
        if (body.endAt.slice(0, 7) > now) return Response.json({ success: true, stationDataItems: [] });
        const rows = eachDate(body.startAt, shiftDate(body.endAt, -1)).map((day) => ({
          year: Number(day.slice(0, 4)),
          month: Number(day.slice(5, 7)),
          day: Number(day.slice(8, 10)),
          generationValue: 30,
          consumptionValue: 28,
          purchaseValue: imports[day] ?? 0,
        }));
        return Response.json({ success: true, stationDataItems: rows });
      }
      return Response.json({
        success: true,
        stationDataItems: [
          { year: 2026, month: 11, generationValue: 900, consumptionValue: 850, purchaseValue: 1.5 },
          { year: 2026, month: 12, generationValue: 900, consumptionValue: 850, purchaseValue: 28.1 },
        ],
      });
    }
    return Response.json({ success: true, deviceDataList: [] });
  }));
  return requests;
}

function configure() {
  applySettings(db, {
    deyeAppId: "test-app",
    deyeAppSecret: "test-secret",
    deyeEmail: "test@example.com",
    deyePassword: "test-password",
    deyeStationId: "123",
    preferredSource: "deye",
  });
  saveDeyeToken(db, "test-token", Date.now(), Date.now() + 30 * 86_400_000);
}

describe("grid import history", () => {
  it("restores daily history on the last day of a month after a cold start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(2026, 12, 31));
    configure();
    const requests = mockDeye();

    const dashboard = await buildDashboard(db);
    expect(dashboard.earnings.daily.length).toBeGreaterThanOrEqual(31);
    expect(dashboard.earnings.daily.find((day) => day.period === "2026-11-30")?.importKwh).toBe(1.5);

    const previous = dashboard.gridImport.previousCycle;
    expect(previous).toMatchObject({
      startYmd: "2026-11-30",
      endYmd: "2026-12-29",
      importKwh: 26.6,
      costPhp: 438.9,
      source: "deye",
      complete: true,
    });
    expect(dashboard.earnings.monthly.find((month) => month.period === "2026-11")).toMatchObject({
      importKwh: 1.5,
      importCostPhp: 24.75,
      importSource: "deye",
    });
    expect(dashboard.earnings.monthly.find((month) => month.period === "2026-12")).toMatchObject({
      importKwh: 28.1,
      importCostPhp: 463.65,
      importSource: "deye",
    });
    const monthly = requests.find((request) => request.granularity === 3)!;
    expect(monthly.endAt).toBe("2026-12");

    const manual = await syncDeyeHistory(db);
    expect(manual.days).toBeGreaterThan(30);
  });

  it("keeps every daily request within 31 days across billing and year boundaries", () => {
    for (const now of [at(2026, 11, 30), at(2026, 12, 30), at(2026, 12, 31), at(2027, 1, 1), at(2027, 1, 15), at(2027, 1, 31), at(2027, 3, 1)]) {
      for (const startDay of [1, 15, 30, 31]) {
        const chunks = dailyHistoryChunks(now, "Asia/Manila", startDay);
        const covered = new Set<string>();
        for (const chunk of chunks) {
          const span = (Date.parse(chunk.endAt) - Date.parse(chunk.startAt)) / 86_400_000;
          expect(span).toBeGreaterThan(0);
          expect(span).toBeLessThanOrEqual(30);
          for (const day of eachDate(chunk.startAt, shiftDate(chunk.endAt, -1))) covered.add(day);
        }
        const previous = previousCycleWindow(now, "Asia/Manila", startDay);
        for (const day of eachDate(previous.startYmd, previous.endYmd)) expect(covered.has(day)).toBe(true);
      }
      const monthly = stationMonthlyHistoryRange(now, "Asia/Manila");
      expect(monthly.startAt <= monthly.endAt).toBe(true);
    }
    expect(stationDailyHistoryRange(at(2027, 1, 31), "Asia/Manila").endAt).toBe("2027-01-31");
    expect(stationDailyHistoryRange(at(2027, 1, 1), "Asia/Manila").endAt).toBe("2027-01-02");
    expect(previousCycleWindow(at(2027, 1, 1), "Asia/Manila", 30)).toEqual({ startYmd: "2026-11-30", endYmd: "2026-12-29" });
    expect(previousCycleWindow(at(2027, 1, 30), "Asia/Manila", 30)).toEqual({ startYmd: "2026-12-30", endYmd: "2027-01-29" });
  });

  it("keeps monthly imports when daily history fails", async () => {
    configure();
    mockDeye();
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/station/history") && JSON.parse(String(init?.body)).granularity === 2) {
        return new Response("unavailable", { status: 500 });
      }
      return original(input, init);
    }));
    const result = await syncDeyeEnergyHistory(db);
    expect(result).toEqual({ days: 0, months: 2 });
  });

  it("does not invent zero imports or use savings seeds, and separates demo data", () => {
    const now = at(2026, 12, 31);
    for (const day of eachDate("2026-11-30", "2026-12-29")) {
      upsertEnergy(db, "demo", day, "day", { ...emptyEnergy(), importKwh: 2 });
    }
    const base = { now, timeZone: "Asia/Manila", cycleStartDay: 30, tariffPhp: 16.5, monthPeriods: ["2026-08"] };
    const live = buildGridImportReport(db, { ...base, source: "deye" });
    expect(live.previousCycle).toMatchObject({ importKwh: null, costPhp: null, source: "unavailable", complete: false });
    expect(live.months["2026-08"]).toMatchObject({ importKwh: null, source: "unavailable" });

    const demo = buildGridImportReport(db, { ...base, source: "demo" });
    expect(demo.previousCycle).toMatchObject({ importKwh: 60, costPhp: 990, source: "demo", complete: true });

    saveDeyeHistoryImport(db, "day", "2026-12-01", 4);
    const partial = buildGridImportReport(db, { ...base, source: "deye" });
    expect(partial.previousCycle).toMatchObject({ importKwh: 4, source: "deye", complete: false, daysAvailable: 1, daysTotal: 30 });

    saveDeyeHistoryImport(db, "month", "2026-11", 0);
    expect(buildGridImportReport(db, { ...base, source: "deye" }).previousMonth).toMatchObject({
      importKwh: 0,
      costPhp: 0,
      source: "deye",
      complete: true,
    });
  });
});
