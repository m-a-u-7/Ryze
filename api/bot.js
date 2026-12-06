// ============================================================
// RYZE Coin Claim Telegram Bot - Vercel Serverless (Zero Dependencies)
// File path in GitHub repo: api/bot.js
//
// Environment Variables on Vercel (Project -> Settings -> Environment Variables):
//   BOT_TOKEN               (Required): Telegram Bot Token from @BotFather
//   UPSTASH_REDIS_REST_URL  (Required): From Upstash Redis (free database)
//   UPSTASH_REDIS_REST_TOKEN(Required): From Upstash Redis
//   CRON_SECRET             (Optional): Secret key for cron-job.org (default: "RYZE_CRON")
// ============================================================

const crypto = require("crypto");

const RYZE_BASE = "https://ryzeapi.ryze.live";
const GAMIZE_BASE = "https://api.gamize.com";
const GAMIZE_API_KEY = "JpNaECzAU8kM454GEyVd";
const MAX_ACCOUNTS = 5;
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
      ? "✨ <b>RYZE Coin Claim Bot</b> ✨\n" + (DIVIDER) + "\n👋 Welcome!\n\nClaim your daily <b>RYZE GCoins</b> automatically and track your balance &amp; history in one place.\n\n🚀 Choose an option below to get started:\n" + (DIVIDER)
      : "✨ <b>RYZE Coin Claim Bot</b> ✨\n" + (DIVIDER) + "\n👋 স্বাগতম!\n\nপ্রতিদিন RYZE অ্যাপে না ঢুকেই অটোমেটিক <b>GCoins</b> ক্লেইম করুন, ব্যালেন্স ও হিস্টোরি দেখুন এক জায়গাতেই।\n\n🚀 শুরু করতে নিচের যেকোনো একটি অপশন বেছে নিন:\n" + (DIVIDER),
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

  return { inline_keyboard: [[firstBtn, { text: t(sess.lang, "btn_lang"), callback_data: "toggle_lang" }]] };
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
    rows.push([{ text: isEn ? "🎁 Claim All Accounts (" + sess.accounts.length + ")" : "🎁 সব একাউন্টে ক্লেইম (" + sess.accounts.length + "টি)", callback_data: "claim_all_accounts" }]);
  }
  rows.push(
    [autoBtn, { text: t(lang, "btn_history"), callback_data: "go_history" }],
    [{ text: t(lang, "btn_accounts"), callback_data: "list_accounts" }, { text: t(lang, "btn_login_other"), callback_data: "go_login" }],
    [{ text: t(lang, "btn_refresh"), callback_data: "go_account" }, { text: t(lang, "btn_about"), callback_data: "go_about" }, { text: t(lang, "btn_lang"), callback_data: "toggle_lang_dash" }]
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
  const statusText = sess.auto_claim
    ? (isEn ? "🟢 <b>Auto-Claim:</b> Active (12:01 AM BST)" : "🟢 <b>অটো ক্লেইম:</b> চালু (রাত ১২:০১)")
    : (isEn ? "🔴 <b>Auto-Claim:</b> Inactive" : "🔴 <b>অটো ক্লেইম:</b> বন্ধ");
  const countInfo = sess.accounts.length > 1 ? " • [" + (sess.active_index + 1) + "/" + (sess.accounts.length) + "]" : "";

  if (isEn) {
    return (
      "💎 <b>RYZE Account Dashboard" + (countInfo) + "</b>\n" + (DIVIDER) + "\n" +
      "📱 <b>Phone:</b> <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>\n" +
      "💰 <b>Balance:</b> <code>" + (formatBalance(points)) + "</code> 🪙\n" +
      (statusText) + "\n" + (DIVIDER) + "\n⚡️ Choose an action below:"
    );
  }
  return (
    "💎 <b>RYZE একাউন্ট ড্যাশবোর্ড" + (countInfo) + "</b>\n" + (DIVIDER) + "\n" +
    "📱 <b>ফোন নম্বর:</b> <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>\n" +
    "💰 <b>মোট ব্যালেন্স:</b> <code>" + (formatBalance(points)) + "</code> 🪙\n" +
    (statusText) + "\n" + (DIVIDER) + "\n⚡️ নিচের মেনু থেকে আপনার প্রয়োজনীয় অপশন বেছে নিন:"
  );
}

// ============================================================
// RYZE & Gamize API Logic
// ============================================================
async function fetchAccountBalanceAndRules(acc) {
  const authHeaders = { Authorization: "Bearer " + (acc.access_token) };
  const results = await Promise.allSettled([
    apiRequest("GET", (RYZE_BASE) + "/api/v1/loyalty/profile", { headers: authHeaders }),
    apiRequest("GET", (RYZE_BASE) + "/api/v1/tps/partner-tokens/onmobile-gamification", { headers: authHeaders }),
    apiRequest("GET", (RYZE_BASE) + "/api/v1/campaigns/daily-checkin-gamification", { headers: authHeaders })
  ]);

  const [loyR, tokR, chkR] = results;

  // সবগুলো 401 হলে তবেই সেশন মেয়াদ শেষ ধরবে
  if (results.every(r => r.status === "rejected" && r.reason?.status === 401)) {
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
    acc.slot_rule = mg.rule_name || acc.slot_rule || "Slot150K";
    acc.checkin_rule = dg.rule_name || acc.checkin_rule || "Jackpot15K";
    acc.pool_rule = gc.rule_name || acc.pool_rule || "Pool";
  }

  if (loyaltyRes?.data && loyaltyRes.data.available_point !== undefined) {
    const pts = Number(loyaltyRes.data.available_point);
    acc.last_points = pts;
    return pts;
  }

  // loyalty/profile 500 দিলে পুরো বট ক্র্যাশ না করে আগের সেভ করা পয়েন্ট দেখাবে
  if (acc.last_points !== undefined) {
    return acc.last_points;
  }
  if (loyR.status === "rejected" && tokR.status === "rejected") {
    throw loyR.reason;
  }
  return 0;
}

async function claimSingleRule(gHeaders, ruleName, defaultType, defaultCoins, logs) {
  const checkRes = await apiRequest("GET", (GAMIZE_BASE) + "/GamificationUserService/reward/get/rule/data?ruleName=" + (encodeURIComponent(ruleName)), { headers: gHeaders });
  const wCheck = checkRes?.widget || {};
  if (!wCheck.display || Number(wCheck.noOfSpinsLeft || 0) <= 0) {
    logs.push("• " + (ruleName) + ": Skipped (display=" + (Boolean(wCheck.display)) + ", spinsLeft=" + (wCheck.noOfSpinsLeft ?? 0) + ")");
    return 0;
  }

  const rwRes = await apiRequest("GET", (GAMIZE_BASE) + "/GamificationUserService/reward/get/rule/reward?ruleName=" + (encodeURIComponent(ruleName)) + "&lang=en", { headers: gHeaders });
  const w = rwRes?.widget || {};
  const sw = w.spinWheel || w.slotMachine || {};

  const templateId = sw.id || "6a5e67786c0b0300011f04a0";
  const ruleId = sw.ruleId || "6a5e686396115d0001a3cd12";
  const offerId = sw.offerId || "69e89e167dc1de00018c4e23";
  const coins = Number(sw.coins ?? defaultCoins);
  const rewardType = Number(sw.rewardType ?? 3);
  const orgId = String(sw.orgId ?? 214);
  const activityType = Number(w.type ?? sw.type ?? defaultType);

  const dispRes = await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/displayed", {
    headers: gHeaders, body: { templateId, ruleId, offerId, type: activityType }
  });
  const txnId = dispRes?.UserTransaction?.id || "";

  await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/played", {
    headers: gHeaders, body: { templateId, ruleId, offerId, type: activityType, id: txnId }
  });

  const wonRes = await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/rewardwon", {
    headers: gHeaders,
    body: { id: txnId, offerId, orgId, ruleId, templateId, type: activityType, text: "win", winStatus: true, rewardType, voucher: "", coins, points: 0 }
  });

  logs.push("• " + (ruleName) + ": OK (+" + (coins) + ") | " + (wonRes?.message || "Success"));
  return coins;
}

