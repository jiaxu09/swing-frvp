/**
 * Minimal Resend API client for the Worker.
 * Replaces scripts/send_email.py (Gmail SMTP) with an HTTP call.
 */

export async function sendEmail(env, { subject, text, html }) {
  const to = env.ALERT_EMAIL_TO;
  const from = env.ALERT_EMAIL_FROM || 'FRVP Alerts <onboarding@resend.dev>';

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      text,
      html,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: body.slice(0, 500) };
  }
  return { ok: true, status: res.status };
}
