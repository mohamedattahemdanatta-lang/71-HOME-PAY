import webpush from "web-push";
import {
  dataStore,
  deleteSubscriptionByKey,
  type PushStats,
  type StoredSubscription,
  type VapidKeys,
} from "./store.mts";

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  badgeCount?: number;
}

export async function getVapidKeys(): Promise<VapidKeys> {
  const pub = Netlify.env.get("VAPID_PUBLIC_KEY");
  const priv = Netlify.env.get("VAPID_PRIVATE_KEY");
  const subject = Netlify.env.get("VAPID_SUBJECT") || "mailto:owner@baytbills.app";

  if (pub && priv) {
    return { publicKey: pub, privateKey: priv, subject };
  }

  const store = dataStore();
  const existing = (await store.get("_system/vapid", { type: "json" })) as VapidKeys | null;
  if (existing && existing.publicKey && existing.privateKey) {
    return {
      publicKey: existing.publicKey,
      privateKey: existing.privateKey,
      subject: existing.subject || subject,
    };
  }

  const generated = webpush.generateVAPIDKeys();
  const record: VapidKeys = {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    subject,
  };
  await store.setJSON("_system/vapid", record);
  return record;
}

export async function sendPushToSubscriptions(
  subs: StoredSubscription[],
  payload: PushPayload
): Promise<PushStats> {
  if (!subs.length) {
    return { targeted: 0, sent: 0, failed: 0, removed: 0 };
  }

  const vapid = await getVapidKeys();
  webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

  const bodyStr = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || "./#alerts",
    tag: payload.tag || `baytbills-${Date.now()}`,
    badgeCount: typeof payload.badgeCount === "number" ? payload.badgeCount : 1,
  });

  let sent = 0;
  let failed = 0;
  let removed = 0;

  const outcomes = await Promise.allSettled(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: sub.keys,
          },
          bodyStr,
          {
            TTL: 86400,
            urgency: "high",
          }
        );
        return { ok: true as const };
      } catch (err: unknown) {
        const statusCode =
          typeof err === "object" && err !== null && "statusCode" in err
            ? Number((err as { statusCode?: number }).statusCode)
            : 0;
        if (statusCode === 404 || statusCode === 410) {
          await deleteSubscriptionByKey(sub.key);
          return { ok: false as const, gone: true as const };
        }
        return { ok: false as const, gone: false as const };
      }
    })
  );

  for (const res of outcomes) {
    if (res.status === "fulfilled") {
      if (res.value.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (res.value.gone) removed += 1;
      }
    } else {
      failed += 1;
    }
  }

  return {
    targeted: subs.length,
    sent,
    failed,
    removed,
  };
}
