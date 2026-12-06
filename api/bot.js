// ============================================================
// RYZE Coin Claim Telegram Bot - Vercel Serverless (Zero Dependencies)
// File path in GitHub repo: api/bot.js
//
// Environment Variables on Vercel (Project -> Settings -> Environment Variables):
//   BOT_TOKEN               (Required): Telegram Bot Token from @BotFather
//   UPSTASH_REDIS_REST_URL  (Required): From Upstash Redis (free database)
//   UPSTASH_REDIS_REST_TOKEN(Required): From Upstash Redis
//   GAMIZE_API_KEY          (Required): Gamize API key (keep private)
//   CRON_SECRET             (Required for cron): Long random secret
//   WEBHOOK_SECRET          (Optional): Telegram webhook secret token
// ============================================================

const crypto = require("crypto");

const RYZE_BASE = "https://ryzeapi.ryze.live";
const GAMIZE_BASE = "https://api.gamize.com";
const GAMIZE_API_KEY = process.env.GAMIZE_API_KEY || "";
const MAX_ACCOUNTS = 2;
const DIVIDER = "━━━━━━━━━━━━━━━━━━━━━";
const REQUIRED_CHATS = [
  { chat_id: "@aiobd7", title_bn: "📢 চ্যানেল: A.I.O BD", title_en: "📢 Channel: A.I.O BD", url: "https://t.me/aiobd7" },
  { chat_id: "@aiobdchat", title_bn: "💬 চ্যাট গ্রুপ: A.I.O BD Chat", title_en: "💬 Chat Group: A.I.O BD Chat", url: "https://t.me/aiobdchat" }
];

// ============================================================
// Upstash Redis REST Helpers (Persistent Storage)
// ============================================================
async function redisCmd(env, ...args) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Missing Upstash Redis env vars");

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (token),
      "Content-Type": "application/json"
    },
    body: JSON.stringify(args)
  });
  if (!resp.ok) throw new Error("Redis request failed (HTTP " + resp.status + ")");
  const data = await resp.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

function defaultSession() {
  return {
    authorized: true,
    blocked: false,
    lang: "bn",
    auto_claim: true,
    step: null,
    pending_phone: "",
    pending_device_id: "",
    pending_otp_token: "",
    active_index: 0,
    accounts: []
  };
}

async function getSession(env, chatId) {
  const raw = await redisCmd(env, "GET", "sess:" + (chatId));
  if (!raw) return defaultSession();
  try {
    return { ...defaultSession(), ...JSON.parse(raw) };
  } catch {
    return defaultSession();
  }
}

function isAdmin(env, chatId) {
  const raw = String(env.ADMIN_ID || "").trim();
  if (!raw) return false;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(String(chatId));
}

async function saveSession(env, chatId, sess) {
  await redisCmd(env, "SET", "sess:" + (chatId), JSON.stringify(sess));
  await redisCmd(env, "SADD", "all_registered_users", String(chatId));
  if (!sess.blocked && sess.auto_claim && Array.isArray(sess.accounts) && sess.accounts.length > 0) {
    await redisCmd(env, "SADD", "all_users", String(chatId));
  } else {
    await redisCmd(env, "SREM", "all_users", String(chatId));
  }
}

async function saveClaimLogs(env, chatId, logText) {
  await redisCmd(env, "SET", "logs:" + (chatId), logText, "EX", 60 * 60 * 24 * 7);
}

async function getClaimLogs(env, chatId) {
  return (await redisCmd(env, "GET", "logs:" + (chatId))) || "";
}

// ============================================================
// Utilities & HTTP Helpers
// ============================================================
function getBstTimestamp() {
  return new Date().toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeMsisdn(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("8801") && digits.length === 13) return digits;
  if (digits.startsWith("01") && digits.length === 11) return "88" + digits;
  if (digits.startsWith("1") && digits.length === 10) return "880" + digits;
  return null;
}

function formatPhoneDisplay(msisdn) {
  if (!msisdn) return "N/A";
  return msisdn.startsWith("+") ? msisdn : "+" + (msisdn);
}

