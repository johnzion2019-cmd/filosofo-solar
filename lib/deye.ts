import { stringPowerWatts } from "@/lib/pv-strings";
import type { EnergyTotals, GridStatus, Sample } from "@/lib/types";
import { deyePasswordField } from "@/lib/secrets";
import { zonedParts } from "@/lib/time";

/**
 * Deye Cloud Open API v1.0
 * Docs: https://developer.deyecloud.com/start
 * Sample client: https://github.com/DeyeCloudDevelopers/deye-openapi-client-sample-code
 *
 * Password is SHA-256 hex (lowercase) before it is posted. Tokens last 60 days;
 * this client requests a new one two days before expiry and again after an auth error.
 * The sample code sends `Authorization: bearer <token>`.
 */

export const DEYE_REGIONS = {
  eu: "https://eu1-developer.deyecloud.com/v1.0",
  us: "https://us1-developer.deyecloud.com/v1.0",
  india: "https://india-developer.deyecloud.com/v1.0",
} as const;

export type DeyeRegion = keyof typeof DEYE_REGIONS | "custom";

export class DeyeError extends Error {
  code?: string;
  auth: boolean;

  constructor(message: string, code?: string, auth = false) {
    super(message);
    this.name = "DeyeError";
    this.code = code;
    this.auth = auth;
  }
}

export type DeyeStation = {
  id: number;
  name: string;
  address: string;
  lat: number | null;
  lon: number | null;
  timezone: string | null;
};

export type DeyeDevice = {
  sn: string;
  type: string;
  stationId: number | null;
  model: string | null;
};

export type StoredToken = {
  token: string;
  obtainedAt: number;
  expiresAt: number;
};

export type DeyeCredentials = {
  region: DeyeRegion;
  baseUrl?: string;
  appId: string;
  appSecret: string;
  email: string;
  password: string;
  companyId?: string;
  stationId?: string;
  deviceSn?: string;
};

const KEY_MAP: Record<string, string> = {
  soc: "soc",
  batterysoc: "soc",
  batterypower: "batteryW",
  totalsolarpower: "pvW",
  pvpower: "pvW",
  pv1power: "pv1W",
  powerpv1: "pv1W",
  pv1voltage: "pv1V",
  dcvoltagepv1: "pv1V",
  voltagepv1: "pv1V",
  pv1current: "pv1A",
  dccurrentpv1: "pv1A",
  currentpv1: "pv1A",
  pv2power: "pv2W",
  powerpv2: "pv2W",
  pv2voltage: "pv2V",
  dcvoltagepv2: "pv2V",
  voltagepv2: "pv2V",
  pv2current: "pv2A",
  dccurrentpv2: "pv2A",
  currentpv2: "pv2A",
  totalconsumptionpower: "loadW",
  loadpower: "loadW",
  consumptionpower: "loadW",
  upspower: "upsW",
  upsloadpower: "upsW",
  upslodpower: "upsW",
  backuploadpower: "upsW",
  totalgridpower: "gridW",
  gridpower: "gridW",
  batteryvoltage: "batteryV",
  batterycurrent: "batteryA",
  temperaturebattery: "batteryTemp",
  batterytemp: "batteryTemp",
  batterytemperature: "batteryTemp",
  temperatureinverter: "inverterTemp",
  invertertemperature: "inverterTemp",
  radiatortemperature: "inverterTemp",
  radiatortemp: "inverterTemp",
  gridvoltage: "acV",
  acvoltage: "acV",
  acvoltager: "acV",
  gridfrequency: "acHz",
  acfrequency: "acHz",
  acfrequencyr: "acHz",
  dailyactiveproduction: "dailyKwh",
  dailypvproduction: "dailyKwh",
  dailypvenergy: "dailyKwh",
  pvdailyenergy: "dailyKwh",
  dailygeneration: "dailyKwh",
  dailyenergy: "dailyKwh",
  dailyproduction: "dailyKwh",
  todayenergy: "dailyKwh",
  etoday: "dailyKwh",
  dailyconsumption: "dailyLoadKwh",
  dailyloadconsumption: "dailyLoadKwh",
  dailylodconsumption: "dailyLoadKwh",
  dailyload: "dailyLoadKwh",
  todayconsumption: "dailyLoadKwh",
  dailyloadenergy: "dailyLoadKwh",
  dailydischargingenergy: "dailyDischargeKwh",
  dailydischargeenergy: "dailyDischargeKwh",
  dailydischarge: "dailyDischargeKwh",
  dailydischarging: "dailyDischargeKwh",
  dailychargingenergy: "dailyChargeKwh",
  dailychargeenergy: "dailyChargeKwh",
  dailycharge: "dailyChargeKwh",
  dailycharging: "dailyChargeKwh",
  dailyimport: "dailyImportKwh",
  dailyenergypurchased: "dailyImportKwh",
  dailypurchase: "dailyImportKwh",
  dailypurchasingenergy: "dailyImportKwh",
  dailyexport: "dailyExportKwh",
  dailysold: "dailyExportKwh",
  dailysell: "dailyExportKwh",
  dailygridfeedin: "dailyExportKwh",
  workmode: "mode",
  energypattern: "mode",
  runningstatus: "mode",
  gridstatus: "gridStatus",
  offgrid: "offGrid",
};

