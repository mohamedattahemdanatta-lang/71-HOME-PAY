import type { Config, Context } from "@netlify/functions";
import { randomUUID } from "node:crypto";
import { createOwnerToken, hashPin, verifyOwnerToken, verifyPin } from "./_lib/auth.mts";
import { getVapidKeys, sendPushToSubscriptions } from "./_lib/push.mts";
import {
  type AlertRecord,
  type BillRecord,
  type BillShare,
  deleteSubscriptionByEndpoint,
  deriveShareStatus,
  getAlerts,
  getBills,
  getConfig,
  getTokenSecret,
  getUnits,
  listAllSubscriptions,
  normalizeBill,
  round2,
  sanitizeConfig,
  saveAlerts,
  saveBills,
  saveConfig,
  saveUnits,
  type ShareStatus,
  type UnitRecord,
  upsertSubscription,
} from "./_lib/store.mts";

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errRes(message: string, status = 400): Response {
  return jsonRes({ ok: false, error: message }, status);
}

async function readJson<T = Record<string, unknown>>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

function countUnpaidBillsForUnit(bills: BillRecord[], unitId: string): number {
  let count = 0;
  for (const b of bills) {
    const sh = b.shares && b.shares[unitId];
    if (!sh) continue;
    const rem = round2(Math.max(0, Number(sh.amount || 0) - Number(sh.paidAmount || 0)));
    if (sh.status !== "paid" && sh.status !== "pending_confirm" && rem > 0) {
      count += 1;
    }
  }
  return count;
}

