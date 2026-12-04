```javascript
// ============================================================
// RYZE Coin Claim Telegram Bot - Vercel Serverless (Zero Dependencies)
// File path in GitHub repo: api/bot.js
//
// Environment Variables on Vercel (Project -> Settings -> Environment Variables):
//   BOT_TOKEN               (Required): Telegram Bot Token from @BotFather
//   UPSTASH_REDIS_REST_URL  (Required): From Upstash Redis (free database)
//   UPSTASH_REDIS_REST_TOKEN(Required): From Upstash Redis
//   INVITE_CODE             (Optional): Secret invite code (default: "RYZE2026")
//   CRON_SECRET             (Optional): Secret key for cron-job.org (default: "RYZE_CRON")
// ============================================================

const crypto = require("crypto");

const RYZE_BASE = "https://ryzeapi.ryze.live";
const GAMIZE_BASE = "https://api.gamize.com";
const GAMIZE_API_KEY = "JpNaECzAU8kM454GEyVd";
const MAX_ACCOUNTS = 5;
const DIVIDER = "━━━━━━━━━━━━━━━━━━━━━";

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
    authorized: false,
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

async function saveSession(env, chatId, sess) {
  await redisCmd(env, "SET", "sess:" + (chatId), JSON.stringify(sess));
  await redisCmd(env, "SADD", "all_users", String(chatId));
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
    invite_only: isEn
      ? "🔒 This bot can only be started using an official invite link."
      : "🔒 এই বটটি শুধুমাত্র ইনভাইটেশন লিংকের মাধ্যমে ব্যবহার করা যাবে।",
    welcome: isEn
      ? "⚡️ <b>RYZE Coin Claim Bot</b> ⚡️\n" + (DIVIDER) + "\n👋 Welcome!\n\nAutomatically claim RYZE Coins every day without opening the Ryze app. Built by Muhammad Aslam Uddin.\n\n🚀 Choose an option below to get started:\n" + (DIVIDER)
      : "⚡️ <b>RYZE Coin Claim Bot</b> ⚡️\n" + (DIVIDER) + "\n👋 স্বাগতম!\n\nপ্রতিদিন Ryze অ্যাপ এ ঢুকা ছাড়াই অটোমেটিক Ryze Coin Claim করুন । বটটি তৈরি করেছেন মুহাম্মাদ আসলাম উদ্দীন ।\n\n🚀 আপনার যাত্রা শুরু করতে নিচের যেকোনো একটি অপশন বেছে নিন:\n" + (DIVIDER),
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
    btn_autoclaim_off: isEn ? "⚙️ Auto-Claim: OFF" : "⚙️ অটো-ক্লেইমার: বন্ধ",
    btn_about: isEn ? "ℹ️ About" : "ℹ️ About",
    btn_logs: isEn ? "📜 API Logs" : "📜 API লগ",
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

function dashboardKeyboard(sess) {
  const lang = sess.lang;
  const autoBtn = sess.auto_claim
    ? { text: t(lang, "btn_autoclaim_on"), callback_data: "toggle_autoclaim" }
    : { text: t(lang, "btn_autoclaim_off"), callback_data: "toggle_autoclaim" };

  return {
    inline_keyboard: [
      [{ text: t(lang, "btn_claim_today"), callback_data: "do_claim" }],
      [autoBtn, { text: t(lang, "btn_logs"), callback_data: "view_logs" }],
      [{ text: t(lang, "btn_accounts"), callback_data: "list_accounts" }, { text: t(lang, "btn_login_other"), callback_data: "go_login" }],
      [{ text: t(lang, "btn_refresh"), callback_data: "go_account" }, { text: t(lang, "btn_about"), callback_data: "go_about" }, { text: t(lang, "btn_lang"), callback_data: "toggle_lang_dash" }]
    ]
  };
}

function claimResultKeyboard(lang) {
  return {
    inline_keyboard: [
      [{ text: t(lang, "btn_dashboard"), callback_data: "go_account" }, { text: t(lang, "btn_logs"), callback_data: "view_logs" }],
      [{ text: t(lang, "btn_your_accounts"), callback_data: "list_accounts" }, { text: t(lang, "btn_login_other"), callback_data: "go_login" }]
    ]
  };
}

function formatDashboardText(sess, points) {
  const acc = sess.accounts[sess.active_index] || sess.accounts[0];
  const isEn = sess.lang === "en";
  const statusText = sess.auto_claim
    ? (isEn ? "🟢 Auto-Claim Status: Active (12:01 AM)" : "🟢 অটো ক্লেইম স্টেটাস: এক্টিভ (রাত ১২:০১)")
    : (isEn ? "🔴 Auto-Claim Status: Inactive" : "🔴 অটো ক্লেইম স্টেটাস: নিষ্ক্রিয় (Inactive)");
  const countInfo = sess.accounts.length > 1 ? " (" + (sess.active_index + 1) + "/" + (sess.accounts.length) + ")" : "";

  if (isEn) {
    return (
      "👤 <b>RYZE Account Dashboard" + (countInfo) + "</b>\n" + (DIVIDER) + "\n" +
      "📱 Phone: <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>\n" +
      "💰 Total Coin Balance: <code>" + (Number(points || 0).toLocaleString("en-US")) + "</code> 🪙\n" +
      (statusText) + "\n" + (DIVIDER) + "\n⚡️ Select an action from the menu below:"
    );
  }
  return (
    "👤 <b>RYZE একাউন্ট ড্যাশবোর্ড" + (countInfo) + "</b>\n" + (DIVIDER) + "\n" +
    "📱 ফোন নম্বর: <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>\n" +
    "💰 মোট কয়েন ব্যালেন্স: <code>" + (Number(points || 0).toLocaleString("en-US")) + "</code> 🪙\n" +
    (statusText) + "\n" + (DIVIDER) + "\n⚡️ নিচের মেনু থেকে আপনার প্রয়োজনীয় অ্যাকশন সিলেক্ট করুন:"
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
    acc.slot_rule = mg.rule_name || acc.slot_rule || "Slot150K";
    acc.checkin_rule = dg.rule_name || acc.checkin_rule || "Jackpot15K";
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

async function claimJackpotBurst(gHeaders, ruleName, defaultType, defaultCoins, burstCount = 5, logs = []) {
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

  // ধাপ ১: সবগুলো displayed একসাথে ফায়ার
  const dispResults = await Promise.allSettled(
    Array.from({ length: burstCount }, () =>
      apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/displayed", {
        headers: gHeaders,
        body: { templateId, ruleId, offerId, type: activityType }
      })
    )
  );

  const txnIds = [];
  dispResults.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value?.UserTransaction?.id) {
      txnIds.push(r.value.UserTransaction.id);
    } else {
      logs.push("• " + (ruleName) + " displayed #" + (i + 1) + ": ERR | " + (r.reason?.message || "No txnId"));
    }
  });

  if (txnIds.length === 0) return 0;

  // ধাপ ২: rewardwon-এ যাওয়ার আগেই সবগুলো played একসাথে ফায়ার
  const playedResults = await Promise.allSettled(
    txnIds.map((txnId) =>
      apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/played", {
        headers: gHeaders,
        body: { templateId, ruleId, offerId, type: activityType, id: txnId }
      })
    )
  );

  const readyTxnIds = [];
  playedResults.forEach((r, i) => {
    if (r.status === "fulfilled") {
      readyTxnIds.push(txnIds[i]);
    } else {
      logs.push("• " + (ruleName) + " played #" + (i + 1) + ": ERR | " + (r.reason?.message || "Failed"));
    }
  });

  if (readyTxnIds.length === 0) return 0;

  // ধাপ ৩: সবগুলো rewardwon একদম একই মিলিসেকেন্ডে ফায়ার
  const wonResults = await Promise.allSettled(
    readyTxnIds.map((txnId) =>
      apiRequest("POST", (GAMIZE_BASE) + "/GamificationUserService/usertransaction/activity/rewardwon", {
        headers: gHeaders,
        body: { id: txnId, offerId, orgId, ruleId, templateId, type: activityType, text: "win", winStatus: true, rewardType, voucher: "", coins, points: 0 }
      })
    )
  );

  let wonTotal = 0;
  wonResults.forEach((r, i) => {
    if (r.status === "fulfilled") {
      wonTotal += coins;
      logs.push("• " + (ruleName) + " #" + (i + 1) + ": OK (+" + (coins) + ") | " + (r.value?.message || "Success"));
    } else {
      logs.push("• " + (ruleName) + " #" + (i + 1) + ": ERR | " + (r.reason?.message || "Failed"));
    }
  });
  return wonTotal;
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
  // 1) ALWAYS Slot150K FIRST
  try { totalAdded += await claimSingleRule(gHeaders, acc.slot_rule || "Slot150K", 2, 150000, logs); }
  catch (err) { logs.push("• Slot150K ERR: " + (err.message)); }

  // 2) THEN Jackpot15K SECOND (5x parallel burst)
  try { totalAdded += await claimJackpotBurst(gHeaders, acc.checkin_rule || "Jackpot15K", 5, 15000, 5, logs); }
  catch (err) { logs.push("• Jackpot15K ERR: " + (err.message)); }

  const updatedBalance = await fetchAccountBalanceAndRules(acc);
  return { totalAdded, updatedBalance, logs };
}

// ============================================================
// Screen Renderers & Update Handler
// ============================================================
async function sendDashboard(botToken, chatId, sess, messageId = null, useCached = false) {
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

  const payload = { chat_id: chatId, parse_mode: "HTML", text: formatDashboardText(sess, points), reply_markup: dashboardKeyboard(sess) };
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
    { text: isEn ? "🗑 Remove" : "🗑 রিমুভ", callback_data: "del_acc:" + (idx) }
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
      ? "🎉 <b>Claim Successful!</b>\n" + (DIVIDER) + "\n➕ Added: <code>+" + (totalAdded.toLocaleString("en-US")) + "</code> Coins 🪙\n💰 Current Balance: <code>" + (updatedBalance.toLocaleString("en-US")) + "</code> Coins\n\n⏳ Next Claim: Try again tomorrow.\n" + (DIVIDER)
      : "🎉 <b>ক্লেইম সফল হয়েছে!</b>\n" + (DIVIDER) + "\n➕ নতুন যুক্ত হয়েছে: <code>+" + (totalAdded.toLocaleString("en-US")) + "</code> কয়েন 🪙\n💰 বর্তমান মোট ব্যালেন্স: <code>" + (updatedBalance.toLocaleString("en-US")) + "</code> কয়েন\n\n⏳ পরবর্তী ক্লেইম: আগামীকাল চেষ্টা করুন।\n" + (DIVIDER);
  }
  return isEn
    ? "ℹ️ <b>Already Claimed Today</b>\n" + (DIVIDER) + "\n💰 Current Balance: <code>" + (updatedBalance.toLocaleString("en-US")) + "</code> Coins 🪙\n\n⏳ Next Claim: Try again tomorrow.\n" + (DIVIDER)
    : "ℹ️ <b>আজকের কয়েন ইতিমধ্যেই ক্লেইম করা হয়েছে!</b>\n" + (DIVIDER) + "\n💰 বর্তমান মোট ব্যালেন্স: <code>" + (updatedBalance.toLocaleString("en-US")) + "</code> কয়েন 🪙\n\n⏳ পরবর্তী ক্লেইম: আগামীকাল চেষ্টা করুন।\n" + (DIVIDER);
}

async function handleUpdate(env, update) {
  const botToken = env.BOT_TOKEN;
  const inviteCode = env.INVITE_CODE || "RYZE2026";

  if (update.callback_query) {
    const call = update.callback_query;
    const chatId = call.message.chat.id;
    const msgId = call.message.message_id;
    const sess = await getSession(env, chatId);

    if (!sess.authorized) {
      await tgCall(botToken, "answerCallbackQuery", { callback_query_id: call.id });
      await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "invite_only") });
      return;
    }

    if (call.data === "toggle_autoclaim") {
      sess.step = null;
      sess.auto_claim = !sess.auto_claim;
      await saveSession(env, chatId, sess);
      const toast = sess.lang === "en"
        ? (sess.auto_claim ? "🟢 Auto-Claim Enabled" : "🔴 Auto-Claim Disabled")
        : (sess.auto_claim ? "🟢 অটো-ক্লেইম চালু হয়েছে" : "🔴 অটো-ক্লেইম বন্ধ করা হয়েছে");
      await tgCall(botToken, "answerCallbackQuery", { callback_query_id: call.id, text: toast });
      await sendDashboard(botToken, chatId, sess, msgId, true);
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
      await sendDashboard(botToken, chatId, sess, msgId, true);
    } else if (call.data === "go_home") {
      sess.step = null;
      await saveSession(env, chatId, sess);
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
    } else if (call.data === "cancel_step") {
      sess.step = null;
      sess.pending_phone = "";
      sess.pending_otp_token = "";
      await saveSession(env, chatId, sess);
      if (sess.accounts.length > 0) await sendDashboard(botToken, chatId, sess, msgId, true);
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
        await sendDashboard(botToken, chatId, sess, msgId, false);
        await saveSession(env, chatId, sess);
      } catch (err) {
        const is401 = err.status === 401;
        await tgCall(botToken, "sendMessage", {
          chat_id: chatId, parse_mode: "HTML",
          text: is401 ? t(sess.lang, "session_expired") : "❌ <code>" + (err.message) + "</code>",
          reply_markup: is401 ? { inline_keyboard: [[{ text: t(sess.lang, "btn_login"), callback_data: "go_login" }]] } : undefined
        });
      }
    } else if (call.data === "view_logs") {
      sess.step = null;
      await sendLogsScreen(env, botToken, chatId, sess, msgId);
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
        await sendDashboard(botToken, chatId, sess, msgId, false);
      }
    } else if (call.data.startsWith("del_acc:")) {
      sess.step = null;
      const idx = Number(call.data.split(":")[1]);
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
        await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: buildClaimResultText(sess.lang, totalAdded, updatedBalance), reply_markup: claimResultKeyboard(sess.lang) });
      } catch (err) {
        await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>", reply_markup: claimResultKeyboard(sess.lang) });
      }
    } else if (call.data === "claim_all_accounts") {
      sess.step = null;
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: sess.lang === "en" ? "⏳ Claiming coins for all linked accounts..." : "⏳ সব একাউন্টে কয়েন ক্লেইম করা হচ্ছে..." });
      const lines = [];
      const allLogs = ["[Claim All | " + (getBstTimestamp()) + "]"];
      for (const acc of sess.accounts) {
        try {
          const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
          lines.push("📱 <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>: <code>+" + (totalAdded.toLocaleString("en-US")) + "</code> 🪙 (মোট: <code>" + (updatedBalance.toLocaleString("en-US")) + "</code>)");
          allLogs.push("\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + "\n" + (logs.join("\n")));
        } catch (err) {
          lines.push("📱 <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>: ❌ " + (err.message));
          allLogs.push("\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + " ERR: " + (err.message));
        }
      }
      await saveSession(env, chatId, sess);
      await saveClaimLogs(env, chatId, allLogs.join("\n"));
      const header = sess.lang === "en" ? "🎉 <b>All Accounts Claim Summary</b>" : "🎉 <b>সব একাউন্টের ক্লেইম রিপোর্ট</b>";
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: (header) + "\n" + (DIVIDER) + "\n" + (lines.join("\n")) + "\n" + (DIVIDER), reply_markup: claimResultKeyboard(sess.lang) });
    }
    return;
  }

  const message = update.message;
  if (!message || !message.text) return;
  const chatId = message.chat.id;
  const text = message.text.trim();
  const sess = await getSession(env, chatId);

  if (text.startsWith("/start")) {
    const param = text.split(/\s+/)[1] || "";
    if (!sess.authorized) {
      if (param === inviteCode) {
        sess.authorized = true;
        await saveSession(env, chatId, sess);
      } else {
        await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "invite_only") });
        return;
      }
    }
    sess.step = null;
    await saveSession(env, chatId, sess);
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
    return;
  }

  if (!sess.authorized) {
    await tgCall(botToken, "sendMessage", { chat_id: chatId, text: t(sess.lang, "invite_only") });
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
    try { await sendDashboard(botToken, chatId, sess); await saveSession(env, chatId, sess); }
    catch (err) { await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>" }); }
    return;
  }

  if (text === "/logs") {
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
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: buildClaimResultText(sess.lang, totalAdded, updatedBalance), reply_markup: claimResultKeyboard(sess.lang) });
    } catch (err) {
      await tgCall(botToken, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: "❌ <code>" + (err.message) + "</code>", reply_markup: claimResultKeyboard(sess.lang) });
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
  } else {
    await tgCall(botToken, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: t(sess.lang, "welcome"), reply_markup: welcomeKeyboard(sess) });
  }
}

// ============================================================
// Auto-Claim Runner (Triggered by cron-job.org)
// ============================================================
async function runAutoClaimAll(env) {
  const chatIds = (await redisCmd(env, "SMEMBERS", "all_users")) || [];
  for (const chatId of chatIds) {
    const sess = await getSession(env, chatId);
    if (!sess.authorized || !sess.auto_claim || !sess.accounts.length) continue;

    const reportLines = [];
    const allLogs = ["[Auto-Claim | " + (getBstTimestamp()) + "]"];

    for (const acc of sess.accounts) {
      try {
        const { totalAdded, updatedBalance, logs } = await claimAllForAccount(acc);
        reportLines.push("📱 <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>: <code>+" + (totalAdded.toLocaleString("en-US")) + "</code> 🪙 (" + (sess.lang === "en" ? "Total" : "মোট") + ": <code>" + (updatedBalance.toLocaleString("en-US")) + "</code>)");
        allLogs.push("\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + "\n" + (logs.join("\n")));
      } catch (err) {
        reportLines.push("📱 <code>" + (formatPhoneDisplay(acc.msisdn)) + "</code>: ❌ " + (err.message));
        allLogs.push("\nAccount: " + (formatPhoneDisplay(acc.msisdn)) + " ERR: " + (err.message));
      }
    }

    await saveSession(env, chatId, sess);
    await saveClaimLogs(env, chatId, allLogs.join("\n"));

    const title = sess.lang === "en" ? "🤖 <b>Auto-Claim Report (12:01 AM)</b>" : "🤖 <b>অটো-ক্লেইম রিপোর্ট (১২:০১ AM)</b>";
    await tgCall(env.BOT_TOKEN, "sendMessage", {
      chat_id: chatId, parse_mode: "HTML",
      text: (title) + "\n" + (DIVIDER) + "\n" + (reportLines.join("\n")) + "\n" + (DIVIDER),
      reply_markup: { inline_keyboard: [[{ text: t(sess.lang, "btn_logs"), callback_data: "view_logs" }]] }
    });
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
    const inviteCode = env.INVITE_CODE || "RYZE2026";
    const [whRes, meRes, cmdRes] = await Promise.all([
      tgCall(env.BOT_TOKEN, "setWebhook", { url: baseUrl }),
      tgCall(env.BOT_TOKEN, "getMe", {}),
      tgCall(env.BOT_TOKEN, "setMyCommands", {
        commands: [
          { command: "start", description: "বট শুরু ও ভাষা পরিবর্তন" },
          { command: "login", description: "নতুন RYZE একাউন্ট লগইন" },
          { command: "account", description: "একাউন্ট ড্যাশবোর্ড ও ব্যালেন্স" },
          { command: "claim", description: "আজকের কয়েন ক্লেইম করুন" },
          { command: "logs", description: "সর্বশেষ API রেসপন্স লগ" },
          { command: "about", description: "বট ও ডেভেলপার সম্পর্কে" }
        ]
      })
    ]);
    const username = meRes?.result?.username || "YOUR_BOT";
    return res.status(200).json({
      webhookUrl: baseUrl,
      inviteLink: "https://t.me/" + (username) + "?start=" + (inviteCode),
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
```