function formatBalance(val) {
  const n = Math.trunc(Number(val) || 0);
  if (Math.abs(n) >= 1000000) {
    return n + " (" + Number((n / 1000000).toFixed(2)) + "M)";
  }
  if (Math.abs(n) >= 1000) {
    return n + " (" + Number((n / 1000).toFixed(2)) + "K)";
  }
  return String(n);
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function formatJwtExpiry(token) {
  const p = decodeJwtPayload(token);
  if (!p || !p.exp) return "N/A";
  return new Date(p.exp * 1000).toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });
}

function isJwtUnexpired(token, bufferSec = 30) {
  const p = decodeJwtPayload(token);
  if (!p || !p.exp) return false;
  return p.exp > Math.floor(Date.now() / 1000) + bufferSec;
}

async function apiRequest(method, url, { headers = {}, body = null } = {}) {
  const host = new URL(url).hostname;
  const reqHeaders = {
    "Accept": "application/json",
    "User-Agent": host === "api.gamize.com" ? "Ktor client" : "RYZE-release/android/2.19.0",
    ...headers
  };

  const opts = { method, headers: reqHeaders, redirect: "manual" };
  if (body !== null) {
    reqHeaders["Content-Type"] = "application/json; charset=UTF-8";
    opts.body = JSON.stringify(body);
  }

  const resp = await fetch(url, opts);
  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  if (!resp.ok) {
    const msg = data?.message || data?.error?.description || "HTTP " + (resp.status);
    const err = new Error((msg) + " (HTTP " + (resp.status) + ")");
    err.status = resp.status;
    err.responseData = data;
    throw err;
  }
  return data;
}

