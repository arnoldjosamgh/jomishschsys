/**
 * bot_service.js
 * Configurable School OTP & Notification Bot Service (replaces carrier SMS verification).
 * Supports:
 *  - Telegram Bot API (free, instant OTP & link delivery via @BotFather token)
 *  - WhatsApp Cloud API (Meta Graph API)
 *  - Custom Webhook Bot (n8n / Make / Discord / Slack / Custom HTTP endpoint)
 *  - Built-in Bot Console Log (local/testing fallback persisted in `bot_logs`)
 */

const dns = require("dns");
const http = require("http");
const https = require("https");
const { sendWhatsAppBotText, getWhatsAppStatus, normalizeWhatsAppDigits } = require("./whatsapp_bot");

const publicDns = new dns.Resolver();
publicDns.setServers(["1.1.1.1", "8.8.8.8"]);

function ipv4Lookup(hostname, options, cb) {
  if (typeof options === "function") {
    cb = options;
    options = {};
  }
  const wantAll = Boolean(options && options.all);
  dns.lookup(hostname, { family: 4, all: wantAll }, (err, address) => {
    if (!err && address && (!Array.isArray(address) || address.length > 0)) {
      return cb(null, address, wantAll ? undefined : 4);
    }
    publicDns.resolve4(hostname, (rErr, addrs) => {
      if (rErr || !addrs || addrs.length === 0) return cb(err || rErr);
      if (wantAll) return cb(null, addrs.map((a) => ({ address: a, family: 4 })));
      return cb(null, addrs[0], 4);
    });
  });
}

function botHttpRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === "http:" ? http : https;
    const reqHeaders = { ...headers };
    const buf = body === null || body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    if (buf && reqHeaders["Content-Length"] === undefined && reqHeaders["content-length"] === undefined) {
      reqHeaders["Content-Length"] = buf.length;
    }
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "http:" ? 80 : 443),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
        family: 4,
        lookup: ipv4Lookup,
        servername: u.hostname,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: buffer.toString("utf8"),
            json: () => {
              try { return JSON.parse(buffer.toString("utf8")); } catch (e) { return {}; }
            }
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Bot request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    if (buf) req.write(buf);
    req.end();
  });
}

