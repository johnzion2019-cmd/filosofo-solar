import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";
import { evaluateRules } from "@/lib/alerts";
import { batteryFlowState, estimateBatteryRuntime, formatBatteryChip, formatBatteryPower } from "@/lib/battery";
import { applySettings, ensureDefaults } from "@/lib/config";
import { openDatabase } from "@/lib/db";
import { FILOSOFO_SIM, cloudFactor, demoNow, pvPowerW, simulateStep } from "@/lib/demo";
import { dailyEnergyFromDeye, parseDeviceHistory, parseStationHistory, resolveDeyeBaseUrl, sampleFromDeye, stationDailyHistoryRange, stationMonthlyHistoryRange } from "@/lib/deye";
import { formatKw, formatPowerParts } from "@/lib/format";
import { hasPvStringData, pvStringsFromSample, stringPowerWatts } from "@/lib/pv-strings";
import { allowIngest, parseIngestBody } from "@/lib/ingest";
import { billEstimate, cycleStartDayInMonth, cycleWindow, daysInCalendarMonth, DEFAULT_CYCLE_START_DAY, savingsPhp, selfConsumptionPct } from "@/lib/billing";
import { buildEarningsReport, dayEarnings, SEEDED_LIFETIME_TOTAL_PHP, SEEDED_MONTHLY_EARNINGS, selfConsumedKwh } from "@/lib/earnings";
import { buildEarningsCsv, csvFilename } from "@/lib/csv-report";
import { buildForecastDay, estimateGenerationKwh, forecastTip } from "@/lib/forecast";
import { plantHeroPeriod } from "@/lib/house-hero";
import { integrateSamples } from "@/lib/integrate";
import { buildPayback } from "@/lib/payback";
import { buildPlantRecords } from "@/lib/records";
import { buildHistory, todayTotals } from "@/lib/history";
import { latestSnapshot } from "@/lib/repo";
import { resolveSource } from "@/lib/runtime";
import { decryptSecret, deyePasswordField, encryptSecret, hashDeyePassword, safeEqual } from "@/lib/secrets";
import { sessionToken } from "@/lib/session";
import { viewContext } from "@/lib/status";
import { plantGreeting, startOfZonedDay, zonedTimeToUtc } from "@/lib/time";
import { PLANT_DEFAULTS, type Sample } from "@/lib/types";

process.env.SETTINGS_SECRET = "unit-test-secret";

const day = { year: 2026, month: 11, day: 28 };

