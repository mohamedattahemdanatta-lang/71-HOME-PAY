# 71 HOME — Portable Project Guide & Handoff

> **App Name:** 71 HOME (Bilingual EN/AR RTL/LTR Neighborhood & Building Bills PWA)  
> **Service Worker Version:** `71home-pwa-v3-20`  
> **Updated:** 2026-11-30

---

## 1. Live URLs & Service Identifiers

| Service | Value / URL | Notes |
|---|---|---|
| **GitHub Repo** | https://github.com/mohamedattahemdanatta-lang/71-HOME-PAY | Main source of truth (`main` branch) |
| **Live User App (Vercel)** | https://attaatta.vercel.app/ | Egypt-accessible frontend; proxies `/api/*` to Netlify |
| **Live Backend (Netlify)** | https://71-home-pay.netlify.app | Netlify Functions + Netlify Blobs database |
| **Netlify Site ID** | `0ee9e1a8-5cb6-4cc0-a5f5-2ee18a75f8a6` | Store: `baytbills-data` |
| **Netlify Team ID** | `6b0a42a56dced9f2577dee88` | Hosting & serverless functions |
| **Default InstaPay Link** | `https://ipn.eg/S/attanbe/instapay/178cj3` | Can be overridden per building or per bill |
| **Default Owner PIN** | `1234` | Owner mode unlock (change in Settings) |
| **Default Apt Switch Code** | `7100` | Required for neighbors to change apartment |

---

## 2. How to Edit Anywhere (Without This PC)

### Option A — Edit Directly in Any Browser (Phone, Tablet, Another PC)
1. Open the GitHub repository: https://github.com/mohamedattahemdanatta-lang/71-HOME-PAY
2. **Quick single-file edits:** Open any file (for example `public/index.html`) and click the **Edit (pencil)** icon, then **Commit changes** to `main`.
3. **Full VS Code editor in the browser:** Open https://github.com/mohamedattahemdanatta-lang/71-HOME-PAY and press `.` on your keyboard (or change `github.com` to `github.dev`: https://github.dev/mohamedattahemdanatta-lang/71-HOME-PAY). Edit any files and commit from the Source Control panel.
4. **Uploading updated folders:** Use https://github.com/mohamedattahemdanatta-lang/71-HOME-PAY/upload/main to drag-and-drop updated files or folders.
5. Every commit to `main` automatically redeploys **Netlify** (`71-home-pay.netlify.app`) and **Vercel** (`attaatta.vercel.app`) without touching saved building data in Netlify Blobs.

### Option B — Work on Another PC or AI Assistant
1. Clone from GitHub:
   ```bash
   git clone https://github.com/mohamedattahemdanatta-lang/71-HOME-PAY.git
   ```
2. Or attach/paste this `.md` file alongside your request when starting a session in any AI coding assistant (or copy the Handoff Prompt in Section 7).

---

## 3. Complete Architecture & File Map

```text
Neighbor_Bills_PWA/
├── .gitignore
├── PROJECT_HANDOFF.md                # Portable Markdown project guide (mirror of this file)
├── README.md
├── netlify.toml                      # Netlify publish ("public"), functions ("netlify/functions", esbuild), SW/manifest headers
├── package.json                      # Dependencies: @netlify/blobs, @netlify/functions, web-push
├── vercel.json                       # Vercel static output ("public") + /api/* -> /api/proxy rewrite + headers
├── api/
│   └── proxy.js                      # Vercel Edge/Node proxy forwarding /api/* to https://71-home-pay.netlify.app/api/*
├── netlify/
│   └── functions/
│       ├── api.mts                   # Main REST + Web Push backend API
│       └── _lib/
│           ├── auth.mts              # PIN hashing, switch-code verification, HMAC owner tokens
│           ├── push.mts              # VAPID Web Push sender
│           └── store.mts             # Netlify Blobs persistence ("baytbills-data") + multi-group isolation
└── public/
    ├── _headers                      # Static cache headers
    ├── index.html                    # Single-file bilingual PWA UI (styles + app state + views + i18n)
    ├── manifest.webmanifest          # PWA manifest (dynamically overridden via /api/manifest for custom groups/icons)
    ├── sw.js                         # Offline shell + Web Push + app badge + BAYTBILLS_REFRESH_STATE broadcast
    └── icons/
        ├── apple-touch-icon-180.png
        ├── icon-192.png
        ├── icon-512-maskable.png
        └── icon-512.png
```

### Why Both Netlify and Vercel Exist
- **Netlify** hosts the serverless TypeScript API (`netlify/functions/api.mts`) and persistent JSON/image storage (`@netlify/blobs` store `baytbills-data`).
- **Vercel** (`https://attaatta.vercel.app/`) serves the static frontend (`public/`) and forwards every `/api/*` request through [api/proxy.js](api/proxy.js) to `https://71-home-pay.netlify.app/api/*` (configured in `vercel.json`) so residents in regions with ISP throttling on `netlify.app` still share the exact same database and Web Push keys.