async function claimAllForAccount(acc) {
  const logs = [];
  await fetchAccountBalanceAndRules(acc);
  if (!acc.gamize_token) throw new Error("Gamize token unavailable");

  const gHeaders = {
    "x-gamification-api-key": GAMIZE_API_KEY,
    "x-gamification-identifier-key": acc.gamize_token
  };

  let totalAdded = 0;
  const primarySlotRule = acc.slot_rule || "Slot150K";

  // 1) FIRST: Slot150K
  try { totalAdded += await claimSingleRule(gHeaders, primarySlotRule, 2, 150000, logs); }
  catch (err) { logs.push("• " + (primarySlotRule) + " ERR: " + (err.message)); }

  // 2) SECOND: Slot250K
  if (primarySlotRule !== "Slot250K") {
    try { totalAdded += await claimSingleRule(gHeaders, "Slot250K", 2, 250000, logs); }
    catch (err) { logs.push("• Slot250K ERR: " + (err.message)); }
  }

  // 3) THIRD: Jackpot15K
  const checkinRule = acc.checkin_rule || "Jackpot15K";
  try { totalAdded += await claimSingleRule(gHeaders, checkinRule, 5, 15000, logs); }
  catch (err) { logs.push("• " + (checkinRule) + " ERR: " + (err.message)); }

  // 4) FOURTH: Pool (up to 5x plays + LeaderBoard reward)
  const poolRule = acc.pool_rule || "Pool";
  try { totalAdded += await claimPoolForAccount(gHeaders, poolRule, logs); }
  catch (err) { logs.push("• " + (poolRule) + " ERR: " + (err.message)); }

  const updatedBalance = await fetchAccountBalanceAndRules(acc);
  return { totalAdded, updatedBalance, logs };
}

async function claimPoolForAccount(gHeaders, poolRule, logs) {
  const checkRes = await apiRequest("GET", (GAMIZE_BASE) + "/GamificationUserService/reward/get/rule/data?ruleName=" + (encodeURIComponent(poolRule)), { headers: gHeaders });
  const wCheck = checkRes?.widget || {};
  const spinsLeft = Number(wCheck.noOfSpinsLeft || 0);
  if (!wCheck.display || spinsLeft <= 0) {
    logs.push("• " + (poolRule) + ": Skipped (display=" + (Boolean(wCheck.display)) + ", spinsLeft=" + (spinsLeft) + ")");
    return 0;
  }

  const rwRes = await apiRequest("GET", (GAMIZE_BASE) + "/GamificationUserService/reward/get/rule/reward?ruleName=" + (encodeURIComponent(poolRule)) + "&lang=en", { headers: gHeaders });
  const w = rwRes?.widget || {};
  const gm = w.games || w.spinWheel || w.slotMachine || {};
  const templateId = gm.id || "681ca1039b16030001034157";
  const ruleId = gm.ruleId || wCheck.nextActiveRuleId || "681ca142d7fc9500019f2db4";
  const orgId = String(gm.orgId ?? 214);
  const activityType = Number(w.type ?? gm.type ?? 1);
  const gameCode = gm.code || "";
  const subId = gm.subId || "";
  const leaderBoardSelected = Boolean(gm.leaderBoardSelected);
  const leaderBoardId = gm.leaderBoardId || "";
  const leaderBoardScheduleId = gm.leaderBoardScheduleId || "";
  const directOfferId = gm.offerId || "";
  const hasDirectOffer = Boolean(w.offer && directOfferId);
  const directCoins = Number(gm.coins ?? 0);
  const directRewardType = Number(gm.rewardType ?? 3);

  const count = Math.min(spinsLeft, 5);

  const playOne = async () => {
    const dispRes = await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/displayed", {
      headers: gHeaders,
      body: { templateId, ruleId, offerId: directOfferId, type: activityType }
    });
    const txnId = dispRes?.UserTransaction?.id || "";
    if (!txnId) throw new Error("No txnId");

    await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/played", {
      headers: gHeaders,
      body: { templateId, ruleId, offerId: directOfferId, type: activityType, id: txnId }
    });

    let winOfferId = "";
    let winCoins = 0;
    let winRewardType = 3;
    let winTemplateId = templateId;
    let winRuleId = ruleId;
    let winStatus = true;

    if (leaderBoardSelected && gameCode && leaderBoardId) {
      const lbRes = await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/LeaderBoard/get/list?ruleId=" + (encodeURIComponent(ruleId)) + "&lang=en", {
        headers: gHeaders,
        body: {
          gameCode,
          subId,
          sessionId: "",
          score: 25,
          leaderBoardId,
          leaderBoardScheduleId,
          leaderBoardSelected: true,
          transactionId: txnId
        }
      });
      const lbReward = lbRes?.leaderBoard?.reward || {};
      winOfferId = lbReward.offerId || "";
      winCoins = Number(lbReward.coins ?? 0);
      winRewardType = Number(lbReward.rewardType ?? 3);
      winTemplateId = lbReward.templateId || templateId;
      winRuleId = lbReward.ruleId || ruleId;
      winStatus = lbReward.winStatus !== undefined ? Boolean(lbReward.winStatus) : true;
    } else if (hasDirectOffer) {
      winOfferId = directOfferId;
      winCoins = directCoins;
      winRewardType = directRewardType;
    }

    if (winOfferId) {
      await apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/rewardwon", {
        headers: gHeaders,
        body: {
          id: txnId,
          offerId: winOfferId,
          orgId,
          ruleId: winRuleId,
          templateId: winTemplateId,
          type: activityType,
          text: "",
          winStatus,
          rewardType: winRewardType,
          voucher: "",
          coins: winCoins,
          points: 0
        }
      });
      return winCoins;
    }
    return 0;
  };

  const results = await Promise.allSettled(Array.from({ length: count }, playOne));
  let poolCoins = 0;
  let okCount = 0;
  let errMsg = "";
  for (const r of results) {
    if (r.status === "fulfilled") {
      okCount++;
      poolCoins += Number(r.value || 0);
    } else if (!errMsg) {
      errMsg = r.reason?.message || "Error";
    }
  }
  logs.push("• " + (poolRule) + " (" + (okCount) + "/" + (count) + "x): OK (+" + (poolCoins) + ")" + (errMsg ? " | Partial ERR: " + (errMsg) : ""));
  return poolCoins;
}


// ============================================================
// Coin History Helpers (/history)
// ============================================================
function getRecentMonths(count = 6) {
  const nowBst = new Date(Date.now() + 6 * 60 * 60 * 1000);
  let y = nowBst.getUTCFullYear();
  let m = nowBst.getUTCMonth() + 1;
  const bnMonths = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর"];
  const enMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      year: y,
      month: m,
      bnLabel: bnMonths[m - 1] + " " + y,
      enLabel: enMonths[m - 1] + " " + y
    });
    m--;
    if (m < 1) { m = 12; y--; }
  }
  return out;
}

function extractHistoryArray(res) {
  const d = res?.data;
  if (Array.isArray(d)) return d;
  if (d && typeof d === "object") {
    for (const key of ["history", "records", "items", "list", "transactions", "loyalty_points"]) {
      if (Array.isArray(d[key])) return d[key];
    }
    const firstArr = Object.values(d).find((v) => Array.isArray(v));
    if (firstArr) return firstArr;
  }
  if (Array.isArray(res?.history)) return res.history;
  return [];
}