describe("Deye Cloud client", () => {
  it("hashes passwords the way the Open API expects", () => {
    expect(hashDeyePassword("123456")).toBe("8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92");
    expect(deyePasswordField("123456")).toBe(hashDeyePassword("123456"));
    expect(deyePasswordField(hashDeyePassword("123456").toUpperCase())).toBe(hashDeyePassword("123456"));
  });

  it("builds regional base URLs and rejects private hosts", () => {
    expect(resolveDeyeBaseUrl("eu")).toBe("https://eu1-developer.deyecloud.com/v1.0");
    expect(resolveDeyeBaseUrl("us")).toBe("https://us1-developer.deyecloud.com/v1.0");
    expect(resolveDeyeBaseUrl("india")).toBe("https://india-developer.deyecloud.com/v1.0");
    expect(resolveDeyeBaseUrl("custom", "https://eu1-developer.deyecloud.com")).toBe("https://eu1-developer.deyecloud.com/v1.0");
    expect(() => resolveDeyeBaseUrl("custom", "http://example.com")).toThrow(/https/);
    expect(() => resolveDeyeBaseUrl("custom", "https://127.0.0.1/v1.0")).toThrow(/public/);
  });

  it("maps device and station telemetry, including off-grid", () => {
    const sample = sampleFromDeye(
      {
        deviceDataList: [
          {
            deviceSn: "2508073177",
            deviceState: 1,
            collectionTime: 1_730_000_000,
            dataList: [
              { key: "SOC", value: "63" },
              { key: "BatteryPower", value: "1010" },
              { key: "TotalSolarPower", value: "2" },
              { key: "TotalConsumptionPower", value: "890" },
              { key: "TotalGridPower", value: "0" },
              { key: "Temperature- Battery", value: "30.5" },
              { key: "PV1Voltage", value: "32" },
              { key: "BatteryVoltage", value: "52.1" },
              { key: "GridVoltage", value: "0" },
              { key: "WorkMode", value: "Manual Mode" },
            ],
          },
        ],
      },
      null,
    );
    expect(sample.batterySoc).toBe(63);
    expect(sample.batteryW).toBe(1010);
    expect(sample.pvW).toBe(2);
    expect(sample.loadW).toBe(890);
    expect(sample.batteryTemp).toBe(30.5);
    expect(sample.gridStatus).toBe("off-grid");
    expect(sample.operatingMode).toBe("Manual Mode");
    expect(sample.ts).toBe(1_730_000_000_000);

    const merged = sampleFromDeye(null, {
      generationPower: 2985,
      consumptionPower: 54,
      batteryPower: -3016,
      batterySOC: 83,
      purchasePower: 0,
      gridPower: 120,
      lastUpdateTime: 1_737_070_476,
    });
    expect(merged.pvW).toBe(2985);
    expect(merged.batteryW).toBe(-3016);
    expect(merged.gridW).toBe(-120);
    expect(merged.batterySoc).toBe(83);
  });


  it("maps DC Power PV keys and falls back to V × A for string watts", () => {
    const official = sampleFromDeye(
      {
        deviceDataList: [
          {
            dataList: [
              { key: "DC Voltage PV1", value: "328.0" },
              { key: "DC Current PV1", value: "10.50" },
              { key: "DC Power PV1", value: "3500" },
              { key: "DC Voltage PV2", value: "325.4" },
              { key: "DC Current PV2", value: "10.40" },
              { key: "DC Voltage PV3", value: "321.0" },
              { key: "DC Current PV3", value: "18.20" },
              { key: "DC Power PV3", value: "5842" },
              { key: "TotalSolarPower", value: "12674" },
            ],
          },
        ],
      },
      null,
    );
    expect(official.pv1W).toBe(3500);
    expect(official.pv2W).toBeCloseTo(325.4 * 10.4);
    expect(official.pv3V).toBe(321);
    expect(official.pv3A).toBeCloseTo(18.2);
    expect(official.pv3W).toBe(5842);

    const computed = sampleFromDeye(
      {
        deviceDataList: [
          {
            dataList: [
              { key: "PV1Voltage", value: "328.0" },
              { key: "PV1Current", value: "10.50" },
              { key: "PV2Voltage", value: "325.4" },
              { key: "PV2Current", value: "10.40" },
              { key: "PV3Voltage", value: "0" },
              { key: "PV3Current", value: "0" },
            ],
          },
        ],
      },
      null,
    );
    expect(computed.pv1W).toBeCloseTo(3444);
    expect(computed.pv2W).toBeCloseTo(3384.16);
    expect(computed.pv3W).toBe(0);
    expect(formatKw(computed.pv1W!)).toBe("3.44 kW");
    expect(formatKw(0)).toBe("0.00 kW");

    const strings = pvStringsFromSample(computed);
    expect(strings.map((row) => row.name)).toEqual(["PV1", "PV2", "PV3"]);
    expect(strings[0]?.watts).toBeCloseTo(3444);
    expect(hasPvStringData(0, 0, 0)).toBe(true);
    expect(hasPvStringData(null, null, null)).toBe(false);
    expect(pvStringsFromSample({
      pv1V: null, pv1A: null, pv1W: null,
      pv2V: null, pv2A: null, pv2W: null,
      pv3V: null, pv3A: null, pv3W: null,
    })).toEqual([]);
    expect(stringPowerWatts(null, 328.0, 10.5)).toBeCloseTo(3444);
    expect(stringPowerWatts(3500, 328.0, 10.5)).toBe(3500);
    expect(stringPowerWatts(null, 328.0, null)).toBeNull();
  });


  it("parses station and device history", () => {
    const daily = parseStationHistory(
      {
        stationDataItems: [{ year: 2026, month: 11, day: 27, generationValue: 18.4, consumptionValue: 11.2, purchaseValue: 1.1, gridValue: 4.4, chargeValue: 6, dischargeValue: 5.2, batterySOC: 70 }],
      },
      2,
    );
    expect(daily.energy[0]).toMatchObject({ period: "2026-11-27", grain: "day", productionKwh: 18.4, exportKwh: 4.4 });

    const points = parseDeviceHistory({
      dataList: [
        {
          timeStamp: 1_730_000_000,
          itemList: [
            { key: "SOC", value: "70" },
            { key: "TotalSolarPower", value: "1500" },
          ],
        },
      ],
    });
    expect(points[0]).toMatchObject({ ts: 1_730_000_000_000, batterySoc: 70, pvW: 1500 });
  });

  it("reads daily load and discharge counters from device latest points", () => {
    const daily = dailyEnergyFromDeye(
      {
        deviceDataList: [
          {
            dataList: [
              { key: "DailyConsumption", value: "3.01" },
              { key: "DailyDischargingEnergy", value: "3.01" },
              { key: "DailyEnergy", value: "0" },
            ],
          },
        ],
      },
      null,
    );
    expect(daily).toMatchObject({ loadKwh: 3.01, dischargeKwh: 3.01, productionKwh: 0 });
  });

  it("prefers DailyActiveProduction for today's PV and ignores lifetime consumption", () => {
    const daily = dailyEnergyFromDeye(
      {
        deviceDataList: [
          {
            dataList: [
              { key: "SOC", value: "59" },
              { key: "DailyEnergy", value: "2.2" },
              { key: "DailyProduction", value: "2.2" },
              { key: "DailyActiveProduction", value: "41.7" },
              { key: "DailyChargingEnergy", value: "13.6" },
              { key: "DailyDischargingEnergy", value: "6.4" },
              { key: "DailyConsumption", value: "34.5" },
              { key: "TotalConsumption", value: "15475" },
              { key: "DailyEnergyPurchased", value: "0" },
              { key: "DailyGridFeedIn", value: "0" },
            ],
          },
        ],
      },
      null,
    );
    expect(daily).toMatchObject({
      productionKwh: 41.7,
      loadKwh: 34.5,
      chargeKwh: 13.6,
      dischargeKwh: 6.4,
      importKwh: 0,
      exportKwh: 0,
      socClose: 59,
    });
    // generation + discharge + import ≈ consumption + charge + export (within losses)
    const sources = daily!.productionKwh + daily!.dischargeKwh + daily!.importKwh;
    const sinks = daily!.loadKwh + daily!.chargeKwh + daily!.exportKwh;
    expect(Math.abs(sources - sinks)).toBeLessThan(1);
  });

  it("ends the daily station history window tomorrow so today is included", () => {
    const now = Date.UTC(2026, 10, 28, 3, 55, 0); // 7:55 PM PT Nov 27 / 11:55 AM PHT Nov 28
    const range = stationDailyHistoryRange(now, "Asia/Manila");
    expect(range.startAt).toBe("2026-10-31");
    expect(range.endAt).toBe("2026-11-29");
  });


  it("parses daily station history from a date stamp when year/month/day are missing", () => {
    const daily = parseStationHistory(
      {
        data: {
          stationDataItems: [
            { timeStamp: "2026-11-28", consumptionValue: 45.2, generationValue: 52.1, purchaseValue: 0, chargeValue: 12 },
          ],
        },
      },
      2,
    );
    expect(daily.energy[0]).toMatchObject({ period: "2026-11-28", grain: "day", loadKwh: 45.2, productionKwh: 52.1 });
  });


  it("parses daily station history from an epoch timestamp in the plant timezone", () => {
    const daily = parseStationHistory(
      { stationDataItems: [{ timeStamp: 1_795_996_800_000, consumptionValue: 48.3, generationValue: 51 }] },
      2,
    );
    expect(daily.energy[0]).toMatchObject({ period: "2026-11-30", grain: "day", loadKwh: 48.3, productionKwh: 51 });
  });


  it("keeps the monthly station history window inside 12 months", () => {
    const now = Date.UTC(2026, 10, 30, 2, 58, 0); // 6:58 PM PT Nov 29 / 10:58 AM PHT Nov 30
    const range = stationMonthlyHistoryRange(now, "Asia/Manila");
    expect(range.startAt).toBe("2026-01");
    expect(range.endAt).toBe("2026-11");
  });


});

