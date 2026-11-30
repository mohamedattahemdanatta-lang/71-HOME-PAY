import { getStore } from "@netlify/blobs";
import { randomBytes } from "node:crypto";
import { hashPin, sha256Hex } from "./auth.mts";

export const DEFAULT_INSTAPAY_URL = "https://ipn.eg/S/attanbe/instapay/178cj3";
export const DEFAULT_SWITCH_CODE = "7100";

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
  switchCodeSalt?: string;
  switchCodeHash?: string;
  switchCodePlain?: string;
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
  proofUpdatedAt?: string | null;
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
  billImageUpdatedAt?: string | null;
  createdAt: string;
  shares: Record<string, BillShare>;
}

export interface PollOption {
  id: string;
  text: string;
}

export interface PollRecord {
  id: string;
  question: string;
  description?: string;
  options: PollOption[];
  votes: Record<string, string>;
  status: "open" | "closed";
  createdByRole: "owner" | "neighbor";
  createdByUnitId?: string;
  createdByLabel: string;
  createdAt: string;
}

export interface ExpenseSubmissionRecord {
  id: string;
  kind?: "expense" | "deposit";
  unitId: string;
  unitLabel: string;
  category: string;
  title: string;
  amount: number;
  notes: string;
  imageUpdatedAt?: string | null;
  status: "pending" | "approved" | "credited" | "declined";
  ownerNote?: string;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface PushStats {
  targeted: number;
  sent: number;
  failed: number;
  removed: number;
  targetedUnits?: number;
  targetedUnitLabels?: string[];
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

export function normalizeGroupId(raw?: string | null): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  if (!cleaned || cleaned === "default") return "default";
  return cleaned;
}

export function isValidCustomGroupId(id: string): boolean {
  return id !== "default" && /^[a-z0-9][a-z0-9-]{2,31}$/.test(id);
}

function gKey(groupId: string, key: string): string {
  const g = normalizeGroupId(groupId);
  return g === "default" ? key : `g/${g}/${key}`;
}

export async function groupExists(groupId: string): Promise<boolean> {
  const g = normalizeGroupId(groupId);
  if (g === "default") return true;
  const cfg = (await dataStore().get(gKey(g, "meta/config"), { type: "json" })) as BuildingConfig | null;
  return Boolean(cfg && cfg.ownerPinHash);
}

export async function createGroup(params: {
  groupId: string;
  buildingNameEn: string;
  buildingNameAr: string;
  ownerPin: string;
  currencyEn?: string;
  currencyAr?: string;
  instapayUrl?: string;
  apartmentCount?: number;
}): Promise<{ config: BuildingConfig; units: UnitRecord[] }> {
  const g = normalizeGroupId(params.groupId);
  const { salt, hash } = hashPin(params.ownerPin);
  const initSwitchCode = params.ownerPin.trim() === DEFAULT_SWITCH_CODE ? "7101" : DEFAULT_SWITCH_CODE;
  const sw = hashPin(initSwitchCode);
  const nameEn = String(params.buildingNameEn || "").trim().slice(0, 80) || "Building Bills";
  const nameAr = String(params.buildingNameAr || "").trim().slice(0, 80) || nameEn;
  const curEn = String(params.currencyEn || "EGP").trim().slice(0, 12) || "EGP";
  const curAr = String(params.currencyAr || "ج.م").trim().slice(0, 12) || "ج.م";
  const ipUrl = String(params.instapayUrl || "").trim().slice(0, 240);

  const cfg: BuildingConfig = {
    buildingNameEn: nameEn,
    buildingNameAr: nameAr,
    currencyEn: curEn,
    currencyAr: curAr,
    paymentInfoEn: ipUrl ? `InstaPay: ${ipUrl} • Or cash to owner` : "Pay cash or transfer to building owner",
    paymentInfoAr: ipUrl ? `إنستاباي: ${ipUrl} • أو نقداً لمالك العمارة` : "الدفع نقداً أو تحويل لمالك العمارة",
    instapayUrl: ipUrl,
    appIcon: "",
    ownerPinSalt: salt,
    ownerPinHash: hash,
    mustChangePin: false,
    switchCodeSalt: sw.salt,
    switchCodeHash: sw.hash,
    switchCodePlain: initSwitchCode,
  };

  const count = Math.min(50, Math.max(1, Math.round(Number(params.apartmentCount) || 4)));
  const units: UnitRecord[] = [];
  for (let i = 1; i <= count; i++) {
    units.push({
      id: `u${i}`,
      aptNumber: String(i),
      floor: String(Math.ceil(i / 2)),
      name: i === 1 ? "Owner / Admin" : "",
      phone: "",
      photo: "",
      active: true,
      depositBalance: 0,
      depositNote: "",
    });
  }

  const alerts: AlertRecord[] = [
    {
      id: "a-welcome",
      type: "announcement",
      title: `Welcome to ${nameEn} / أهلاً بكم في ${nameAr}`,
      body: "Select your apartment or unit and tap Enable Notifications to receive instant bill alerts.",
      targetType: "all",
      targetUnitIds: [],
      createdAt: new Date().toISOString(),
    },
  ];

  const store = dataStore();
  await Promise.all([
    store.setJSON(gKey(g, "meta/config"), cfg),
    store.setJSON(gKey(g, "meta/units"), units),
    store.setJSON(gKey(g, "meta/bills"), []),
    store.setJSON(gKey(g, "meta/alerts"), alerts),
  ]);

  return { config: cfg, units };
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
      proofUpdatedAt: raw?.proofUpdatedAt || null,
    };
  }
  return {
    ...b,
    totalAmount: round2(b.totalAmount),
    instapayUrl: typeof b.instapayUrl === "string" ? b.instapayUrl.trim().slice(0, 240) : "",
    billImageUpdatedAt: b.billImageUpdatedAt || null,
    shares,
  };
}

