export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { name, email, subject, message, honeypot } = req.body || {};

    if (honeypot) {
      return res.status(200).json({ ok: true, message: 'Nachricht erfolgreich empfangen' });
    }

    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanSubject = String(subject || 'Allgemeine Anfrage').trim();
    const cleanMessage = String(message || '').trim();

    if (!cleanName || cleanName.length > 150) {
      return res.status(400).json({ error: 'Bitte gib deinen Namen an (max. 150 Zeichen).' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!cleanEmail || !emailRegex.test(cleanEmail) || cleanEmail.length > 254) {
      return res.status(400).json({ error: 'Bitte gib eine gültige E-Mail-Adresse an.' });
    }

    if (!cleanMessage || cleanMessage.length < 5 || cleanMessage.length > 5000) {
      return res.status(400).json({ error: 'Bitte gib eine Nachricht ein (5 bis 5.000 Zeichen).' });
    }

    const entry = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      name: cleanName,
      email: cleanEmail,
      subject: cleanSubject.slice(0, 200),
      message: cleanMessage,
      receivedAt: new Date().toISOString()
    };

    console.log(`[Kontaktformular] Neue Nachricht von ${cleanName} <${cleanEmail}>: "${cleanSubject}"`);

    // E-Mail-Versand anstoßen (über Cloudflare Worker / Brevo)
    try {
      fetch('https://winterball-worker.kollnerlenny.workers.dev/send-contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: cleanName, email: cleanEmail, subject: cleanSubject, message: cleanMessage })
      }).catch(err => console.warn('Worker email dispatch warning:', err));
    } catch (_) {}

    return res.status(200).json({
      ok: true,
      message: 'Vielen Dank! Deine Nachricht wurde erfolgreich an das Winterball-Team übermittelt.',
      id: entry.id
    });
  } catch (err) {
    console.error('Fehler bei Kontaktformular-Verarbeitung:', err);
    return res.status(500).json({ error: 'Interner Serverfehler beim Verarbeiten der Nachricht.' });
  }
}