function registerPvStringKeys(map: Record<string, string>): void {
  for (const n of [1, 2, 3] as const) {
    for (const alias of [
      `pv${n}power`,
      `powerpv${n}`,
      `dcpowerpv${n}`,
      `dcpv${n}power`,
      `pv${n}inputpower`,
      `pv${n}dcpower`,
      `dcpower${n}`,
      `ppv${n}`,
    ]) {
      map[alias] = `pv${n}W`;
    }
    for (const alias of [
      `pv${n}voltage`,
      `dcvoltagepv${n}`,
      `voltagepv${n}`,
      `dcpv${n}voltage`,
      `vpv${n}`,
    ]) {
      map[alias] = `pv${n}V`;
    }
    for (const alias of [
      `pv${n}current`,
      `dccurrentpv${n}`,
      `currentpv${n}`,
      `dcpv${n}current`,
      `ipv${n}`,
    ]) {
      map[alias] = `pv${n}A`;
    }
  }
}

registerPvStringKeys(KEY_MAP);

function mappedNum(mapped: Record<string, number | string | null>, key: string): number | null {
  return typeof mapped[key] === "number" ? mapped[key] : null;
}


const MODE_LABELS: Record<string, string> = {
  manual: "Manual Mode",
  manualmode: "Manual Mode",
  sellingfirst: "Selling First",
  zeroexport: "Zero Export",
  selfuse: "Self Use",
  selfconsumption: "Self Use",
  batteryfirst: "Battery First",
  "0": "Standby",
  "1": "Self Use",
  "2": "Selling First",
  "3": "Manual Mode",
};

export function resolveDeyeBaseUrl(region: string, custom?: string): string {
  if (region === "eu" || region === "us" || region === "india") return DEYE_REGIONS[region];
  if (region !== "custom") throw new DeyeError("Unknown Deye region");
  const raw = (custom || "").trim().replace(/\/+$/, "");
  if (!raw) throw new DeyeError("Custom Deye base URL is required");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DeyeError("Deye base URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new DeyeError("Deye base URL must start with https://");
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)
  ) {
    throw new DeyeError("Deye base URL must be a public https host");
  }
  const path = url.pathname.replace(/\/+$/, "");
  const base = `${url.origin}${path === "" || path === "/" ? "" : path}`;
  return base.endsWith("/v1.0") ? base : `${base}/v1.0`;
}

function normKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function epochMs(value: number | null, fallback: number): number {
  if (value == null) return fallback;
  if (value > 1e12) return value;
  if (value > 1e9) return value * 1000;
  return fallback;
}

function labelMode(raw: string | null): string {
  if (!raw) return "—";
  const compact = normKey(raw);
  if (MODE_LABELS[compact]) return MODE_LABELS[compact];
  if (MODE_LABELS[raw]) return MODE_LABELS[raw];
  return raw;
}

function asArray(body: unknown, keys: string[]): Record<string, unknown>[] {
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value.filter((item) => item && typeof item === "object") as Record<string, unknown>[];
  }
  const nested = record.data;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) return asArray(nested, keys);
  if (Array.isArray(nested)) return nested.filter((item) => item && typeof item === "object") as Record<string, unknown>[];
  return [];
}