function resolveBotConfig(cfg = {}, tenantPrefix = "") {
  const provider = String(cfg.provider || process.env.OTP_BOT_PROVIDER || "").trim().toLowerCase();
  const schoolWaNumber = String(cfg.school_whatsapp_number || process.env.SCHOOL_WHATSAPP_NUMBER || "").trim();
  const botToken = String(cfg.bot_token || process.env.OTP_BOT_TOKEN || "").trim();
  const botUsername = String(cfg.bot_username || process.env.OTP_BOT_USERNAME || "").replace(/^@/, "").trim();
  const defaultChatId = String(cfg.default_chat_id || process.env.OTP_BOT_CHAT_ID || "").trim();
  const webhookUrl = String(cfg.webhook_url || process.env.OTP_BOT_WEBHOOK_URL || "").trim();
  const phoneNumberId = String(cfg.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();

  const waState = tenantPrefix ? getWhatsAppStatus(tenantPrefix) : { connected: false, has_saved_session: false };

  let effectiveProvider = provider;
  if (!effectiveProvider || effectiveProvider === "auto") {
    if (waState.connected || schoolWaNumber) effectiveProvider = "whatsapp_web";
    else if (webhookUrl && !phoneNumberId) effectiveProvider = "webhook";
    else if (phoneNumberId && botToken) effectiveProvider = "whatsapp";
    else if (botToken) effectiveProvider = "telegram";
    else effectiveProvider = "console";
  }

  const configured =
    (effectiveProvider === "whatsapp_web" && (waState.connected || Boolean(schoolWaNumber))) ||
    (effectiveProvider === "telegram" && Boolean(botToken)) ||
    (effectiveProvider === "whatsapp" && Boolean(botToken && phoneNumberId)) ||
    (effectiveProvider === "webhook" && Boolean(webhookUrl));

  return {
    provider: effectiveProvider,
    configured,
    schoolWaNumber: normalizeWhatsAppDigits(schoolWaNumber) || waState.phone_number || "",
    waConnected: Boolean(waState.connected),
    botToken,
    botUsername,
    defaultChatId,
    webhookUrl,
    phoneNumberId,
    connectUrl: botUsername ? `https://t.me/${botUsername}` : ""
  };
}

async function dispatchExternalBot({ tenantPrefix = "SCHA", recipient, chatId, code, message, category, recipientName, schoolName, cfg = {}, db = null, asyncLocalStorage = null }) {
  const resolved = resolveBotConfig(cfg, tenantPrefix);

  if (resolved.provider === "whatsapp_web") {
    const waRes = await sendWhatsAppBotText({
      tenantPrefix,
      toPhone: recipient,
      schoolWhatsappNumber: resolved.schoolWaNumber,
      message,
      db,
      asyncLocalStorage
    });
    return {
      provider: waRes.provider || "whatsapp-bot",
      status: waRes.status,
      configured: true,
      deliveredLive: Boolean(waRes.deliveredLive),
      connectUrl: "",
      raw: waRes.raw || waRes.error || ""
    };
  }

  if (resolved.provider === "telegram" && resolved.botToken) {
    const targetChat = String(chatId || resolved.defaultChatId || "").trim();
    if (!targetChat) {
      return {
        provider: "telegram-unlinked",
        status: "AWAITING_CHAT_LINK",
        configured: true,
        deliveredLive: false,
        connectUrl: resolved.connectUrl,
        raw: "Telegram bot token is ready, but this user has not linked their Telegram Chat ID (send /start <phone> to the bot) and no Default Admin Chat ID is set."
      };
    }
    const resp = await botHttpRequest(`https://api.telegram.org/bot${resolved.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChat,
        text: message,
        disable_web_page_preview: true
      })
    });
    const d = resp.json();
    if (!resp.ok || !d.ok) {
      throw new Error(d.description || `Telegram HTTP ${resp.status}`);
    }
    return {
      provider: "telegram",
      status: "SENT_TELEGRAM",
      configured: true,
      deliveredLive: true,
      connectUrl: resolved.connectUrl,
      raw: `msg_id=${d.result?.message_id || "ok"} chat=${targetChat}`
    };
  }

  if (resolved.provider === "whatsapp" && resolved.botToken && resolved.phoneNumberId) {
    const digits = String(recipient || "").replace(/\D/g, "");
    const resp = await botHttpRequest(`https://graph.facebook.com/v19.0/${encodeURIComponent(resolved.phoneNumberId)}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${resolved.botToken}`
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: digits,
        type: "text",
        text: { body: message }
      })
    });
    const d = resp.json();
    if (!resp.ok) {
      throw new Error(d.error?.message || `WhatsApp Bot HTTP ${resp.status}`);
    }
    return {
      provider: "whatsapp",
      status: "SENT_WHATSAPP",
      configured: true,
      deliveredLive: true,
      connectUrl: "",
      raw: `wa_msg=${d.messages?.[0]?.id || "ok"}`
    };
  }

  if (resolved.provider === "webhook" && resolved.webhookUrl) {
    const headers = { "Content-Type": "application/json" };
    if (resolved.botToken) headers["Authorization"] = `Bearer ${resolved.botToken}`;
    const resp = await botHttpRequest(resolved.webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: category || "BOT_OTP",
        recipient,
        chat_id: chatId || resolved.defaultChatId || null,
        recipient_name: recipientName || "",
        school_name: schoolName || "",
        code: code || null,
        message,
        content: message,
        timestamp: new Date().toISOString()
      })
    });
    if (!resp.ok) {
      throw new Error(`Webhook Bot HTTP ${resp.status}: ${resp.text.slice(0, 160)}`);
    }
    return {
      provider: "webhook",
      status: "SENT_WEBHOOK",
      configured: true,
      deliveredLive: true,
      connectUrl: resolved.connectUrl,
      raw: resp.text.slice(0, 240)
    };
  }

  return {
    provider: "bot-console",
    status: "LOGGED_BOT_CONSOLE",
    configured: false,
    deliveredLive: false,
    connectUrl: resolved.connectUrl,
    raw: "Recorded in School Bot Delivery Log (configure Telegram Bot Token, WhatsApp Cloud API, or Webhook URL in Onboarding -> Bot Setup)."
  };
}

