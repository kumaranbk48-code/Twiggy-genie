// Email sender.
// Production: set RESEND_API_KEY and EMAIL_FROM.
// Local/demo: no key means the link is returned as a dev link and logged,
// so the flow can be tested without pretending an email was sent.
export async function sendEmail({ to, subject, text, link, allowDevLink = false }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (apiKey && from) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text: `${text}\n\n${link}` }),
    });
    if (!response.ok) throw new Error(`Email provider HTTP ${response.status}`);
    return { sent: true, provider: 'resend' };
  }
  if (allowDevLink) {
    console.log(`[dev email] To: ${to}\nSubject: ${subject}\n${text}\n${link}`);
    return { sent: false, provider: 'dev', dev_link: link };
  }
  // Production without an email provider must never leak account tokens.
  console.warn(`[email not configured] ${subject} for ${to} was not sent.`);
  return { sent: false, provider: 'not_configured' };
}
