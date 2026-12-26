/**
 * resend_service.js
 * Sends transactional password reset emails via Resend (https://api.resend.com/emails).
 * Uses process.env.RESEND_API_KEY / RESEND_FROM or per-school settings stored in app_settings ('resend_config').
 */

async function sendResendEmail({ to, subject, html, text, cfg = {} }) {
  const apiKey = String(cfg.api_key || process.env.RESEND_API_KEY || "").trim();
  const fromEmail = String(cfg.from_email || process.env.RESEND_FROM || "onboarding@resend.dev").trim();
  const fromName = String(cfg.from_name || "School Management System").trim();
  const fromHeader = fromEmail.includes("<") ? fromEmail : `${fromName} <${fromEmail}>`;

  if (!to || !String(to).includes("@")) {
    return { ok: false, status: "INVALID_EMAIL", provider: "resend", error: "Valid recipient email required" };
  }

  if (!apiKey) {
    console.log(`[RESEND-DEV-LOG] To: ${to} | Subject: ${subject}`);
    return {
      ok: true,
      status: "LOGGED_NO_API_KEY",
      provider: "resend-unconfigured",
      configured: false
    };
  }

  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: fromHeader,
        to: [String(to).trim()],
        subject: subject || "Password Reset",
        html: html || `<p>${text || ""}</p>`,
        text: text || ""
      })
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return {
        ok: false,
        status: "RESEND_ERROR",
        provider: "resend",
        configured: true,
        error: data.message || data.error || `HTTP ${resp.status}`,
        raw: data
      };
    }

    return {
      ok: true,
      status: "SENT_RESEND",
      provider: "resend",
      configured: true,
      id: data.id || null
    };
  } catch (err) {
    return {
      ok: false,
      status: "NETWORK_ERROR",
      provider: "resend",
      configured: true,
      error: err.message
    };
  }
}

async function sendPasswordResetEmail({ to, recipientName, schoolName, resetLink, resetCode, cfg = {} }) {
  const safeSchool = String(schoolName || "School Management System");
  const safeName = String(recipientName || "User");
  const subject = `${safeSchool} - Password Reset Code (${resetCode})`;
  const text = `Hello ${safeName},\n\nUse this code to reset your ${safeSchool} password: ${resetCode}\nOr open this link: ${resetLink}\n\nThis code expires in 30 minutes.`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:16px;color:#18181b;">
      <div style="font-size:12px;font-weight:800;color:#f97316;text-transform:uppercase;letter-spacing:1px;">${safeSchool}</div>
      <h2 style="margin:8px 0 12px 0;">Reset Your Password</h2>
      <p style="font-size:14px;line-height:1.5;color:#3f3f46;">Hello <strong>${safeName}</strong>, use the verification code below or click the reset button to set a new password:</p>
      <div style="margin:18px 0;padding:14px;background:#141519;color:#ffffff;border-radius:12px;text-align:center;font-size:26px;font-weight:900;letter-spacing:6px;">${resetCode}</div>
      <p style="text-align:center;margin:18px 0;">
        <a href="${resetLink}" style="display:inline-block;background:#f97316;color:#ffffff;text-decoration:none;font-weight:800;padding:12px 24px;border-radius:999px;">Reset Password Now</a>
      </p>
      <p style="font-size:12px;color:#71717a;">Expires in 30 minutes. If you did not request this, ignore this email.</p>
    </div>
  `;
  return sendResendEmail({ to, subject, html, text, cfg });
}

module.exports = {
  sendResendEmail,
  sendPasswordResetEmail
};