---

## 4. Implemented Features & Business Logic

1. **Strict Neighbor Privacy Mode**
   - `GET /api/state?unitId=...` filters data on the server so a non-owner only sees their own apartment's `depositBalance`, `depositNote`, bills (`sanitizeBillForUnit()`), targeted alerts, push count, and private submissions.
   - `units` keeps apartment numbers, names, and photos for picking/display while stripping neighbor phone numbers and other neighbors' balances unless Owner authentication (`Authorization: Bearer <token>`) is present.

2. **Apartment Switch Code Lock**
   - After a neighbor confirms their apartment on first setup (`confirmFirstAptPick`), switching to another apartment is locked (`openSwitchAptCodeSheet()`).
   - Unlocking requires verifying a separate Owner-configured **Apartment Switch Code** (`DEFAULT_SWITCH_CODE = "7100"`, kept distinct from the Owner PIN and hidden from neighbors in `sanitizeConfig()`).

3. **Two-Step InstaPay Payment & iOS-Safe Proof Upload**
   - **Step 1:** **Pay Directly via InstaPay** (`instapayUrl`, auto-copies exact EGP amount) + white-mode visible gradient `.btn-instapay`.
   - **Step 2:** **Upload Proof of Payment** placed directly below Step 1. All file inputs use `.sr-file-input` paired with native `<label for="...">` elements (required on iOS Home Screen PWAs because hidden input `.click()` is blocked).
   - Proof screenshots are compressed client-side (`compressScreenshotToDataUrl`) and stored in Blobs (`proof/<billId>/<unitId>`).

4. **Web Push Notifications & App Badges (iOS 16.4+ PWA & Android Chrome)**
   - Persistent `pushEnabledOnce` (`localStorage`) + `isPushAlreadyEnabled()` ensures the **Install App & Enable Push Alerts** banner stays dismissed once enabled.
   - Per-unit push targeting deduplicates subscription endpoints, skips already-paid and `pending_confirm` units on unpaid reminders, shows clear targeted apartment labels (`targetedUnitLabels`), and offers **Reset Push Devices** in Edit Apartment (`POST /api/owner/units` `action: "clear_push"`).
   - Service Worker updates red Home Screen app badges (`setAppBadge` / `clearAppBadge` when `badgeCount <= 0`) and notifies neighbor when the Owner confirms a pending payment.

5. **Real-Time Advance Credit Deposit & Deduction Sync**
   - Any resident can top up advance credit at any time (**Add Credit**): Step 1 InstaPay transfer + Step 2 transfer screenshot (`kind: "deposit"` in `/api/neighbor/submit-bill`).
   - Owner reviews and clicks **Confirm & Add to Balance** (`POST /api/owner/submissions` `action: "credit_deposit"`), adding the amount to `unit.depositBalance` and pushing a confirmation alert.
   - When issuing a **New Bill**, the Owner can toggle per-apartment credit deduction (with live `💰 Deduct 150 EGP (1,000 EGP → 850 EGP)` preview) or deduct later from Bill Detail / Apartment Detail (`applyDeposit: true`).
   - Deducted balance (`e.g. 1,000 → 850 EGP`) immediately matches on both Owner and Neighbor phones via:
     - Backend Web Push + private Alert showing the deducted amount and **new remaining credit**.
     - `sw.js` broadcasting `BAYTBILLS_REFRESH_STATE` on incoming push.
     - Cache-busted `/api/state?_t=...` auto-refresh on `visibilitychange`, `focus`, `pageshow`, and tab switches (`autoRefreshState`).
     - Separate labels for **Current credit balance** vs **Deposit History** (`Original deposit request`).

6. **Polls & Voting, Owner Bill Photos, & Neighbor-Submitted Paid Bills**
   - **Polls & Vote** (`#alerts/polls`): Owner or any apartment member can create 2–6 option polls, push alerts to building members, vote, and close/reopen/delete polls.
   - **Owner Bill Photos:** Owner can attach an original utility bill/invoice photo (`bill-img/<billId>`) viewable by included apartments.
   - **Neighbor Paid Submissions (Owner-Only):** Any neighbor who paid a building expense can submit it privately (`kind: "expense"`) with an optional receipt (`submission-img/<subId>`); Owner can convert it directly into a split Building Bill (`copyFromSubmissionId`), credit it to their deposit, or decline it.

7. **Customization & Multi-Group Support**
   - Bilingual English / Arabic (`LTR` / `RTL`), 3 themes (`Velvet`, `Dark`, `White`), currency `EGP` / `ج.م`.
   - Owner can customize Building Name, InstaPay URL, Owner PIN, Switch Code, Member Photos, and Custom App Icon (`GET /api/app-icon`).
   - Multi-group support via `?g=<groupId>` or `POST /api/groups/create` isolating all Blobs keys under `g:<groupId>:*` while keeping Building 71 on `"default"`.

---

## 5. Backend Storage & API Reference

