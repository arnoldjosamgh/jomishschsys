/**
 * whatsapp_bot.js
 * Direct School WhatsApp Number Bot using @whiskeysockets/baileys (Multi-Device WhatsApp Web).
 * Admin/Tech enters ONLY the School WhatsApp Number, then enters the 8-digit pairing code
 * (or scans QR) once inside WhatsApp -> Linked Devices.
 */

const fs = require("fs");
const path = require("path");

const WA_SESSIONS_DIR = path.join(__dirname, "..", "data", "whatsapp_sessions");
const sessions = new Map();

let baileysPromise = null;
async function loadBaileys() {
  if (!baileysPromise) {
    baileysPromise = Promise.all([import("@whiskeysockets/baileys"), import("pino")]);
  }
  return baileysPromise;
}

function sanitizeTenant(tenantPrefix) {
  return String(tenantPrefix || process.env.SCHOOL_PREFIX || "TSCH")
    .replace(/[^a-zA-Z0-9_]/g, "")
    .toUpperCase() || "TSCH";
}

function normalizeWhatsAppDigits(rawPhone) {
  const s = String(rawPhone || "").trim();
  if (!s) return "";
  let digits = s.replace(/\D/g, "");
  if (!digits) return "";
  const defaultCc = String(process.env.SMS_COUNTRY_CODE || "256").replace(/\D/g, "") || "256";
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0") && digits.length >= 9 && digits.length <= 10) {
    digits = defaultCc + digits.slice(1);
  }
  return digits;
}

function toWhatsAppJid(rawPhone) {
  const digits = normalizeWhatsAppDigits(rawPhone);
  return digits ? `${digits}@s.whatsapp.net` : "";
}

function getSessionDir(tenant) {
  return path.join(WA_SESSIONS_DIR, sanitizeTenant(tenant));
}

function ensureSessionObj(tenant) {
  const key = sanitizeTenant(tenant);
  if (!sessions.has(key)) {
    sessions.set(key, {
      tenant: key,
      sock: null,
      status: "DISCONNECTED",
      phoneNumber: "",
      connectedJid: "",
      pairingCode: "",
      qr: "",
      lastError: "",
      retries: 0,
      pairingRequested: false,
      starting: false
    });
  }
  return sessions.get(key);
}