async function sendHistoryMonthPicker(botToken, chatId, sess, messageId = null) {
  if (sess.accounts.length === 0) {
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_step1"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] } });
    return;
  }
  const isEn = sess.lang === "en";
  const acc = sess.accounts[sess.active_index] || sess.accounts[0];
  const months = getRecentMonths(6);
  const rows = [];
  for (let i = 0; i < months.length; i += 2) {
    const row = months.slice(i, i + 2).map((mo) => ({
      text: "📅 " + (isEn ? mo.enLabel : mo.bnLabel),
      callback_data: "hist:" + mo.year + ":" + mo.month
    }));
    rows.push(row);
  }
  rows.push([{ text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]);

  const text = isEn
    ? "📊 <b>Coin History (Loyalty Points)</b>\n" + DIVIDER + "\n📱 Account: <code>" + formatPhoneDisplay(acc.msisdn) + "</code>\n\nSelect a recent month to view your earned &amp; redeemed coins:"
    : "📊 <b>কয়েন হিস্টোরি (Loyalty Points)</b>\n" + DIVIDER + "\n📱 একাউন্ট: <code>" + formatPhoneDisplay(acc.msisdn) + "</code>\n\nকয়েন ক্লেইম ও রিডিম হিস্টোরি দেখতে নিচের যেকোনো মাস সিলেক্ট করুন:";

  const p = { chat_id: chatId, parse_mode: "HTML", text, reply_markup: { inline_keyboard: rows } };
  if (messageId) await tgCall(botToken, "editMessageText", { ...p, message_id: messageId });
  else await tgCall(botToken, "sendMessage", p);
}

async function sendCoinHistory(botToken, chatId, sess, year, month, messageId) {
  const isEn = sess.lang === "en";
  const acc = sess.accounts[sess.active_index] || sess.accounts[0];
  const loadingText = isEn ? "⏳ Fetching coin history..." : "⏳ কয়েন হিস্টোরি লোড হচ্ছে...";
  if (messageId) await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: messageId, parse_mode: "HTML", text: loadingText });

  const res = await apiRequest("GET", RYZE_BASE + "/api/v1/usage-history/loyalty-points?month=" + month + "&year=" + year, {
    headers: { Authorization: "Bearer " + acc.access_token }
  });
  const items = extractHistoryArray(res);
  const months = getRecentMonths(12);
  const mObj = months.find((x) => x.year === year && x.month === month);
  const monthLabel = mObj ? (isEn ? mObj.enLabel : mObj.bnLabel) : (month + "/" + year);

  let totalEarned = 0;
  let totalRedeemed = 0;
  const formatted = items.map((item) => {
    const title = item.title || item.description || item.remarks || item.reason || item.activity || item.source || item.type || "Loyalty Points";
    const dateStr = item.created_at || item.date || item.transaction_date || item.timestamp || "";
    const rawPts = Number(item.points ?? item.point ?? item.coins ?? item.amount ?? 0);
    const isRedeem = item.is_earned === false || (item.is_earned === undefined && (
      String(item.type || item.transaction_type || "").toLowerCase().includes("debit") ||
      String(item.type || "").toLowerCase().includes("redeem") ||
      rawPts < 0
    ));
    const absPts = Math.abs(rawPts);
    if (isRedeem) totalRedeemed += absPts;
    else totalEarned += absPts;

    const badge = isRedeem ? "🔴 -" + formatBalance(absPts) + " (Redeem)" : "🟢 +" + formatBalance(absPts);
    const shortDate = dateStr ? String(dateStr).slice(0, 16) : "";
    return badge + " — <b>" + escapeHtml(title) + "</b>" + (shortDate ? " <i>(" + escapeHtml(shortDate) + ")</i>" : "");
  });

  const shownLines = formatted.slice(0, 25);
  const moreNote = formatted.length > 25 ? "\n<i>...আরও " + (formatted.length - 25) + "টি এন্ট্রি রয়েছে</i>" : "";

  const header = isEn
    ? "📊 <b>Coin History: " + monthLabel + "</b>\n" + DIVIDER + "\n📱 <code>" + formatPhoneDisplay(acc.msisdn) + "</code>\n🟢 Earned: <code>+" + formatBalance(totalEarned) + "</code>\n🔴 Redeemed: <code>-" + formatBalance(totalRedeemed) + "</code>\n" + DIVIDER
    : "📊 <b>কয়েন হিস্টোরি: " + monthLabel + "</b>\n" + DIVIDER + "\n📱 <code>" + formatPhoneDisplay(acc.msisdn) + "</code>\n🟢 মোট আয়: <code>+" + formatBalance(totalEarned) + "</code>\n🔴 মোট রিডিম: <code>-" + formatBalance(totalRedeemed) + "</code>\n" + DIVIDER;

  const body = shownLines.length > 0
    ? shownLines.join("\n") + moreNote
    : (isEn ? "No coin transactions found for this month." : "এই মাসে কোনো কয়েন লেনদেন পাওয়া যায়নি।");

  const markup = {
    inline_keyboard: [
      [{ text: isEn ? "📅 Other Month" : "📅 অন্য মাস দেখুন", callback_data: "go_history" }, { text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]
    ]
  };
  await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: messageId, parse_mode: "HTML", text: header + "\n" + body, reply_markup: markup });
}

// ============================================================
// Screen Renderers & Update Handler
// ============================================================
async function sendDashboard(botToken, chatId, sess, messageId = null, useCached = false, admin = false) {
  if (sess.accounts.length === 0) {
    await tgCall(botToken, "sendMessage", {
      chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_step1"),
      reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] }
    });
    return;
  }
  if (sess.active_index >= sess.accounts.length) sess.active_index = 0;
  const acc = sess.accounts[sess.active_index];
  const points = useCached && acc.last_points !== undefined ? acc.last_points : await fetchAccountBalanceAndRules(acc);

  const payload = { chat_id: chatId, parse_mode: "HTML", text: formatDashboardText(sess, points), reply_markup: dashboardKeyboard(sess, admin) };
  if (messageId) await tgCall(botToken, "editMessageText", { ...payload, message_id: messageId });
  else await tgCall(botToken, "sendMessage", payload);
}

async function sendAccountList(botToken, chatId, sess, messageId = null) {
  const isEn = sess.lang === "en";
  if (sess.accounts.length === 0) {
    const p = { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) };
    if (messageId) await tgCall(botToken, "editMessageText", { ...p, message_id: messageId });
    else await tgCall(botToken, "sendMessage", p);
    return;
  }

  const lines = sess.accounts.map((acc, idx) => (idx + 1) + ". <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>" + (idx === sess.active_index ? " ✅" : "")).join("\n");
  const rows = sess.accounts.map((acc, idx) => ([
    { text: (idx === sess.active_index ? "✅ " : "📱 ") + (formatPhoneDisplay(acc.msisdn)), callback_data: "switch_acc:" + (idx) },
    { text: isEn ? "🗑 Remove" : "🗑 রিমুভ", callback_data: "del_acc:" + (acc.msisdn) }
  ]));

  if (sess.accounts.length > 1) rows.push([{ text: isEn ? "🎁 Claim All Accounts" : "🎁 সব একাউন্টে ক্লেইম করুন", callback_data: "claim_all_accounts" }]);
  if (sess.accounts.length < MAX_ACCOUNTS) rows.push([{ text: t(sess.lang, "btn_login_other"), callback_data: "go_login" }]);
  rows.push([{ text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]);

  const text = isEn
    ? "📂 <b>Linked Accounts (" + (sess.accounts.length) + "/" + (MAX_ACCOUNTS) + ")</b>\n" + (DIVIDER) + "\n" + (lines) + "\n" + (DIVIDER) + "\nTap an account to switch:"
    : "📂 <b>যুক্ত একাউন্ট সমূহ (" + (sess.accounts.length) + "/" + (MAX_ACCOUNTS) + ")</b>\n" + (DIVIDER) + "\n" + (lines) + "\n" + (DIVIDER) + "\nসুইচ করতে নম্বরের উপর ক্লিক করুন:";

  const p = { chat_id: chatId, parse_mode: "HTML", text, reply_markup: { inline_keyboard: rows } };
  if (messageId) await tgCall(botToken, "editMessageText", { ...p, message_id: messageId });
  else await tgCall(botToken, "sendMessage", p);
}