function assertOk(body: Record<string, unknown>): void {
  const code = body.code != null ? String(body.code) : "";
  const success = body.success === true || code === "1000000" || code === "0" || code === "";
  if (body.success === false || (code && code !== "1000000" && code !== "0")) {
    const message = String(body.msg || body.message || `Deye Cloud error ${code}`);
    const auth = /token|auth|unauthor|expire|login/i.test(message) || code.startsWith("2101");
    throw new DeyeError(message, code || undefined, auth);
  }
  if (!success && body.success == null && !code) return;
}

function normalizeExpires(expiresIn: unknown): number {
  const value = num(expiresIn);
  const sixtyDays = 60 * 24 * 3600;
  if (value == null) return sixtyDays;
  if (value > 1e12) return Math.max(3600, (value - Date.now()) / 1000);
  if (value > 1e9) return Math.max(3600, value - Date.now() / 1000);
  return Math.max(3600, value);
}

async function postJson(
  url: string,
  token: string | null,
  payload: unknown,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network error";
    throw new DeyeError(`Deye Cloud request failed: ${message}`);
  }
  const text = await response.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new DeyeError(`Deye Cloud returned non-JSON (HTTP ${response.status})`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new DeyeError(String(body.msg || `HTTP ${response.status}`), body.code != null ? String(body.code) : undefined, true);
  }
  if (!response.ok) {
    throw new DeyeError(String(body.msg || `HTTP ${response.status}`), body.code != null ? String(body.code) : undefined);
  }
  assertOk(body);
  return body;
}

export function mapMeasurePoints(dataList: unknown): Record<string, number | string | null> {
  const mapped: Record<string, number | string | null> = {};
  if (!Array.isArray(dataList)) return mapped;
  for (const item of dataList) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const key = typeof row.key === "string" ? KEY_MAP[normKey(row.key)] : undefined;
    if (!key) continue;
    if (key === "mode" || key === "gridStatus" || key === "offGrid") {
      mapped[key] = row.value == null ? null : String(row.value);
    } else {
      mapped[key] = num(row.value);
    }
  }
  return mapped;
}

function gridStatusFrom(
  mapped: Record<string, number | string | null>,
  loadW: number,
  acV: number | null,
  gridW: number,
  acHz: number | null,
): GridStatus {
  const explicit = mapped.gridStatus != null ? String(mapped.gridStatus) : "";
  const off = mapped.offGrid != null ? String(mapped.offGrid) : "";
  const offNorm = normKey(off);
  const statusNorm = normKey(explicit);
  if (["1", "true", "off", "offgrid", "yes"].includes(offNorm) || statusNorm.includes("off")) return "off-grid";
  if (["0", "false", "on", "ongrid", "no"].includes(offNorm) || statusNorm.includes("on")) return "on-grid";
  // Match Deye Cloud's "Off grid" badge: no grid power and no active frequency/voltage.
  if (gridW === 0 && (acHz === 0 || acHz == null || acV === 0)) return "off-grid";
  if (gridW !== 0 || (acHz != null && acHz > 0) || (acV != null && acV > 0)) return "on-grid";
  if (acV != null && acV < 50 && loadW > 50) return "off-grid";
  return "on-grid";
}


/** Daily energy keys, in priority order. DailyActiveProduction is PV-only (confirmed on live Deye hybrids).
 *  Generic DailyEnergy/DailyProduction can be a different, much smaller counter, so they come last.
 *  Lifetime Total* consumption keys are intentionally omitted from today's load.
 */
export const DAILY_PRODUCTION_KEYS = [
  "DailyActiveProduction",
  "DailyPVProduction",
  "DailyPVEnergy",
  "PVDailyEnergy",
  "DailyGeneration",
  "DailyProduction",
  "DailyEnergy",
  "TodayEnergy",
  "Etoday",
] as const;

export const DAILY_LOAD_KEYS = [
  "DailyConsumption",
  "DailyLoadConsumption",
  "DailyLodConsumption",
  "DailyLoadEnergy",
  "DailyLoad",
  "TodayConsumption",
] as const;

export const DAILY_CHARGE_KEYS = ["DailyChargingEnergy", "DailyChargeEnergy", "DailyCharging", "DailyCharge"] as const;
export const DAILY_DISCHARGE_KEYS = ["DailyDischargingEnergy", "DailyDischargeEnergy", "DailyDischarging", "DailyDischarge"] as const;
export const DAILY_IMPORT_KEYS = ["DailyEnergyPurchased", "DailyPurchasingEnergy", "DailyPurchase", "DailyImport"] as const;
export const DAILY_EXPORT_KEYS = ["DailyGridFeedIn", "DailySold", "DailySell", "DailyExport", "DailyGridFeedin"] as const;