describe("demo plant", () => {
  it("is dark at night and producing at solar noon", () => {
    const night = zonedTimeToUtc({ ...day, hour: 2, minute: 0 }, "Asia/Manila");
    const noon = zonedTimeToUtc({ ...day, hour: 12, minute: 0 }, "Asia/Manila");
    expect(pvPowerW(night, FILOSOFO_SIM)).toBe(0);
    expect(pvPowerW(noon, FILOSOFO_SIM)).toBeGreaterThan(1500);
    expect(cloudFactor("2026-11-28", 12)).toBeGreaterThan(0);
    expect(cloudFactor("2026-11-28", 12)).toBeLessThanOrEqual(1);
  });

  it("keeps a believable late-morning balance for Filosofo", () => {
    const start = zonedTimeToUtc({ ...day, hour: 0, minute: 0 }, "Asia/Manila");
    const target = zonedTimeToUtc({ ...day, hour: 11, minute: 15 }, "Asia/Manila");
    let soc = 45;
    let last = simulateStep(start, soc, 10 / 60, FILOSOFO_SIM);
    for (let ts = start; ts <= target; ts += 10 * 60_000) {
      last = simulateStep(ts, soc, 10 / 60, FILOSOFO_SIM);
      soc = last.soc;
      expect(soc).toBeGreaterThanOrEqual(0);
      expect(soc).toBeLessThanOrEqual(100);
      if (!last.curtailed && last.sample.gridStatus === "on-grid") {
        const balance = last.sample.loadW - (last.sample.pvW + last.sample.gridW + last.sample.batteryW);
        expect(Math.abs(balance)).toBeLessThan(2);
      }
    }
    const flows = {
      pv: Math.round(last.sample.pvW),
      load: Math.round(last.sample.loadW),
      battery: Math.round(last.sample.batteryW),
      grid: Math.round(last.sample.gridW),
      soc: Math.round(last.sample.batterySoc),
    };
    expect(flows.pv, JSON.stringify(flows)).toBeGreaterThan(800);
    expect(flows.load, JSON.stringify(flows)).toBeGreaterThan(200);
    expect(flows.battery, JSON.stringify(flows)).toBeLessThan(-100);
    expect(flows.grid, JSON.stringify(flows)).toBeLessThan(0);
    expect(flows.soc, JSON.stringify(flows)).toBeGreaterThan(25);
    expect(flows.soc, JSON.stringify(flows)).toBeLessThan(98);
    expect(last.sample.acHz).toBeGreaterThan(59);
    expect(last.sample.operatingMode).toBe("Manual Mode");
    expect(last.sample.pv1V).toBeGreaterThan(200);
  });

  it("advances the demo clock one second per real second", () => {
    expect(demoNow(1_000, 0, 50_000)).toBe(51_000);
  });
});

describe("alerts, ingest, and session", () => {
  const sample = {
    ts: 1_000,
    source: "demo",
    pvW: 0,
    pv1V: null,
    pv1A: null,
    pv1W: null,
    pv2V: null,
    pv2A: null,
    pv2W: null,
    pv3V: null,
    pv3A: null,
    pv3W: null,
    loadW: 400,
    upsW: 12,
    gridW: 0,
    gridStatus: "off-grid",
    batteryW: 400,
    batterySoc: 15,
    batteryV: 50,
    batteryA: 8,
    batteryTemp: 30,
    acV: 228,
    acHz: 60,
    inverterTemp: 35,
    operatingMode: "Manual Mode",
    online: false,
  } satisfies Sample;

  it("fires each enabled rule once until it is open", () => {
    const rules = { lowSocEnabled: true, lowSocThreshold: 20, gridEnabled: true, offlineEnabled: true, offlineMinutes: 15 };
    const first = evaluateRules(sample, 2, rules, new Set());
    expect(first.map((item) => item.rule).sort()).toEqual(["grid-outage", "inverter-offline", "low-soc"]);
    const second = evaluateRules(sample, 30, rules, new Set(["low-soc", "grid-outage", "inverter-offline"]));
    expect(second).toHaveLength(0);
  });

  it("accepts a bridge payload and rejects garbage", () => {
    const parsed = parseIngestBody({ deviceSn: "2508073177", pv_power: 1000, soc: 60, grid_status: "off-grid" }, 2_000_000_000_000);
    expect(parsed.sample.pvW).toBe(1000);
    expect(parsed.sample.batterySoc).toBe(60);
    expect(parsed.sample.gridStatus).toBe("off-grid");
    expect(parsed.sample.source).toBe("bridge");
    expect(() => parseIngestBody({ batterySoc: 140 })).toThrow(/range/);
    expect(() => parseIngestBody({})).toThrow(/at least one/);
  });

  it("rate limits ingest keys", () => {
    const key = `k-${Math.random()}`;
    for (let i = 0; i < 3; i += 1) expect(allowIngest(key, 3, 60_000, 1_000)).toBe(true);
    expect(allowIngest(key, 3, 60_000, 1_000)).toBe(false);
  });

  it("compares secrets without matching different lengths", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });

  it("round-trips encrypted settings and session tokens", async () => {
    const encrypted = encryptSecret("super-secret");
    expect(encrypted.startsWith("enc:v1:")).toBe(true);
    expect(decryptSecret(encrypted)).toBe("super-secret");
    const token = await sessionToken("2468");
    expect(token).toHaveLength(64);
    expect(await sessionToken("2468")).toBe(token);
  });
});