async function sendLogsScreen(env, botToken, chatId, sess, messageId = null) {
  const rawLogs = await getClaimLogs(env, chatId);
  const text = rawLogs ? "📜 <b>API Response Logs</b>\n" + (DIVIDER) + "\n<pre>" + (escapeHtml(rawLogs.slice(0, 3600))) + "</pre>" : t(sess.lang, "no_logs");
  const markup = { inline_keyboard: [[{ text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]] };
  if (messageId) await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: messageId, parse_mode: "HTML", text, reply_markup: markup });
  else await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text, reply_markup: markup });
}

function buildClaimResultText(lang, totalAdded, updatedBalance) {
  const isEn = lang === "en";
  if (totalAdded > 0) {
    return isEn
      ? "🎉 <b>Claim Successful!</b>\n" + (DIVIDER) + "\n➕ Added: <code>+" + (formatBalance(totalAdded)) + "</code> Coins 🪙\n💰 Current Balance: <code>" + (formatBalance(updatedBalance)) + "</code> Coins\n\n⏳ Next Claim: Try again tomorrow.\n" + (DIVIDER)
      : "🎉 <b>ক্লেইম সফল হয়েছে!</b>\n" + (DIVIDER) + "\n➕ নতুন যুক্ত হয়েছে: <code>+" + (formatBalance(totalAdded)) + "</code> কয়েন 🪙\n💰 বর্তমান মোট ব্যালেন্স: <code>" + (formatBalance(updatedBalance)) + "</code> কয়েন\n\n⏳ পরবর্তী ক্লেইম: আগামীকাল চেষ্টা করুন।\n" + (DIVIDER);
  }
  return isEn
    ? "ℹ️ <b>Already Claimed Today</b>\n" + (DIVIDER) + "\n💰 Current Balance: <code>" + (formatBalance(updatedBalance)) + "</code> Coins 🪙\n\n⏳ Next Claim: Try again tomorrow.\n" + (DIVIDER)
    : "ℹ️ <b>আজকের কয়েন ইতিমধ্যেই ক্লেইম করা হয়েছে!</b>\n" + (DIVIDER) + "\n💰 বর্তমান মোট ব্যালেন্স: <code>" + (formatBalance(updatedBalance)) + "</code> কয়েন 🪙\n\n⏳ পরবর্তী ক্লেইম: আগামীকাল চেষ্টা করুন।\n" + (DIVIDER);
}



// ============================================================
// Force-Join Verification (Channel + Group)
// ============================================================
async function checkMembership(botToken, userId) {
  const missing = [];
  const results = await Promise.all(
    REQUIRED_CHATS.map((c) => tgCall(botToken, "getChatMember", { chat_id: c.chat_id, user_id: userId }).catch(() => null))
  );
  REQUIRED_CHATS.forEach((chat, i) => {
    const res = results[i];
    const st = res?.ok ? res?.result?.status : "";
    const isJoined =
      st === "creator" ||
      st === "administrator" ||
      st === "member" ||
      (st === "restricted" && res?.result?.is_member === true);
    if (!isJoined) missing.push(chat);
  });
  return { joinedAll: missing.length === 0, missing };
}

function joinRequiredKeyboard(lang, missingChats = REQUIRED_CHATS) {
  const isEn = lang === "en";
  const rows = missingChats.map((c) => [{ text: isEn ? c.title_en : c.title_bn, url: c.url }]);
  rows.push([{ text: isEn ? "✅ Joined / Verify" : "✅ জয়েন করেছি / ভেরিফাই করুন", callback_data: "verify_join" }]);
  return { inline_keyboard: rows };
}

function joinRequiredText(lang, missingChats = REQUIRED_CHATS) {
  const isEn = lang === "en";
  const list = missingChats.map((c) => "• " + (isEn ? c.title_en : c.title_bn)).join("\n");
  if (isEn) {
    return (
      "🔒 <b>Join Required to Use This Bot</b>\n" + DIVIDER + "\n" +
      "To use all features of RYZE Coin Claim Bot, you must join our official Channel and Chat Group:\n\n" +
      list + "\n\n" +
      "After joining both, tap <b>✅ Joined / Verify</b> below.\n" + DIVIDER
    );
  }
  return (
    "🔒 <b>বটটি ব্যবহার করতে চ্যানেল ও গ্রুপে জয়েন করুন</b>\n" + DIVIDER + "\n" +
    "RYZE Coin Claim Bot ব্যবহার করতে হলে নিচের অফিশিয়াল চ্যানেল ও চ্যাট গ্রুপে অবশ্যই জয়েন থাকতে হবে:\n\n" +
    list + "\n\n" +
    "দুটিতে জয়েন করার পর নিচের <b>✅ জয়েন করেছি / ভেরিফাই করুন</b> বাটনে ক্লিক করুন।\n" + DIVIDER
  );
}

// ============================================================
// Admin Panel Helpers (/admin)
// ============================================================
async function getAllKnownChatIds(env) {
  const [reg, active] = await Promise.all([
    redisCmd(env, "SMEMBERS", "all_registered_users"),
    redisCmd(env, "SMEMBERS", "all_users")
  ]);
  const set = new Set([...(reg || []), ...(active || [])].map(String));
  return Array.from(set);
}

async function sendAdminHome(env, botToken, chatId, messageId = null) {
  const ids = await getAllKnownChatIds(env);
  let totalAccounts = 0;
  let autoClaimCount = 0;
  const sessions = await Promise.all(ids.map((id) => getSession(env, id)));
  for (const s of sessions) {
    totalAccounts += (s.accounts || []).length;
    if (s.auto_claim && (s.accounts || []).length > 0) autoClaimCount++;
  }
  const text =
    "👑 <b>RYZE Bot Admin Panel</b>\n" + DIVIDER + "\n" +
    "👥 মোট ইউজার: <code>" + ids.length + "</code>\n" +
    "📱 মোট লিংকড অ্যাকাউন্ট: <code>" + totalAccounts + "</code>\n" +
    "🤖 অটো-ক্লেইম চালু: <code>" + autoClaimCount + "</code>\n" +
    DIVIDER + "\nনিচ থেকে অ্যাকশন সিলেক্ট করুন:";

  const markup = {
    inline_keyboard: [
      [{ text: "👥 ইউজার লিস্ট ও বিস্তারিত", callback_data: "adm_users:0" }],
      [{ text: "📢 ব্রডকাস্ট মেসেজ", callback_data: "adm_broadcast" }, { text: "🤖 সব ক্লেইম চালান", callback_data: "adm_run_cron" }],
      [{ text: "🔄 রিফ্রেশ", callback_data: "adm_home" }, { text: "👤 ড্যাশবোর্ড", callback_data: "go_account" }]
    ]
  };
  if (messageId) await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: messageId, parse_mode: "HTML", text, reply_markup: markup });
  else await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text, reply_markup: markup });
}

async function sendAdminUserList(env, botToken, chatId, page = 0, messageId = null) {
  const ids = await getAllKnownChatIds(env);
  const pageSize = 8;
  const start = page * pageSize;
  const slice = ids.slice(start, start + pageSize);
  const sessions = await Promise.all(slice.map((id) => getSession(env, id)));

  const rows = slice.map((uid, idx) => {
    const s = sessions[idx];
    const accs = s.accounts || [];
    const mainPhone = accs[0] ? formatPhoneDisplay(accs[0].msisdn) : "No Acc";
    const statusIcon = s.blocked ? "🚫" : (s.auto_claim ? "🟢" : "⚪️");
    return [{ text: statusIcon + " " + uid + " (" + accs.length + " acc | " + mainPhone + ")", callback_data: "adm_user:" + uid }];
  });

  const navRow = [];
  if (page > 0) navRow.push({ text: "⬅️ আগের পাতা", callback_data: "adm_users:" + (page - 1) });
  if (start + pageSize < ids.length) navRow.push({ text: "পরের পাতা ➡️", callback_data: "adm_users:" + (page + 1) });
  if (navRow.length) rows.push(navRow);
  rows.push([{ text: "🔙 এডমিন প্যানেল", callback_data: "adm_home" }]);

  const text = "👥 <b>সকল ইউজার (" + ids.length + " জন)</b>\n" + DIVIDER + "\nবিস্তারিত ব্যালেন্স, টোকেন ও লগ দেখতে ইউজারে ক্লিক করুন:";
  const p = { chat_id: chatId, parse_mode: "HTML", text, reply_markup: { inline_keyboard: rows } };
  if (messageId) await tgCall(botToken, "editMessageText", { ...p, message_id: messageId });
  else await tgCall(botToken, "sendMessage", p);
}