async function backupCredsToDb({ tenant, db, asyncLocalStorage }) {
  if (!db || !asyncLocalStorage) return;
  try {
    const credsPath = path.join(getSessionDir(tenant), "creds.json");
    if (!fs.existsSync(credsPath)) return;
    const raw = fs.readFileSync(credsPath, "utf8");
    const schemaName = "t_" + sanitizeTenant(tenant).toLowerCase();
    await new Promise((resolve) => {
      asyncLocalStorage.run(schemaName, () => {
        db.run(
          `INSERT INTO app_settings (setting_key, setting_value) VALUES ('wa_creds_json', ?)
           ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
          [raw],
          () => resolve()
        );
      });
    });
  } catch (e) {}
}

async function restoreCredsFromDbIfMissing({ tenant, db, asyncLocalStorage }) {
  if (!db || !asyncLocalStorage) return false;
  const dir = getSessionDir(tenant);
  const credsPath = path.join(dir, "creds.json");
  if (fs.existsSync(credsPath)) return true;
  const schemaName = "t_" + sanitizeTenant(tenant).toLowerCase();
  const row = await new Promise((resolve) => {
    asyncLocalStorage.run(schemaName, () => {
      db.get(`SELECT setting_value FROM app_settings WHERE setting_key = 'wa_creds_json' LIMIT 1`, [], (e, r) => resolve(r || null));
    });
  });
  if (row && row.setting_value) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(credsPath, row.setting_value, "utf8");
    return true;
  }
  return false;
}

async function clearDbCreds({ tenant, db, asyncLocalStorage }) {
  if (!db || !asyncLocalStorage) return;
  const schemaName = "t_" + sanitizeTenant(tenant).toLowerCase();
  await new Promise((resolve) => {
    asyncLocalStorage.run(schemaName, () => {
      db.run(`DELETE FROM app_settings WHERE setting_key = 'wa_creds_json'`, [], () => resolve());
    });
  });
}

async function startSocket({ tenantPrefix, phoneNumber = "", db = null, asyncLocalStorage = null, requestPairing = false }) {
  const tenant = sanitizeTenant(tenantPrefix);
  const sess = ensureSessionObj(tenant);

  if (sess.starting) return sess;
  sess.starting = true;
  sess.lastError = "";

  const digits = normalizeWhatsAppDigits(phoneNumber || sess.phoneNumber);
  if (digits) sess.phoneNumber = digits;

  try {
    const dir = getSessionDir(tenant);
    fs.mkdirSync(dir, { recursive: true });
    await restoreCredsFromDbIfMissing({ tenant, db, asyncLocalStorage });

    if (sess.sock) {
      try { sess.sock.end(undefined); } catch (e) {}
      sess.sock = null;
    }

    const [baileysMod, pinoMod] = await loadBaileys();
    const {
      default: makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion,
      fetchLatestWaWebVersion,
      Browsers
    } = baileysMod;
    const pino = pinoMod.default || pinoMod;

    const { state, saveCreds } = await useMultiFileAuthState(dir);
    let version = [2, 3000, 1025091846];
    try {
      const vRes = await (fetchLatestWaWebVersion ? fetchLatestWaWebVersion() : fetchLatestBaileysVersion());
      if (vRes && Array.isArray(vRes.version)) version = vRes.version;
    } catch (e) {
      try {
        const v2 = await fetchLatestBaileysVersion();
        if (v2 && Array.isArray(v2.version)) version = v2.version;
      } catch (e2) {}
    }

    sess.status = "CONNECTING";
    sess.pairingCode = "";
    sess.qr = "";
    sess.pairingRequested = false;

    const sock = makeWASocket({
      version,
      logger: pino({ level: "silent" }),
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 30000
    });

    sess.sock = sock;

    sock.ev.on("creds.update", async () => {
      await saveCreds();
      await backupCredsToDb({ tenant, db, asyncLocalStorage });
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        sess.qr = qr;
        if (sess.status !== "CONNECTED") {
          sess.status = "AWAITING_PAIRING";
        }
        // Request 8-digit pairing code automatically when a School WhatsApp Number was given
        if ((requestPairing || digits) && digits && !state.creds.registered && !sess.pairingRequested) {
          sess.pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(digits);
            const cleanCode = String(code || "").trim();
            sess.pairingCode = cleanCode.length === 8 ? `${cleanCode.slice(0, 4)}-${cleanCode.slice(4)}` : cleanCode;
            sess.status = "AWAITING_PAIRING";
          } catch (err) {
            sess.lastError = err.message || "Could not generate pairing code (QR code is ready).";
          }
        }
      }

      if (connection === "open") {
        sess.status = "CONNECTED";
        sess.qr = "";
        sess.pairingCode = "";
        sess.retries = 0;
        sess.lastError = "";
        sess.connectedJid = (sock.user && sock.user.id) || "";
        if (!sess.phoneNumber && sess.connectedJid) {
          sess.phoneNumber = String(sess.connectedJid).split(":")[0].split("@")[0];
        }
        await backupCredsToDb({ tenant, db, asyncLocalStorage });
      } else if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        if (isLoggedOut) {
          sess.status = "LOGGED_OUT";
          sess.sock = null;
          sess.qr = "";
          sess.pairingCode = "";
          sess.connectedJid = "";
          sess.lastError = "WhatsApp session logged out. Enter your School WhatsApp Number again to re-link.";
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
          await clearDbCreds({ tenant, db, asyncLocalStorage });
        } else if (sess.status !== "DISCONNECTED_MANUAL") {
          sess.retries += 1;
          if (sess.retries <= 5) {
            sess.status = "RECONNECTING";
            setTimeout(() => {
              if (sessions.get(tenant)?.status === "RECONNECTING") {
                startSocket({ tenantPrefix: tenant, phoneNumber: sess.phoneNumber, db, asyncLocalStorage, requestPairing: false }).catch(() => {});
              }
            }, Math.min(8000, sess.retries * 1800));
          } else {
            sess.status = "DISCONNECTED";
            sess.lastError = lastDisconnect?.error?.message || "Connection closed";
          }
        }
      }
    });
  } catch (err) {
    sess.status = "ERROR";
    sess.lastError = err.message || "Failed to initialize WhatsApp socket";
  } finally {
    sess.starting = false;
  }

  return sess;
}

async function connectWhatsAppNumber({ tenantPrefix, phoneNumber, db, asyncLocalStorage, resetSession = false }) {
  const tenant = sanitizeTenant(tenantPrefix);
  const digits = normalizeWhatsAppDigits(phoneNumber);
  if (!digits || digits.length < 9) {
    return { ok: false, error: "Enter a valid School WhatsApp Number (with country code, e.g. 256770123456 or 0770123456)." };
  }

  const sess = ensureSessionObj(tenant);
  const dir = getSessionDir(tenant);

  // If switching numbers or explicitly resetting, clear previous credentials so new number pairs cleanly
  if (resetSession || (sess.phoneNumber && sess.phoneNumber !== digits && sess.status !== "CONNECTED")) {
    try { if (sess.sock) sess.sock.end(undefined); } catch (e) {}
    sess.sock = null;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    await clearDbCreds({ tenant, db, asyncLocalStorage });
  }

  sess.phoneNumber = digits;
  sess.retries = 0;

  if (sess.status === "CONNECTED" && sess.sock && !resetSession) {
    return {
      ok: true,
      status: "CONNECTED",
      phone_number: sess.phoneNumber,
      connected_jid: sess.connectedJid,
      message: `School WhatsApp Bot (${sess.phoneNumber}) is already connected and ready to send OTPs.`
    };
  }

  await startSocket({ tenantPrefix: tenant, phoneNumber: digits, db, asyncLocalStorage, requestPairing: true });

  // Wait up to 9s for pairing code or CONNECTED (give requestPairingCode time after QR arrives)
  for (let i = 0; i < 30; i++) {
    if (sess.status === "CONNECTED" || sess.pairingCode || sess.status === "ERROR") break;
    if (sess.qr && sess.lastError) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  return {
    ok: sess.status !== "ERROR",
    status: sess.status,
    phone_number: sess.phoneNumber,
    connected_jid: sess.connectedJid,
    pairing_code: sess.pairingCode,
    qr: sess.qr,
    last_error: sess.lastError,
    message: sess.status === "CONNECTED"
      ? `School WhatsApp Bot connected on +${sess.phoneNumber}!`
      : sess.pairingCode
        ? `Pairing Code: ${sess.pairingCode} — Open WhatsApp on +${sess.phoneNumber} -> Linked Devices -> Link a Device -> Link with phone number instead.`
        : sess.qr
          ? `Scan the QR code in WhatsApp -> Linked Devices to pair +${sess.phoneNumber}.`
          : (sess.lastError || "Connecting to WhatsApp Web...")
  };
}

function getWhatsAppStatus(tenantPrefix) {
  const tenant = sanitizeTenant(tenantPrefix);
  const sess = ensureSessionObj(tenant);
  const dir = getSessionDir(tenant);
  const hasSavedSession = fs.existsSync(path.join(dir, "creds.json"));
  return {
    tenant,
    status: sess.status,
    connected: sess.status === "CONNECTED",
    phone_number: sess.phoneNumber,
    connected_jid: sess.connectedJid,
    pairing_code: sess.pairingCode,
    qr: sess.qr,
    last_error: sess.lastError,
    has_saved_session: hasSavedSession
  };
}

async function disconnectWhatsAppBot({ tenantPrefix, db, asyncLocalStorage }) {
  const tenant = sanitizeTenant(tenantPrefix);
  const sess = ensureSessionObj(tenant);
  sess.status = "DISCONNECTED_MANUAL";
  if (sess.sock) {
    try { await sess.sock.logout(); } catch (e) {
      try { sess.sock.end(undefined); } catch (e2) {}
    }
    sess.sock = null;
  }
  sess.qr = "";
  sess.pairingCode = "";
  sess.connectedJid = "";
  try { fs.rmSync(getSessionDir(tenant), { recursive: true, force: true }); } catch (e) {}
  await clearDbCreds({ tenant, db, asyncLocalStorage });
  sess.status = "DISCONNECTED";
  return { ok: true, status: "DISCONNECTED" };
}

async function sendWhatsAppBotText({ tenantPrefix, toPhone, schoolWhatsappNumber = "", message, db = null, asyncLocalStorage = null }) {
  const tenant = sanitizeTenant(tenantPrefix);
  const sess = ensureSessionObj(tenant);
  const jid = toWhatsAppJid(toPhone);
  if (!jid) {
    return { ok: false, deliveredLive: false, provider: "whatsapp-web", status: "INVALID_PHONE", error: "Valid recipient WhatsApp phone number is required." };
  }

  // If credentials exist from previous pairing (e.g. after server restart), wake the socket cleanly
  if (sess.status !== "CONNECTED" || !sess.sock) {
    const dir = getSessionDir(tenant);
    const hasLocal = fs.existsSync(path.join(dir, "creds.json"));
    const restored = hasLocal || await restoreCredsFromDbIfMissing({ tenant, db, asyncLocalStorage });
    if (restored) {
      await startSocket({ tenantPrefix: tenant, phoneNumber: schoolWhatsappNumber || sess.phoneNumber, db, asyncLocalStorage, requestPairing: false });
      for (let i = 0; i < 20; i++) {
        if (sess.status === "CONNECTED") break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  if (sess.status !== "CONNECTED" || !sess.sock) {
    return {
      ok: true,
      deliveredLive: false,
      provider: "whatsapp-bot-unlinked",
      status: "PAIRING_REQUIRED",
      raw: `School WhatsApp number${schoolWhatsappNumber ? " (" + schoolWhatsappNumber + ")" : ""} is not linked yet. Pair once in Onboarding -> Bot Setup.`
    };
  }

  try {
    let targetJid = jid;
    try {
      const [exists] = await sess.sock.onWhatsApp(normalizeWhatsAppDigits(toPhone));
      if (exists && exists.exists && exists.jid) targetJid = exists.jid;
    } catch (e) {}

    const sent = await sess.sock.sendMessage(targetJid, { text: String(message) });
    return {
      ok: true,
      deliveredLive: true,
      provider: "whatsapp-bot",
      status: "SENT_WHATSAPP_BOT",
      raw: `wa_id=${sent?.key?.id || "ok"} to=${targetJid}`
    };
  } catch (err) {
    return {
      ok: false,
      deliveredLive: false,
      provider: "whatsapp-bot",
      status: "FAILED",
      error: err.message || "WhatsApp send failed"
    };
  }
}

module.exports = {
  normalizeWhatsAppDigits,
  toWhatsAppJid,
  connectWhatsAppNumber,
  getWhatsAppStatus,
  disconnectWhatsAppBot,
  sendWhatsAppBotText
};