function sendBotMessage({ db, asyncLocalStorage = null, tenantPrefix = "SCHA", recipient, chatId = "", code = "", message, category = "OTP", recipientName = "", schoolName = "", cfg = {} }) {
  return new Promise((resolve) => {
    const cleanTarget = String(recipient || chatId || "").trim();
    if (!cleanTarget || !message) {
      return resolve({ ok: false, error: "Recipient and message required." });
    }
    dispatchExternalBot({ tenantPrefix, recipient: cleanTarget, chatId, code, message, category, recipientName, schoolName, cfg, db, asyncLocalStorage })
      .then((res) => {
        if (!db) return resolve({ ok: true, to: cleanTarget, ...res });
        db.run(
          `INSERT INTO bot_logs (recipient, channel, category, code, message, provider, status, provider_response)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [cleanTarget, res.provider, category, code || null, String(message), res.provider, res.status, res.raw || ""],
          () => resolve({ ok: true, to: cleanTarget, ...res })
        );
      })
      .catch((err) => {
        const provider = cfg.provider || "bot";
        if (!db) return resolve({ ok: false, to: cleanTarget, status: "FAILED", error: err.message });
        db.run(
          `INSERT INTO bot_logs (recipient, channel, category, code, message, provider, status, provider_response)
           VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?)`,
          [cleanTarget, provider, category, code || null, String(message), provider, err.message || "Send failed"],
          () => resolve({ ok: false, to: cleanTarget, provider, status: "FAILED", error: err.message })
        );
      });
  });
}

async function testBotConnection({ cfg = {}, testChatId = "", tenantPrefix = "SCHA" }) {
  const resolved = resolveBotConfig(cfg, tenantPrefix);
  if (resolved.provider === "whatsapp_web") {
    const st = getWhatsAppStatus(tenantPrefix);
    if (st.connected) {
      return {
        ok: true,
        provider: "whatsapp_web",
        phone_number: st.phone_number,
        message: `School WhatsApp Bot (+${st.phone_number}) is connected and ready to deliver OTPs!`
      };
    }
    return {
      ok: false,
      provider: "whatsapp_web",
      status: st.status,
      error: st.pairing_code
        ? `WhatsApp awaiting pairing — enter code ${st.pairing_code} in WhatsApp -> Linked Devices.`
        : "School WhatsApp Number is not linked yet. Click 'Connect WhatsApp Number' above to pair once."
    };
  }
  if (resolved.provider === "telegram") {
    if (!resolved.botToken) return { ok: false, error: "Enter Telegram Bot Token from @BotFather." };
    const meResp = await botHttpRequest(`https://api.telegram.org/bot${resolved.botToken}/getMe`);
    const meData = meResp.json();
    if (!meResp.ok || !meData.ok) {
      return { ok: false, error: meData.description || `Telegram HTTP ${meResp.status}` };
    }
    const botUsername = meData.result?.username || resolved.botUsername;
    const targetChat = String(testChatId || resolved.defaultChatId || "").trim();
    if (targetChat) {
      const msgResp = await botHttpRequest(`https://api.telegram.org/bot${resolved.botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: targetChat,
          text: `Jomish School OS Bot connected cleanly (@${botUsername}). Ready to send OTPs.`
        })
      });
      const msgData = msgResp.json();
      if (!msgResp.ok || !msgData.ok) {
        return { ok: false, error: `Bot token valid (@${botUsername}), but test message to Chat ID ${targetChat} failed: ${msgData.description}` };
      }
    }
    return {
      ok: true,
      provider: "telegram",
      bot_username: botUsername,
      connect_url: botUsername ? `https://t.me/${botUsername}` : "",
      message: targetChat
        ? `Telegram Bot @${botUsername} verified and test message delivered!`
        : `Telegram Bot @${botUsername} verified! Parents can open t.me/${botUsername} and send /start <phone> to bind OTP delivery.`
    };
  }

  if (resolved.provider === "webhook") {
    if (!resolved.webhookUrl) return { ok: false, error: "Enter Webhook Bot URL." };
    const headers = { "Content-Type": "application/json" };
    if (resolved.botToken) headers["Authorization"] = `Bearer ${resolved.botToken}`;
    const resp = await botHttpRequest(resolved.webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        event: "BOT_CONNECTION_TEST",
        message: "Jomish School OS OTP Bot connection test",
        timestamp: new Date().toISOString()
      })
    });
    if (!resp.ok) return { ok: false, error: `Webhook returned HTTP ${resp.status}: ${resp.text.slice(0, 140)}` };
    return { ok: true, provider: "webhook", message: `Webhook Bot connected (HTTP ${resp.status}).` };
  }

  if (resolved.provider === "whatsapp") {
    if (!resolved.botToken || !resolved.phoneNumberId) {
      return { ok: false, error: "Enter WhatsApp Phone Number ID and Meta Permanent Access Token." };
    }
    const resp = await botHttpRequest(`https://graph.facebook.com/v19.0/${encodeURIComponent(resolved.phoneNumberId)}`, {
      method: "GET",
      headers: { "Authorization": `Bearer ${resolved.botToken}` }
    });
    const d = resp.json();
    if (!resp.ok) return { ok: false, error: d.error?.message || `WhatsApp Cloud API HTTP ${resp.status}` };
    return { ok: true, provider: "whatsapp", message: `WhatsApp Cloud Bot verified (${d.display_phone_number || resolved.phoneNumberId}).` };
  }

  return {
    ok: true,
    provider: "bot-console",
    message: "Built-in Bot Console is active (OTPs logged in System Bot Log until an external Telegram / WhatsApp / Webhook bot is configured)."
  };
}

async function fetchTelegramBotUpdates(botToken) {
  if (!botToken) return [];
  const resp = await botHttpRequest(`https://api.telegram.org/bot${botToken}/getUpdates?limit=100`);
  const d = resp.json();
  if (!resp.ok || !d.ok || !Array.isArray(d.result)) return [];
  return d.result;
}

module.exports = {
  sendBotMessage,
  resolveBotConfig,
  testBotConnection,
  fetchTelegramBotUpdates
};