async function sendAdminUserDetail(env, botToken, adminChatId, targetId, messageId = null, fetchLive = false) {
  const s = await getSession(env, targetId);
  const accs = s.accounts || [];
  const rawLogs = await getClaimLogs(env, targetId);

  if (fetchLive && accs.length > 0) {
    for (const acc of accs) {
      try { await fetchAccountBalanceAndRules(acc); } catch {}
    }
    await saveSession(env, targetId, s);
  }

  const accBlocks = accs.length > 0
    ? accs.map((acc, i) => {
        const bal = formatBalance(acc.last_points || 0);
        const token = acc.access_token || "N/A";
        const gTok = acc.gamize_token || "N/A";
        return (
          "<b>" + (i + 1) + ". " + formatPhoneDisplay(acc.msisdn) + "</b>" + (i === s.active_index ? " ✅" : "") + "\n" +
          "💰 ব্যালেন্স: <code>" + bal + "</code> 🪙\n" +
          "🎯 রুল: <code>" + escapeHtml(acc.slot_rule || "Slot150K") + "</code> | <code>" + escapeHtml(acc.checkin_rule || "Jackpot15K") + "</code> | <code>" + escapeHtml(acc.pool_rule || "Pool") + "</code>\n" +
          "🔑 Bearer Token:\n<pre>" + escapeHtml(token) + "</pre>\n" +
          "🎮 Gamize Token:\n<pre>" + escapeHtml(gTok.slice(0, 120)) + (gTok.length > 120 ? "..." : "") + "</pre>"
        );
      }).join("\n" + DIVIDER + "\n")
    : "<i>কোনো RYZE অ্যাকাউন্ট লগইন করা নেই</i>";

  const lastLogLine = rawLogs ? rawLogs.split("\n")[0] : "কোনো ক্লেইম লগ নেই";
  const header =
    "👤 <b>ইউজার ডিটেইলস:</b> <code>" + escapeHtml(targetId) + "</code>\n" +
    "🔐 Access: " + (s.blocked ? "🚫 Blocked" : "✅ Active") + " | 🤖 Auto: " + (s.auto_claim ? "ON" : "OFF") + "\n" +
    "📜 সর্বশেষ লগ: <code>" + escapeHtml(lastLogLine) + "</code>\n" + DIVIDER + "\n";

  let fullText = header + accBlocks;
  if (fullText.length > 3950) {
    fullText = fullText.slice(0, 3920) + "\n... (Truncated)";
  }

  const markup = {
    inline_keyboard: [
      [{ text: "🔄 লাইভ ব্যালেন্স চেক", callback_data: "adm_refresh:" + targetId }, { text: "🎁 ক্লেইম চালান", callback_data: "adm_claim:" + targetId }],
      [{ text: "📜 ইউজারের API লগ", callback_data: "adm_logs:" + targetId }, { text: s.blocked ? "✅ আনব্লক করুন" : "🚫 ব্লক করুন", callback_data: "adm_toggle_auth:" + targetId }],
      [{ text: "🔙 ইউজার লিস্ট", callback_data: "adm_users:0" }, { text: "👑 এডমিন হোম", callback_data: "adm_home" }]
    ]
  };
  if (messageId) await tgCall(botToken, "editMessageText", { chat_id: adminChatId, message_id: messageId, parse_mode: "HTML", text: fullText, reply_markup: markup });
  else await tgCall(botToken, "sendMessage", { chat_id: adminChatId, parse_mode: "HTML", text: fullText, reply_markup: markup });
}