export default async (req: Request, _context: Context): Promise<Response> => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method.toUpperCase();

  if (method === "GET" && path === "/api/health") {
    return jsonRes({ ok: true, service: "baytbills", ts: new Date().toISOString() });
  }

  if (method === "GET" && path === "/api/app-icon") {
    const cfg = await getConfig();
    const match = typeof cfg.appIcon === "string"
      ? cfg.appIcon.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+\/=]+)$/)
      : null;
    if (match) {
      const buf = Buffer.from(match[2], "base64");
      return new Response(buf, {
        status: 200,
        headers: {
          "content-type": match[1],
          "cache-control": "no-cache",
        },
      });
    }
    return new Response(null, {
      status: 302,
      headers: { location: "/icons/icon-192.png", "cache-control": "no-cache" },
    });
  }

  const secret = await getTokenSecret();
  const isOwner = verifyOwnerToken(req, secret);

  // GET /api/state
  if (method === "GET" && path === "/api/state") {
    const [cfg, units, bills, alerts, subs, vapid] = await Promise.all([
      getConfig(),
      getUnits(),
      getBills(),
      getAlerts(),
      listAllSubscriptions(),
      getVapidKeys(),
    ]);

    const pushUnitCounts: Record<string, number> = {};
    let ownerPushCount = 0;
    for (const s of subs) {
      if (s.role === "owner" || s.unitId === "__owner__") {
        ownerPushCount += 1;
      }
      if (s.unitId && s.unitId !== "__owner__") {
        pushUnitCounts[s.unitId] = (pushUnitCounts[s.unitId] || 0) + 1;
      }
    }

    const safeUnits = units.map((u) => ({
      id: u.id,
      aptNumber: u.aptNumber,
      floor: u.floor,
      name: u.name,
      phone: isOwner ? u.phone : "",
      photo: u.photo || "",
      active: u.active,
      depositBalance: u.depositBalance,
      depositNote: u.depositNote,
    }));

    return jsonRes({
      ok: true,
      cloud: true,
      isOwner,
      config: sanitizeConfig(cfg),
      units: safeUnits,
      bills,
      alerts,
      vapidPublicKey: vapid.publicKey,
      pushUnitCounts,
      ownerPushCount,
    });
  }

  // POST /api/owner/login
  if (method === "POST" && path === "/api/owner/login") {
    const body = await readJson<{ pin?: string }>(req);
    const pin = String(body?.pin ?? "").trim();
    if (!pin) return errRes("PIN is required", 400);

    const cfg = await getConfig();
    if (!verifyPin(pin, cfg.ownerPinSalt, cfg.ownerPinHash)) {
      return errRes("Invalid Owner PIN", 401);
    }

    const token = createOwnerToken(secret);
    return jsonRes({
      ok: true,
      token,
      mustChangePin: cfg.mustChangePin,
    });
  }

  // POST /api/push/subscribe
  if (method === "POST" && path === "/api/push/subscribe") {
    const body = await readJson<{
      subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      unitId?: string;
      role?: "neighbor" | "owner";
      deviceLabel?: string;
    }>(req);

    const sub = body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      return errRes("Invalid push subscription object", 400);
    }

    const role = body?.role === "owner" && isOwner ? "owner" : "neighbor";
    const rawUnitId = String(body?.unitId || "").trim();
    const unitId = rawUnitId || (role === "owner" ? "__owner__" : "");
    if (role === "neighbor" && !unitId) {
      return errRes("Select an apartment unit before enabling notifications", 400);
    }

    await upsertSubscription({
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      unitId,
      role,
      deviceLabel: String(body?.deviceLabel || "Mobile Browser").slice(0, 80),
    });

    return jsonRes({ ok: true, unitId, role });
  }

  // POST /api/push/unsubscribe
  if (method === "POST" && path === "/api/push/unsubscribe") {
    const body = await readJson<{ endpoint?: string }>(req);
    const endpoint = String(body?.endpoint || "").trim();
    if (!endpoint) return errRes("Endpoint is required", 400);
    await deleteSubscriptionByEndpoint(endpoint);
    return jsonRes({ ok: true });
  }

  // POST /api/push/test
  if (method === "POST" && path === "/api/push/test") {
    const body = await readJson<{
      subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      lang?: string;
    }>(req);
    const sub = body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      return errRes("Push subscription missing", 400);
    }
    const isAr = body?.lang === "ar";
    const stats = await sendPushToSubscriptions(
      [
        {
          key: "",
          endpoint: sub.endpoint,
          keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
          unitId: "test",
          role: "neighbor",
          deviceLabel: "Test",
          updatedAt: new Date().toISOString(),
        },
      ],
      {
        title: isAr ? "إشعار تجريبي — 71 HOME" : "Test Notification — 71 HOME",
        body: isAr
          ? "الإشعارات تعمل بنجاح على هذا الهاتف! ستصلك تنبيهات الفواتير هنا."
          : "Push alerts are active on this phone! Bill reminders will arrive here.",
        url: "./#alerts",
        tag: `test-${Date.now()}`,
        badgeCount: 1,
      }
    );
    return jsonRes({ ok: true, pushStats: stats });
  }

  // POST /api/neighbor/report-paid
  if (method === "POST" && path === "/api/neighbor/report-paid") {
    const body = await readJson<{ billId?: string; unitId?: string; refNote?: string }>(req);
    const billId = String(body?.billId || "").trim();
    const unitId = String(body?.unitId || "").trim();
    const refNote = String(body?.refNote || "").trim().slice(0, 140);
    if (!billId || !unitId) return errRes("billId and unitId are required", 400);

    const [bills, units, cfg] = await Promise.all([getBills(), getUnits(), getConfig()]);
    const billIdx = bills.findIndex((b) => b.id === billId);
    if (billIdx === -1) return errRes("Bill not found", 404);
    const bill = bills[billIdx];
    const share = bill.shares[unitId];
    if (!share) return errRes("Apartment share not found on this bill", 404);

    if (share.status !== "paid") {
      bill.shares[unitId] = {
        ...share,
        status: "pending_confirm",
        refNote: refNote || share.refNote || "",
        reportedAt: new Date().toISOString(),
      };
      bills[billIdx] = bill;
      await saveBills(bills);
    }

    const unit = units.find((u) => u.id === unitId);
    const unitLabel = unit ? `Apt ${unit.aptNumber} (${unit.name})` : unitId;
    const subs = await listAllSubscriptions();
    const ownerSubs = subs.filter((s) => s.role === "owner" || s.unitId === "__owner__");

    const remaining = round2(Math.max(0, share.amount - (share.paidAmount || 0)));
    const pushStats = await sendPushToSubscriptions(ownerSubs, {
      title: `Payment Reported • ${unitLabel}`,
      body: `${bill.title}: ${remaining} ${cfg.currencyEn}${refNote ? ` (${refNote})` : ""}`,
      url: `./#bill/${bill.id}`,
      tag: `paid-report-${bill.id}-${unitId}`,
      badgeCount: 1,
    });

    return jsonRes({ ok: true, bill, pushStats });
  }

  // All routes below require Owner authentication
  if (!isOwner) {
    return errRes("Owner authentication required", 401);
  }

  // POST /api/owner/settings
  if (method === "POST" && path === "/api/owner/settings") {
    const body = await readJson<{
      buildingNameEn?: string;
      buildingNameAr?: string;
      currencyEn?: string;
      currencyAr?: string;
      paymentInfoEn?: string;
      paymentInfoAr?: string;
      instapayUrl?: string;
      appIcon?: string;
      newPin?: string;
    }>(req);
    if (!body) return errRes("Invalid JSON body", 400);

    const cfg = await getConfig();
    if (typeof body.buildingNameEn === "string" && body.buildingNameEn.trim()) {
      cfg.buildingNameEn = body.buildingNameEn.trim().slice(0, 80);
    }
    if (typeof body.buildingNameAr === "string" && body.buildingNameAr.trim()) {
      cfg.buildingNameAr = body.buildingNameAr.trim().slice(0, 80);
    }
    if (typeof body.currencyEn === "string" && body.currencyEn.trim()) {
      cfg.currencyEn = body.currencyEn.trim().slice(0, 12);
    }
    if (typeof body.currencyAr === "string" && body.currencyAr.trim()) {
      cfg.currencyAr = body.currencyAr.trim().slice(0, 12);
    }
    if (typeof body.paymentInfoEn === "string") {
      cfg.paymentInfoEn = body.paymentInfoEn.trim().slice(0, 240);
    }
    if (typeof body.paymentInfoAr === "string") {
      cfg.paymentInfoAr = body.paymentInfoAr.trim().slice(0, 240);
    }
    if (typeof body.instapayUrl === "string") {
      cfg.instapayUrl = body.instapayUrl.trim().slice(0, 240);
    }
    if (typeof body.appIcon === "string") {
      if (body.appIcon === "") {
        cfg.appIcon = "";
      } else if (body.appIcon.startsWith("data:image/")) {
        cfg.appIcon = body.appIcon.slice(0, 180000);
      }
    }
    if (typeof body.newPin === "string" && body.newPin.trim()) {
      const nextPin = body.newPin.trim();
      if (nextPin.length < 4 || nextPin.length > 16) {
        return errRes("PIN must be 4 to 16 characters", 400);
      }
      const hashed = hashPin(nextPin);
      cfg.ownerPinSalt = hashed.salt;
      cfg.ownerPinHash = hashed.hash;
      cfg.mustChangePin = false;
    }

    await saveConfig(cfg);
    return jsonRes({ ok: true, config: sanitizeConfig(cfg) });
  }

  // POST /api/owner/units
  if (method === "POST" && path === "/api/owner/units") {
    const body = await readJson<{
      action?: "create" | "update" | "delete" | "adjust_deposit";
      unit?: Partial<UnitRecord>;
      unitId?: string;
      mode?: "add" | "deduct" | "set";
      amount?: number;
      note?: string;
    }>(req);
    if (!body?.action) return errRes("action is required", 400);

    const units = await getUnits();

    if (body.action === "create") {
      const aptNumber = String(body.unit?.aptNumber || "").trim();
      const name = String(body.unit?.name || "").trim();
      if (!aptNumber) return errRes("Apartment name or number is required", 400);

      const rawPhoto = typeof body.unit?.photo === "string" && body.unit.photo.startsWith("data:image/") ? body.unit.photo.slice(0, 120000) : "";
      const newUnit: UnitRecord = {
        id: `u-${randomUUID().slice(0, 8)}`,
        aptNumber: aptNumber.slice(0, 48),
        floor: String(body.unit?.floor || "").trim().slice(0, 16),
        name: name.slice(0, 80),
        phone: String(body.unit?.phone || "").replace(/[^\d+]/g, "").slice(0, 24),
        photo: rawPhoto,
        active: body.unit?.active !== false,
        depositBalance: round2(body.unit?.depositBalance ?? 0),
        depositNote: String(body.unit?.depositNote || "").trim().slice(0, 160),
      };
      units.push(newUnit);
      await saveUnits(units);
      return jsonRes({ ok: true, unit: newUnit, units });
    }

    if (body.action === "update") {
      const id = String(body.unit?.id || body.unitId || "").trim();
      const idx = units.findIndex((u) => u.id === id);
      if (idx === -1) return errRes("Unit not found", 404);
      const cur = units[idx];
      let nextPhoto = cur.photo || "";
      if (typeof body.unit?.photo === "string") {
        nextPhoto = body.unit.photo === "" ? "" : (body.unit.photo.startsWith("data:image/") ? body.unit.photo.slice(0, 120000) : nextPhoto);
      }
      units[idx] = {
        ...cur,
        aptNumber: typeof body.unit?.aptNumber === "string" ? body.unit.aptNumber.trim().slice(0, 48) || cur.aptNumber : cur.aptNumber,
        floor: typeof body.unit?.floor === "string" ? body.unit.floor.trim().slice(0, 16) : cur.floor,
        name: typeof body.unit?.name === "string" ? body.unit.name.trim().slice(0, 80) : cur.name,
        phone: typeof body.unit?.phone === "string" ? body.unit.phone.replace(/[^\d+]/g, "").slice(0, 24) : cur.phone,
        photo: nextPhoto,
        active: typeof body.unit?.active === "boolean" ? body.unit.active : cur.active,
        depositBalance: typeof body.unit?.depositBalance === "number" ? round2(body.unit.depositBalance) : cur.depositBalance,
        depositNote: typeof body.unit?.depositNote === "string" ? body.unit.depositNote.trim().slice(0, 160) : cur.depositNote,
      };
      await saveUnits(units);
      return jsonRes({ ok: true, unit: units[idx], units });
    }

    if (body.action === "adjust_deposit") {
      const id = String(body.unitId || body.unit?.id || "").trim();
      const idx = units.findIndex((u) => u.id === id);
      if (idx === -1) return errRes("Unit not found", 404);
      const amt = Number(body.amount);
      if (!Number.isFinite(amt)) return errRes("Valid amount is required", 400);
      const cur = units[idx];
      const mode = body.mode || "add";
      let nextBal = cur.depositBalance;
      if (mode === "add") nextBal = round2(cur.depositBalance + amt);
      else if (mode === "deduct") nextBal = round2(cur.depositBalance - amt);
      else if (mode === "set") nextBal = round2(amt);
      else return errRes("Invalid deposit mode", 400);

      units[idx] = {
        ...cur,
        depositBalance: nextBal,
        depositNote: typeof body.note === "string" ? body.note.trim().slice(0, 160) : cur.depositNote,
      };
      await saveUnits(units);
      return jsonRes({ ok: true, unit: units[idx], units });
    }

    if (body.action === "delete") {
      const id = String(body.unitId || body.unit?.id || "").trim();
      const next = units.filter((u) => u.id !== id);
      if (next.length === units.length) return errRes("Unit not found", 404);
      await saveUnits(next);
      return jsonRes({ ok: true, units: next });
    }

    return errRes("Unsupported unit action", 400);
  }

  // POST /api/owner/bills
  if (method === "POST" && path === "/api/owner/bills") {
    const body = await readJson<{
      action?: "create" | "update" | "delete" | "clear_all";
      billId?: string;
      bill?: Partial<BillRecord>;
      sendPushNow?: boolean;
      autoApplyDeposit?: boolean;
    }>(req);
    if (!body?.action) return errRes("action is required", 400);

    if (body.action === "clear_all") {
      await saveBills([]);
      return jsonRes({ ok: true, bills: [] });
    }

    const bills = await getBills();

    if (body.action === "create") {
      const b = body.bill;
      const title = String(b?.title || "").trim();
      const totalAmount = Number(b?.totalAmount || 0);
      if (!title || !(totalAmount >= 0)) return errRes("Valid title and total amount are required", 400);

      const units = await getUnits();
      let unitsChanged = false;
      const shares: Record<string, BillShare> = {};

      if (b?.shares && typeof b.shares === "object") {
        for (const [uid, sh] of Object.entries(b.shares)) {
          const amt = round2(Math.max(0, Number(sh?.amount || 0)));
          let paidAmount =
            typeof sh?.paidAmount === "number"
              ? round2(Math.min(amt, Math.max(0, sh.paidAmount)))
              : sh?.status === "paid"
              ? amt
              : 0;
          let depositUsed = 0;

          if (body.autoApplyDeposit && amt > paidAmount) {
            const uIdx = units.findIndex((u) => u.id === uid);
            if (uIdx !== -1 && units[uIdx].depositBalance > 0) {
              const rem = round2(amt - paidAmount);
              const used = round2(Math.min(units[uIdx].depositBalance, rem));
              if (used > 0) {
                units[uIdx].depositBalance = round2(units[uIdx].depositBalance - used);
                paidAmount = round2(paidAmount + used);
                depositUsed = used;
                unitsChanged = true;
              }
            }
          }

          const st = deriveShareStatus(amt, paidAmount, sh?.status);
          shares[uid] = {
            amount: amt,
            paidAmount,
            status: st,
            depositUsed,
            paidAt: st === "paid" ? new Date().toISOString() : null,
            refNote: sh?.refNote || (depositUsed > 0 ? `From deposit (${depositUsed})` : ""),
          };
        }
      }

      if (unitsChanged) await saveUnits(units);

      const newBill: BillRecord = normalizeBill({
        id: `b-${randomUUID().slice(0, 8)}`,
        category: String(b?.category || "other"),
        title: title.slice(0, 120),
        month: String(b?.month || new Date().toISOString().slice(0, 7)).slice(0, 20),
        totalAmount: round2(totalAmount),
        splitMode: b?.splitMode === "custom" ? "custom" : "equal",
        dueDate: String(b?.dueDate || "").slice(0, 20),
        notes: String(b?.notes || "").trim().slice(0, 400),
        instapayUrl: typeof b?.instapayUrl === "string" ? b.instapayUrl.trim().slice(0, 240) : "",
        createdAt: new Date().toISOString(),
        shares,
      });

      bills.unshift(newBill);
      await saveBills(bills);

      let pushStats = { targeted: 0, sent: 0, failed: 0, removed: 0 };
      if (body.sendPushNow) {
        const [cfg, subs, alerts] = await Promise.all([
          getConfig(),
          listAllSubscriptions(),
          getAlerts(),
        ]);
        const targetUnitIds = Object.entries(newBill.shares)
          .filter(([, sh]) => sh.status !== "paid" && sh.amount > sh.paidAmount)
          .map(([uid]) => uid);

        const sampleShare = targetUnitIds.length ? newBill.shares[targetUnitIds[0]]?.amount : newBill.totalAmount;
        const alertTitle = `71 HOME • ${newBill.title}`;
        const alertBody = newBill.dueDate
          ? `Total ${newBill.totalAmount} ${cfg.currencyEn} (Share ~${sampleShare} ${cfg.currencyEn}). Due ${newBill.dueDate}.`
          : `Total ${newBill.totalAmount} ${cfg.currencyEn} (Share ~${sampleShare} ${cfg.currencyEn}). Tap to view & pay.`;

        const perUnitResults = await Promise.all(
          targetUnitIds.map(async (uid) => {
            const unitSubs = subs.filter((s) => s.unitId === uid);
            if (!unitSubs.length) return { targeted: 0, sent: 0, failed: 0, removed: 0 };
            const sh = newBill.shares[uid];
            const rem = round2(Math.max(0, Number(sh?.amount || 0) - Number(sh?.paidAmount || 0)));
            const unit = units.find((u) => u.id === uid);
            const aptTxt = unit ? `Apt ${unit.aptNumber}: ` : "";
            const unitBody = newBill.dueDate
              ? `${aptTxt}${rem} ${cfg.currencyEn} due (${newBill.dueDate}). Tap to view & pay.`
              : `${aptTxt}${rem} ${cfg.currencyEn} due. Tap to view & pay.`;
            const badgeCount = Math.max(1, countUnpaidBillsForUnit(bills, uid));
            return sendPushToSubscriptions(unitSubs, {
              title: alertTitle,
              body: unitBody,
              url: `./#bill/${newBill.id}`,
              tag: `bill-${newBill.id}`,
              badgeCount,
            });
          })
        );

        for (const st of perUnitResults) {
          pushStats.targeted += st.targeted;
          pushStats.sent += st.sent;
          pushStats.failed += st.failed;
          pushStats.removed += st.removed;
        }

        const alertRecord: AlertRecord = {
          id: `a-${randomUUID().slice(0, 8)}`,
          type: "bill_due",
          title: alertTitle,
          body: alertBody,
          targetType: "units",
          targetUnitIds,
          billId: newBill.id,
          createdAt: new Date().toISOString(),
          pushStats,
        };
        alerts.unshift(alertRecord);
        await saveAlerts(alerts);
      }

      return jsonRes({ ok: true, bill: newBill, bills, units: unitsChanged ? units : undefined, pushStats });
    }

    if (body.action === "update") {
      const id = String(body.bill?.id || body.billId || "").trim();
      const idx = bills.findIndex((x) => x.id === id);
      if (idx === -1) return errRes("Bill not found", 404);
      const cur = bills[idx];
      const b = body.bill || {};

      let mergedShares = cur.shares;
      if (b.shares && typeof b.shares === "object") {
        mergedShares = {};
        for (const [uid, raw] of Object.entries(b.shares)) {
          const prev = cur.shares[uid];
          const amount = round2(Math.max(0, Number(raw?.amount ?? prev?.amount ?? 0)));
          let paidAmount =
            typeof raw?.paidAmount === "number"
              ? round2(Math.max(0, raw.paidAmount))
              : prev
              ? prev.paidAmount
              : raw?.status === "paid"
              ? amount
              : 0;
          if (paidAmount > amount) paidAmount = amount;
          const status = deriveShareStatus(amount, paidAmount, raw?.status ?? prev?.status);
          mergedShares[uid] = {
            amount,
            paidAmount,
            status,
            depositUsed: prev?.depositUsed || raw?.depositUsed || 0,
            paidAt: status === "paid" ? prev?.paidAt || new Date().toISOString() : null,
            refNote: typeof raw?.refNote === "string" ? raw.refNote : prev?.refNote || "",
            reportedAt: prev?.reportedAt || null,
          };
        }
      }

      const computedTotal =
        typeof b.totalAmount === "number"
          ? round2(b.totalAmount)
          : round2(Object.values(mergedShares).reduce((s, x) => s + Number(x.amount || 0), 0));

      bills[idx] = normalizeBill({
        ...cur,
        category: typeof b.category === "string" ? b.category : cur.category,
        title: typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 120) : cur.title,
        month: typeof b.month === "string" ? b.month.slice(0, 20) : cur.month,
        totalAmount: computedTotal,
        splitMode: b.splitMode === "custom" ? "custom" : b.splitMode === "equal" ? "equal" : cur.splitMode,
        dueDate: typeof b.dueDate === "string" ? b.dueDate.slice(0, 20) : cur.dueDate,
        notes: typeof b.notes === "string" ? b.notes.trim().slice(0, 400) : cur.notes,
        instapayUrl: typeof b.instapayUrl === "string" ? b.instapayUrl.trim().slice(0, 240) : cur.instapayUrl || "",
        shares: mergedShares,
      });
      await saveBills(bills);
      return jsonRes({ ok: true, bill: bills[idx], bills });
    }

    if (body.action === "delete") {
      const id = String(body.billId || body.bill?.id || "").trim();
      const next = bills.filter((x) => x.id !== id);
      if (next.length === bills.length) return errRes("Bill not found", 404);
      await saveBills(next);
      return jsonRes({ ok: true, bills: next });
    }

    return errRes("Unsupported bill action", 400);
  }

  // POST /api/owner/payments
  if (method === "POST" && path === "/api/owner/payments") {
    const body = await readJson<{
      billId?: string;
      unitId?: string;
      amount?: number;
      paidAmount?: number;
      status?: ShareStatus;
      refNote?: string;
      applyDeposit?: boolean;
    }>(req);
    const billId = String(body?.billId || "").trim();
    const unitId = String(body?.unitId || "").trim();
    if (!billId || !unitId) {
      return errRes("Valid billId and unitId are required", 400);
    }

    const bills = await getBills();
    const idx = bills.findIndex((b) => b.id === billId);
    if (idx === -1) return errRes("Bill not found", 404);
    const cur = bills[idx];
    const share = cur.shares[unitId];
    if (!share) return errRes("Apartment share not found", 404);

    if (body?.applyDeposit) {
      const units = await getUnits();
      const uIdx = units.findIndex((u) => u.id === unitId);
      if (uIdx === -1) return errRes("Unit not found", 404);
      const unit = units[uIdx];
      const rem = round2(Math.max(0, share.amount - (share.paidAmount || 0)));
      if (unit.depositBalance <= 0 || rem <= 0) {
        return errRes("No available deposit balance or nothing remaining", 400);
      }
      const used = round2(Math.min(unit.depositBalance, rem));
      unit.depositBalance = round2(unit.depositBalance - used);
      const nextPaid = round2((share.paidAmount || 0) + used);
      const nextStatus = deriveShareStatus(share.amount, nextPaid);
      cur.shares[unitId] = {
        ...share,
        paidAmount: nextPaid,
        depositUsed: round2((share.depositUsed || 0) + used),
        status: nextStatus,
        paidAt: nextStatus === "paid" ? new Date().toISOString() : null,
        refNote: share.refNote || `Paid from deposit (${used})`,
      };
      units[uIdx] = unit;
      bills[idx] = normalizeBill(cur);
      await Promise.all([saveUnits(units), saveBills(bills)]);
      return jsonRes({ ok: true, bill: bills[idx], units });
    }

    let nextAmount = share.amount;
    if (typeof body?.amount === "number" && Number.isFinite(body.amount) && body.amount >= 0) {
      nextAmount = round2(body.amount);
    }

    let nextPaid = share.paidAmount || 0;
    if (typeof body?.paidAmount === "number" && Number.isFinite(body.paidAmount) && body.paidAmount >= 0) {
      nextPaid = round2(Math.min(nextAmount, body.paidAmount));
    } else if (body?.status === "paid") {
      nextPaid = nextAmount;
    } else if (body?.status === "unpaid") {
      nextPaid = 0;
    } else if (nextPaid > nextAmount) {
      nextPaid = nextAmount;
    }

    const nextStatus =
      body?.status === "pending_confirm" && nextPaid < nextAmount
        ? "pending_confirm"
        : deriveShareStatus(nextAmount, nextPaid, body?.status);

    cur.shares[unitId] = {
      ...share,
      amount: nextAmount,
      paidAmount: nextPaid,
      status: nextStatus,
      paidAt: nextStatus === "paid" ? new Date().toISOString() : null,
      refNote: typeof body?.refNote === "string" ? body.refNote.slice(0, 140) : share.refNote,
    };
    cur.totalAmount = round2(Object.values(cur.shares).reduce((s, x) => s + Number(x.amount || 0), 0));
    bills[idx] = normalizeBill(cur);
    await saveBills(bills);

    return jsonRes({ ok: true, bill: bills[idx] });
  }

  // POST /api/owner/alerts
  if (method === "POST" && path === "/api/owner/alerts") {
    const body = await readJson<{
      action?: "create" | "delete";
      alertId?: string;
      type?: AlertRecord["type"];
      title?: string;
      body?: string;
      targetType?: AlertRecord["targetType"];
      targetUnitIds?: string[];
      billId?: string;
    }>(req);

    const alerts = await getAlerts();

    if (body?.action === "delete") {
      const id = String(body.alertId || "").trim();
      const next = alerts.filter((a) => a.id !== id);
      await saveAlerts(next);
      return jsonRes({ ok: true, alerts: next });
    }

    const title = String(body?.title || "").trim().slice(0, 120);
    const alertBody = String(body?.body || "").trim().slice(0, 500);
    if (!title || !alertBody) return errRes("Alert title and message are required", 400);

    const targetType = body?.targetType || "all";
    let targetUnitIds = Array.isArray(body?.targetUnitIds) ? body.targetUnitIds : [];

    const [units, bills, subs] = await Promise.all([
      getUnits(),
      getBills(),
      listAllSubscriptions(),
    ]);

    if (targetType === "all") {
      targetUnitIds = units.filter((u) => u.active).map((u) => u.id);
    } else if (targetType === "unpaid") {
      const unpaidSet = new Set<string>();
      for (const b of bills) {
        for (const [uid, sh] of Object.entries(b.shares)) {
          if (sh.status !== "paid" && sh.amount > (sh.paidAmount || 0)) unpaidSet.add(uid);
        }
      }
      targetUnitIds = Array.from(unpaidSet);
    } else if (targetType === "bill_unpaid" && body?.billId) {
      const bill = bills.find((b) => b.id === body.billId);
      if (bill) {
        targetUnitIds = Object.entries(bill.shares)
          .filter(([, sh]) => sh.status !== "paid" && sh.amount > (sh.paidAmount || 0))
          .map(([uid]) => uid);
      }
    }

    const matchingSubs = subs.filter((s) => {
      if (targetType === "all") return Boolean(s.unitId && s.unitId !== "__owner__") || s.role === "neighbor";
      return Boolean(s.unitId && targetUnitIds.includes(s.unitId));
    });

    const subsByUnit = new Map<string, typeof matchingSubs>();
    for (const s of matchingSubs) {
      const k = s.unitId || "general";
      const arr = subsByUnit.get(k) || [];
      arr.push(s);
      subsByUnit.set(k, arr);
    }

    const pushStats = { targeted: 0, sent: 0, failed: 0, removed: 0 };
    const alertTag = `alert-${Date.now()}`;
    const groupResults = await Promise.all(
      Array.from(subsByUnit.entries()).map(([uid, groupSubs]) =>
        sendPushToSubscriptions(groupSubs, {
          title,
          body: alertBody,
          url: body?.billId ? `./#bill/${body.billId}` : "./#alerts",
          tag: alertTag,
          badgeCount: Math.max(1, countUnpaidBillsForUnit(bills, uid)),
        })
      )
    );
    for (const st of groupResults) {
      pushStats.targeted += st.targeted;
      pushStats.sent += st.sent;
      pushStats.failed += st.failed;
      pushStats.removed += st.removed;
    }

    const newAlert: AlertRecord = {
      id: `a-${randomUUID().slice(0, 8)}`,
      type: body?.type || "reminder",
      title,
      body: alertBody,
      targetType,
      targetUnitIds,
      billId: body?.billId || null,
      createdAt: new Date().toISOString(),
      pushStats,
    };

    alerts.unshift(newAlert);
    await saveAlerts(alerts);

    return jsonRes({ ok: true, alert: newAlert, alerts, pushStats });
  }

  return errRes("Not found", 404);
};

export const config: Config = {
  path: "/api/*",
};