async function tgCall(botToken, method, payload) {
  const resp = await fetch("https://api.telegram.org/bot" + (botToken) + "/" + (method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return resp.json();
}

// ============================================================
// Bilingual UI Text & Keyboards
// ============================================================
function t(lang, key, extra = {}) {
  const isEn = lang === "en";
  const dict = {
    welcome: isEn
      ? "✨ <b>Welcome to RYZE Coin Hub</b> ✨\n" + DIVIDER + "\n🎁 Manage your RYZE accounts, claim available rewards and track your coin activity from one place.\n\n🔐 <b>Getting started</b>\n1. Connect your RYZE account securely with OTP.\n2. Check your balance from the dashboard.\n3. Claim rewards manually or enable Auto-Claim.\n\n👇 Choose an option to continue."
      : "✨ <b>RYZE Coin Hub-এ স্বাগতম</b> ✨\n" + DIVIDER + "\n🎁 এক জায়গা থেকেই আপনার RYZE অ্যাকাউন্ট, কয়েন ক্লেইম এবং হিস্টোরি ম্যানেজ করুন।\n\n🔐 <b>শুরু করার নিয়ম</b>\n১. OTP দিয়ে RYZE অ্যাকাউন্ট যুক্ত করুন।\n২. ড্যাশবোর্ড থেকে ব্যালেন্স দেখুন।\n৩. নিজে ক্লেইম করুন অথবা Auto-Claim চালু করুন।\n\n👇 শুরু করতে নিচের অপশন বেছে নিন।",
    btn_login: isEn ? "🔐 Login" : "🔐 লগইন করুন",
    btn_my_account: isEn ? "👤 My Account" : "👤 আমার একাউন্ট",
    btn_lang: isEn ? "🌐 বাংলা" : "🌐 English",
    btn_cancel: isEn ? "❌ Cancel" : "❌ বাতিল করুন",
    btn_resend_otp: isEn ? "🔁 Resend OTP" : "🔁 আবার OTP পাঠান",
    btn_change_number: isEn ? "✏️ Change Number" : "✏️ নম্বর পরিবর্তন",
    login_step1: isEn
      ? "📱 <b>Login Process (1/2)</b>\n" + (DIVIDER) + "\nType and send your 11-digit RYZE number.\n\n💡 Example: <code>019XXXXXXXX</code>\n" + (DIVIDER)
      : "📱 <b>লগইন প্রসেস (১/২)</b>\n" + (DIVIDER) + "\nআপনার ১১ ডিজিটের RYZE নম্বরটি টাইপ করে পাঠান।\n\n💡 উদাহরণ: <code>019XXXXXXXX</code>\n" + (DIVIDER),
    login_step2: isEn
      ? "📩 <b>OTP Verification (2/2)</b>\n" + (DIVIDER) + "\n✅ A 6-digit OTP code has been sent to <code>" + (extra.phone || "") + "</code>!\n\n🔢 Submit the code here:\n" + (DIVIDER)
      : "📩 <b>OTP Verification (২/২)</b>\n" + (DIVIDER) + "\n✅ আপনার <code>" + (extra.phone || "") + "</code> নম্বরে ৬ ডিজিটের একটি OTP কোড পাঠানো হয়েছে!\n\n🔢 প্রদেয় কোডটি এখানে সাবমিট করুন:\n" + (DIVIDER),
    otp_resent: isEn
      ? "📩 <b>New OTP Sent!</b>\n" + (DIVIDER) + "\n✅ A fresh 6-digit OTP has been sent to <code>" + (extra.phone || "") + "</code>.\n\n🔢 Enter the new code below:\n" + (DIVIDER)
      : "📩 <b>নতুন OTP পাঠানো হয়েছে!</b>\n" + (DIVIDER) + "\n✅ আপনার <code>" + (extra.phone || "") + "</code> নম্বরে নতুন ৬ ডিজিটের OTP কোড পাঠানো হয়েছে।\n\n🔢 নতুন কোডটি এখানে লিখুন:\n" + (DIVIDER),
    login_success: isEn
      ? "🎉 <b>Congratulations!</b>\n" + (DIVIDER) + "\n✅ Your account has been added successfully!\n\n🚀 Now you can claim coins and configure Auto-Claimer.\n" + (DIVIDER)
      : "🎉 <b>অভিনন্দন!</b>\n" + (DIVIDER) + "\n✅ আপনার একাউন্ট সফলভাবে যুক্ত করা হয়েছে!\n\n🚀 এখন আপনি কয়েন ক্লেইম ও অটো-ক্লেইমার সেটআপ করতে পারবেন।\n" + (DIVIDER),
    max_accounts: isEn
      ? "⚠️ Maximum " + (MAX_ACCOUNTS) + " accounts can be logged in at once. Remove an account first."
      : "⚠️ একইসাথে সর্বোচ্চ " + (MAX_ACCOUNTS) + "টি একাউন্ট লগইন করা যাবে। নতুন একাউন্ট যোগ করতে আগের একটি একাউন্ট রিমুভ করুন।",
    invalid_phone: isEn
      ? "⚠️ Please enter a valid 11-digit number. Example: <code>019XXXXXXXX</code>"
      : "⚠️ সঠিক ১১ ডিজিটের নম্বর দিন। উদাহরণ: <code>019XXXXXXXX</code>",
    invalid_otp: isEn
      ? "⚠️ Please enter a valid 6-digit OTP code."
      : "⚠️ সঠিক ৬ ডিজিটের OTP কোড লিখুন।",
    session_expired: isEn
      ? "⚠️ Session expired (401). Please log in again."
      : "⚠️ আপনার লগইন সেশনের মেয়াদ শেষ হয়েছে। অনুগ্রহ করে আবার লগইন করুন।",
    btn_claim_today: isEn ? "🎁 Claim Today's Coins" : "🎁 আজকের কয়েন ক্লেইম করুন",
    btn_autoclaim_on: isEn ? "⚙️ Auto-Claim: ON" : "⚙️ অটো-ক্লেইমার: চালু",
    btn_autoclaim_off: isEn ? "⚙️ Auto-Claim: OFF" : "⚙️ অটো-ক্লেইম: বন্ধ",
    btn_about: isEn ? "ℹ️ About" : "ℹ️ About",
    btn_logs: isEn ? "📜 API Logs" : "📜 API লগ",
    btn_history: isEn ? "📊 Coin History" : "📊 কয়েন হিস্টোরি",
    btn_admin: isEn ? "👑 Admin Panel" : "👑 এডমিন প্যানেল",
    admin_only: isEn ? "🔒 This feature is restricted to Admin only." : "🔒 এটি শুধুমাত্র এডমিন দেখতে পারবেন।",
    btn_accounts: isEn ? "📂 Accounts" : "📂 একাউন্ট সমূহ",
    btn_your_accounts: isEn ? "📂 Your Accounts" : "📂 আপনার একাউন্ট সমূহ",
    btn_login_other: isEn ? "🔄 Login Another Account" : "🔄 অন্য একাউন্টে লগইন",
    btn_dashboard: isEn ? "👤 Dashboard" : "👤 ড্যাশবোর্ড",
    btn_back_menu: isEn ? "🔙 Back to Menu" : "🔙 মূল মেনুতে ফিরুন",
    btn_refresh: isEn ? "🔄 Refresh" : "🔄 রিফ্রেশ",
    btn_settings: isEn ? "⚙️ Settings" : "⚙️ সেটিংস",
    btn_help: isEn ? "❔ Help & Guide" : "❔ সাহায্য ও গাইড",
    settings_text: isEn
      ? "⚙️ <b>Settings</b>\n" + DIVIDER + "\n🤖 Auto-Claim: " + (extra.auto ? "🟢 Enabled" : "🔴 Disabled") + "\n🌐 Language: English\n📱 Linked accounts: " + (extra.count || 0) + "\n\nChoose what you want to manage below."
      : "⚙️ <b>সেটিংস</b>\n" + DIVIDER + "\n🤖 Auto-Claim: " + (extra.auto ? "🟢 চালু" : "🔴 বন্ধ") + "\n🌐 ভাষা: বাংলা\n📱 যুক্ত অ্যাকাউন্ট: " + (extra.count || 0) + "টি\n\nনিচ থেকে প্রয়োজনীয় সেটিংস নির্বাচন করুন।",
    help_text: isEn
      ? "❔ <b>Quick Help</b>\n" + DIVIDER + "\n🔐 <b>Login:</b> Add your RYZE number and verify the OTP.\n💎 <b>Dashboard:</b> View your current balance and active account.\n🎁 <b>Claim:</b> Claim rewards for the selected account or all accounts.\n🤖 <b>Auto-Claim:</b> Enable it to let the scheduled job process your linked accounts.\n📊 <b>History:</b> Select a month to view coin transactions.\n\n⚠️ Never share your OTP or account credentials with anyone."
      : "❔ <b>দ্রুত সহায়িকা</b>\n" + DIVIDER + "\n🔐 <b>লগইন:</b> RYZE নম্বর দিয়ে OTP যাচাই করে অ্যাকাউন্ট যুক্ত করুন।\n💎 <b>ড্যাশবোর্ড:</b> বর্তমান ব্যালেন্স ও নির্বাচিত অ্যাকাউন্ট দেখুন।\n🎁 <b>ক্লেইম:</b> নির্বাচিত অ্যাকাউন্ট অথবা সব অ্যাকাউন্টে ক্লেইম করুন।\n🤖 <b>Auto-Claim:</b> নির্ধারিত Cron চালু থাকলে স্বয়ংক্রিয় ক্লেইম হবে।\n📊 <b>হিস্টোরি:</b> মাস নির্বাচন করে কয়েন লেনদেন দেখুন।\n\n⚠️ OTP বা অ্যাকাউন্টের গোপন তথ্য কারও সঙ্গে শেয়ার করবেন না।",
    no_logs: isEn ? "📜 No API logs recorded yet. Run a claim first." : "📜 এখনো কোনো API লগ জমা হয়নি। আগে একবার ক্লেইম করুন।",
    about_text: isEn
      ? "ℹ️ <b>About RYZE Coin Claim Bot</b>\n" + (DIVIDER) + "\n🤖\n\nCreated By Muhammad Aslam Uddin\n\nContact : @mauarari\n" + (DIVIDER)
      : "ℹ️ <b>RYZE Coin Claim Bot সম্পর্কে</b>\n" + (DIVIDER) + "\n🤖\n\nCreated By Muhammad Aslam Uddin\n\nContact : @mauarari\n" + (DIVIDER)
  };
  return dict[key] || key;
}

function welcomeKeyboard(sess) {
  const firstBtn = sess.accounts.length > 0
    ? { text: t(sess.lang, "btn_my_account"), callback_data: "go_account" }
    : { text: t(sess.lang, "btn_login"), callback_data: "go_login" };

  return {
    inline_keyboard: [
      [firstBtn],
      [{ text: t(sess.lang, "btn_help"), callback_data: "go_help" }, { text: t(sess.lang, "btn_about"), callback_data: "go_about" }],
      [{ text: t(sess.lang, "btn_lang"), callback_data: "toggle_lang" }]
    ]
  };
}

function otpKeyboard(lang) {
  return {
    inline_keyboard: [
      [{ text: t(lang, "btn_resend_otp"), callback_data: "resend_otp" }, { text: t(lang, "btn_change_number"), callback_data: "go_login" }],
      [{ text: t(lang, "btn_cancel"), callback_data: "cancel_step" }]
    ]
  };
}

function dashboardKeyboard(sess, admin = false) {
  const lang = sess.lang;
  const isEn = lang === "en";
  const autoBtn = sess.auto_claim
    ? { text: t(lang, "btn_autoclaim_on"), callback_data: "toggle_autoclaim" }
    : { text: t(lang, "btn_autoclaim_off"), callback_data: "toggle_autoclaim" };

  const rows = [
    [{ text: t(lang, "btn_claim_today"), callback_data: "do_claim" }]
  ];
  if (sess.accounts.length > 1) {
    rows.push([{ text: isEn ? "🎁 Claim All (" + sess.accounts.length + ")" : "🎁 সব অ্যাকাউন্টে ক্লেইম (" + sess.accounts.length + "টি)", callback_data: "claim_all_accounts" }]);
  }
  rows.push(
    [autoBtn, { text: t(lang, "btn_history"), callback_data: "go_history" }],
    [{ text: t(lang, "btn_accounts"), callback_data: "list_accounts" }, { text: t(lang, "btn_login_other"), callback_data: "go_login" }],
    [{ text: t(lang, "btn_refresh"), callback_data: "go_account" }, { text: t(lang, "btn_settings"), callback_data: "go_settings" }],
    [{ text: t(lang, "btn_help"), callback_data: "go_help" }, { text: t(lang, "btn_about"), callback_data: "go_about" }, { text: t(lang, "btn_lang"), callback_data: "toggle_lang_dash" }]
  );
  if (admin) {
    rows.push([{ text: t(lang, "btn_logs"), callback_data: "view_logs" }, { text: t(lang, "btn_admin"), callback_data: "adm_home" }]);
  }
  return { inline_keyboard: rows };
}

function claimResultKeyboard(lang, admin = false) {
  const topRow = [{ text: t(lang, "btn_dashboard"), callback_data: "go_account" }, { text: t(lang, "btn_history"), callback_data: "go_history" }];
  if (admin) topRow.push({ text: t(lang, "btn_logs"), callback_data: "view_logs" });
  return {
    inline_keyboard: [
      topRow,
      [{ text: t(lang, "btn_your_accounts"), callback_data: "list_accounts" }, { text: t(lang, "btn_login_other"), callback_data: "go_login" }]
    ]
  };
}

function formatDashboardText(sess, points) {
  const acc = sess.accounts[sess.active_index] || sess.accounts[0];
  const isEn = sess.lang === "en";
  const countInfo = sess.accounts.length > 1 ? " (" + (sess.active_index + 1) + "/" + sess.accounts.length + ")" : "";
  const autoText = sess.auto_claim
    ? (isEn ? "🟢 Enabled · 12:01 AM Dhaka time" : "🟢 চালু · রাত ১২:০১ (বাংলাদেশ সময়)")
    : (isEn ? "🔴 Disabled" : "🔴 বন্ধ");

  return isEn
    ? "💎 <b>RYZE COIN DASHBOARD" + countInfo + "</b>\n" +
      DIVIDER + "\n" +
      "📱 <b>Account</b>\n<code>" + escapeHtml(formatPhoneDisplay(acc.msisdn)) + "</code>\n\n" +
      "💰 <b>Available Balance</b>\n<code>" + formatBalance(points) + "</code> 🪙\n\n" +
      "🤖 <b>Auto-Claim</b>\n" + autoText + "\n" +
      DIVIDER + "\n" +
      "👇 <i>Select an action below</i>"
    : "💎 <b>RYZE কয়েন ড্যাশবোর্ড" + countInfo + "</b>\n" +
      DIVIDER + "\n" +
      "📱 <b>অ্যাকাউন্ট</b>\n<code>" + escapeHtml(formatPhoneDisplay(acc.msisdn)) + "</code>\n\n" +
      "💰 <b>বর্তমান ব্যালেন্স</b>\n<code>" + formatBalance(points) + "</code> 🪙\n\n" +
      "🤖 <b>অটো-ক্লেইম</b>\n" + autoText + "\n" +
      DIVIDER + "\n" +
      "👇 <i>নিচ থেকে প্রয়োজনীয় অপশন বেছে নিন</i>";
}

// ============================================================
// RYZE & Gamize API Logic
// ============================================================
async function tryRefreshRyzeToken(acc) {
  if (!acc.refresh_token) return false;
  const headers = acc.device_id ? { "X-Device-Id": acc.device_id } : {};
  for (const ep of ["/api/v1/auth/refresh-token", "/api/v1/auth/refresh"]) {
    try {
      const res = await apiRequest("POST", RYZE_BASE + ep, {
        headers,
        body: { refresh_token: acc.refresh_token }
      });
      const newTok = res?.data?.access_token;
      if (newTok) {
        acc.access_token = newTok;
        if (res?.data?.refresh_token) acc.refresh_token = res.data.refresh_token;
        return true;
      }
    } catch {}
  }
  return false;
}

async function fetchAccountBalanceAndRules(acc) {
  const makeHeaders = () => {
    const h = { Authorization: "Bearer " + (acc.access_token) };
    if (acc.device_id) h["X-Device-Id"] = acc.device_id;
    return h;
  };
  let results = await Promise.allSettled([
    apiRequest("GET", (RYZE_BASE) + "/api/v1/loyalty/profile", { headers: makeHeaders() }),
    apiRequest("GET", (RYZE_BASE) + "/api/v1/tps/partner-tokens/onmobile-gamification", { headers: makeHeaders() }),
    apiRequest("GET", (RYZE_BASE) + "/api/v1/campaigns/daily-checkin-gamification", { headers: makeHeaders() })
  ]);

  if (results.every(r => r.status === "rejected" && r.reason?.status === 401)) {
    const refreshed = await tryRefreshRyzeToken(acc);
    if (refreshed) {
      results = await Promise.allSettled([
        apiRequest("GET", (RYZE_BASE) + "/api/v1/loyalty/profile", { headers: makeHeaders() }),
        apiRequest("GET", (RYZE_BASE) + "/api/v1/tps/partner-tokens/onmobile-gamification", { headers: makeHeaders() }),
        apiRequest("GET", (RYZE_BASE) + "/api/v1/campaigns/daily-checkin-gamification", { headers: makeHeaders() })
      ]);
    }
  }

  const [loyR, tokR, chkR] = results;

  // সবগুলো 401 হলে এবং আগের বৈধ gamize_token না থাকলে তবেই সেশন মেয়াদ শেষ ধরবে
  if (results.every(r => r.status === "rejected" && r.reason?.status === 401)) {
    if (acc.gamize_token && isJwtUnexpired(acc.gamize_token)) {
      return acc.last_points || 0;
    }
    throw loyR.reason;
  }

  const loyaltyRes = loyR.status === "fulfilled" ? loyR.value : null;
  const tokenRes = tokR.status === "fulfilled" ? tokR.value : null;
  const checkinRes = chkR.status === "fulfilled" ? chkR.value : null;

  if (tokenRes?.data?.token) {
    acc.gamize_token = tokenRes.data.token;
  }
  if (checkinRes?.data) {
    const dg = checkinRes.data.daily_games_data || {};
    const mg = checkinRes.data.milestone_game_data || {};
    const gc = checkinRes.data.gamecard_data || {};
    acc.slot_rule = mg.rule_name || acc.slot_rule || "Slot15