async function handleUpdate(env, update) {
  const botToken = env.BOT_TOKEN;

  if (update.callback_query) {
    const call = update.callback_query;
    const chatId = call.message.chat.id;
    const msgId = call.message.message_id;
    const sess = await getSession(env, chatId);
    const admin = isAdmin(env, chatId);

    if (sess.blocked && !admin) {
      await tgCall(botToken, "answerCallbackQuery", { callback_query_id: call.id, text: "🚫 You are blocked by Admin.", show_alert: true });
      return;
    }

    if (call.data === "verify_join") {
      const mem = await checkMembership(botToken, call.from.id);
      if (!mem.joinedAll) {
        const alertMsg = sess.lang === "en"
          ? "⚠️ You haven't joined all required channels/groups yet!"
          : "⚠️ আপনি এখনো চ্যানেল ও গ্রুপ দুটিতে জয়েন করেননি! আগে দুটিতে জয়েন করে আবার চেষ্টা করুন।";
        await tgCall(botToken, "answerCallbackQuery", { callback_query_id: call.id, text: alertMsg, show_alert: true });
        await tgCall(botToken, "editMessageText", {
          chat_id: chatId, message_id: msgId, parse_mode: "HTML",
          text: joinRequiredText(sess.lang, mem.missing),
          reply_markup: joinRequiredKeyboard(sess.lang, mem.missing)
        }).catch(() => {});
        return;
      }
      await tgCall(botToken, "answerCallbackQuery", {
        callback_query_id: call.id,
        text: sess.lang === "en" ? "✅ Verified! Welcome." : "✅ ভেরিফিকেশন সফল হয়েছে!"
      });
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId, message_id: msgId, parse_mode: "HTML",
        text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess)
      });
      return;
    }

    if (!admin) {
      const mem = await checkMembership(botToken, call.from.id);
      if (!mem.joinedAll) {
        await tgCall(botToken, "answerCallbackQuery", {
          callback_query_id: call.id,
          text: sess.lang === "en" ? "🔒 Please join Channel & Group first!" : "🔒 আগে চ্যানেল ও গ্রুপে জয়েন করুন!",
          show_alert: true
        });
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId, parse_mode: "HTML",
          text: joinRequiredText(sess.lang, mem.missing),
          reply_markup: joinRequiredKeyboard(sess.lang, mem.missing)
        });
        return;
      }
    }

    if (call.data === "toggle_autoclaim") {
      sess.step = null;
      sess.auto_claim = !sess.auto_claim;
      await saveSession(env, chatId, sess);
      const toast = sess.lang === "en"
        ? (sess.auto_claim ? "🟢 Auto-Claim Enabled" : "🔴 Auto-Claim Disabled")
        : (sess.auto_claim ? "🟢 অটো-ক্লেইম চালু হয়েছে" : "🔴 অটো-ক্লেইম বন্ধ করা হয়েছে");
      await tgCall(botToken, "answerCallbackQuery", { callback_query_id: call.id, text: toast });
      await sendDashboard(botToken, chatId, sess, msgId, true, admin);
      return;
    }

    await tgCall(botToken, "answerCallbackQuery", { callback_query_id: call.id });

    if (call.data === "toggle_lang") {
      sess.step = null;
      sess.lang = sess.lang === "bn" ? "en" : "bn";
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
    } else if (call.data === "toggle_lang_dash") {
      sess.step = null;
      sess.lang = sess.lang === "bn" ? "en" : "bn";
      await saveSession(env, chatId, sess);
      await sendDashboard(botToken, chatId, sess, msgId, true, admin);
    } else if (call.data === "go_home") {
      sess.step = null;
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
    } else if (call.data === "cancel_step") {
      sess.step = null;
      sess.pending_phone = "";
      sess.pending_otp_token = "";
      await saveSession(env, chatId, sess);
      if (sess.accounts.length > 0) await sendDashboard(botToken, chatId, sess, msgId, true, admin);
      else await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
    } else if (call.data === "go_login") {
      if (sess.accounts.length >= MAX_ACCOUNTS) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "max_accounts") });
        return;
      }
      sess.step = "await_phone";
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_step1"),
        reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] }
      });
    } else if (call.data === "resend_otp") {
      if (!sess.pending_phone) {
        sess.step = "await_phone";
        await saveSession(env, chatId, sess);
        await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_step1"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] } });
        return;
      }
      const devId = sess.pending_device_id || crypto.randomUUID();
      try {
        const res = await apiRequest("POST", (RYZE_BASE) + "/api/v1/auth/send-otp", { headers: { "X-Device-Id": devId }, body: { country_code: "88", msisdn: sess.pending_phone } });
        sess.pending_device_id = devId;
        sess.pending_otp_token = res?.data?.otp_token || "";
        sess.step = "await_otp";
        await saveSession(env, chatId, sess);
        await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: t(sess.lang, "otp_resent", { phone: formatPhoneDisplay(sess.pending_phone) }), reply_markup: otpKeyboard(sess.lang) });
      } catch (err) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>", reply_markup: otpKeyboard(sess.lang) });
      }
    } else if (call.data === "go_account") {
      sess.step = null;
      try {
        await sendDashboard(botToken, chatId, sess, msgId, false, admin);
        await saveSession(env, chatId, sess);
      } catch (err) {
        const is401 = err.status === 401;
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId, parse_mode: "HTML",
          text: is401 ? t(sess.lang, "session_expired") : "❌ <code>" + (err.message) + "</code>",
          reply_markup: is401 ? { inline_keyboard: [[{ text: t(sess.lang, "btn_login"), callback_data: "go_login" }]] } : undefined
        });
      }
    } else if (call.data === "go_history") {
      sess.step = null;
      await sendHistoryMonthPicker(botToken, chatId, sess, msgId);
    } else if (call.data.startsWith("hist:")) {
      sess.step = null;
      const parts = call.data.split(":");
      const yr = Number(parts[1]);
      const mo = Number(parts[2]);
      try {
        await sendCoinHistory(botToken, chatId, sess, yr, mo, msgId);
      } catch (err) {
        const is401 = err.status === 401;
        await tgCall(botToken, "editMessageText", {
          chat_id: chatId, message_id: msgId, parse_mode: "HTML",
          text: is401 ? t(sess.lang, "session_expired") : "❌ <code>" + (err.message) + "</code>",
          reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]] }
        });
      }
    } else if (call.data === "view_logs") {
      sess.step = null;
      if (!admin) {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "admin_only") });
        return;
      }
      await sendLogsScreen(env, botToken, chatId, sess, msgId);
    } else if (call.data === "adm_home") {
      if (!admin) return;
      sess.step = null;
      await saveSession(env, chatId, sess);
      await sendAdminHome(env, botToken, chatId, msgId);
    } else if (call.data.startsWith("adm_users:")) {
      if (!admin) return;
      const page = Number(call.data.split(":")[1] || 0);
      await sendAdminUserList(env, botToken, chatId, page, msgId);
    } else if (call.data.startsWith("adm_user:")) {
      if (!admin) return;
      const targetId = call.data.split(":")[1];
      await sendAdminUserDetail(env, botToken, chatId, targetId, msgId, false);
    } else if (call.data.startsWith("adm_refresh:")) {
      if (!admin) return;
      const targetId = call.data.split(":")[1];
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, text: "⏳ লাইভ ব্যালেন্স ও টোকেন চেক হচ্ছে..." });
      await sendAdminUserDetail(env, botToken, chatId, targetId, msgId, true);
    } else if (call.data.startsWith("adm_logs:")) {
      if (!admin) return;
      const targetId = call.data.split(":")[1];
      const rawLogs = await getClaimLogs(env, targetId);
      const logText = rawLogs
        ? "📜 <b>User " + escapeHtml(targetId) + " API Logs</b>\n" + DIVIDER + "\n<pre>" + escapeHtml(rawLogs.slice(0, 3600)) + "</pre>"
        : "📜 এই ইউজারের এখনো কোনো API লগ জমা হয়নি।";
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: logText,
        reply_markup: { inline_keyboard: [[{ text: "🔙 ইউজার ডিটেইলস", callback_data: "adm_user:" + targetId }]] }
      });
    } else if (call.data.startsWith("adm_toggle_auth:")) {
      if (!admin) return;
      const targetId = call.data.split(":")[1];
      const targetSess = await getSession(env, targetId);
      targetSess.blocked = !targetSess.blocked;
      await saveSession(env, targetId, targetSess);
      await sendAdminUserDetail(env, botToken, chatId, targetId, msgId, false);
    } else if (call.data.startsWith("adm_claim:")) {
      if (!admin) return;
      const targetId = call.data.split(":")[1];
      const targetSess = await getSession(env, targetId);
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, text: "⏳ ইউজার " + targetId + "-এর ক্লেইম চলছে..." });
      const lines = [];
      const allLogs = ["[Admin Claim | " + getBstTimestamp() + "]"];
      for (const acc of (targetSess.accounts || [])) {
        try {
          const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
          lines.push("📱 <code>" + formatPhoneDisplay(acc.msisdn) + "</code>: <code>+" + formatBalance(totalAdded) + "</code> (মোট: <code>" + formatBalance(updatedBalance) + "</code>)");
          allLogs.push("\nAccount: " + formatPhoneDisplay(acc.msisdn) + "\n" + logs.join("\n"));
        } catch (err) {
          lines.push("📱 <code>" + formatPhoneDisplay(acc.msisdn) + "</code>: ❌ " + err.message);
          allLogs.push("\nAccount: " + formatPhoneDisplay(acc.msisdn) + " ERR: " + err.message);
        }
      }
      await saveSession(env, targetId, targetSess);
      await saveClaimLogs(env, targetId, allLogs.join("\n"));
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId, message_id: msgId, parse_mode: "HTML",
        text: "🎁 <b>Admin Claim Report (" + escapeHtml(targetId) + ")</b>\n" + DIVIDER + "\n" + (lines.join("\n") || "কোনো অ্যাকাউন্ট নেই"),
        reply_markup: { inline_keyboard: [[{ text: "🔙 ইউজার ডিটেইলস", callback_data: "adm_user:" + targetId }, { text: "📜 API লগ", callback_data: "adm_logs:" + targetId }]] }
      });
    } else if (call.data === "adm_broadcast") {
      if (!admin) return;
      sess.step = "await_broadcast";
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId, message_id: msgId, parse_mode: "HTML",
        text: "📢 <b>ব্রডকাস্ট মেসেজ</b>\n" + DIVIDER + "\nসব ইউজারকে পাঠাতে চান এমন মেসেজটি এখন লিখে পাঠান:",
        reply_markup: { inline_keyboard: [[{ text: "❌ বাতিল", callback_data: "adm_home" }]] }
      });
    } else if (call.data === "adm_run_cron") {
      if (!admin) return;
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, text: "⏳ সব ইউজারের অটো-ক্লেইম চালানো হচ্ছে..." });
      const res = await runAutoClaimAll(env);
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId, message_id: msgId, parse_mode: "HTML",
        text: "✅ <b>গ্লোবাল ক্লেইম সম্পন্ন!</b>\nপ্রসেসড ইউজার: <code>" + res.usersProcessed + "</code>",
        reply_markup: { inline_keyboard: [[{ text: "🔙 এডমিন প্যানেল", callback_data: "adm_home" }]] }
      });
    } else if (call.data === "go_about") {
      sess.step = null;
      await saveSession(env, chatId, sess);
      const backCb = sess.accounts.length > 0 ? "go_account" : "go_home";
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: t(sess.lang, "about_text"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_back_menu"), callback_data: backCb }]] } });
    } else if (call.data === "list_accounts") {
      sess.step = null;
      await saveSession(env, chatId, sess);
      await sendAccountList(botToken, chatId, sess, msgId);
    } else if (call.data.startsWith("switch_acc:")) {
      sess.step = null;
      const idx = Number(call.data.split(":")[1]);
      if (idx >= 0 && idx < sess.accounts.length) {
        sess.active_index = idx;
        await saveSession(env, chatId, sess);
        await sendDashboard(botToken, chatId, sess, msgId, false, admin);
      }
    } else if (call.data.startsWith("del_acc:")) {
      sess.step = null;
      const target = call.data.split(":")[1] || "";
      const byMsisdn = sess.accounts.findIndex(a => a.msisdn === target);
      const idx = byMsisdn !== -1 ? byMsisdn : Number(target);
      if (idx >= 0 && idx < sess.accounts.length) {
        sess.accounts.splice(idx, 1);
        if (sess.active_index >= sess.accounts.length) sess.active_index = 0;
        await saveSession(env, chatId, sess);
        await sendAccountList(botToken, chatId, sess, msgId);
      }
    } else if (call.data === "do_claim") {
      sess.step = null;
      if (sess.accounts.length === 0) return;
      const acc = sess.accounts[sess.active_index] || sess.accounts[0];
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: sess.lang === "en" ? "⏳ Claiming today's coins..." : "⏳ আজকের কয়েন ক্লেইম করা হচ্ছে..." });
      try {
        const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
        await saveSession(env, chatId, sess);
        await saveClaimLogs(env, chatId, "[Manual Claim | " + (getBstTimestamp()) + "]\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + "\n" + (logs.join("\n")) + "\nTotal: +" + (totalAdded) + " | Balance: " + (updatedBalance));
        await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: buildClaimResultText(sess.lang, totalAdded, updatedBalance), reply_markup: claimResultKeyboard(sess.lang, admin) });
      } catch (err) {
        const is401 = err.status === 401;
        await tgCall(botToken, "editMessageText", {
          chat_id: chatId, message_id: msgId, parse_mode: "HTML",
          text: is401 ? t(sess.lang, "session_expired") : "❌ <code>" + escapeHtml(err.message) + "</code>",
          reply_markup: is401
            ? { inline_keyboard: [[{ text: t(sess.lang, "btn_login"), callback_data: "go_login" }], [{ text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]] }
            : claimResultKeyboard(sess.lang, admin)
        });
      }
    } else if (call.data === "claim_all_accounts") {
      sess.step = null;
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: sess.lang === "en" ? "⏳ Claiming coins for all linked accounts..." : "⏳ সব একাউন্টে কয়েন ক্লেইম করা হচ্ছে..." });
      const lines = [];
      const allLogs = ["[Claim All | " + (getBstTimestamp()) + "]"];
      for (const acc of sess.accounts) {
        try {
          const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
          lines.push("📱 <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>: <code>+" + (formatBalance(totalAdded)) + "</code> 🪙 (" + (sess.lang === "en" ? "Total" : "মোট") + ": <code>" + (formatBalance(updatedBalance)) + "</code>)");
          allLogs.push("\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + "\n" + (logs.join("\n")));
        } catch (err) {
          lines.push("📱 <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>: ❌ " + (err.message));
          allLogs.push("\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + " ERR: " + (err.message));
        }
      }
      await saveSession(env, chatId, sess);
      await saveClaimLogs(env, chatId, allLogs.join("\n"));
      const header = sess.lang === "en" ? "🎉 <b>All Accounts Claim Summary</b>" : "🎉 <b>সব একাউন্টের ক্লেইম রিপোর্ট</b>";
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: (header) + "\n" + (DIVIDER) + "\n" + (lines.join("\n")) + "\n" + (DIVIDER), reply_markup: claimResultKeyboard(sess.lang, admin) });
    }
    return;
  }

  const message = update.message;
  if (!message || !message.text) return;
  const chatId = message.chat.id;
  const text = message.text.trim();
  const sess = await getSession(env, chatId);
  const admin = isAdmin(env, chatId);

  if (sess.blocked && !admin) {
    await tgCall(botToken, "sendMessage", { chat_id: chatId, text: "🚫 আপনাকে এডমিন দ্বারা ব্লক করা হয়েছে।" });
    return;
  }

  if (!admin) {
    const mem = await checkMembership(botToken, message.from.id);
    if (!mem.joinedAll) {
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "sendMessage", {
        chat_id: chatId, parse_mode: "HTML",
        text: joinRequiredText(sess.lang, mem.missing),
        reply_markup: joinRequiredKeyboard(sess.lang, mem.missing)
      });
      return;
    }
  }

  if (text.startsWith("/start")) {
    sess.step = null;
    await saveSession(env, chatId, sess);
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
    return;
  }

  if (text === "/login") {
    if (sess.accounts.length >= MAX_ACCOUNTS) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "max_accounts") });
      return;
    }
    sess.step = "await_phone";
    await saveSession(env, chatId, sess);
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_step1"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] } });
    return;
  }

  if (text === "/account") {
    sess.step = null;
    await saveSession(env, chatId, sess);
    try { await sendDashboard(botToken, chatId, sess, null, false, admin); await saveSession(env, chatId, sess); }
    catch (err) { await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>" }); }
    return;
  }

  if (text === "/history") {
    sess.step = null;
    await saveSession(env, chatId, sess);
    await sendHistoryMonthPicker(botToken, chatId, sess);
    return;
  }

  if (text === "/admin") {
    if (!admin) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "admin_only") });
      return;
    }
    sess.step = null;
    await saveSession(env, chatId, sess);
    await sendAdminHome(env, botToken, chatId);
    return;
  }

  if (text === "/logs" && admin) {
    sess.step = null;
    await saveSession(env, chatId, sess);
    await sendLogsScreen(env, botToken, chatId, sess);
    return;
  }

  if (text === "/about") {
    sess.step = null;
    await saveSession(env, chatId, sess);
    const backCb = sess.accounts.length > 0 ? "go_account" : "go_home";
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "about_text"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_back_menu"), callback_data: backCb }]] } });
    return;
  }

  if (text === "/claim") {
    sess.step = null;
    await saveSession(env, chatId, sess);
    if (sess.accounts.length === 0) return;
    const acc = sess.accounts[sess.active_index] || sess.accounts[0];
    const sent = await tgCall(botToken, "sendMessage", { chat_id: chatId, text: sess.lang === "en" ? "⏳ Claiming today's coins..." : "⏳ আজকের কয়েন ক্লেইম করা হচ্ছে..." });
    const msgId = sent?.result?.message_id;
    try {
      const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
      await saveSession(env, chatId, sess);
      await saveClaimLogs(env, chatId, "[Manual /claim | " + (getBstTimestamp()) + "]\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + "\n" + (logs.join("\n")) + "\nTotal: +" + (totalAdded) + " | Balance: " + (updatedBalance));
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: buildClaimResultText(sess.lang, totalAdded, updatedBalance), reply_markup: claimResultKeyboard(sess.lang, admin) });
    } catch (err) {
      const is401 = err.status === 401;
      await tgCall(botToken, "editMessageText", {
        chat_id: chatId, message_id: msgId, parse_mode: "HTML",
        text: is401 ? t(sess.lang, "session_expired") : "❌ <code>" + escapeHtml(err.message) + "</code>",
        reply_markup: is401
          ? { inline_keyboard: [[{ text: t(sess.lang, "btn_login"), callback_data: "go_login" }], [{ text: t(sess.lang, "btn_dashboard"), callback_data: "go_account" }]] }
          : claimResultKeyboard(sess.lang, admin)
      });
    }
    return;
  }

  if (sess.step === "await_phone") {
    const msisdn = normalizeMsisdn(text);
    if (!msisdn) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "invalid_phone"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] } });
      return;
    }
    const devId = crypto.randomUUID();
    try {
      const res = await apiRequest("POST", (RYZE_BASE) + "/api/v1/auth/send-otp", { headers: { "X-Device-Id": devId }, body: { country_code: "88", msisdn } });
      sess.pending_phone = msisdn;
      sess.pending_device_id = devId;
      sess.pending_otp_token = res?.data?.otp_token || "";
      sess.step = "await_otp";
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_step2", { phone: formatPhoneDisplay(msisdn) }), reply_markup: otpKeyboard(sess.lang) });
    } catch (err) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>", reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_cancel"), callback_data: "cancel_step" }]] } });
    }
  } else if (sess.step === "await_otp") {
    if (text.length < 4) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "invalid_otp"), reply_markup: otpKeyboard(sess.lang) });
      return;
    }
    try {
      const res = await apiRequest("POST", (RYZE_BASE) + "/api/v1/auth/otp-login", { headers: { "X-Device-Id": sess.pending_device_id }, body: { country_code: "88", msisdn: sess.pending_phone, otp: text, otp_token: sess.pending_otp_token } });
      const token = res?.data?.access_token || "";
      if (!token) throw new Error("access_token পাওয়া যায়নি");

      const newAcc = { msisdn: sess.pending_phone, device_id: sess.pending_device_id, access_token: token, gamize_token: "", checkin_rule: "Jackpot15K", slot_rule: "Slot150K", last_points: 0 };
      const existingIdx = sess.accounts.findIndex(a => a.msisdn === newAcc.msisdn);
      if (existingIdx !== -1) { sess.accounts[existingIdx] = newAcc; sess.active_index = existingIdx; }
      else { sess.accounts.push(newAcc); sess.active_index = sess.accounts.length - 1; }

      sess.step = null;
      sess.pending_phone = "";
      sess.pending_otp_token = "";
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "login_success"), reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_my_account"), callback_data: "go_account" }]] } });
    } catch (err) {
      await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>", reply_markup: otpKeyboard(sess.lang) });
    }
  } else if (sess.step === "await_broadcast" && admin) {
    sess.step = null;
    await saveSession(env, chatId, sess);
    const ids = await getAllKnownChatIds(env);
    let sentOk = 0;
    for (const uid of ids) {
      try {
        const r = await tgCall(botToken, "sendMessage", { chat_id: uid, parse_mode: "HTML", text: "📢 <b>Admin Notice</b>\n" + DIVIDER + "\n" + escapeHtml(text) });
        if (r?.ok) sentOk++;
      } catch {}
    }
    await tgCall(botToken, "sendMessage", {
      chat_id: chatId, parse_mode: "HTML",
      text: "✅ ব্রডকাস্ট সম্পন্ন! <code>" + sentOk + "/" + ids.length + "</code> জন ইউজারের কাছে পাঠানো হয়েছে।",
      reply_markup: { inline_keyboard: [[{ text: "👑 এডমিন প্যানেল", callback_data: "adm_home" }]] }
    });
  } else {
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
  }
}

