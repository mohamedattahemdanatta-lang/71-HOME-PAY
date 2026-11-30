import type { Config, Context } from "@netlify/functions";
import { randomUUID } from "node:crypto";
import { createOwnerToken, hashPin, verifyOwnerToken, verifyPin } from "./_lib/auth.mts";
import { getVapidKeys, sendPushToSubscriptions } from "./_lib/push.mts";
import {
  type AlertRecord,
  type BillRecord,
  type BillShare,
  type BuildingConfig,
  DEFAULT_SWITCH_CODE,
  type ExpenseSubmissionRecord,
  type PollOption,
  type PollRecord,
  createGroup,
  deleteSubscriptionByEndpoint,
  deriveShareStatus,
  getAlerts,
  getBillImage,
  getBills,
  getConfig,
  getPaymentProof,
  getPolls,
  getSubmissionImage,
  getSubmissions,
  getTokenSecret,
  getUnits,
  groupExists,
  isValidCustomGroupId,
  listAllSubscriptions,
  normalizeBill,
  normalizeGroupId,
  round2,
  sanitizeConfig,
  saveAlerts,
  saveBillImage,
  saveBills,
  saveConfig,
  savePaymentProof,
  savePolls,
  saveSubmissionImage,
  saveSubmissions,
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

function sanitizeBillForUnit(b: BillRecord, unitId: string): BillRecord {
  const myShare = unitId && b.shares ? b.shares[unitId] : undefined;
  return {
    ...b,
    totalAmount: myShare ? myShare.amount : 0,
    shares: myShare ? { [unitId]: myShare } : {},
  };
}

function verifySwitchCode(code: string, cfg: BuildingConfig): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  if (cfg.switchCodeSalt && cfg.switchCodeHash) {
    return verifyPin(trimmed, cfg.switchCodeSalt, cfg.switchCodeHash);
  }
  return trimmed === DEFAULT_SWITCH_CODE;
}

function serveStoredImage(dataUrl: string | null, notFoundMsg: string): Response {
  const match = typeof dataUrl === "string"
    ? dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+\/=]+)$/)
    : null;
  if (!match) return errRes(notFoundMsg, 404);
  const buf = Buffer.from(match[2], "base64");
  return new Response(buf, {
    status: 200,
    headers: {
      "content-type": match[1],
      "cache-control": "no-cache",
    },
  });
}