### Netlify Blobs Store (`baytbills-data`)
Default group keys (`default`) use direct paths; custom groups prefix keys with `g:<groupId>/`:
- `meta/config` — `BuildingConfig` (building names, currency, InstaPay URL, PIN hash, switch code hash/plain, app icon)
- `meta/units` — `UnitRecord[]` (apartments, names, phones, photos, `depositBalance`, `depositNote`)
- `meta/bills` — `BillRecord[]` (bills, split shares, `depositUsed`, `billImageUpdatedAt`, `proofUpdatedAt`)
- `meta/alerts` — `AlertRecord[]` (announcements, payment reminders, deduction notices)
- `meta/polls` — `PollRecord[]` (building polls & unit votes)
- `meta/submissions` — `ExpenseSubmissionRecord[]` (`kind: "expense" | "deposit"`)
- `proof/<billId>/<unitId>` — neighbor payment screenshot Data URL
- `bill-img/<billId>` — owner invoice photo Data URL
- `submission-img/<subId>` — neighbor receipt/transfer screenshot Data URL
- `sub/<sha256(endpoint)>` — Web Push subscriptions linked to `unitId` / `role`

### API Endpoints (`netlify/functions/api.mts`)
- **Public / Auth / Groups:**
  - `GET /api/health`
  - `POST /api/groups/create`
  - `GET /api/manifest`
  - `GET /api/app-icon`
  - `GET /api/state?unitId=...`
  - `POST /api/owner/login`
- **Media:**
  - `GET /api/proof?billId=...&unitId=...`
  - `GET /api/bill-image?billId=...`
  - `GET /api/submission-image?submissionId=...`
- **Web Push:**
  - `POST /api/push/subscribe`
  - `POST /api/push/unsubscribe`
  - `POST /api/push/test`
- **Neighbor & Member Actions:**
  - `POST /api/neighbor/report-paid`
  - `POST /api/neighbor/verify-switch-code`
  - `POST /api/neighbor/submit-bill` (`kind: "expense" | "deposit"`)
  - `POST /api/polls`, `POST /api/polls/vote`, `POST /api/polls/manage`
- **Owner Actions (Bearer token required):**
  - `POST /api/owner/settings`
  - `POST /api/owner/units` (create, update, adjust_deposit, clear_push, delete)
  - `POST /api/owner/bills` (create, update, delete, clear_all)
  - `POST /api/owner/payments` (`applyDeposit`, confirm/mark paid/partial/unpaid)
  - `POST /api/owner/alerts` (create, delete)
  - `POST /api/owner/submissions` (`approve`, `decline`, `credit_deposit`, `delete`)

---

## 6. Critical Rules Before Making Changes

1. **Never reset live Netlify Blobs data:** Building 71's 6 apartments and resident photos live on Netlify Blobs under group `"default"`. Do not deploy code that wipes or resets `meta/units` or `meta/config`.
2. **Always bump `CACHE_NAME` in `public/sw.js`:** Increment `71home-pwa-v3-20` → `71home-pwa-v3-21` whenever `public/index.html` or `public/sw.js` changes so installed iPhone/Android PWAs pick up updates cleanly.
3. **Preserve iOS PWA File Pickers:** Never use `<input type="file" hidden>` + `.click()`; keep `.sr-file-input` + `<label for="...">` so iOS Safari/PWA opens the photo library reliably.
4. **Preserve Neighbor Privacy:** Never expose other apartments' `depositBalance`, bills, proofs, or private submissions when `isOwner === false`.
5. **Keep `vercel.json` + `api/proxy.js` Intact:** Both are required so `https://attaatta.vercel.app/` proxies `/api/*` seamlessly to Netlify.
6. **Check JS/TS/HTML Syntax Before Pushing:** Ensure balanced braces/backticks/quotes in `public/index.html`, `public/sw.js`, `netlify/functions/api.mts`, and `netlify/functions/_lib/store.mts`.

---

## 7. Ready-to-Paste AI Handoff Prompt

Copy and paste the block below into any AI assistant when working on a different phone or computer:

```text
I am working on the 71 HOME building bills PWA hosted from GitHub:
https://github.com/mohamedattahemdanatta-lang/71-HOME-PAY

Architecture & live URLs:
- Frontend on Vercel: https://attaatta.vercel.app/ (proxies /api/* via api/proxy.js + vercel.json)
- Backend on Netlify: https://71-home-pay.netlify.app (netlify/functions/api.mts + Netlify Blobs store "baytbills-data")
- Main frontend SPA: public/index.html + public/sw.js (current cache: 71home-pwa-v3-20)

Critical rules:
1. Never wipe or alter saved production data on Netlify Blobs ("default" group has Building 71's live apartments & photos).
2. Keep strict neighbor privacy (non-owners only see their own apartment's balance, bills, and submissions).
3. Keep iOS-safe file inputs (.sr-file-input + native <label for="...">).
4. Always bump CACHE_NAME in public/sw.js when updating frontend files.

Here is what I want to change next:
[DESCRIBE YOUR CHANGE HERE]
```