// ============================================================
// Auto-Claim Runner (Triggered by cron-job.org)
// ============================================================
async function runAutoClaimForUser(env, chatId) {
  const sess = await getSession(env, chatId);
  if (sess.blocked || !sess.auto_claim || !sess.accounts.length) {
    await redisCmd(env, "SREM", "all_users", String(chatId));
    return;
  }

  const allLogs = ["[Auto-Claim | " + getBstTimestamp() + "]"];
  const updatedByMsisdn = new Map();

  const accResults = await Promise.all(
    sess.accounts.map(async (acc) => {
      try {
        const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
        updatedByMsisdn.set(acc.msisdn, acc);
        allLogs.push("\nAccount: " + formatPhoneDisplay(acc.msisdn) + "\n" + logs.join("\n"));
        return "📱 <code>" + formatPhoneDisplay(acc.msisdn) + "</code>: <code>+" + formatBalance(totalAdded) + "</code> 🪙 (" + (sess.lang === "en" ? "Total" : "মোট") + ": <code>" + formatBalance(updatedBalance) + "</code>)";
      } catch (err) {
        allLogs.push("\nAccount: " + formatPhoneDisplay(acc.msisdn) + " ERR: " + err.message);
        return "📱 <code>" + formatPhoneDisplay(acc.msisdn) + "</code>: ❌ " + escapeHtml(err.message);
      }
    })
  );

  // Re-read latest session so accounts deleted during cron execution are never resurrected
  const latestSess = await getSession(env, chatId);
  latestSess.accounts = latestSess.accounts.map((a) => updatedByMsisdn.get(a.msisdn) || a);
  await saveSession(env, chatId, latestSess);
  await saveClaimLogs(env, chatId, allLogs.join("\n"));

  const title = latestSess.lang === "en" ? "🤖 <b>Auto-Claim Report (12:01 AM)</b>" : "🤖 <b>অটো-ক্লেইম রিপোর্ট (১২:০১ AM)</b>";
  await tgCall(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId, parse_mode: "HTML",
    text: title + "\n" + DIVIDER + "\n" + accResults.join("\n") + "\n" + DIVIDER,
    reply_markup: isAdmin(env, chatId)
      ? { inline_keyboard: [[{ text: t(latestSess.lang, "btn_logs"), callback_data: "view_logs" }]] }
      : { inline_keyboard: [[{ text: t(latestSess.lang, "btn_history"), callback_data: "go_history" }, { text: t(latestSess.lang, "btn_dashboard"), callback_data: "go_account" }]] }
  });
}