function defaultConfig(): BuildingConfig {
  const { salt, hash } = hashPin("1234");
  const sw = hashPin(DEFAULT_SWITCH_CODE);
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
    switchCodeSalt: sw.salt,
    switchCodeHash: sw.hash,
    switchCodePlain: DEFAULT_SWITCH_CODE,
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

export async function getConfig(groupId = "default"): Promise<BuildingConfig> {
  const g = normalizeGroupId(groupId);
  const store = dataStore();
  let cfg = (await store.get(gKey(g, "meta/config"), { type: "json" })) as BuildingConfig | null;
  if (!cfg) {
    cfg = defaultConfig();
    await store.setJSON(gKey(g, "meta/config"), cfg);
  }
  return cfg;
}

export async function saveConfig(cfg: BuildingConfig, groupId = "default"): Promise<void> {
  await dataStore().setJSON(gKey(groupId, "meta/config"), cfg);
}

export async function getUnits(groupId = "default"): Promise<UnitRecord[]> {
  const g = normalizeGroupId(groupId);
  const store = dataStore();
  let units = (await store.get(gKey(g, "meta/units"), { type: "json" })) as UnitRecord[] | null;
  if (!units) {
    units = defaultUnits();
    await store.setJSON(gKey(g, "meta/units"), units);
  }
  return units.map((u) => normalizeUnit(u));
}

export async function saveUnits(units: UnitRecord[], groupId = "default"): Promise<void> {
  await dataStore().setJSON(gKey(groupId, "meta/units"), units.map((u) => normalizeUnit(u)));
}

export async function getBills(groupId = "default"): Promise<BillRecord[]> {
  const g = normalizeGroupId(groupId);
  const store = dataStore();
  let bills = (await store.get(gKey(g, "meta/bills"), { type: "json" })) as BillRecord[] | null;
  if (!bills) {
    bills = defaultBills();
    await store.setJSON(gKey(g, "meta/bills"), bills);
  }
  return bills.map((b) => normalizeBill(b));
}

export async function saveBills(bills: BillRecord[], groupId = "default"): Promise<void> {
  await dataStore().setJSON(gKey(groupId, "meta/bills"), bills.map((b) => normalizeBill(b)));
}

export async function getAlerts(groupId = "default"): Promise<AlertRecord[]> {
  const g = normalizeGroupId(groupId);
  const store = dataStore();
  let alerts = (await store.get(gKey(g, "meta/alerts"), { type: "json" })) as AlertRecord[] | null;
  if (!alerts) {
    alerts = defaultAlerts();
    await store.setJSON(gKey(g, "meta/alerts"), alerts);
  }
  return alerts;
}

export async function saveAlerts(alerts: AlertRecord[], groupId = "default"): Promise<void> {
  const trimmed = alerts.slice(0, 100);
  await dataStore().setJSON(gKey(groupId, "meta/alerts"), trimmed);
}

export async function savePaymentProof(
  billId: string,
  unitId: string,
  dataUrl: string,
  groupId = "default"
): Promise<string> {
  const updatedAt = new Date().toISOString();
  await dataStore().setJSON(gKey(groupId, `proof/${billId}/${unitId}`), {
    dataUrl: dataUrl.slice(0, 800000),
    updatedAt,
  });
  return updatedAt;
}

export async function getPaymentProof(billId: string, unitId: string, groupId = "default"): Promise<string | null> {
  const rec = (await dataStore().get(gKey(groupId, `proof/${billId}/${unitId}`), { type: "json" })) as {
    dataUrl?: string;
  } | null;
  return rec && typeof rec.dataUrl === "string" ? rec.dataUrl : null;
}

export async function saveBillImage(
  billId: string,
  dataUrl: string,
  groupId = "default"
): Promise<string> {
  const updatedAt = new Date().toISOString();
  await dataStore().setJSON(gKey(groupId, `bill-img/${billId}`), {
    dataUrl: dataUrl.slice(0, 800000),
    updatedAt,
  });
  return updatedAt;
}

export async function getBillImage(billId: string, groupId = "default"): Promise<string | null> {
  const rec = (await dataStore().get(gKey(groupId, `bill-img/${billId}`), { type: "json" })) as {
    dataUrl?: string;
  } | null;
  return rec && typeof rec.dataUrl === "string" ? rec.dataUrl : null;
}

export async function getPolls(groupId = "default"): Promise<PollRecord[]> {
  const g = normalizeGroupId(groupId);
  const items = (await dataStore().get(gKey(g, "meta/polls"), { type: "json" })) as PollRecord[] | null;
  return Array.isArray(items) ? items : [];
}

export async function savePolls(polls: PollRecord[], groupId = "default"): Promise<void> {
  await dataStore().setJSON(gKey(groupId, "meta/polls"), polls.slice(0, 50));
}

export async function getSubmissions(groupId = "default"): Promise<ExpenseSubmissionRecord[]> {
  const g = normalizeGroupId(groupId);
  const items = (await dataStore().get(gKey(g, "meta/submissions"), { type: "json" })) as ExpenseSubmissionRecord[] | null;
  return Array.isArray(items) ? items : [];
}

export async function saveSubmissions(submissions: ExpenseSubmissionRecord[], groupId = "default"): Promise<void> {
  await dataStore().setJSON(gKey(groupId, "meta/submissions"), submissions.slice(0, 60));
}

export async function saveSubmissionImage(
  subId: string,
  dataUrl: string,
  groupId = "default"
): Promise<string> {
  const updatedAt = new Date().toISOString();
  await dataStore().setJSON(gKey(groupId, `submission-img/${subId}`), {
    dataUrl: dataUrl.slice(0, 800000),
    updatedAt,
  });
  return updatedAt;
}

export async function getSubmissionImage(subId: string, groupId = "default"): Promise<string | null> {
  const rec = (await dataStore().get(gKey(groupId, `submission-img/${subId}`), { type: "json" })) as {
    dataUrl?: string;
  } | null;
  return rec && typeof rec.dataUrl === "string" ? rec.dataUrl : null;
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

export function subKeyForEndpoint(endpoint: string, groupId = "default"): string {
  return gKey(groupId, `sub/${sha256Hex(endpoint)}`);
}

export async function upsertSubscription(
  sub: Omit<StoredSubscription, "key" | "updatedAt">,
  groupId = "default"
): Promise<StoredSubscription> {
  const key = subKeyForEndpoint(sub.endpoint, groupId);
  const record: StoredSubscription = {
    ...sub,
    key,
    updatedAt: new Date().toISOString(),
  };
  await dataStore().setJSON(key, record);
  return record;
}

export async function deleteSubscriptionByEndpoint(endpoint: string, groupId = "default"): Promise<void> {
  await dataStore().delete(subKeyForEndpoint(endpoint, groupId));
}

export async function deleteSubscriptionByKey(key: string): Promise<void> {
  await dataStore().delete(key);
}

export async function listAllSubscriptions(groupId = "default"): Promise<StoredSubscription[]> {
  const store = dataStore();
  const { blobs } = await store.list({ prefix: gKey(groupId, "sub/") });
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

export function sanitizeConfig(cfg: BuildingConfig, groupId = "default", isOwner = false) {
  const g = normalizeGroupId(groupId);
  return {
    buildingNameEn: cfg.buildingNameEn,
    buildingNameAr: cfg.buildingNameAr,
    currencyEn: cfg.currencyEn,
    currencyAr: cfg.currencyAr,
    paymentInfoEn: cfg.paymentInfoEn,
    paymentInfoAr: cfg.paymentInfoAr,
    instapayUrl: typeof cfg.instapayUrl === "string" ? cfg.instapayUrl : (g === "default" ? DEFAULT_INSTAPAY_URL : ""),
    appIcon: typeof cfg.appIcon === "string" ? cfg.appIcon : "",
    mustChangePin: cfg.mustChangePin,
    switchCodeRequired: true,
    switchCode: isOwner ? (cfg.switchCodePlain || DEFAULT_SWITCH_CODE) : "",
  };
}