export function valuesFromDataList(dataList: unknown): Map<string, number> {
  const values = new Map<string, number>();
  if (!Array.isArray(dataList)) return values;
  for (const item of dataList) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.key !== "string") continue;
    const parsed = num(row.value);
    if (parsed == null) continue;
    values.set(normKey(row.key), parsed);
  }
  return values;
}

export function pickDataListValue(values: Map<string, number>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const parsed = values.get(normKey(key));
    if (parsed != null && Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  return null;
}

export function stationDailyHistoryRange(now: number, timeZone: string): { startAt: string; endAt: string } {
  // Deye excludes endAt, so tomorrow is needed to include today's bucket.
  // On the last day of a month, tomorrow is in a month that hasn't started,
  // and Deye returns an empty result for the whole request. End on today then:
  // closed days are restored, and today's values come from live polling.
  const today = zonedParts(now, timeZone).ymd;
  const tomorrow = new Date(Date.parse(today + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  return {
    startAt: zonedParts(now - 28 * 86_400_000, timeZone).ymd,
    endAt: tomorrow.slice(0, 7) !== today.slice(0, 7) ? today : tomorrow,
  };
}

export function stationMonthlyHistoryRange(now: number, timeZone: string): { startAt: string; endAt: string } {
  // Granularity 3 requires YYYY-MM, and Deye rejects windows longer than 12 months.
  return {
    startAt: zonedParts(now - 330 * 86_400_000, timeZone).ymd.slice(0, 7),
    endAt: zonedParts(now, timeZone).ymd.slice(0, 7),
  };
}

export function dailyEnergyFromDeye(deviceBody: unknown, stationBody: unknown): EnergyTotals | null {
  const device = asArray(deviceBody, ["deviceDataList", "deviceList", "list"])[0];
  const station = stationBody && typeof stationBody === "object" ? (stationBody as Record<string, unknown>) : null;
  const values = device ? valuesFromDataList(device.dataList) : new Map<string, number>();
  const pick = (keys: readonly string[], stationKey: string): number => {
    const fromList = pickDataListValue(values, keys);
    if (fromList != null) return fromList;
    if (station) {
      const fromStation = num(station[stationKey]);
      if (fromStation != null) return Math.max(0, fromStation);
    }
    return 0;
  };
  const totals: EnergyTotals = {
    productionKwh: pick(DAILY_PRODUCTION_KEYS, "generationValue"),
    loadKwh: pick(DAILY_LOAD_KEYS, "consumptionValue"),
    chargeKwh: pick(DAILY_CHARGE_KEYS, "chargeValue"),
    dischargeKwh: pick(DAILY_DISCHARGE_KEYS, "dischargeValue"),
    importKwh: pick(DAILY_IMPORT_KEYS, "purchaseValue"),
    exportKwh: pick(DAILY_EXPORT_KEYS, "gridValue"),
    socClose: pickDataListValue(values, ["SOC", "BatterySOC"]) ?? num(station?.batterySOC ?? station?.batterySoc),
  };
  const hasEnergy = totals.productionKwh + totals.loadKwh + totals.chargeKwh + totals.dischargeKwh + totals.importKwh + totals.exportKwh > 0;
  return hasEnergy ? totals : null;
}

export function deviceOnline(state: unknown, hasData: boolean): boolean {
  const value = num(state);
  if (value == null) return hasData;
  return value !== 0 && value !== 3;
}

export function sampleFromDeye(deviceBody: unknown, stationBody: unknown, fallbackTs = Date.now()): Sample {
  const device = asArray(deviceBody, ["deviceDataList", "deviceList", "list"])[0];
  const station = stationBody && typeof stationBody === "object" ? (stationBody as Record<string, unknown>) : null;
  if (!device && !station) throw new DeyeError("Deye Cloud returned no station or device telemetry");

  const mapped = device ? mapMeasurePoints(device.dataList) : {};
  const stationNum = (key: string) => (station ? num(station[key]) : null);

  const pvW = (typeof mapped.pvW === "number" ? mapped.pvW : null) ?? stationNum("generationPower") ?? 0;
  const loadW = (typeof mapped.loadW === "number" ? mapped.loadW : null) ?? stationNum("consumptionPower") ?? 0;
  // Deye BatteryPower / batteryPower is signed: negative = charging, positive = discharging. Keep the sign as-is.
  let batteryW = (typeof mapped.batteryW === "number" ? mapped.batteryW : null) ?? stationNum("batteryPower");
  if (batteryW == null) {
    const charge = stationNum("chargePower");
    const discharge = stationNum("dischargePower");
    if (charge != null || discharge != null) batteryW = (discharge ?? 0) - Math.abs(charge ?? 0);
    else batteryW = 0;
  }
  const soc = (typeof mapped.soc === "number" ? mapped.soc : null) ?? stationNum("batterySOC") ?? stationNum("batterySoc") ?? 0;

  let gridW = typeof mapped.gridW === "number" ? mapped.gridW : null;
  if (gridW == null) {
    const purchase = stationNum("purchasePower");
    const exported = stationNum("gridPower");
    const wire = stationNum("wirePower");
    if (purchase != null || exported != null) gridW = (purchase ?? 0) - (exported ?? 0);
    else gridW = wire ?? 0;
  }

  const pv1V = mappedNum(mapped, "pv1V");
  const pv1A = mappedNum(mapped, "pv1A");
  const pv2V = mappedNum(mapped, "pv2V");
  const pv2A = mappedNum(mapped, "pv2A");
  const pv3V = mappedNum(mapped, "pv3V");
  const pv3A = mappedNum(mapped, "pv3A");
  const pv1W = stringPowerWatts(mappedNum(mapped, "pv1W"), pv1V, pv1A);
  const pv2W = stringPowerWatts(mappedNum(mapped, "pv2W"), pv2V, pv2A);
  const pv3W = stringPowerWatts(mappedNum(mapped, "pv3W"), pv3V, pv3A);
  const acV = mappedNum(mapped, "acV");
  const acHz = mappedNum(mapped, "acHz");
  const modeRaw = typeof mapped.mode === "string" ? mapped.mode : null;
  const collection = device ? num(device.collectionTime) : null;
  const updated = station ? num(station.lastUpdateTime) : null;

  return {
    ts: epochMs(collection ?? updated, fallbackTs),
    source: "deye",
    pvW,
    pv1V,
    pv1A,
    pv1W,
    pv2V,
    pv2A,
    pv2W,
    pv3V,
    pv3A,
    pv3W,
    loadW,
    upsW: typeof mapped.upsW === "number" ? mapped.upsW : 0,
    gridW,
    gridStatus: gridStatusFrom(mapped, loadW, acV, gridW, acHz),
    batteryW,
    batterySoc: soc,
    batteryV: typeof mapped.batteryV === "number" ? mapped.batteryV : null,
    batteryA: typeof mapped.batteryA === "number" ? mapped.batteryA : null,
    batteryTemp: typeof mapped.batteryTemp === "number" ? mapped.batteryTemp : null,
    acV,
    acHz,
    inverterTemp: typeof mapped.inverterTemp === "number" ? mapped.inverterTemp : null,
    operatingMode: labelMode(modeRaw),
    online: device ? deviceOnline(device.deviceState, true) : true,
  };
}

export function parseStations(body: unknown): DeyeStation[] {
  return asArray(body, ["stationList", "list", "data"]).map((row) => ({
    id: num(row.id) ?? 0,
    name: String(row.name || row.stationName || "Station"),
    address: String(row.locationAddress || row.address || ""),
    lat: num(row.locationLat),
    lon: num(row.locationLng),
    timezone: row.regionTimezone != null ? String(row.regionTimezone) : null,
  }));
}

export function parseDevices(body: unknown): DeyeDevice[] {
  const rows: Record<string, unknown>[] = [
    ...asArray(body, ["deviceListItems", "deviceList", "list"]),
    ...asArray(body, ["stationList"]).flatMap((station) =>
      asArray(station, ["deviceListItems", "deviceList"]).map((device) => ({ ...device, stationId: device.stationId ?? station.id })),
    ),
  ];
  const seen = new Set<string>();
  const devices: DeyeDevice[] = [];
  for (const row of rows) {
    const sn = String(row.deviceSn || row.sn || "");
    if (!sn || seen.has(sn)) continue;
    seen.add(sn);
    devices.push({
      sn,
      type: String(row.deviceType || row.type || "INVERTER"),
      stationId: num(row.stationId),
      model: row.productName != null ? String(row.productName) : row.deviceModel != null ? String(row.deviceModel) : null,
    });
  }
  return devices;
}

export type HistoryPowerPoint = {
  ts: number;
  pvW?: number;
  loadW?: number;
  gridW?: number;
  batteryW?: number;
  batterySoc?: number;
};

export type HistoryEnergyPoint = {
  period: string;
  grain: "day" | "month";
  productionKwh?: number;
  loadKwh?: number;
  chargeKwh?: number;
  dischargeKwh?: number;
  importKwh?: number;
  exportKwh?: number;
  soc?: number;
};

function stampFrom(row: Record<string, unknown>): number | null {
  const direct = num(row.timeStamp ?? row.timestamp ?? row.collectionTime);
  if (direct != null) return epochMs(direct, Date.now());
  if (typeof row.time === "string" && row.time.trim()) {
    const parsed = Date.parse(row.time.includes("T") ? row.time : row.time.replace(" ", "T") + "Z");
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}


function historyPeriodFromRow(row: Record<string, unknown>, wanted: "day" | "month"): { period: string; grain: "day" | "month" } | null {
  const year = num(row.year);
  const month = num(row.month);
  const day = num(row.day);
  if (year != null && month != null) {
    const grain = wanted === "day" && day != null ? "day" : "month";
    return {
      grain,
      period:
        grain === "day"
          ? `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
          : `${year}-${String(month).padStart(2, "0")}`,
    };
  }
  const raw = String(row.timeStamp ?? row.timestamp ?? row.time ?? row.date ?? "");
  const match = raw.match(/(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (match) {
    const grain = wanted === "day" && match[3] ? "day" : "month";
    return { grain, period: grain === "day" ? `${match[1]}-${match[2]}-${match[3]}` : `${match[1]}-${match[2]}` };
  }
  const ts = stampFrom(row);
  if (ts == null) return null;
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ts));
  return wanted === "day" ? { grain: "day", period: ymd } : { grain: "month", period: ymd.slice(0, 7) };
}

export function parseStationHistory(body: unknown, granularity: number): { power: HistoryPowerPoint[]; energy: HistoryEnergyPoint[] } {
  const rows = asArray(body, ["stationDataItems", "dataList", "list", "items"]);
  const power: HistoryPowerPoint[] = [];
  const energy: HistoryEnergyPoint[] = [];
  for (const row of rows) {
    if (granularity <= 1) {
      const ts = stampFrom(row);
      if (ts == null) continue;
      const purchase = num(row.purchasePower);
      const exported = num(row.gridPower);
      const wire = num(row.wirePower);
      const gridW =
        purchase != null || exported != null ? (purchase ?? 0) - (exported ?? 0) : (wire ?? undefined);
      power.push({
        ts,
        pvW: num(row.generationPower) ?? undefined,
        loadW: num(row.consumptionPower) ?? undefined,
        gridW,
        batteryW: num(row.batteryPower) ?? undefined,
        batterySoc: num(row.batterySoc ?? row.batterySOC) ?? undefined,
      });
      continue;
    }
    const dated = historyPeriodFromRow(row, granularity === 2 ? "day" : "month");
    if (!dated) continue;
    const { period, grain } = dated;
    energy.push({
      period,
      grain,
      productionKwh: num(row.generationValue) ?? undefined,
      loadKwh: num(row.consumptionValue) ?? undefined,
      chargeKwh: num(row.chargeValue) ?? undefined,
      dischargeKwh: num(row.dischargeValue) ?? undefined,
      importKwh: num(row.purchaseValue) ?? undefined,
      exportKwh: num(row.gridValue) ?? undefined,
      soc: num(row.batterySoc ?? row.batterySOC) ?? undefined,
    });
  }
  return { power, energy };
}

export function parseDeviceHistory(body: unknown): HistoryPowerPoint[] {
  const rows = asArray(body, ["dataList", "list", "items"]);
  const points: HistoryPowerPoint[] = [];
  for (const row of rows) {
    const ts = stampFrom(row);
    if (ts == null) continue;
    const items = Array.isArray(row.itemList) ? row.itemList : Array.isArray(row.dataList) ? row.dataList : null;
    if (items) {
      const mapped = mapMeasurePoints(items);
      points.push({
        ts,
        pvW: typeof mapped.pvW === "number" ? mapped.pvW : undefined,
        loadW: typeof mapped.loadW === "number" ? mapped.loadW : undefined,
        gridW: typeof mapped.gridW === "number" ? mapped.gridW : undefined,
        batteryW: typeof mapped.batteryW === "number" ? mapped.batteryW : undefined,
        batterySoc: typeof mapped.soc === "number" ? mapped.soc : undefined,
      });
    }
  }
  return points;
}

export const DEVICE_HISTORY_POINTS = [
  "SOC",
  "TotalSolarPower",
  "TotalConsumptionPower",
  "TotalGridPower",
  "BatteryPower",
];

export class DeyeClient {
  constructor(
    private readonly credentials: DeyeCredentials,
    private readonly tokens: {
      get: () => StoredToken | null;
      set: (token: StoredToken) => void;
    },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  baseUrl(): string {
    return resolveDeyeBaseUrl(this.credentials.region, this.credentials.baseUrl);
  }

  async accessToken(force = false): Promise<string> {
    const current = this.tokens.get();
    const refreshBy = Date.now() + 2 * 24 * 3600 * 1000;
    if (!force && current && current.expiresAt > refreshBy && current.token) return current.token;
    const fresh = await this.obtainToken();
    this.tokens.set(fresh);
    return fresh.token;
  }

  async obtainToken(): Promise<StoredToken> {
    if (!this.credentials.appId || !this.credentials.appSecret || !this.credentials.email || !this.credentials.password) {
      throw new DeyeError("App ID, app secret, email, and password are required");
    }
    const url = `${this.baseUrl()}/account/token?appId=${encodeURIComponent(this.credentials.appId)}`;
    const payload: Record<string, string> = {
      appSecret: this.credentials.appSecret,
      email: this.credentials.email,
      password: deyePasswordField(this.credentials.password),
    };
    if (this.credentials.companyId && this.credentials.companyId !== "0") payload.companyId = this.credentials.companyId;
    const body = await postJson(url, null, payload, this.fetchImpl);
    const token = String(body.accessToken || body.token || "");
    if (!token) throw new DeyeError(String(body.msg || "Deye Cloud did not return an access token"), body.code != null ? String(body.code) : undefined);
    const obtainedAt = Date.now();
    return { token, obtainedAt, expiresAt: obtainedAt + normalizeExpires(body.expiresIn) * 1000 };
  }

  private async call(path: string, payload: unknown, retry = true): Promise<Record<string, unknown>> {
    const token = await this.accessToken();
    try {
      return await postJson(`${this.baseUrl()}${path}`, token, payload, this.fetchImpl);
    } catch (error) {
      if (retry && error instanceof DeyeError && error.auth) {
        await this.accessToken(true);
        return this.call(path, payload, false);
      }
      throw error;
    }
  }

  async stationList(): Promise<DeyeStation[]> {
    const stations: DeyeStation[] = [];
    for (let page = 1; page <= 5; page += 1) {
      const body = await this.call("/station/list", { page, size: 20 });
      const batch = parseStations(body);
      stations.push(...batch);
      if (batch.length < 20) break;
    }
    return stations;
  }

  async deviceList(): Promise<DeyeDevice[]> {
    const body = await this.call("/station/listWithDevice", { page: 1, size: 50, deviceType: "INVERTER" });
    return parseDevices(body);
  }

  async stationLatest(stationId: number): Promise<Record<string, unknown>> {
    return this.call("/station/latest", { stationId });
  }

  async deviceLatest(deviceSn: string): Promise<Record<string, unknown>> {
    return this.call("/device/latest", { deviceList: [deviceSn] });
  }

  async deviceHistory(deviceSn: string, startAt: string, measurePoints: string[] = DEVICE_HISTORY_POINTS, endAt = startAt): Promise<Record<string, unknown>> {
    try {
      return await this.call("/device/history", { deviceSn, granularity: 1, startAt, endAt, measurePoints });
    } catch (error) {
      if (measurePoints.length > 1 && error instanceof DeyeError && !error.auth) {
        return this.call("/device/history", { deviceSn, granularity: 1, startAt, endAt, measurePoints: ["SOC"] });
      }
      throw error;
    }
  }

  async stationHistory(stationId: number, granularity: number, startAt: string, endAt: string): Promise<Record<string, unknown>> {
    return this.call("/station/history", { stationId, granularity, startAt, endAt });
  }
}