async function runAutoClaimAll(env) {
  const chatIds = (await redisCmd(env, "SMEMBERS", "all_users")) || [];
  const batchSize = 5;
  for (let i = 0; i < chatIds.length; i += batchSize) {
    await Promise.allSettled(chatIds.slice(i, i + batchSize).map((cid) => runAutoClaimForUser(env, cid)));
  }
  return { ok: true, usersProcessed: chatIds.length };
}

// ============================================================
// Vercel HTTP Handler
// ============================================================
module.exports = async (req, res) => {
  const env = process.env;
  if (!env.BOT_TOKEN) return res.status(500).send("Missing BOT_TOKEN");

  const action = req.query?.action || "";
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  const baseUrl = (proto) + "://" + (host) + "/api/bot";

  if (req.method === "GET" && action === "setup") {
      const [whRes, meRes, cmdRes] = await Promise.all([
      tgCall(env.BOT_TOKEN, "setWebhook", { url: baseUrl }),
      tgCall(env.BOT_TOKEN, "getMe", {}),
      tgCall(env.BOT_TOKEN, "setMyCommands", {
        commands: [
          { command: "start", description: "বট শুরু ও ভাষা পরিবর্তন" },
          { command: "login", description: "নতুন RYZE একাউন্ট লগইন" },
          { command: "account", description: "একাউন্ট ড্যাশবোর্ড ও ব্যালেন্স" },
          { command: "claim", description: "আজকের কয়েন ক্লেইম করুন" },
          { command: "history", description: "মাস অনুযায়ী কয়েন হিস্টোরি" },
          { command: "about", description: "বট ও ডেভেলপার সম্পর্কে" }
        ]
      })
    ]);
    const username = meRes?.result?.username || "YOUR_BOT";
    return res.status(200).json({
      webhookUrl: baseUrl,
      botLink: "https://t.me/" + (username),
      cronUrl: (baseUrl) + "?action=cron&key=" + (env.CRON_SECRET || "RYZE_CRON"),
      whRes,
      cmdRes
    });
  }

  if (req.method === "GET" && action === "cron") {
    const expected = env.CRON_SECRET || "RYZE_CRON";
    if (req.query?.key !== expected) return res.status(403).send("Forbidden");
    const result = await runAutoClaimAll(env);
    return res.status(200).json(result);
  }

  if (req.method === "POST") {
    try { await handleUpdate(env, req.body); } catch (e) { console.error(e); }
    return res.status(200).send("OK");
  }

  return res.status(200).send("RYZE Telegram Bot (Vercel) is running.");
};
