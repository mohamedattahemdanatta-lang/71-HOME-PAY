import { getStore } from "@netlify/blobs";
import { randomBytes } from "node:crypto";
import { hashPin, sha256Hex } from "./auth.mts";

export const DEFAULT_INSTAPAY_URL = "https://ipn.eg/S/attanbe/instapay/178cj3";

export interface BuildingConfig {
  buildingNameEn: string;
  buildingNameAr: string;
  currencyEn: string;
  currencyAr: string;
  paymentInfoEn: string;
  paymentInfoAr: string;
  instapayUrl?: string;
  appIcon?: string;
  ownerPinSalt: string;
  ownerPinHash: string;
  mustChangePin: boolean;
}

export interface UnitRecord {
  id: string;
  aptNumber: string;
  floor: string;
  name: string;
  phone: string;
  photo: string;
  active: boolean;
  depositBalance: number;
  depositNote: string;
}

export type ShareStatus = "unpaid" | "partial" | "pending_confirm" | "paid";

export interface BillShare {
  amount: number;
  paidAmount: number;
  status: ShareStatus;
  depositUsed?: number;
  paidAt?: string | null;
  refNote?: string;
  reportedAt?: string | null;
}

export interface BillRecord {
  id: string;
  category: string;
  title: string;
  month: string;
  totalAmount: number;
  splitMode: "equal" | "custom";
  dueDate: string;
  notes: string;
  instapayUrl?: string;
  createdAt: string;
  shares: Record<string, BillShare>;
}

export interface PushStats {
  targeted: number;
  sent: number;
  failed: number;
  removed: number;
}

export interface AlertRecord {
  id: string;
  type: "bill_due" | "reminder" | "payment_update" | "announcement" | "urgent";
  title: string;
  body: string;
  targetType: "all" | "unpaid" | "bill_unpaid" | "units" | "owner";
  targetUnitIds: string[];
  billId?: string | null;
  createdAt: string;
  pushStats?: PushStats;
}