describe("billing cycle", () => {
  it("prices a NORECO-style cycle the way the dashboard cards do", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 11, day: 27, hour: 14, minute: 0 }, "Asia/Manila");
    const cycle = cycleWindow(now, "Asia/Manila", 20);
    expect(cycle.daysElapsed).toBe(8);
    expect(cycle.label).toBe("Cycle 20th–19th");
    expect(savingsPhp(140, 16.5)).toBe(2310);
    expect(savingsPhp(18, 16.5)).toBe(297);
    expect(billEstimate(3, cycle.daysElapsed, cycle.daysTotal, 16.5).billPhp).toBe(49.5);
    expect(selfConsumptionPct(18, 0)).toBe(100);
  });

  it("starts on the 30th and clamps to the last day of shorter months", () => {
    expect(DEFAULT_CYCLE_START_DAY).toBe(30);
    expect(daysInCalendarMonth(2026, 2)).toBe(28);
    expect(daysInCalendarMonth(2028, 2)).toBe(29);
    expect(cycleStartDayInMonth(2026, 2, 30)).toBe(28);
    expect(cycleStartDayInMonth(2028, 2, 30)).toBe(29);
    expect(cycleStartDayInMonth(2026, 11, 30)).toBe(30);

    const beforeStart = cycleWindow(zonedTimeToUtc({ year: 2026, month: 11, day: 27, hour: 14, minute: 0 }, "Asia/Manila"), "Asia/Manila", 30);
    expect(beforeStart.startYmd).toBe("2026-10-30");
    expect(beforeStart.label).toBe("Cycle 30th–29th");
    expect(beforeStart.daysElapsed).toBe(29);
    expect(beforeStart.daysTotal).toBe(31);

    const january = cycleWindow(zonedTimeToUtc({ year: 2026, month: 2, day: 15, hour: 10, minute: 0 }, "Asia/Manila"), "Asia/Manila", 30);
    expect(january.startYmd).toBe("2026-01-30");
    expect(january.label).toBe("Cycle 30th–27th");
    expect(january.daysElapsed).toBe(17);
    expect(january.daysTotal).toBe(29);

    const feb28 = cycleWindow(zonedTimeToUtc({ year: 2026, month: 2, day: 28, hour: 14, minute: 0 }, "Asia/Manila"), "Asia/Manila", 30);
    expect(feb28.startYmd).toBe("2026-02-28");
    expect(feb28.label).toBe("Cycle 28th–29th");
    expect(feb28.daysElapsed).toBe(1);
    expect(feb28.daysTotal).toBe(30);

    const leap = cycleWindow(zonedTimeToUtc({ year: 2028, month: 2, day: 29, hour: 10, minute: 0 }, "Asia/Manila"), "Asia/Manila", 30);
    expect(leap.startYmd).toBe("2028-02-29");
    expect(leap.label).toBe("Cycle 29th–29th");
  });
});

describe("stored telemetry", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "filosofo-"));
  const db = openDatabase(path.join(dir, "plant.sqlite"));

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("seeds Filosofo and serves today, history, and power formatting", () => {
    const view = viewContext(db);
    expect(view.mode).toBe("demo");
    expect(view.cfg.plantName).toBe(PLANT_DEFAULTS.plantName);
    expect(view.cfg.inverterSn).toBe("2508073177");
    expect(view.cfg.inverterModel).toBe("SUN-16K-SG01LP1");
    expect(view.cfg.ratedW).toBe(16000);
    expect(view.cfg.batteryKwh).toBe(16);
    expect(view.cfg.billingCycleStartDay).toBe(30);
    expect(view.cfg.batteryReserveSoc).toBe(20);
    expect(view.cfg.systemCostPhp).toBe(630000);
    expect(view.live?.online).toBe(true);
    expect(view.live?.pvW ?? 0).toBeGreaterThan(400);
    expect(view.live?.loadW ?? 0).toBeGreaterThan(150);
    const today = todayTotals(db, "demo", view.clock.now);
    expect(today.productionKwh).toBeGreaterThan(0);
    expect(today.loadKwh).toBeGreaterThan(0);
    const history = buildHistory(db, "demo", "year", view.clock.now);
    expect(history.points.length).toBeGreaterThan(6);
    expect(history.unit).toBe("kWh");
    const latest = latestSnapshot(db, "demo");
    expect(latest?.source).toBe("demo");
    const midnight = startOfZonedDay(view.clock.now, "Asia/Manila");
    expect(view.clock.now).toBeGreaterThan(midnight);
    expect(formatPowerParts(890)).toEqual({ value: "890", unit: "W" });
    expect(formatPowerParts(1010)).toEqual({ value: "1.01", unit: "kW" });
    expect(formatPowerParts(0, true)).toEqual({ value: "0", unit: "kW" });
    expect(resolveSource(view.cfg, { demo: view.live, deye: null, bridge: null }, Date.now())).toBe("demo");
  });

  it("lets the baked-in ₱630,000 install cost be changed or cleared", () => {
    expect(viewContext(db).cfg.systemCostPhp).toBe(630000);
    applySettings(db, { systemCostPhp: 0 });
    expect(viewContext(db).cfg.systemCostPhp).toBe(0);
    ensureDefaults(db);
    expect(viewContext(db).cfg.systemCostPhp).toBe(0);
    applySettings(db, { systemCostPhp: 750000 });
    expect(viewContext(db).cfg.systemCostPhp).toBe(750000);
    applySettings(db, { systemCostPhp: 630000 });
    expect(viewContext(db).cfg.systemCostPhp).toBe(630000);
  });
});

