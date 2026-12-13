/**
 * Multi-provider SMS Dispatch Service
 * Supports: AfricasTalking, Twilio, Custom HTTP Gateway URL, and local database audit logging.
 */

function normalizeSmsPhone(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  if (raw.startsWith('+')) return raw;
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length === 10) {
    // Default local format conversion (e.g. +256 / configurable country code)
    const cc = (process.env.SMS_COUNTRY_CODE || '+256').trim();
    return `${cc}${digits.slice(1)}`;
  }
  return digits.startsWith('256') || digits.length >= 11 ? `+${digits}` : raw;
}

async function dispatchExternalSms(to, message, cfg) {
  const provider = (cfg.provider || process.env.SMS_PROVIDER || 'log').toLowerCase();
  const apiKey = cfg.api_key || process.env.SMS_API_KEY || '';
  const username = cfg.username || process.env.SMS_USERNAME || 'sandbox';
  const senderId = cfg.sender_id || process.env.SMS_SENDER_ID || '';
  const gatewayUrl = cfg.gateway_url || process.env.SMS_GATEWAY_URL || '';

  if (provider === 'africastalking' && apiKey) {
    const endpoint = username === 'sandbox'
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';
    const form = new URLSearchParams({ username, to, message });
    if (senderId) form.set('from', senderId);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'apiKey': apiKey
      },
      body: form.toString()
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`AfricasTalking HTTP ${res.status}: ${text.slice(0, 180)}`);
    return { provider: 'africastalking', status: 'SENT_GATEWAY', raw: text.slice(0, 300) };
  }

  if (provider === 'twilio' && gatewayUrl && apiKey) {
    // Expects username = Account SID, apiKey = Auth Token, gatewayUrl = Twilio Messages URL or SID auto-built
    const url = gatewayUrl.includes('api.twilio.com')
      ? gatewayUrl
      : `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(username)}/Messages.json`;
    const form = new URLSearchParams({ To: to, From: senderId || 'SchoolOS', Body: message });
    const auth = Buffer.from(`${username}:${apiKey}`).toString('base64');
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${text.slice(0, 180)}`);
    return { provider: 'twilio', status: 'SENT_GATEWAY', raw: text.slice(0, 300) };
  }

  if (provider === 'http' && gatewayUrl) {
    const res = await fetch(gatewayUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'Authorization': `Bearer ${apiKey}`, 'X-API-Key': apiKey } : {})
      },
      body: JSON.stringify({ to, message, from: senderId || 'SchoolOS' })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP SMS Gateway ${res.status}: ${text.slice(0, 180)}`);
    return { provider: 'http', status: 'SENT_GATEWAY', raw: text.slice(0, 300) };
  }

  return { provider: 'local-log', status: 'LOGGED_LOCAL', raw: 'Recorded in SMS audit log (configure live gateway in Tech Onboarding for carrier delivery).' };
}

function sendSms({ db, to, message, category = 'GENERAL', cfg = {} }) {
  return new Promise((resolve) => {
    const cleanPhone = normalizeSmsPhone(to);
    if (!cleanPhone || !message) return resolve({ ok: false, error: 'Missing recipient or message' });

    dispatchExternalSms(cleanPhone, String(message), cfg)
      .then((res) => {
        db.run(
          `INSERT INTO sms_logs (recipient_phone, message, category, provider, status, provider_response) VALUES (?, ?, ?, ?, ?, ?)`,
          [cleanPhone, String(message), category, res.provider, res.status, res.raw || ''],
          () => resolve({ ok: true, to: cleanPhone, ...res })
        );
      })
      .catch((err) => {
        db.run(
          `INSERT INTO sms_logs (recipient_phone, message, category, provider, status, provider_response) VALUES (?, ?, ?, ?, 'FAILED', ?)`,
          [cleanPhone, String(message), category, cfg.provider || 'gateway', err.message || 'Send error'],
          () => resolve({ ok: false, to: cleanPhone, status: 'FAILED', error: err.message })
        );
      });
  });
}

module.exports = { sendSms, normalizeSmsPhone };
