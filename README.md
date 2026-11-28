# BaytBills — Building & Neighbor Bills PWA (iPhone + Android)

Bilingual (**English + Arabic RTL/LTR**) Progressive Web App matching the **Mud Lab** Velvet / Dark / Light UI & UX, with real **Web Push Notifications** for **iPhone (iOS 16.4+ Home Screen PWA)** and **Android Chrome**, backed by **Netlify Functions + Netlify Blobs**.

## Features
- **Owner Mode (PIN protected — default PIN: `1234`, change in Owner tab):**
  - Add & manage apartments/units (with resident names & WhatsApp numbers).
  - Create shared bills (**Electricity, Water, Gas, Maintenance/Elevator, Doorman/Cleaning, Shared Internet, Garage, Other**) with equal or custom per-apartment split.
  - Send **instant real Push Notifications** to all neighbors, only unpaid apartments, or selected apartments.
  - 1-tap **WhatsApp** reminder pre-filled with exact unpaid **EGP (ج.م)** breakdown.
  - Confirm or toggle each apartment's payment status (`Unpaid`, `Pending Review`, `Paid`).
- **Neighbor Mode (No password needed):**
  - Pick their apartment once (`Neighbors` tab).
  - View only their due share and payment instructions (InstaPay / Vodafone Cash / Cash).
  - Tap **I Paid — Notify Owner** (sends push notification to the Owner's phone).
  - Receive real **lock-screen Push Notifications** on iPhone & Android.

## How to Deploy Live on Netlify (Required for Real Multi-Phone Sync & Push)
1. Push `Neighbor_Bills_PWA` to a GitHub repository (or deploy with `netlify-cli` via `npm install && netlify deploy --prod`).
2. In Netlify Site Settings, ensure build settings match `netlify.toml`:
   - **Publish directory:** `public`
   - **Functions directory:** `netlify/functions`
3. Netlify automatically provisions **Netlify Blobs** (`baytbills-data`), auto-generates **VAPID keys** on first request, and serves `/api/*` via `netlify/functions/api.mts`.

## How Neighbors Install on Their Phones
- **iPhone (iOS 16.4+):** Open the HTTPS Netlify link in **Safari** → tap **Share** (`↑`) → **Add to Home Screen** → open **BaytBills** from Home Screen → pick Apartment → tap **Enable Alerts**.
- **Android:** Open the HTTPS link in **Chrome** → tap **Install App** (or menu → Add to Home Screen) → pick Apartment → tap **Enable Alerts**.