describe("earnings", () => {
  const empty = { productionKwh: 0, loadKwh: 0, chargeKwh: 0, dischargeKwh: 0, importKwh: 0, exportKwh: 0, socClose: null };

  it("prices consumption savings from self-supplied load, not production", () => {
    const earned = dayEarnings({ ...empty, loadKwh: 10, importKwh: 2, productionKwh: 0, exportKwh: 0 }, 16.5, 0);
    expect(earned.selfSuppliedKwh).toBe(8);
    expect(earned.consumptionSavingsPhp).toBe(132);
    expect(earned.feedInEarningsPhp).toBe(0);
    expect(earned.totalPhp).toBe(132);
  });

  it("matches Deye Cloud nighttime battery savings of ₱49.61", () => {
    const earned = dayEarnings({ ...empty, loadKwh: 49.61 / 16.5, importKwh: 0, productionKwh: 0 }, 16.5, 0);
    expect(earned.consumptionSavingsPhp).toBe(49.61);
    expect(earned.feedInEarningsPhp).toBe(0);
    expect(earned.totalPhp).toBe(49.61);
    expect(earned.selfSuppliedKwh).toBeCloseTo(49.61 / 16.5);
  });

  it("falls back to production minus export, then discharge, if load is missing", () => {
    expect(selfConsumedKwh({ ...empty, productionKwh: 10, exportKwh: 2 })).toBe(8);
    const fromDischarge = dayEarnings({ ...empty, dischargeKwh: 5 }, 16.5, 0);
    expect(fromDischarge.selfSuppliedKwh).toBe(5);
    expect(fromDischarge.consumptionSavingsPhp).toBe(82.5);
  });

  it("seeds John\'s verified Aug–Nov 2026 earnings and keeps the lifetime floor", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour: 3, minute: 50 }, "Asia/Manila");
    const report = buildEarningsReport({ today: empty, now, timeZone: "Asia/Manila", tariffPhp: 16.5, feedInRatePhp: 0 });
    expect(SEEDED_MONTHLY_EARNINGS.map((month) => month.totalPhp)).toEqual([6405.95, 16748.6, 21883.61, 20530.06]);
    expect(SEEDED_LIFETIME_TOTAL_PHP).toBe(65568.22);
    expect(report.monthly.map((month) => [month.period, month.totalPhp, month.source])).toEqual([
      ["2026-08", 6405.95, "seeded"],
      ["2026-09", 16748.6, "seeded"],
      ["2026-10", 21883.61, "seeded"],
      ["2026-11", 20530.06, "seeded"],
    ]);
    expect(report.monthly[3]?.chargedEnergyKwh).toBe(549.5);
    expect(report.lifetimeTotalPhp).toBe(65568.22);
    expect(report.today.totalPhp).toBe(0);
    expect(report.daily).toHaveLength(1);
    expect(report.daily[0]?.period).toBe("2026-11-28");
    expect(report.daily[0]?.totalPhp).toBe(0);
  });

  it("builds a day-by-day earnings history from official daily totals", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour: 3, minute: 56 }, "Asia/Manila");
    const report = buildEarningsReport({
      today: { ...empty, loadKwh: 49.61 / 16.5, importKwh: 0 },
      now,
      timeZone: "Asia/Manila",
      tariffPhp: 16.5,
      liveDays: {
        "2026-11-26": { ...empty, loadKwh: 20, importKwh: 1 },
        "2026-11-27": { ...empty, loadKwh: 22, importKwh: 0 },
      },
    });
    expect(report.today.totalPhp).toBe(49.61);
    expect(report.daily.map((day) => [day.period, day.totalPhp, day.selfSuppliedKwh])).toEqual([
      ["2026-11-26", 313.5, 19],
      ["2026-11-27", 363, 22],
      ["2026-11-28", 49.61, 49.61 / 16.5],
    ]);
  });

  it("lets the current month grow above the seeded November baseline", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 11, day: 29, hour: 16, minute: 0 }, "Asia/Manila");
    const liveNovember = { ...empty, productionKwh: 1300, chargeKwh: 560, exportKwh: 0 };
    const report = buildEarningsReport({
      today: { ...empty, productionKwh: 18 },
      now,
      timeZone: "Asia/Manila",
      tariffPhp: 16.5,
      feedInRatePhp: 0,
      liveMonths: { "2026-11": liveNovember },
      accrueLiveMonths: true,
    });
    const november = report.monthly.find((month) => month.period === "2026-11");
    expect(november?.consumptionSavingsPhp).toBe(21450);
    expect(november?.chargedEnergyKwh).toBe(560);
    expect(november?.source).toBe("live");
    expect(report.lifetimeTotalPhp).toBe(66488.16);
  });

  it("uses live Deye monthly totals for completed months after the month rolls over", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 12, day: 20, hour: 5, minute: 0 }, "Asia/Manila");
    const report = buildEarningsReport({
      today: { ...empty, loadKwh: 9.9 },
      now,
      timeZone: "Asia/Manila",
      tariffPhp: 16.5,
      feedInRatePhp: 0,
      liveMonths: {
        "2026-11": { ...empty, loadKwh: 1606.5, productionKwh: 1600 },
        "2026-12": { ...empty, loadKwh: 747.5, productionKwh: 755.6, chargeKwh: 374.9 },
      },
      accrueLiveMonths: true,
    });
    const november = report.monthly.find((month) => month.period === "2026-11");
    expect(november?.totalPhp).toBe(26507.25);
    expect(november?.source).toBe("live");
    // Months without live Deye data keep their seeded values.
    expect(report.monthly.find((month) => month.period === "2026-08")?.totalPhp).toBe(6405.95);
    expect(report.monthly.find((month) => month.period === "2026-12")?.totalPhp).toBe(12333.75);
    expect(report.lifetimeTotalPhp).toBe(83879.16);
  });

  it("keeps the seeded value when the live figure for a month is only partial", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 12, day: 20, hour: 5, minute: 0 }, "Asia/Manila");
    const report = buildEarningsReport({
      today: empty,
      now,
      timeZone: "Asia/Manila",
      tariffPhp: 16.5,
      liveMonths: { "2026-11": { ...empty, loadKwh: 449.8 } },
      accrueLiveMonths: true,
    });
    const november = report.monthly.find((month) => month.period === "2026-11");
    expect(november?.totalPhp).toBe(20530.06);
    expect(november?.source).toBe("seeded");
  });

  it("keeps December on live Deye data once January starts", () => {
    const now = zonedTimeToUtc({ year: 2027, month: 1, day: 3, hour: 5, minute: 0 }, "Asia/Manila");
    const report = buildEarningsReport({
      today: empty,
      now,
      timeZone: "Asia/Manila",
      tariffPhp: 16.5,
      liveMonths: {
        "2026-11": { ...empty, loadKwh: 1606.5 },
        "2026-12": { ...empty, loadKwh: 1200 },
        "2027-01": { ...empty, loadKwh: 50 },
      },
      accrueLiveMonths: true,
    });
    expect(report.monthly.map((month) => [month.period, month.totalPhp, month.source])).toEqual([
      ["2026-08", 6405.95, "seeded"],
      ["2026-09", 16748.6, "seeded"],
      ["2026-10", 21883.61, "seeded"],
      ["2026-11", 26507.25, "live"],
      ["2026-12", 19800, "live"],
      ["2027-01", 825, "live"],
    ]);
  });

  it("does not let demo history overwrite verified closed months", () => {
    const now = zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour: 4, minute: 0 }, "Asia/Manila");
    const inflated = { ...empty, productionKwh: 400, chargeKwh: 213.74 };
    const report = buildEarningsReport({
      today: empty,
      now,
      timeZone: "Asia/Manila",
      liveMonths: { "2026-08": inflated, "2026-11": inflated },
      accrueLiveMonths: false,
    });
    expect(report.monthly.map((month) => [month.period, month.totalPhp, month.source])).toEqual([
      ["2026-08", 6405.95, "seeded"],
      ["2026-09", 16748.6, "seeded"],
      ["2026-10", 21883.61, "seeded"],
      ["2026-11", 20530.06, "seeded"],
    ]);
    expect(report.lifetimeTotalPhp).toBe(65568.22);
  });
});