export default async (req: Request, _context: Context): Promise<Response> => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method.toUpperCase();

  if (method === "GET" && path === "/api/health") {
    return jsonRes({ ok: true, service: "baytbills", ts: new Date().toISOString() });
  }

  // POST /api/groups/create (Public: create a brand-new isolated building/group)
  if (method === "POST" && path === "/api/groups/create") {
    const body = await readJson<{
      groupCode?: string;
      buildingNameEn?: string;
      buildingNameAr?: string;
      ownerPin?: string;
      currencyEn?: string;
      currencyAr?: string;
      instapayUrl?: string;
      apartmentCount?: number;
    }>(req);

    const buildingNameEn = String(body?.buildingNameEn || "").trim();
    const buildingNameAr = String(body?.buildingNameAr || "").trim();
    const ownerPin = String(body?.ownerPin || "").trim();
    if (!buildingNameEn) return errRes("Building / Group name is required", 400);
    if (ownerPin.length < 4 || ownerPin.length > 16) {
      return errRes("Owner PIN must be 4 to 16 characters", 400);
    }

    let groupId = "";
    const rawCode = String(body?.groupCode || "").trim();
    if (rawCode) {
      groupId = normalizeGroupId(rawCode);
      if (!isValidCustomGroupId(groupId)) {
        return errRes("Group code must be 3-32 English letters, numbers, or dashes (not 'default')", 400);
      }
    } else {
      groupId = `g-${randomUUID().slice(0, 6)}`;
    }

    if (await groupExists(groupId)) {
      return errRes("This group code is already taken — choose another code", 409);
    }

    await createGroup({
      groupId,
      buildingNameEn,
      buildingNameAr: buildingNameAr || buildingNameEn,
      ownerPin,
      currencyEn: body?.currencyEn,
      currencyAr: body?.currencyAr,
      instapayUrl: body?.instapayUrl,
      apartmentCount: body?.apartmentCount,
    });

    const tokenSecret = await getTokenSecret();
    const token = createOwnerToken(tokenSecret, groupId);
    return jsonRes({
      ok: true,
      groupId,
      token,
      sharePath: `/?g=${groupId}`,
    });
  }

  const groupId = normalizeGroupId(url.searchParams.get("g") || req.headers.get("x-group-id"));
  const groupUrlPrefix = groupId === "default" ? "./" : `./?g=${encodeURIComponent(groupId)}`;

  if (method === "GET" && path === "/api/app-icon") {
    if (groupId !== "default" && !(await groupExists(groupId))) {
      return new Response(null, { status: 302, headers: { location: "/icons/icon-192.png", "cache-control": "no-cache" } });
    }
    const cfg = await getConfig(groupId);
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

  if (method === "GET" && path === "/api/proof") {
    const billId = String(url.searchParams.get("billId") || "").trim();
    const unitId = String(url.searchParams.get("unitId") || "").trim();
    if (!billId || !unitId) return errRes("billId and unitId are required", 400);
    if (groupId !== "default" && !(await groupExists(groupId))) {
      return errRes("Group not found", 404);
    }
    return serveStoredImage(await getPaymentProof(billId, unitId, groupId), "Payment proof not found");
  }

  if (method === "GET" && path === "/api/bill-image") {
    const billId = String(url.searchParams.get("billId") || "").trim();
    if (!billId) return errRes("billId is required", 400);
    if (groupId !== "default" && !(await groupExists(groupId))) {
      return errRes("Group not found", 404);
    }
    return serveStoredImage(await getBillImage(billId, groupId), "Bill photo not found");
  }

  if (method === "GET" && path === "/api/submission-image") {
    const id = String(url.searchParams.get("id") || "").trim();
    if (!id) return errRes("id is required", 400);
    if (groupId !== "default" && !(await groupExists(groupId))) {
      return errRes("Group not found", 404);
    }
    return serveStoredImage(await getSubmissionImage(id, groupId), "Submission photo not found");
  }

  if (method === "GET" && path === "/api/manifest") {
    if (groupId !== "default" && !(await groupExists(groupId))) {
      return errRes("Group not found", 404);
    }
    const cfg = await getConfig(groupId);
    const hasCustomIcon = Boolean(typeof cfg.appIcon === "string" && cfg.appIcon.startsWith("data:image/"));
    const iconUrl = hasCustomIcon ? `/api/app-icon?g=${encodeURIComponent(groupId)}&v=${cfg.appIcon!.length}` : "";
    const icons = hasCustomIcon
      ? [
          { src: iconUrl, sizes: "192x192", type: "image/png", purpose: "any" },
          { src: iconUrl, sizes: "512x512", type: "image/png", purpose: "any" },
        ]
      : [
          { src: "/icons/apple-touch-icon-180.png?v=4", sizes: "180x180", type: "image/png", purpose: "any" },
          { src: "/icons/icon-192.png?v=4", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png?v=4", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512-maskable.png?v=4", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ];
    const startUrl = groupId === "default" ? "/" : `/?g=${encodeURIComponent(groupId)}`;
    return new Response(
      JSON.stringify({
        name: cfg.buildingNameEn,
        short_name: cfg.buildingNameEn.slice(0, 12),
        description: "Shared building & group bills with instant push notifications.",
        id: startUrl,
        start_url: startUrl,
        scope: "/",
        display: "standalone",
        orientation: "portrait-primary",
        background_color: "#120914",
        theme_color: "#1d1021",
        icons,
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/manifest+json; charset=utf-8",
          "cache-control": "no-cache",
        },
      }
    );
  }

  if (groupId !== "default" && !(await groupExists(groupId))) {
    return jsonRes({ ok: false, notFound: true, groupId, error: "Group not found" }, 404);
  }

  const secret = await getTokenSecret();
  const isOwner = verifyOwnerToken(req, secret, groupId);

  // GET /api/state
  if (method === "GET" && path === "/api/state") {
    const reqUnitId = String(url.searchParams.get("unitId") || "").trim();
    const [cfg, units, bills, alerts, polls, submissions, subs, vapid] = await Promise.all([
      getConfig(groupId),
      getUnits(groupId),
      getBills(groupId),
      getAlerts(groupId),
      getPolls(groupId),
      getSubmissions(groupId),
      listAllSubscriptions(groupId),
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

    const safeUnits = units.map((u) => {
      const canSeeDeposit = isOwner || Boolean(reqUnitId && u.id === reqUnitId);
      return {
        id: u.id,
        aptNumber: u.aptNumber,
        floor: u.floor,
        name: u.name,
        phone: isOwner ? u.phone : "",
        photo: u.photo || "",
        active: u.active,
        depositBalance: canSeeDeposit ? u.depositBalance : 0,
        depositNote: canSeeDeposit ? u.depositNote : "",
      };
    });

    const safeBills = isOwner
      ? bills
      : reqUnitId
      ? bills
          .filter((b) => b.shares && b.shares[reqUnitId] && b.shares[reqUnitId].amount > 0)
          .map((b) => sanitizeBillForUnit(b, reqUnitId))
      : [];

    const safeAlerts = isOwner
      ? alerts
      : reqUnitId
      ? alerts
          .filter(
            (a) =>
              a.targetType === "all" ||
              (Array.isArray(a.targetUnitIds) && a.targetUnitIds.includes(reqUnitId))
          )
          .map((a) => ({
            ...a,
            targetUnitIds: [],
            pushStats: undefined,
          }))
      : [];

    const safePushUnitCounts = isOwner
      ? pushUnitCounts
      : reqUnitId
      ? { [reqUnitId]: pushUnitCounts[reqUnitId] || 0 }
      : {};

    const safePolls = isOwner || reqUnitId ? polls : [];
    const safeSubmissions = isOwner
      ? submissions
      : reqUnitId
      ? submissions.filter((s) => s.unitId === reqUnitId)
      : [];

    return jsonRes({
      ok: true,
      cloud: true,
      groupId,
      isOwner,
      config: sanitizeConfig(cfg, groupId, isOwner),
      units: safeUnits,
      bills: safeBills,
      alerts: safeAlerts,
      polls: safePolls,
      submissions: safeSubmissions,
      vapidPublicKey: vapid.publicKey,
      pushUnitCounts: safePushUnitCounts,
      ownerPushCount: isOwner ? ownerPushCount : 0,
    });
  }

  // POST /api/owner/login
  if (method === "POST" && path === "/api/owner/login") {
    const body = await readJson<{ pin?: string }>(req);
    const pin = String(body?.pin ?? "").trim();
    if (!pin) return errRes("PIN is required", 400);

    const cfg = await getConfig(groupId);
    if (!verifyPin(pin, cfg.ownerPinSalt, cfg.ownerPinHash)) {
      return errRes("Invalid Owner PIN", 401);
    }

    const token = createOwnerToken(secret, groupId);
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

    await upsertSubscription(
      {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        unitId,
        role,
        deviceLabel: String(body?.deviceLabel || "Mobile Browser").slice(0, 80),
      },
      groupId
    );

    return jsonRes({ ok: true, unitId, role });
  }

  // POST /api/push/unsubscribe
  if (method === "POST" && path === "/api/push/unsubscribe") {
    const body = await readJson<{ endpoint?: string }>(req);
    const endpoint = String(body?.endpoint || "").trim();
    if (!endpoint) return errRes("Endpoint is required", 400);
    await deleteSubscriptionByEndpoint(endpoint, groupId);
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
    const cfg = await getConfig(groupId);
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
        title: isAr ? `إشعار تجريبي — ${cfg.buildingNameAr}` : `Test Notification — ${cfg.buildingNameEn}`,
        body: isAr
          ? "الإشعارات تعمل بنجاح على هذا الهاتف! ستصلك تنبيهات الفواتير هنا."
          : "Push alerts are active on this phone! Bill reminders will arrive here.",
        url: `${groupUrlPrefix}#alerts`,
        tag: `test-${Date.now()}`,
        badgeCount: 1,
      }
    );
    return jsonRes({ ok: true, pushStats: stats });
  }

  // POST /api/neighbor/report-paid
  if (method === "POST" && path === "/api/neighbor/report-paid") {
    const body = await readJson<{ billId?: string; unitId?: string; refNote?: string; proofImage?: string }>(req);
    const billId = String(body?.billId || "").trim();
    const unitId = String(body?.unitId || "").trim();
    const refNote = String(body?.refNote || "").trim().slice(0, 140);
    const rawProof = typeof body?.proofImage === "string" && body.proofImage.startsWith("data:image/") ? body.proofImage : "";
    if (!billId || !unitId) return errRes("billId and unitId are required", 400);

    const [bills, units, cfg] = await Promise.all([getBills(groupId), getUnits(groupId), getConfig(groupId)]);
    const billIdx = bills.findIndex((b) => b.id === billId);
    if (billIdx === -1) return errRes("Bill not found", 404);
    const bill = bills[billIdx];
    const share = bill.shares[unitId];
    if (!share) return errRes("Apartment share not found on this bill", 404);

    let proofUpdatedAt = share.proofUpdatedAt || null;
    if (rawProof) {
      proofUpdatedAt = await savePaymentProof(billId, unitId, rawProof, groupId);
    }

    if (share.status !== "paid" || rawProof) {
      bill.shares[unitId] = {
        ...share,
        status: share.status === "paid" ? "paid" : "pending_confirm",
        refNote: refNote || share.refNote || "",
        reportedAt: share.reportedAt || new Date().toISOString(),
        proofUpdatedAt,
      };
      bills[billIdx] = bill;
      await saveBills(bills, groupId);
    }

    const unit = units.find((u) => u.id === unitId);
    const unitLabel = unit ? `Apt ${unit.aptNumber}${unit.name ? ` (${unit.name})` : ""}` : unitId;
    const subs = await listAllSubscriptions(groupId);
    const ownerSubs = subs.filter((s) => s.role === "owner" || s.unitId === "__owner__");

    const remaining = round2(Math.max(0, share.amount - (share.paidAmount || 0)));
    const proofSuffix = rawProof ? " • Screenshot attached" : "";
    const pushStats = await sendPushToSubscriptions(ownerSubs, {
      title: `Payment Reported • ${unitLabel}`,
      body: `${bill.title}: ${remaining} ${cfg.currencyEn}${refNote ? ` (${refNote})` : ""}${proofSuffix}`,
      url: `${groupUrlPrefix}#bill/${bill.id}`,
      tag: `paid-report-${bill.id}-${unitId}`,
      badgeCount: 1,
    });

    return jsonRes({
      ok: true,
      bill: isOwner ? bill : sanitizeBillForUnit(bill, unitId),
      pushStats,
    });
  }

  // POST /api/neighbor/verify-switch-code
  if (method === "POST" && path === "/api/neighbor/verify-switch-code") {
    const body = await readJson<{ code?: string }>(req);
    const code = String(body?.code ?? "").trim();
    if (!code) return errRes("Switch code is required", 400);
    const cfg = await getConfig(groupId);
    if (!verifySwitchCode(code, cfg)) {
      return errRes("Invalid Apartment Switch Code — ask the Building Owner", 401);
    }
    return jsonRes({ ok: true });
  }

  // POST /api/polls (Create & push a poll from Owner OR any member to the rest)
  if (method === "POST" && path === "/api/polls") {
    const body = await readJson<{
      question?: string;
      description?: string;
      options?: string[];
      unitId?: string;
      sendPushNow?: boolean;
    }>(req);

    const unitId = String(body?.unitId || "").trim();
    const question = String(body?.question || "").trim().slice(0, 200);
    const description = String(body?.description || "").trim().slice(0, 400);
    const rawOpts = Array.isArray(body?.options) ? body.options : [];
    const cleanOpts: PollOption[] = rawOpts
      .map((txt, i) => ({ id: `opt${i + 1}`, text: String(txt || "").trim().slice(0, 100) }))
      .filter((o) => Boolean(o.text))
      .slice(0, 6);

    if (!question || cleanOpts.length < 2) {
      return errRes("Poll question and at least 2 options are required", 400);
    }

    const [units, polls, subs] = await Promise.all([
      getUnits(groupId),
      getPolls(groupId),
      listAllSubscriptions(groupId),
    ]);
    const creatorUnit = unitId ? units.find((u) => u.id === unitId) : undefined;
    if (!isOwner && !creatorUnit) {
      return errRes("Select your apartment first to create a poll", 403);
    }

    const createdByLabel = isOwner
      ? "Building Owner"
      : creatorUnit
      ? `Apt ${creatorUnit.aptNumber}${creatorUnit.name ? ` (${creatorUnit.name})` : ""}`
      : "Neighbor";

    const newPoll: PollRecord = {
      id: `poll-${randomUUID().slice(0, 8)}`,
      question,
      description,
      options: cleanOpts,
      votes: {},
      status: "open",
      createdByRole: isOwner ? "owner" : "neighbor",
      createdByUnitId: creatorUnit?.id,
      createdByLabel,
      createdAt: new Date().toISOString(),
    };

    polls.unshift(newPoll);
    await savePolls(polls, groupId);

    let pushStats = { targeted: 0, sent: 0, failed: 0, removed: 0 };
    if (body?.sendPushNow !== false) {
      const seenEndpoints = new Set<string>();
      const targetSubs = subs.filter((s) => {
        if (!isOwner && creatorUnit && s.unitId === creatorUnit.id && s.role !== "owner") return false;
        if (seenEndpoints.has(s.endpoint)) return false;
        seenEndpoints.add(s.endpoint);
        return true;
      });
      pushStats = await sendPushToSubscriptions(targetSubs, {
        title: `📊 New Poll • ${createdByLabel}`,
        body: question,
        url: `${groupUrlPrefix}#alerts/polls`,
        tag: `poll-${newPoll.id}`,
        badgeCount: 1,
      });
    }

    return jsonRes({ ok: true, poll: newPoll, polls, pushStats });
  }

  // POST /api/polls/vote
  if (method === "POST" && path === "/api/polls/vote") {
    const body = await readJson<{ pollId?: string; optionId?: string; unitId?: string }>(req);
    const pollId = String(body?.pollId || "").trim();
    const optionId = String(body?.optionId || "").trim();
    const unitId = String(body?.unitId || "").trim();
    if (!pollId || !optionId) return errRes("pollId and optionId are required", 400);

    const [units, polls] = await Promise.all([getUnits(groupId), getPolls(groupId)]);
    const idx = polls.findIndex((p) => p.id === pollId);
    if (idx === -1) return errRes("Poll not found", 404);
    const poll = polls[idx];
    if (poll.status !== "open") return errRes("This poll is closed", 400);
    if (!poll.options.some((o) => o.id === optionId)) return errRes("Invalid poll option", 400);

    const validUnit = unitId ? units.find((u) => u.id === unitId) : undefined;
    const voterKey = validUnit ? validUnit.id : isOwner ? "__owner__" : "";
    if (!voterKey) return errRes("Select your apartment first to vote", 403);

    poll.votes = { ...(poll.votes || {}), [voterKey]: optionId };
    polls[idx] = poll;
    await savePolls(polls, groupId);

    return jsonRes({ ok: true, poll, polls });
  }

  // POST /api/polls/manage (Owner or creator can close/reopen/delete poll)
  if (method === "POST" && path === "/api/polls/manage") {
    const body = await readJson<{
      action?: "close" | "reopen" | "delete";
      pollId?: string;
      unitId?: string;
    }>(req);
    const pollId = String(body?.pollId || "").trim();
    const unitId = String(body?.unitId || "").trim();
    if (!pollId || !body?.action) return errRes("pollId and action are required", 400);

    const polls = await getPolls(groupId);
    const idx = polls.findIndex((p) => p.id === pollId);
    if (idx === -1) return errRes("Poll not found", 404);
    const poll = polls[idx];

    const isCreator = Boolean(unitId && poll.createdByUnitId && poll.createdByUnitId === unitId);
    if (!isOwner && !isCreator) {
      return errRes("Only the poll creator or Building Owner can manage this poll", 403);
    }

    if (body.action === "delete") {
      const next = polls.filter((p) => p.id !== pollId);
      await savePolls(next, groupId);
      return jsonRes({ ok: true, polls: next });
    }
    if (body.action === "close" || body.action === "reopen") {
      poll.status = body.action === "close" ? "closed" : "open";
      polls[idx] = poll;
      await savePolls(polls, groupId);
      return jsonRes({ ok: true, poll, polls });
    }
    return errRes("Unsupported poll action", 400);
  }

  // POST /api/neighbor/submit-bill (Member submits paid bill OR advance credit deposit request to Owner ONLY)
  if (method === "POST" && path === "/api/neighbor/submit-bill") {
    const body = await readJson<{
      kind?: "expense" | "deposit";
      unitId?: string;
      category?: string;
      title?: string;
      amount?: number;
      notes?: string;
      receiptImage?: string;
    }>(req);
    const kind = body?.kind === "deposit" ? "deposit" : "expense";
    const unitId = String(body?.unitId || "").trim();
    const rawTitle = String(body?.title || "").trim();
    const title = (rawTitle || (kind === "deposit" ? "Advance Credit Deposit" : "")).slice(0, 120);
    const amount = round2(Number(body?.amount || 0));
    const notes = String(body?.notes || "").trim().slice(0, 400);
    const category = kind === "deposit" ? "deposit" : String(body?.category || "other").trim().slice(0, 32);
    const rawImg = typeof body?.receiptImage === "string" && body.receiptImage.startsWith("data:image/")
      ? body.receiptImage
      : "";

    if (!unitId || !title || !(amount > 0)) {
      return errRes("Apartment, title, and amount > 0 are required", 400);
    }

    const [cfg, units, submissions, subs] = await Promise.all([
      getConfig(groupId),
      getUnits(groupId),
      getSubmissions(groupId),
      listAllSubscriptions(groupId),
    ]);
    const unit = units.find((u) => u.id === unitId);
    if (!unit) return errRes("Apartment unit not found", 404);

    const id = `sub-${randomUUID().slice(0, 8)}`;
    let imageUpdatedAt: string | null = null;
    if (rawImg) {
      imageUpdatedAt = await saveSubmissionImage(id, rawImg, groupId);
    }

    const unitLabel = `Apt ${unit.aptNumber}${unit.name ? ` (${unit.name})` : ""}`;
    const record: ExpenseSubmissionRecord = {
      id,
      kind,
      unitId,
      unitLabel,
      category,
      title,
      amount,
      notes,
      imageUpdatedAt,
      status: "pending",
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };

    submissions.unshift(record);
    await saveSubmissions(submissions, groupId);

    const seenOwnerEndpoints = new Set<string>();
    const ownerSubs = subs.filter((s) => {
      if (s.role !== "owner" && s.unitId !== "__owner__") return false;
      if (seenOwnerEndpoints.has(s.endpoint)) return false;
      seenOwnerEndpoints.add(s.endpoint);
      return true;
    });

    const pushTitle = kind === "deposit"
      ? `💰 Credit Deposit Request • ${unitLabel}`
      : `📤 Paid Bill Submitted • ${unitLabel}`;
    const pushBody = kind === "deposit"
      ? `${amount} ${cfg.currencyEn} via InstaPay${notes ? ` (${notes})` : ""}${imageUpdatedAt ? " • Screenshot attached" : ""}. Tap to confirm & add to balance.`
      : `${title}: ${amount} ${cfg.currencyEn}${notes ? ` (${notes})` : ""}${imageUpdatedAt ? " • Receipt attached" : ""}`;

    const pushStats = await sendPushToSubscriptions(ownerSubs, {
      title: pushTitle,
      body: pushBody,
      url: `${groupUrlPrefix}#bills`,
      tag: `sub-bill-${id}`,
      badgeCount: 1,
    });

    return jsonRes({
      ok: true,
      submission: record,
      submissions: isOwner ? submissions : submissions.filter((s) => s.unitId === unitId),
      pushStats,
    });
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
      switchCode?: string;
    }>(req);
    if (!body) return errRes("Invalid JSON body", 400);

    const cfg = await getConfig(groupId);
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
    const nextSwitchCode = typeof body.switchCode === "string" ? body.switchCode.trim() : "";
    if (typeof body.newPin === "string" && body.newPin.trim()) {
      const nextPin = body.newPin.trim();
      if (nextPin.length < 4 || nextPin.length > 16) {
        return errRes("PIN must be 4 to 16 characters", 400);
      }
      if (nextSwitchCode ? nextPin === nextSwitchCode : verifySwitchCode(nextPin, cfg)) {
        return errRes("Owner PIN must be different from the Apartment Switch Code", 400);
      }
      const hashed = hashPin(nextPin);
      cfg.ownerPinSalt = hashed.salt;
      cfg.ownerPinHash = hashed.hash;
      cfg.mustChangePin = false;
    }
    if (nextSwitchCode) {
      if (nextSwitchCode.length < 4 || nextSwitchCode.length > 16) {
        return errRes("Apartment Switch Code must be 4 to 16 characters", 400);
      }
      if (verifyPin(nextSwitchCode, cfg.ownerPinSalt, cfg.ownerPinHash)) {
        return errRes("Apartment Switch Code must be different from the Owner PIN", 400);
      }
      const sw = hashPin(nextSwitchCode);
      cfg.switchCodeSalt = sw.salt;
      cfg.switchCodeHash = sw.hash;
      cfg.switchCodePlain = nextSwitchCode;
    }

    await saveConfig(cfg, groupId);
    return jsonRes({ ok: true, config: sanitizeConfig(cfg, groupId, true) });
  }

  // POST /api/owner/units
  if (method === "POST" && path === "/api/owner/units") {
    const body = await readJson<{
      action?: "create" | "update" | "delete" | "adjust_deposit" | "clear_push";
      unit?: Partial<UnitRecord>;
      unitId?: string;
      mode?: "add" | "deduct" | "set";
      amount?: number;
      note?: string;
    }>(req);
    if (!body?.action) return errRes("action is required", 400);

    const units = await getUnits(groupId);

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
      await saveUnits(units, groupId);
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
      await saveUnits(units, groupId);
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
      await saveUnits(units, groupId);
      return jsonRes({ ok: true, unit: units[idx], units });
    }

    if (body.action === "delete") {
      const id = String(body.unitId || body.unit?.id || "").trim();
      const next = units.filter((u) => u.id !== id);
      if (next.length === units.length) return errRes("Unit not found", 404);
      await saveUnits(next, groupId);
      return jsonRes({ ok: true, units: next });
    }

    if (body.action === "clear_push") {
      const targetId = String(body.unitId || body.unit?.id || "").trim();
      if (!targetId) return errRes("unitId is required", 400);
      const subs = await listAllSubscriptions(groupId);
      const toDelete = subs.filter((s) => (targetId === "__all__" ? true : s.unitId === targetId));
      await Promise.all(toDelete.map((s) => deleteSubscriptionByEndpoint(s.endpoint, groupId)));
      return jsonRes({ ok: true, removed: toDelete.length });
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
      deductDepositUnitIds?: string[];
      billImage?: string;
      copyFromSubmissionId?: string;
    }>(req);
    if (!body?.action) return errRes("action is required", 400);

    if (body.action === "clear_all") {
      await saveBills([], groupId);
      return jsonRes({ ok: true, bills: [] });
    }

    const bills = await getBills(groupId);

    if (body.action === "create") {
      const b = body.bill;
      const title = String(b?.title || "").trim();
      const totalAmount = Number(b?.totalAmount || 0);
      if (!title || !(totalAmount >= 0)) return errRes("Valid title and total amount are required", 400);

      const units = await getUnits(groupId);
      let unitsChanged = false;
      const shares: Record<string, BillShare> = {};
      const depositDeductedMap = new Map<string, { used: number; remainingDeposit: number; shareRemaining: number }>();

      if (b?.shares && typeof b.shares === "object") {
        for (const [uid, sh] of Object.entries(b.shares)) {
          const amt = round2(Math.max(0, Number(sh?.amount || 0)));
          if (amt <= 0) continue;
          let paidAmount =
            typeof sh?.paidAmount === "number"
              ? round2(Math.min(amt, Math.max(0, sh.paidAmount)))
              : sh?.status === "paid"
              ? amt
              : 0;
          let depositUsed = 0;

          const shouldDeduct = Array.isArray(body.deductDepositUnitIds)
            ? body.deductDepositUnitIds.includes(uid)
            : Boolean(body.autoApplyDeposit);

          if (shouldDeduct && amt > paidAmount) {
            const uIdx = units.findIndex((u) => u.id === uid);
            if (uIdx !== -1 && units[uIdx].depositBalance > 0) {
              const rem = round2(amt - paidAmount);
              const used = round2(Math.min(units[uIdx].depositBalance, rem));
              if (used > 0) {
                units[uIdx].depositBalance = round2(units[uIdx].depositBalance - used);
                paidAmount = round2(paidAmount + used);
                depositUsed = used;
                unitsChanged = true;
                depositDeductedMap.set(uid, {
                  used,
                  remainingDeposit: units[uIdx].depositBalance,
                  shareRemaining: round2(amt - paidAmount),
                });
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

      if (unitsChanged) await saveUnits(units, groupId);

      const newBillId = `b-${randomUUID().slice(0, 8)}`;
      let billImageUpdatedAt: string | null = null;
      const rawBillImg = typeof body.billImage === "string" && body.billImage.startsWith("data:image/")
        ? body.billImage
        : "";
      const fromSubId = String(body.copyFromSubmissionId || "").trim();

      if (rawBillImg) {
        billImageUpdatedAt = await saveBillImage(newBillId, rawBillImg, groupId);
      } else if (fromSubId) {
        const subImg = await getSubmissionImage(fromSubId, groupId);
        if (subImg && subImg.startsWith("data:image/")) {
          billImageUpdatedAt = await saveBillImage(newBillId, subImg, groupId);
        }
      }

      if (fromSubId) {
        const submissions = await getSubmissions(groupId);
        const sIdx = submissions.findIndex((s) => s.id === fromSubId);
        if (sIdx !== -1 && submissions[sIdx].status === "pending") {
          submissions[sIdx].status = "approved";
          submissions[sIdx].resolvedAt = new Date().toISOString();
          await saveSubmissions(submissions, groupId);
        }
      }

      const newBill: BillRecord = normalizeBill({
        id: newBillId,
        category: String(b?.category || "other"),
        title: title.slice(0, 120),
        month: String(b?.month || new Date().toISOString().slice(0, 7)).slice(0, 20),
        totalAmount: round2(totalAmount),
        splitMode: b?.splitMode === "custom" ? "custom" : "equal",
        dueDate: String(b?.dueDate || "").slice(0, 20),
        notes: String(b?.notes || "").trim().slice(0, 400),
        instapayUrl: typeof b?.instapayUrl === "string" ? b.instapayUrl.trim().slice(0, 240) : "",
        billImageUpdatedAt,
        createdAt: new Date().toISOString(),
        shares,
      });

      bills.unshift(newBill);
      await saveBills(bills, groupId);

      let pushStats: {
        targeted: number;
        sent: number;
        failed: number;
        removed: number;
        targetedUnits: number;
        targetedUnitLabels: string[];
      } = { targeted: 0, sent: 0, failed: 0, removed: 0, targetedUnits: 0, targetedUnitLabels: [] };
      if (body.sendPushNow) {
        const [cfg, subs, alerts] = await Promise.all([
          getConfig(groupId),
          listAllSubscriptions(groupId),
          getAlerts(groupId),
        ]);
        const targetUnitIds = Object.entries(newBill.shares)
          .filter(([, sh]) => sh.status !== "paid" && sh.status !== "pending_confirm" && sh.amount > sh.paidAmount)
          .map(([uid]) => uid);
        pushStats.targetedUnits = targetUnitIds.length;
        const unitLabel = (uid: string) => {
          const u = units.find((x) => x.id === uid);
          return u ? `Apt ${u.aptNumber}` : uid;
        };

        const sampleShare = targetUnitIds.length ? newBill.shares[targetUnitIds[0]]?.amount : newBill.totalAmount;
        const alertTitle = `${cfg.buildingNameEn} • ${newBill.title}`;
        const alertBody = newBill.dueDate
          ? `Total ${newBill.totalAmount} ${cfg.currencyEn} (Share ~${sampleShare} ${cfg.currencyEn}). Due ${newBill.dueDate}.`
          : `Total ${newBill.totalAmount} ${cfg.currencyEn} (Share ~${sampleShare} ${cfg.currencyEn}). Tap to view & pay.`;

        const perUnitResults = await Promise.all(
          targetUnitIds.map(async (uid) => {
            const seenEndpoints = new Set<string>();
            const unitSubs = subs.filter((s) => {
              if (s.unitId !== uid) return false;
              if (seenEndpoints.has(s.endpoint)) return false;
              seenEndpoints.add(s.endpoint);
              return true;
            });
            if (!unitSubs.length) return { uid, targeted: 0, sent: 0, failed: 0, removed: 0 };
            const sh = newBill.shares[uid];
            const rem = round2(Math.max(0, Number(sh?.amount || 0) - Number(sh?.paidAmount || 0)));
            const unit = units.find((u) => u.id === uid);
            const aptTxt = unit ? `Apt ${unit.aptNumber}: ` : "";
            const dedInfo = depositDeductedMap.get(uid);
            const dedSuffix = dedInfo ? ` (Credit used: ${dedInfo.used} ${cfg.currencyEn}, Remaining credit: ${dedInfo.remainingDeposit} ${cfg.currencyEn})` : "";
            const unitBody = newBill.dueDate
              ? `${aptTxt}${rem} ${cfg.currencyEn} due (${newBill.dueDate}).${dedSuffix} Tap to view & pay.`
              : `${aptTxt}${rem} ${cfg.currencyEn} due.${dedSuffix} Tap to view & pay.`;
            const badgeCount = Math.max(1, countUnpaidBillsForUnit(bills, uid));
            const res = await sendPushToSubscriptions(unitSubs, {
              title: alertTitle,
              body: unitBody,
              url: `${groupUrlPrefix}#bill/${newBill.id}`,
              tag: `bill-${newBill.id}`,
              badgeCount,
            });
            return { uid, ...res };
          })
        );

        const notifiedUnitLabels: string[] = [];
        for (const st of perUnitResults) {
          pushStats.targeted += st.targeted;
          pushStats.sent += st.sent;
          pushStats.failed += st.failed;
          pushStats.removed += st.removed;
          if (st.sent > 0) notifiedUnitLabels.push(unitLabel(st.uid));
        }
        pushStats.targetedUnitLabels = notifiedUnitLabels;
        pushStats.targetedUnits = notifiedUnitLabels.length;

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
        for (const [uid, ded] of depositDeductedMap.entries()) {
          if (ded.shareRemaining === 0) {
            const unit = units.find((u) => u.id === uid);
            const aptTxt = unit ? `Apt ${unit.aptNumber}: ` : "";
            const seenDep = new Set<string>();
            const unitSubs = subs.filter((s) => {
              if (s.unitId !== uid) return false;
              if (seenDep.has(s.endpoint)) return false;
              seenDep.add(s.endpoint);
              return true;
            });
            const creditTitle = `💰 Paid from Credit Balance • ${newBill.title}`;
            const creditBody = `${aptTxt}${ded.used} ${cfg.currencyEn} deducted from your credit balance. Remaining credit: ${ded.remainingDeposit} ${cfg.currencyEn}.`;
            if (unitSubs.length) {
              await sendPushToSubscriptions(unitSubs, {
                title: creditTitle,
                body: creditBody,
                url: `${groupUrlPrefix}#bill/${newBill.id}`,
                tag: `bill-credit-${newBill.id}-${uid}`,
                badgeCount: Math.max(0, countUnpaidBillsForUnit(bills, uid)),
              });
            }
            alerts.unshift({
              id: `a-${randomUUID().slice(0, 8)}`,
              type: "announcement",
              title: creditTitle,
              body: creditBody,
              targetType: "units",
              targetUnitIds: [uid],
              billId: newBill.id,
              createdAt: new Date().toISOString(),
            });
          }
        }
        await saveAlerts(alerts, groupId);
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
            proofUpdatedAt: prev?.proofUpdatedAt || null,
          };
        }
      }

      const computedTotal =
        typeof b.totalAmount === "number"
          ? round2(b.totalAmount)
          : round2(Object.values(mergedShares).reduce((s, x) => s + Number(x.amount || 0), 0));

      let nextBillImageUpdatedAt = cur.billImageUpdatedAt || null;
      if (body.billImage === "") {
        nextBillImageUpdatedAt = null;
      } else if (typeof body.billImage === "string" && body.billImage.startsWith("data:image/")) {
        nextBillImageUpdatedAt = await saveBillImage(id, body.billImage, groupId);
      }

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
        billImageUpdatedAt: nextBillImageUpdatedAt,
        shares: mergedShares,
      });
      await saveBills(bills, groupId);
      return jsonRes({ ok: true, bill: bills[idx], bills });
    }

    if (body.action === "delete") {
      const id = String(body.billId || body.bill?.id || "").trim();
      const next = bills.filter((x) => x.id !== id);
      if (next.length === bills.length) return errRes("Bill not found", 404);
      await saveBills(next, groupId);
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

    const bills = await getBills(groupId);
    const idx = bills.findIndex((b) => b.id === billId);
    if (idx === -1) return errRes("Bill not found", 404);
    const cur = bills[idx];
    const share = cur.shares[unitId];
    if (!share) return errRes("Apartment share not found", 404);
    const wasPaid = share.status === "paid";

    async function notifyNeighborPaymentConfirmed(paidAmountConfirmed: number, existingUnits?: UnitRecord[]) {
      const [cfg, unitsList, subs, alerts] = await Promise.all([
        getConfig(groupId),
        existingUnits ? Promise.resolve(existingUnits) : getUnits(groupId),
        listAllSubscriptions(groupId),
        getAlerts(groupId),
      ]);
      const unitSubs = subs.filter((s) => s.unitId === unitId);
      const u = unitsList.find((x) => x.id === unitId);
      const uLabel = u ? `Apt ${u.aptNumber}${u.name ? ` (${u.name})` : ""}` : unitId;
      const remainingUnpaid = countUnpaidBillsForUnit(bills, unitId);
      const title = `Payment Confirmed ✓ • ${cur.title}`;
      const bodyText = `${uLabel}: Your payment of ${paidAmountConfirmed} ${cfg.currencyEn} has been confirmed by the Owner. Status: Paid.`;
      const pushStats = await sendPushToSubscriptions(unitSubs, {
        title,
        body: bodyText,
        url: `${groupUrlPrefix}#bill/${cur.id}`,
        tag: `paid-confirmed-${cur.id}-${unitId}`,
        badgeCount: remainingUnpaid,
      });
      alerts.unshift({
        id: `a-${randomUUID().slice(0, 8)}`,
        type: "announcement",
        title,
        body: bodyText,
        targetType: "units",
        targetUnitIds: [unitId],
        billId: cur.id,
        createdAt: new Date().toISOString(),
        pushStats,
      });
      await saveAlerts(alerts, groupId);
      return pushStats;
    }

    if (body?.applyDeposit) {
      const units = await getUnits(groupId);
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
      await Promise.all([saveUnits(units, groupId), saveBills(bills, groupId)]);
      const pushStats = !wasPaid && nextStatus === "paid"
        ? await notifyNeighborPaymentConfirmed(share.amount, units)
        : undefined;
      return jsonRes({ ok: true, bill: bills[idx], units, pushStats });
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
    await saveBills(bills, groupId);

    const pushStats = !wasPaid && nextStatus === "paid"
      ? await notifyNeighborPaymentConfirmed(nextAmount)
      : undefined;

    return jsonRes({ ok: true, bill: bills[idx], pushStats });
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

    const alerts = await getAlerts(groupId);

    if (body?.action === "delete") {
      const id = String(body.alertId || "").trim();
      const next = alerts.filter((a) => a.id !== id);
      await saveAlerts(next, groupId);
      return jsonRes({ ok: true, alerts: next });
    }

    const title = String(body?.title || "").trim().slice(0, 120);
    const alertBody = String(body?.body || "").trim().slice(0, 500);
    if (!title || !alertBody) return errRes("Alert title and message are required", 400);

    const targetType = body?.targetType || "all";
    let targetUnitIds = Array.isArray(body?.targetUnitIds) ? body.targetUnitIds : [];

    const [units, bills, subs] = await Promise.all([
      getUnits(groupId),
      getBills(groupId),
      listAllSubscriptions(groupId),
    ]);

    if (targetType === "all") {
      targetUnitIds = units.filter((u) => u.active).map((u) => u.id);
    } else if (targetType === "unpaid") {
      const unpaidSet = new Set<string>();
      for (const b of bills) {
        for (const [uid, sh] of Object.entries(b.shares)) {
          if (sh.status !== "paid" && sh.status !== "pending_confirm" && sh.amount > (sh.paidAmount || 0)) unpaidSet.add(uid);
        }
      }
      targetUnitIds = Array.from(unpaidSet);
    } else if (targetType === "bill_unpaid" && body?.billId) {
      const bill = bills.find((b) => b.id === body.billId);
      if (bill) {
        targetUnitIds = Object.entries(bill.shares)
          .filter(([, sh]) => sh.status !== "paid" && sh.status !== "pending_confirm" && sh.amount > (sh.paidAmount || 0))
          .map(([uid]) => uid);
      }
    }

    const seenAlertEndpoints = new Set<string>();
    const matchingSubs = subs.filter((s) => {
      const ok = targetType === "all"
        ? Boolean(s.unitId && s.unitId !== "__owner__") || s.role === "neighbor"
        : Boolean(s.unitId && targetUnitIds.includes(s.unitId));
      if (!ok) return false;
      if (seenAlertEndpoints.has(s.endpoint)) return false;
      seenAlertEndpoints.add(s.endpoint);
      return true;
    });

    const subsByUnit = new Map<string, typeof matchingSubs>();
    for (const s of matchingSubs) {
      const k = s.unitId || "general";
      const arr = subsByUnit.get(k) || [];
      arr.push(s);
      subsByUnit.set(k, arr);
    }

    const pushStats: {
      targeted: number;
      sent: number;
      failed: number;
      removed: number;
      targetedUnits: number;
      targetedUnitLabels: string[];
    } = { targeted: 0, sent: 0, failed: 0, removed: 0, targetedUnits: 0, targetedUnitLabels: [] };
    const alertTag = `alert-${Date.now()}`;
    const groupResults = await Promise.all(
      Array.from(subsByUnit.entries()).map(async ([uid, groupSubs]) => {
        const res = await sendPushToSubscriptions(groupSubs, {
          title,
          body: alertBody,
          url: body?.billId ? `${groupUrlPrefix}#bill/${body.billId}` : `${groupUrlPrefix}#alerts`,
          tag: alertTag,
          badgeCount: Math.max(1, countUnpaidBillsForUnit(bills, uid)),
        });
        return { uid, ...res };
      })
    );
    const notifiedLabels: string[] = [];
    for (const st of groupResults) {
      pushStats.targeted += st.targeted;
      pushStats.sent += st.sent;
      pushStats.failed += st.failed;
      pushStats.removed += st.removed;
      if (st.sent > 0) {
        const u = units.find((x) => x.id === st.uid);
        notifiedLabels.push(u ? `Apt ${u.aptNumber}` : st.uid);
      }
    }
    pushStats.targetedUnits = notifiedLabels.length;
    pushStats.targetedUnitLabels = notifiedLabels;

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
    await saveAlerts(alerts, groupId);

    return jsonRes({ ok: true, alert: newAlert, alerts, pushStats });
  }

  // POST /api/owner/submissions (Review neighbor-submitted paid bills)
  if (method === "POST" && path === "/api/owner/submissions") {
    const body = await readJson<{
      action?: "credit_deposit" | "approve" | "decline" | "delete";
      submissionId?: string;
      ownerNote?: string;
    }>(req);
    const id = String(body?.submissionId || "").trim();
    if (!id || !body?.action) return errRes("submissionId and action are required", 400);

    const submissions = await getSubmissions(groupId);
    const idx = submissions.findIndex((s) => s.id === id);
    if (idx === -1) return errRes("Submission not found", 404);

    if (body.action === "delete") {
      const next = submissions.filter((s) => s.id !== id);
      await saveSubmissions(next, groupId);
      return jsonRes({ ok: true, submissions: next });
    }

    const sub = submissions[idx];
    const ownerNote = String(body.ownerNote || "").trim().slice(0, 200);
    const [cfg, units, bills, subs, alerts] = await Promise.all([
      getConfig(groupId),
      getUnits(groupId),
      getBills(groupId),
      listAllSubscriptions(groupId),
      getAlerts(groupId),
    ]);

    let unitsChanged = false;
    let updatedBalance = 0;
    if (body.action === "credit_deposit") {
      const uIdx = units.findIndex((u) => u.id === sub.unitId);
      if (uIdx !== -1) {
        units[uIdx].depositBalance = round2((units[uIdx].depositBalance || 0) + sub.amount);
        updatedBalance = units[uIdx].depositBalance;
        units[uIdx].depositNote = ownerNote || (sub.kind === "deposit" ? `InstaPay credit deposit (+${sub.amount})` : `Paid bill: ${sub.title} (+${sub.amount})`);
        unitsChanged = true;
        await saveUnits(units, groupId);
      }
      sub.status = "credited";
    } else if (body.action === "approve") {
      sub.status = "approved";
    } else if (body.action === "decline") {
      sub.status = "declined";
    } else {
      return errRes("Unsupported submission action", 400);
    }

    sub.ownerNote = ownerNote;
    sub.resolvedAt = new Date().toISOString();
    submissions[idx] = sub;
    await saveSubmissions(submissions, groupId);

    const isDepositReq = sub.kind === "deposit";
    const statusText =
      sub.status === "credited"
        ? (isDepositReq
            ? `Your deposit of ${sub.amount} ${cfg.currencyEn} is confirmed! New balance: ${updatedBalance} ${cfg.currencyEn}`
            : `Credited +${sub.amount} ${cfg.currencyEn} to your deposit balance`)
        : sub.status === "approved"
        ? "Approved by Owner"
        : "Declined by Owner";
    const alertTitle = sub.status === "credited" && isDepositReq
      ? `💰 Credit Confirmed • +${sub.amount} ${cfg.currencyEn}`
      : `${isDepositReq ? "Deposit Request Update" : "Submitted Bill Update"} • ${sub.title}`;
    const alertBody = `${sub.unitLabel}: ${statusText}${ownerNote ? ` (${ownerNote})` : ""}.`;
    const unitSubs = subs.filter((s) => s.unitId === sub.unitId);
    const pushStats = await sendPushToSubscriptions(unitSubs, {
      title: alertTitle,
      body: alertBody,
      url: isDepositReq ? `${groupUrlPrefix}#neighbors` : `${groupUrlPrefix}#bills`,
      tag: `sub-status-${sub.id}`,
      badgeCount: Math.max(1, countUnpaidBillsForUnit(bills, sub.unitId)),
    });
    alerts.unshift({
      id: `a-${randomUUID().slice(0, 8)}`,
      type: "announcement",
      title: alertTitle,
      body: alertBody,
      targetType: "units",
      targetUnitIds: [sub.unitId],
      createdAt: new Date().toISOString(),
      pushStats,
    });
    await saveAlerts(alerts, groupId);

    return jsonRes({ ok: true, submission: sub, submissions, units: unitsChanged ? units : undefined, pushStats });
  }

  return errRes("Not found", 404);
};

export const config: Config = {
  path: "/api/*",
};