export interface StoredSubscription {
  key: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  unitId: string;
  role: "neighbor" | "owner";
  deviceLabel: string;
  updatedAt: string;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const STORE_NAME = "baytbills-data";

export function dataStore() {
  return getStore({ name: STORE_NAME, consistency: "strong" });
}

export function round2(n: unknown): number {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

export function normalizeUnit(u: Partial<UnitRecord> & { id: string }): UnitRecord {
  return {
    id: u.id,
    aptNumber: String(u.aptNumber || "").trim(),
    floor: String(u.floor || "").trim(),
    name: String(u.name || "").trim(),
    phone: String(u.phone || "").trim(),
    photo: typeof u.photo === "string" && u.photo.startsWith("data:image/") ? u.photo.slice(0, 120000) : "",
    active: u.active !== false,
    depositBalance: round2(u.depositBalance ?? 0),
    depositNote: String(u.depositNote || "").trim(),
  };
}

export function deriveShareStatus(amount: number, paidAmount: number, currentStatus?: ShareStatus): ShareStatus {
  const amt = round2(Math.max(0, amount));
  const paid = round2(Math.max(0, paidAmount));
  if (amt === 0) return "paid";
  if (paid >= amt) return "paid";
  if (currentStatus === "pending_confirm") return "pending_confirm";
  if (paid > 0) return "partial";
  return "unpaid";
}

export function normalizeBill(b: BillRecord): BillRecord {
  const shares: Record<string, BillShare> = {};
  for (const [uid, raw] of Object.entries(b.shares || {})) {
    const amount = round2(Math.max(0, Number(raw?.amount || 0)));
    let paidAmount =
      typeof raw?.paidAmount === "number" && Number.isFinite(raw.paidAmount)
        ? round2(Math.max(0, raw.paidAmount))
        : raw?.status === "paid"
        ? amount
        : 0;
    if (paidAmount > amount) paidAmount = amount;
    const status = deriveShareStatus(amount, paidAmount, raw?.status);
    shares[uid] = {
      amount,
      paidAmount,
      status,
      depositUsed: typeof raw?.depositUsed === "number" ? round2(Math.max(0, raw.depositUsed)) : 0,
      paidAt: status === "paid" ? raw?.paidAt || new Date().toISOString() : null,
      refNote: raw?.refNote || "",
      reportedAt: raw?.reportedAt || null,
    };
  }
  return {
    ...b,
    totalAmount: round2(b.totalAmount),
    instapayUrl: typeof b.instapayUrl === "string" ? b.instapayUrl.trim().slice(0, 240) : "",
    shares,
  };
}

function defaultConfig(): BuildingConfig {
  const { salt, hash } = hashPin("1234");
  return {
    buildingNameEn: "71 HOME",
    buildingNameAr: "71 HOME — عمارة 71",
    currencyEn: "EGP",
    currencyAr: "ج.م",
    paymentInfoEn: "InstaPay: attanbe@instapay • Or cash to building owner",
    paymentInfoAr: "إنستاباي: attanbe@instapay • أو نقداً لمالك العمارة",
    instapayUrl: DEFAULT_INSTAPAY_URL,
    appIcon: "",
    ownerPinSalt: salt,
    ownerPinHash: hash,
    mustChangePin: true,
  };
}

function defaultUnits(): UnitRecord[] {
  return [
    { id: "u1", aptNumber: "1", floor: "1", name: "Building Owner (Apt 1)", phone: "201000000001", photo: "", active: true, depositBalance: 0, depositNote: "" },
    { id: "u2", aptNumber: "2", floor: "1", name: "Ahmed Hassan", phone: "201000000002", photo: "", active: true, depositBalance: 0, depositNote: "" },
    { id: "u3", aptNumber: "3", floor: "2", name: "Mahmoud Ali", phone: "201000000003", photo: "", active: true, depositBalance: 0, depositNote: "" },
    { id: "u4", aptNumber: "4", floor: "2", name: "Youssef Ibrahim", phone: "201000000004", photo: "", active: true, depositBalance: 0, depositNote: "" },
    { id: "u5", aptNumber: "5", floor: "3", name: "Tarek Mansour", phone: "201000000005", photo: "", active: true, depositBalance: 0, depositNote: "" },
    { id: "u6", aptNumber: "6", floor: "3", name: "Khaled Samir", phone: "201000000006", photo: "", active: true, depositBalance: 0, depositNote: "" },
  ];
}

function defaultBills(): BillRecord[] {
  return [];
}

function defaultAlerts(): AlertRecord[] {
  const now = new Date().toISOString();
  return [
    {
      id: "a-welcome",
      type: "announcement",
      title: "Welcome to 71 HOME / أهلاً بكم في 71 HOME",
      body: "Select your apartment and tap Enable Notifications so you receive instant alerts for electricity, water, and building bills.",
      targetType: "all",
      targetUnitIds: [],
      createdAt: now,
    },
  ];
}

export async function getConfig(): Promise<BuildingConfig> {
  const store = dataStore();
  let cfg = (await store.get("meta/config", { type: "json" })) as BuildingConfig | null;
  if (!cfg) {
    cfg = defaultConfig();
    await store.setJSON("meta/config", cfg);
  }
  return cfg;
}

export async function saveConfig(cfg: BuildingConfig): Promise<void> {
  await dataStore().setJSON("meta/config", cfg);
}

export async function getUnits(): Promise<UnitRecord[]> {
  const store = dataStore();
  let units = (await store.get("meta/units", { type: "json" })) as UnitRecord[] | null;
  if (!units) {
    units = defaultUnits();
    await store.setJSON("meta/units", units);
  }
  return units.map((u) => normalizeUnit(u));
}

export async function saveUnits(units: UnitRecord[]): Promise<void> {
  await dataStore().setJSON("meta/units", units.map((u) => normalizeUnit(u)));
}

export async function getBills(): Promise<BillRecord[]> {
  const store = dataStore();
  let bills = (await store.get("meta/bills", { type: "json" })) as BillRecord[] | null;
  if (!bills) {
    bills = defaultBills();
    await store.setJSON("meta/bills", bills);
  }
  return bills.map((b) => normalizeBill(b));
}

export async function saveBills(bills: BillRecord[]): Promise<void> {
  await dataStore().setJSON("meta/bills", bills.map((b) => normalizeBill(b)));
}

export async function getAlerts(): Promise<AlertRecord[]> {
  const store = dataStore();
  let alerts = (await store.get("meta/alerts", { type: "json" })) as AlertRecord[] | null;
  if (!alerts) {
    alerts = defaultAlerts();
    await store.setJSON("meta/alerts", alerts);
  }
  return alerts;
}

export async function saveAlerts(alerts: AlertRecord[]): Promise<void> {
  const trimmed = alerts.slice(0, 100);
  await dataStore().setJSON("meta/alerts", trimmed);
}

export async function getTokenSecret(): Promise<string> {
  const envSecret = Netlify.env.get("OWNER_TOKEN_SECRET");
  if (envSecret && envSecret.length >= 16) return envSecret;

  const store = dataStore();
  const existing = (await store.get("_system/secret", { type: "json" })) as { secret: string } | null;
  if (existing && existing.secret) return existing.secret;

  const secret = randomBytes(32).toString("hex");
  await store.setJSON("_system/secret", { secret });
  return secret;
}

export function subKeyForEndpoint(endpoint: string): string {
  return `sub/${sha256Hex(endpoint)}`;
}

export async function upsertSubscription(sub: Omit<StoredSubscription, "key" | "updatedAt">): Promise<StoredSubscription> {
  const key = subKeyForEndpoint(sub.endpoint);
  const record: StoredSubscription = {
    ...sub,
    key,
    updatedAt: new Date().toISOString(),
  };
  await dataStore().setJSON(key, record);
  return record;
}

export async function deleteSubscriptionByEndpoint(endpoint: string): Promise<void> {
  await dataStore().delete(subKeyForEndpoint(endpoint));
}

export async function deleteSubscriptionByKey(key: string): Promise<void> {
  await dataStore().delete(key);
}

export async function listAllSubscriptions(): Promise<StoredSubscription[]> {
  const store = dataStore();
  const { blobs } = await store.list({ prefix: "sub/" });
  const results = await Promise.all(
    blobs.map(async (b) => {
      try {
        const item = (await store.get(b.key, { type: "json" })) as StoredSubscription | null;
        return item;
      } catch {
        return null;
      }
    })
  );
  return results.filter((x): x is StoredSubscription => Boolean(x && x.endpoint && x.keys));
}

export function sanitizeConfig(cfg: BuildingConfig) {
  return {
    buildingNameEn: cfg.buildingNameEn,
    buildingNameAr: cfg.buildingNameAr,
    currencyEn: cfg.currencyEn,
    currencyAr: cfg.currencyAr,
    paymentInfoEn: cfg.paymentInfoEn,
    paymentInfoAr: cfg.paymentInfoAr,
    instapayUrl: typeof cfg.instapayUrl === "string" ? cfg.instapayUrl : DEFAULT_INSTAPAY_URL,
    appIcon: typeof cfg.appIcon === "string" ? cfg.appIcon : "",
    mustChangePin: cfg.mustChangePin,
  };
}