describe("off-grid classification", () => {
  it("classifies 0 W / 0 Hz as off-grid even when AC voltage is present", () => {
    const sample = sampleFromDeye(
      {
        deviceDataList: [
          {
            deviceSn: "2508073177",
            deviceState: 1,
            collectionTime: 1_730_000_000,
            dataList: [
              { key: "TotalGridPower", value: "0" },
              { key: "GridFrequency", value: "0" },
              { key: "GridVoltage", value: "230" },
              { key: "TotalConsumptionPower", value: "750" },
              { key: "SOC", value: "55" },
              { key: "BatteryPower", value: "720" },
            ],
          },
        ],
      },
      null,
    );
    expect(sample.gridStatus).toBe("off-grid");
    expect(sample.gridW).toBe(0);
    expect(sample.acHz).toBe(0);
  });

  it("stays on-grid at zero export when frequency is active", () => {
    const sample = sampleFromDeye(
      {
        deviceDataList: [
          {
            deviceSn: "2508073177",
            deviceState: 1,
            collectionTime: 1_730_000_000,
            dataList: [
              { key: "TotalGridPower", value: "0" },
              { key: "GridFrequency", value: "60" },
              { key: "GridVoltage", value: "230" },
              { key: "TotalConsumptionPower", value: "750" },
              { key: "SOC", value: "55" },
            ],
          },
        ],
      },
      null,
    );
    expect(sample.gridStatus).toBe("on-grid");
  });
});


describe("battery flow sign convention", () => {
  it("treats negative Deye BatteryPower as charging and formats the hero chip", () => {
    const charging = sampleFromDeye(
      {
        deviceDataList: [
          {
            dataList: [
              { key: "SOC", value: "59" },
              { key: "BatteryPower", value: "-2080" },
              { key: "TotalSolarPower", value: "8540" },
              { key: "TotalConsumptionPower", value: "6230" },
              { key: "TotalGridPower", value: "0" },
            ],
          },
        ],
      },
      null,
    );
    expect(charging.batteryW).toBe(-2080);
    expect(charging.pvW).toBe(8540);
    expect(charging.loadW).toBe(6230);
    expect(formatBatteryChip(charging.batteryW, charging.batterySoc)).toEqual({
      label: "Charging",
      value: "2.08 kW · 59%",
      state: "charging",
    });
    expect(formatBatteryPower(-2080)).toBe("Charging 2.08 kW");
    expect(formatBatteryChip(1200, 59)).toEqual({
      label: "Discharging",
      value: "1.20 kW · 59%",
      state: "discharging",
    });
    expect(batteryFlowState(-49)).toBe("idle");
    expect(batteryFlowState(49)).toBe("idle");
    expect(batteryFlowState(-50)).toBe("charging");
    expect(batteryFlowState(50)).toBe("discharging");
    expect(formatBatteryChip(0, 59)).toEqual({ label: "Idle", value: "59%", state: "idle" });
  });

  it("adds negative battery power to daily charge and positive power to discharge", () => {
    const hour = 3_600_000;
    const totals = integrateSamples(
      [
        { ts: 0, pvW: 8000, loadW: 6000, batteryW: -2000, gridW: 0, batterySoc: 50 },
        { ts: hour, pvW: 0, loadW: 1000, batteryW: 1000, gridW: 0, batterySoc: 60 },
      ],
      2 * hour,
    );
    expect(totals.chargeKwh).toBeCloseTo(2, 5);
    expect(totals.dischargeKwh).toBeCloseTo(1, 5);
  });
});

describe("battery runtime", () => {
  it("estimates hours left until reserve while discharging", () => {
    const runtime = estimateBatteryRuntime({ batteryKwh: 16, soc: 55, batteryW: 720, reserveSoc: 20 });
    expect(runtime.state).toBe("discharging");
    expect(runtime.remainingKwh).toBeCloseTo(5.6, 5);
    expect(runtime.hoursToReserve).toBeCloseTo(7.7778, 3);
    expect(runtime.label).toBe("~7.8 hrs left until 20%");
  });

  it("estimates hours to full while charging", () => {
    const runtime = estimateBatteryRuntime({ batteryKwh: 16, soc: 70, batteryW: -2500, reserveSoc: 20 });
    expect(runtime.state).toBe("charging");
    expect(runtime.neededKwh).toBeCloseTo(4.8, 5);
    expect(runtime.hoursToFull).toBeCloseTo(1.92, 5);
    expect(runtime.label).toBe("~1.9 hrs to full");
  });

  it("reports at reserve, standby, and sub-hour discharge", () => {
    expect(estimateBatteryRuntime({ batteryKwh: 16, soc: 18, batteryW: 400, reserveSoc: 20 }).label).toBe("At reserve");
    expect(estimateBatteryRuntime({ batteryKwh: 16, soc: 55, batteryW: 10, reserveSoc: 20 }).label).toBe("Standby");
    expect(estimateBatteryRuntime({ batteryKwh: 16, soc: 22, batteryW: 800, reserveSoc: 20 }).label).toBe("~24 min left until 20%");
  });
});

describe("solar payback", () => {
  it("prompts until an install cost is set and then tracks payback", () => {
    const monthly = SEEDED_MONTHLY_EARNINGS.map((month) => ({ totalPhp: month.totalPhp }));
    const unset = buildPayback({
      systemCostPhp: 0,
      lifetimeTotalPhp: 69121.56,
      monthly,
      now: zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour: 12, minute: 0 }, "Asia/Manila"),
      timeZone: "Asia/Manila",
    });
    expect(unset.totalSavedPhp).toBe(69121.56);
    expect(unset.systemCostPhp).toBe(0);
    expect(unset.breakEvenYmd).toBeNull();
    expect(unset.paidOffPct).toBe(0);

    const set = buildPayback({
      systemCostPhp: 850000,
      lifetimeTotalPhp: 69121.56,
      monthly,
      now: zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour: 12, minute: 0 }, "Asia/Manila"),
      timeZone: "Asia/Manila",
    });
    expect(set.remainingPhp).toBeCloseTo(780878.44, 2);
    expect(set.paidOffPct).toBeCloseTo((69121.56 / 850000) * 100, 5);
    expect(set.averageMonthlySavingsPhp).toBeCloseTo(65568.22 / 4, 5);
    expect(set.monthsToBreakEven).toBeGreaterThan(40);
    expect(set.breakEvenYmd).toMatch(/^20\d\d-\d\d-\d\d$/);
    expect(set.breakEvenLabel).toBeTruthy();
  });

  it("marks the system paid off once savings cover the install cost", () => {
    const result = buildPayback({
      systemCostPhp: 50000,
      lifetimeTotalPhp: 69121.56,
      monthly: [{ totalPhp: 20000 }],
      now: zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour: 12, minute: 0 }, "Asia/Manila"),
      timeZone: "Asia/Manila",
    });
    expect(result.paidOffPct).toBe(100);
    expect(result.remainingPhp).toBe(0);
    expect(result.breakEvenLabel).toBe("Paid off");
    expect(result.breakEvenYmd).toBe("2026-11-28");
  });
});


describe("plant greeting", () => {
  it("uses the plant timezone, not the viewer's local clock", () => {
    const at = (hour: number, minute = 0) =>
      zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour, minute }, "Asia/Manila");
    expect(plantGreeting(at(4, 59), "Asia/Manila")).toBe("Good Evening");
    expect(plantGreeting(at(5, 0), "Asia/Manila")).toBe("Good Morning");
    expect(plantGreeting(at(7, 20), "Asia/Manila")).toBe("Good Morning");
    expect(plantGreeting(at(11, 59), "Asia/Manila")).toBe("Good Morning");
    expect(plantGreeting(at(12, 0), "Asia/Manila")).toBe("Good Afternoon");
    expect(plantGreeting(at(17, 59), "Asia/Manila")).toBe("Good Afternoon");
    expect(plantGreeting(at(18, 0), "Asia/Manila")).toBe("Good Evening");

    // 7:20 AM PHT is 3:20 PM the previous afternoon in Sparks, NV.
    const morningInManila = zonedTimeToUtc({ year: 2026, month: 11, day: 27, hour: 7, minute: 20 }, "Asia/Manila");
    expect(plantGreeting(morningInManila, "Asia/Manila")).toBe("Good Morning");
    expect(plantGreeting(morningInManila, "America/Los_Angeles")).toBe("Good Afternoon");
  });
});

describe("house hero day and night", () => {
  it("uses Manila daylight from 6:00 AM until 5:00 PM", () => {
    const at = (hour: number, minute = 0) =>
      zonedTimeToUtc({ year: 2026, month: 11, day: 28, hour, minute }, "Asia/Manila");
    expect(plantHeroPeriod(at(5, 59), "Asia/Manila")).toBe("night");
    expect(plantHeroPeriod(at(6, 0), "Asia/Manila")).toBe("day");
    expect(plantHeroPeriod(at(16, 59), "Asia/Manila")).toBe("day");
    expect(plantHeroPeriod(at(17, 0), "Asia/Manila")).toBe("night");
  });
});

describe("solar forecast", () => {
  it("calibrates 20 MJ/m² to about 51 kWh for the Filosofo array", () => {
    expect(estimateGenerationKwh(20)).toBeCloseTo(51.1, 1);
    expect(estimateGenerationKwh(0)).toBe(0);
  });

  it("writes a practical tip from tomorrow's sky", () => {
    const sunny = buildForecastDay({
      ymd: "2026-11-29",
      shortwaveMj: 21,
      cloudCoverPct: 12,
      weatherCode: 0,
      label: "Clear",
      tempMaxF: 90,
      tempMinF: 74,
    });
    const cloudy = buildForecastDay({
      ymd: "2026-11-29",
      shortwaveMj: 8,
      cloudCoverPct: 78,
      weatherCode: 3,
      label: "Overcast",
      tempMaxF: 84,
      tempMinF: 73,
    });
    expect(forecastTip(sunny, sunny)).toBe("Sunny tomorrow — expect strong recharge");
    expect(forecastTip(sunny, cloudy)).toBe("Cloudy — conserve battery overnight");
  });
});

describe("records and csv export", () => {
  const day = (period: string, productionKwh: number, totalPhp: number, selfSuppliedKwh = productionKwh) => ({
    period,
    label: period,
    title: period,
    source: "live" as const,
    totalPhp,
    consumptionSavingsPhp: totalPhp,
    feedInEarningsPhp: 0,
    selfSuppliedKwh,
    selfConsumedKwh: selfSuppliedKwh,
    loadKwh: selfSuppliedKwh,
    importKwh: 0,
    exportKwh: 0,
    productionKwh,
    tariffPhp: 16.5,
    feedInRatePhp: 0,
  });

  it("picks the best day, 30-day average, and best month", () => {
    const records = buildPlantRecords(
      [
        day("2026-11-20", 40, 660),
        day("2026-11-27", 69.7, 1150.05),
        day("2026-11-28", 10, 165),
      ],
      [
        { period: "2026-10", label: "Oct", title: "October", consumptionSavingsPhp: 21883.61, feedInEarningsPhp: 0, totalPhp: 21883.61, chargedEnergyKwh: null, source: "seeded" },
        { period: "2026-11", label: "Nov", title: "November", consumptionSavingsPhp: 20000, feedInEarningsPhp: 0, totalPhp: 20000, chargedEnergyKwh: null, source: "live" },
      ],
    );
    expect(records.bestDay?.label).toBe("Nov 27");
    expect(records.bestDay?.kwh).toBeCloseTo(69.7, 5);
    expect(records.bestDay?.php).toBeCloseTo(1150.05, 5);
    expect(records.average?.days).toBe(3);
    expect(records.average?.kwh).toBeCloseTo((40 + 69.7 + 10) / 3, 5);
    expect(records.bestMonth?.label).toBe("Oct 2026");
    expect(records.bestMonth?.php).toBeCloseTo(21883.61, 2);
  });

  it("builds a monthly and daily CSV report", () => {
    const csv = buildEarningsCsv({
      today: day("2026-11-28", 10, 165),
      daily: [day("2026-11-27", 69.7, 1150.05), day("2026-11-28", 10, 165)],
      monthly: [
        { period: "2026-10", label: "Oct", title: "October", consumptionSavingsPhp: 21883.61, feedInEarningsPhp: 0, totalPhp: 21883.61, chargedEnergyKwh: null, source: "seeded" },
      ],
      lifetimeTotalPhp: 21883.61,
    });
    expect(csvFilename("2026-11-28")).toBe("filosofo-solar-report-2026-11-28.csv");
    expect(csv).toContain("Monthly Summary");
    expect(csv).toContain("2026-10,21883.61,0.00,21883.61");
    expect(csv).toContain("Daily History");
    expect(csv).toContain("2026-11-27,69.70,1150.05,0.00,1150.05");
  });
});
