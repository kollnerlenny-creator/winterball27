// Cloudflare Worker: verschickt Bestätigungs-, Status- und Ticket-Mails über Brevo / LernSax.
// Tickets werden zusätzlich als PDF generiert und der Mail angehängt.
// Jede Mail hat sowohl HTML- als auch Text-Version (für Mail-Programme ohne HTML).

import {
  PDFDocument, StandardFonts, rgb,
  pushGraphicsState, popGraphicsState,
  moveTo, lineTo, appendQuadraticCurve, closePath, clip, endPath,
} from "pdf-lib";
import { sendViaLernSax } from "./smtp.js";
import { TICKET_BG_JPG_BASE64 } from "./ticket-bg.js";
import { WALLET_LOGO_PNG_BASE64, WALLET_HERO_JPG_BASE64 } from "./wallet-images.js";
import { verifyFirebaseIdToken } from "./verify-token.js";

const FIREBASE_PROJECT_ID = "winterball-27";

const ALLOWED_ORIGINS = [
  "https://winterball27.de",
  "https://www.winterball27.de",
  "https://karte.winterball27.de",
  "https://admin.winterball27.de",
  "https://scanner.winterball27.de",
  "https://kasse.winterball27.de",
  "https://planung.winterball27.de",
];

let currentOrigin = null; // wird pro Request am Anfang von fetch() gesetzt

function corsHeaders() {
  const allowOrigin = ALLOWED_ORIGINS.includes(currentOrigin) ? currentOrigin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token",
    "Vary": "Origin",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { ...corsHeaders(), "Content-Type": "application/json" },
  });
}

// Ermittelt, ob eine formelle Anrede (Sie) gewünscht ist
function isFormalSalutation(payload = {}) {
  if (payload.isFormal === true || payload.formell === true) return true;
  const s = String(payload.salutation || payload.anrede || '').trim().toLowerCase();
  return s === 'sie';
}

// Wertet eine fehlgeschlagene Brevo-Antwort aus
async function describeBrevoError(brevoRes) {
  let bodyText = "";
  try {
    bodyText = await brevoRes.text();
  } catch (e) {
    bodyText = brevoRes.statusText || "";
  }
  console.error("Brevo error:", brevoRes.status, bodyText);

  let parsedMsg = "";
  try {
    const errObj = JSON.parse(bodyText);
    parsedMsg = errObj.message || errObj.code || "";
  } catch (_) {}

  const isQuotaError =
    brevoRes.status === 429 ||
    bodyText.includes("daily_quota") ||
    bodyText.includes("rate_limit") ||
    bodyText.includes("unable_to_send");

  if (isQuotaError) {
    return "Brevo-Tageslimit erreicht (Free-Plan: max. 300 Mails/Tag). Die Anmeldung/Zahlung ist trotzdem gespeichert — das Ticket kann später über den PDF-Button im Dashboard nachgereicht werden.";
  }
  return `Brevo-Fehler (${brevoRes.status}): ${parsedMsg || bodyText || "Unbekannter Fehler"}`;
}

function parseSender(senderString) {
  const match = senderString.match(/^(.*)<(.+)>$/);
  if (match) return { name: match[1].trim(), email: match[2].trim() };
  return { name: "Winter Ball", email: senderString.trim() };
}

async function requireAdmin(request) {
  const authHeader = request.headers.get("Authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!idToken) throw new Error("Kein Login-Token übergeben");
  await verifyFirebaseIdToken(idToken, FIREBASE_PROJECT_ID);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// Grußformel: passt sich an Einzahl/Mehrzahl und Du/Sie an
function signoffHtml(plural, formal = false) {
  let line = plural ? 'Wir freuen uns auf euch!' : 'Wir freuen uns auf dich!';
  let klasse = plural ? 'Eure Klassenstufe 12' : 'Deine Klassenstufe 12';

  if (formal) {
    line = 'Wir freuen uns auf Ihren Besuch!';
    klasse = 'Ihre Klassenstufe 12';
  }

  return `
    <div style="color:#eef2fb;font-size:14px;margin-top:18px;">${line}<br><br>${klasse}</div>
    <div style="color:#7c8aa3;font-size:12.5px;margin-top:16px;">
      Fragen? <a href="mailto:info@winterball27.de" style="color:#9db4ff;text-decoration:none;">info@winterball27.de</a>
    </div>
    <div style="color:#5c6b88;font-size:11px;margin-top:16px;line-height:1.5;">
      Konzeption, Design &amp; technische Umsetzung:<br>
      <span style="color:#8a99b5;font-weight:500;">Lenny Köllner</span>
    </div>`;
}

function signoffText(plural, formal = false) {
  let line = plural ? 'Wir freuen uns auf euch!' : 'Wir freuen uns auf dich!';
  let klasse = plural ? 'Eure Klassenstufe 12' : 'Deine Klassenstufe 12';

  if (formal) {
    line = 'Wir freuen uns auf Ihren Besuch!';
    klasse = 'Ihre Klassenstufe 12';
  }

  return `${line}\n\n${klasse}\n\nWebsite: https://winterball27.de\nFragen? info@winterball27.de\n\nKonzeption, Design & technische Umsetzung:\nLenny Köllner`;
}

function wrongRecipientHtml(formal = false) {
  const instruction = formal
    ? 'bitte löschen Sie die Mail in dem Fall einfach.'
    : 'bitte lösche die Mail in dem Fall einfach.';
  return `<div style="color:#6c7994;font-size:11px;margin-top:16px;line-height:1.6;border-top:1px solid rgba(255,255,255,0.08);padding-top:12px;">Diese Mail irrtümlich erhalten und selbst nichts bestellt? Dann hat sich vermutlich jemand bei der E-Mail-Adresse vertippt — ${instruction}</div>`;
}

function wrongRecipientText(formal = false) {
  const instruction = formal
    ? 'bitte löschen Sie die Mail in dem Fall einfach.'
    : 'bitte lösche die Mail in dem Fall einfach.';
  return `\nDiese Mail irrtümlich erhalten und selbst nichts bestellt? Dann hat sich vermutlich jemand bei der E-Mail-Adresse vertippt — ${instruction}\n`;
}

function noCancelHtml(plural, formal = false) {
  let text = '';
  if (formal) {
    text = plural
      ? 'Ihre Tickets sind mit der Bezahlung verbindlich gebucht und können nicht mehr storniert oder erstattet werden.'
      : 'Ihr Ticket ist mit der Bezahlung verbindlich gebucht und kann nicht mehr storniert oder erstattet werden.';
  } else {
    text = plural
      ? 'Eure Tickets sind mit der Bezahlung verbindlich gebucht und können nicht mehr storniert oder erstattet werden.'
      : 'Dein Ticket ist mit der Bezahlung verbindlich gebucht und kann nicht mehr storniert oder erstattet werden.';
  }
  return `<div style="color:#eef2fb;font-size:12.5px;margin-top:14px;line-height:1.6;background:rgba(255,210,127,0.1);border:1px solid rgba(255,210,127,0.25);border-radius:10px;padding:10px 14px;">⚠️ ${text}</div>`;
}

function noCancelText(plural, formal = false) {
  let text = '';
  if (formal) {
    text = plural
      ? 'Ihre Tickets sind mit der Bezahlung verbindlich gebucht und können nicht mehr storniert oder erstattet werden.'
      : 'Ihr Ticket ist mit der Bezahlung verbindlich gebucht und kann nicht mehr storniert oder erstattet werden.';
  } else {
    text = plural
      ? 'Eure Tickets sind mit der Bezahlung verbindlich gebucht und können nicht mehr storniert oder erstattet werden.'
      : 'Dein Ticket ist mit der Bezahlung verbindlich gebucht und kann nicht mehr storniert oder erstattet werden.';
  }
  return `\nHinweis: ${text}\n`;
}

// ---------- Firestore REST Helfer für /check-status ----------

function firestoreFieldValue(field) {
  if (!field) return null;
  if ("stringValue" in field) return field.stringValue;
  if ("timestampValue" in field) return field.timestampValue;
  if ("booleanValue" in field) return Boolean(field.booleanValue);
  if ("integerValue" in field) return Number(field.integerValue);
  if ("doubleValue" in field) return Number(field.doubleValue);
  if ("nullValue" in field) return null;
  if ("mapValue" in field) {
    const obj = {};
    const fields = field.mapValue?.fields || {};
    for (const [k, fv] of Object.entries(fields)) {
      obj[k] = firestoreFieldValue(fv);
    }
    return obj;
  }
  if ("arrayValue" in field) {
    const vals = field.arrayValue.values || [];
    return vals.map(v => firestoreFieldValue(v));
  }
  return null;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return { nullValue: null };
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(v => toFirestoreValue(v)) } };
  }
  if (typeof val === "object") {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function parseFirestoreDoc(doc) {
  if (!doc || !doc.name) return null;
  const id = doc.name.split("/").pop();
  const out = { id };
  const fields = doc.fields || {};
  for (const [k, fv] of Object.entries(fields)) {
    out[k] = firestoreFieldValue(fv);
  }
  return out;
}

function gradeFromEmail(email) {
  const [local, domain] = String(email || "").toLowerCase().split("@");
  if (!domain || !domain.endsWith("lernsax.de")) return null;
  const match = (local || "").match(/(\d{4})$/);
  if (!match) return null;
  const enrollYear = Number(match[1]);
  const grade = (2026 - enrollYear) + 5;
  return (grade >= 5 && grade <= 12) ? grade : null;
}

let cachedGoogleAccessToken = null;
let cachedGoogleAccessTokenExp = 0;

function base64UrlEncode(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToArrayBuffer(pem) {
  const clean = String(pem || "")
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getGoogleAccessToken(env) {
  const raw = env?.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedGoogleAccessToken && nowSec < cachedGoogleAccessTokenExp - 60) {
    return cachedGoogleAccessToken;
  }

  let sa;
  try {
    sa = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch (_) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT ist kein gültiges JSON");
  }

  const clientEmail = sa?.client_email;
  const privateKeyPem = sa?.private_key;
  const tokenUri = sa?.token_uri || "https://oauth2.googleapis.com/token";
  if (!clientEmail || !privateKeyPem) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT fehlen client_email oder private_key");
  }

  const headerB64 = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payloadB64 = base64UrlEncode(JSON.stringify({
    iss: clientEmail,
    sub: clientEmail,
    aud: tokenUri,
    scope: "https://www.googleapis.com/auth/datastore",
    iat: nowSec,
    exp: nowSec + 3600,
  }));

  const signingInput = `${headerB64}.${payloadB64}`;
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const jwt = `${signingInput}.${base64UrlEncode(signature)}`;

  const tokenRes = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`,
  });
  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    throw new Error(`Google OAuth2 Fehler (${tokenRes.status}): ${errText}`);
  }
  const tokenJson = await tokenRes.json();
  if (!tokenJson?.access_token) {
    throw new Error("Google OAuth2 lieferte kein access_token");
  }

  cachedGoogleAccessToken = tokenJson.access_token;
  cachedGoogleAccessTokenExp = nowSec + Number(tokenJson.expires_in || 3600);
  return cachedGoogleAccessToken;
}

async function lookupRegistrationByEmail(email, env) {
  const queryUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`;
  const headers = { "Content-Type": "application/json" };
  const accessToken = await getGoogleAccessToken(env);
  if (accessToken) {
    headers["Authorization"] = `Bearer ${accessToken}`;
  }

  const res = await fetch(queryUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: "registrations" }],
        where: {
          fieldFilter: {
            field: { fieldPath: "email" },
            op: "EQUAL",
            value: { stringValue: email },
          },
        },
        limit: 1,
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Firestore runQuery Fehler (${res.status})`);
  }

  const rows = await res.json();
  const docRow = Array.isArray(rows) ? rows.find(r => r && r.document && r.document.fields) : null;
  if (!docRow) return null;

  const f = docRow.document.fields;
  const companionsRaw = firestoreFieldValue(f.companions);
  const companions = Array.isArray(companionsRaw) ? companionsRaw : [];

  return {
    name: String(firestoreFieldValue(f.name) || ""),
    email: String(firestoreFieldValue(f.email) || email),
    salutation: String(firestoreFieldValue(f.salutation) || "du"),
    schoolClass: firestoreFieldValue(f.schoolClass),
    paid: Boolean(firestoreFieldValue(f.paid)),
    companions,
  };
}

async function lookupLernSaxThreshold(env) {
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/settings/lernsaxThreshold`;
    const headers = {};
    const accessToken = await getGoogleAccessToken(env);
    if (accessToken) {
      headers["Authorization"] = `Bearer ${accessToken}`;
    }
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    const doc = await res.json();
    const val = firestoreFieldValue(doc?.fields?.grade);
    return typeof val === "number" && !Number.isNaN(val) ? val : null;
  } catch (_) {
    return null;
  }
}

const statusCooldownMap = new Map();
const STATUS_COOLDOWN_SEC = 60;

async function checkAndSetEmailCooldown(scope, email, cooldownSec = STATUS_COOLDOWN_SEC) {
  const key = `${scope}:${email}`;
  const now = Date.now();
  const memTs = statusCooldownMap.get(key);
  if (memTs && (now - memTs) < cooldownSec * 1000) {
    return Math.max(1, Math.ceil((cooldownSec * 1000 - (now - memTs)) / 1000));
  }

  try {
    if (typeof caches !== "undefined" && caches.default) {
      const cacheKey = new Request(`https://winterball-cooldown.invalid/${encodeURIComponent(scope)}?email=${encodeURIComponent(email)}`);
      const cached = await caches.default.match(cacheKey);
      if (cached) {
        const ts = Number(await cached.text());
        if (ts && (now - ts) < cooldownSec * 1000) {
          statusCooldownMap.set(key, ts);
          return Math.max(1, Math.ceil((cooldownSec * 1000 - (now - ts)) / 1000));
        }
      }
      statusCooldownMap.set(key, now);
      await caches.default.put(
        cacheKey,
        new Response(String(now), {
          headers: { "Cache-Control": `public, max-age=${cooldownSec}` },
        })
      );
      return 0;
    }
  } catch (_) {}

  statusCooldownMap.set(key, now);
  return 0;
}

async function checkAndSetStatusCooldown(email) {
  return checkAndSetEmailCooldown("check-status", email, STATUS_COOLDOWN_SEC);
}

// ---------- PDF-Ticket-Generierung ----------

async function fetchQrPng(ticketId) {
  const url = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&margin=20&color=10-14-26&bgcolor=242-245-250&data=${encodeURIComponent(ticketId)}`;
  const res = await fetch(url);
  return new Uint8Array(await res.arrayBuffer());
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function roundedRectClipOps(x, y, width, height, r) {
  return [
    moveTo(x + r, y),
    lineTo(x + width - r, y),
    appendQuadraticCurve(x + width, y, x + width, y + r),
    lineTo(x + width, y + height - r),
    appendQuadraticCurve(x + width, y + height, x + width - r, y + height),
    lineTo(x + r, y + height),
    appendQuadraticCurve(x, y + height, x, y + height - r),
    lineTo(x, y + r),
    appendQuadraticCurve(x, y, x + r, y),
    closePath(),
    clip(),
    endPath(),
  ];
}

function roundedRectPath(w, h, r) {
  return `M ${r} 0 H ${w - r} A ${r} ${r} 0 0 1 ${w} ${r} V ${h - r} A ${r} ${r} 0 0 1 ${w - r} ${h} H ${r} A ${r} ${r} 0 0 1 0 ${h - r} V ${r} A ${r} ${r} 0 0 1 ${r} 0 Z`;
}

async function buildTicketsPdf(attendees) {
  const pdfDoc = await PDFDocument.create();

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const bgImage = await pdfDoc.embedJpg(base64ToUint8Array(TICKET_BG_JPG_BASE64));

  const width = 600;
  const height = 194.1;

  const scale = width / 2000;
  const boxLeft = 1387 * scale;
  const boxRight = 1965 * scale;
  const boxTopImg = 27 * scale;
  const boxBottomImg = 619 * scale;
  const boxTop = height - boxTopImg;
  const boxBottom = height - boxBottomImg;
  const boxCenterX = (boxLeft + boxRight) / 2;

  for (const attendee of attendees) {
    const page = pdfDoc.addPage([width, height]);
    page.drawImage(bgImage, { x: 0, y: 0, width, height });

    const qrBytes = await fetchQrPng(attendee.ticketId);
    const qrImage = await pdfDoc.embedPng(qrBytes);

    const qrSize = 72;
    const qrRadius = 10;

    const gapCardToName = 34;
    const nameSize = 13;
    const gapNameToCategory = 10;
    const catSize = 8;
    const gapCategoryToTicket = 13;
    const ticketSize = 7;

    const qrX = boxCenterX - qrSize / 2;
    const qrY = height / 2 - qrSize / 2 + 15;

    const cardPad = 9;
    const cardW = qrSize + cardPad * 2;
    const cardH = qrSize + cardPad * 2;
    const cardX = qrX - cardPad;
    const cardY = qrY - cardPad;

    page.drawSvgPath(roundedRectPath(cardW + 10, cardH + 10, qrRadius + 8), {
      x: cardX - 5, y: cardY + cardH + 5, color: rgb(0.56, 0.71, 1), opacity: 0.18,
    });
    page.drawSvgPath(roundedRectPath(cardW, cardH, qrRadius + 4), {
      x: cardX, y: cardY + cardH, color: rgb(0.97, 0.98, 1),
      borderColor: rgb(0.56, 0.71, 1), borderWidth: 1.2,
    });

    page.pushOperators(
      pushGraphicsState(),
      ...roundedRectClipOps(qrX, qrY, qrSize, qrSize, qrRadius),
    );
    page.drawImage(qrImage, { x: qrX, y: qrY, width: qrSize, height: qrSize });
    page.pushOperators(popGraphicsState());

    const centerText = (text, y, size, font, color) => {
      page.drawText(text, {
        x: boxCenterX - font.widthOfTextAtSize(text, size) / 2,
        y, size, font, color,
      });
    };

    const nameY = qrY - gapCardToName;
    centerText(attendee.name, nameY, nameSize, fontBold, rgb(1, 1, 1));

    if (attendee.category) {
      const catLabel = attendee.category === 'u18' ? 'Unter 18' : '18 oder älter';
      centerText(catLabel, nameY - gapNameToCategory, catSize, fontRegular, rgb(0.85, 0.87, 0.92));
    }

    const ticketY = nameY - gapNameToCategory - gapCategoryToTicket;
    centerText(`Ticket-ID: ${attendee.ticketId}`, ticketY, ticketSize, fontRegular, rgb(0.75, 0.78, 0.85));
  }

  return pdfDoc.save();
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// ---------- Quittung (PDF, nach Bezahlung) ----------

function receiptNumberFor(attendees) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const ref = (attendees[0]?.ticketId || '').split('-').pop() || '0000';
  return `QU-${stamp}-${ref}`;
}

async function buildInvoicePdf({ ordererName, attendees, donation = 0 }) {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const width = 595.28, height = 841.89; // A4 in pt
  const page = pdfDoc.addPage([width, height]);
  const marginX = 56;
  let y = height - 70;

  const navy = rgb(0.039, 0.055, 0.102);
  const dim = rgb(0.45, 0.48, 0.55);
  const line = rgb(0.85, 0.86, 0.89);

  page.drawText('Winter Ball 2027', { x: marginX, y, size: 13, font: fontBold, color: navy });
  y -= 16;
  page.drawText('Klassenstufe 12 · Gymnasium Wilsdruff', { x: marginX, y, size: 9, font: fontRegular, color: dim });

  y -= 50;
  page.drawText('Quittung', { x: marginX, y, size: 24, font: fontBold, color: navy });

  const receiptNumber = receiptNumberFor(attendees);
  const issuedAt = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const rightX = width - marginX;
  const rightLabel = (label, value, yy) => {
    const text = `${label}: ${value}`;
    page.drawText(text, { x: rightX - fontRegular.widthOfTextAtSize(text, 10), y: yy, size: 10, font: fontRegular, color: dim });
  };
  rightLabel('Quittungsnummer', receiptNumber, y + 6);
  rightLabel('Datum', issuedAt, y - 8);

  y -= 40;
  page.drawText('Zahler / Besteller', { x: marginX, y, size: 9, font: fontRegular, color: dim });
  y -= 16;
  page.drawText(ordererName, { x: marginX, y, size: 12, font: fontBold, color: navy });

  y -= 40;
  page.drawLine({ start: { x: marginX, y }, end: { x: rightX, y }, thickness: 1, color: line });
  y -= 22;

  const colName = marginX, colCat = marginX + 260, colPrice = rightX - 60;
  page.drawText('Ticket für', { x: colName, y, size: 9.5, font: fontBold, color: dim });
  page.drawText('Kategorie', { x: colCat, y, size: 9.5, font: fontBold, color: dim });
  page.drawText('Preis', { x: colPrice, y, size: 9.5, font: fontBold, color: dim });
  y -= 10;
  page.drawLine({ start: { x: marginX, y }, end: { x: rightX, y }, thickness: 0.5, color: line });
  y -= 20;

  let total = 0;
  for (const a of attendees) {
    if (a.category === 'Spende' || a.category === 'spende' || (a.name && a.name.toLowerCase().includes('spende'))) {
      continue;
    }
    const price = Number(a.price || 0);
    total += price;
    const catLabel = a.category === 'u18' ? 'Unter 18' : '18 oder älter';
    page.drawText(a.name, { x: colName, y, size: 11, font: fontRegular, color: navy });
    page.drawText(catLabel, { x: colCat, y, size: 11, font: fontRegular, color: navy });
    const priceStr = `${price.toFixed(2).replace('.', ',')} €`;
    page.drawText(priceStr, { x: rightX - fontRegular.widthOfTextAtSize(priceStr, 11), y, size: 11, font: fontRegular, color: navy });
    y -= 22;
  }

  const donInAttendees = (attendees || []).find(a => a.category === 'Spende' || a.category === 'spende' || (a.name && a.name.toLowerCase().includes('spende')));
  const donAmountInAttendees = donInAttendees ? Number(donInAttendees.price || 0) : 0;
  const donationAmount = Number(donation || donAmountInAttendees || 0);

  if (donationAmount > 0) {
    page.drawText('Freiwillige Spende (Abikasse Jg. 12)', { x: colName, y, size: 11, font: fontRegular, color: navy });
    page.drawText('Spende', { x: colCat, y, size: 11, font: fontRegular, color: navy });
    const donStr = `${donationAmount.toFixed(2).replace('.', ',')} €`;
    page.drawText(donStr, { x: rightX - fontRegular.widthOfTextAtSize(donStr, 11), y, size: 11, font: fontRegular, color: navy });
    total += donationAmount;
    y -= 22;
  }

  y -= 6;
  page.drawLine({ start: { x: marginX, y }, end: { x: rightX, y }, thickness: 1, color: line });
  y -= 24;

  const totalLabel = donationAmount > 0 ? 'Gesamtbetrag (inkl. Spende)' : 'Gesamtbetrag';
  const totalStr = `${total.toFixed(2).replace('.', ',')} €`;
  page.drawText(totalLabel, { x: colCat, y, size: 13, font: fontBold, color: navy });
  page.drawText(totalStr, { x: rightX - fontBold.widthOfTextAtSize(totalStr, 13), y, size: 13, font: fontBold, color: navy });

  y -= 40;
  page.drawText('Zahlungsart: Barzahlung an der Vorverkaufskasse in der Schule.', { x: marginX, y, size: 9.5, font: fontRegular, color: dim });
  y -= 30;

  const noteLines = [
    'Hinweis: Ticket-Verkäufe für Veranstaltungen mit festem Termin sind laut § 312g Abs. 2 Nr. 9',
    'BGB vom gesetzlichen Widerrufsrecht ausgenommen. Das gebuchte Ticket ist mit der Bezahlung',
    'verbindlich und kann nicht mehr storniert oder erstattet werden.',
  ];
  noteLines.forEach(l => {
    page.drawText(l, { x: marginX, y, size: 8.5, font: fontRegular, color: dim });
    y -= 12;
  });

  y -= 20;
  page.drawText('Fragen? info@winterball27.de · winterball27.de', { x: marginX, y, size: 9, font: fontRegular, color: dim });

  return pdfDoc.save();
}

// ---------- Bestätigungsmail (bei Anmeldung) ----------

function buildConfirmationEmailHtml({ name, attendeeNames, formal, greeting }) {
  const others = attendeeNames.filter(n => n !== name);
  const plural = attendeeNames.length > 1;
  const othersLine = others.length
    ? `<div style="color:#9aa7c2;font-size:14px;margin-top:6px;">Mit dabei: ${others.map(escapeHtml).join(', ')}</div>`
    : '';

  const greetingLine = greeting
    ? escapeHtml(greeting)
    : (formal ? `Guten Tag ${escapeHtml(name)},` : `Hallo ${escapeHtml(name)},`);

  const introText = formal
    ? (plural ? 'Ihre Anmeldungen sind bei uns eingegangen.' : 'Ihre Anmeldung ist bei uns eingegangen.')
    : (plural ? 'eure Anmeldungen sind bei uns eingegangen.' : 'deine Anmeldung ist bei uns eingegangen.');

  const payText = formal
    ? `Bitte bezahlen Sie ${plural ? 'die Tickets' : 'Ihr Ticket'} bar am <strong>14.12.2026 in allen Pausen im Foyer</strong>. Sobald das erledigt ist, erhalten Sie ${plural ? 'die Tickets' : 'Ihr Ticket'} mit QR-Code in einer separaten Mail zugeschickt.`
    : `Bitte bezahle ${plural ? 'die Tickets' : 'dein Ticket'} bar am <strong>14.12.2026 in allen Pausen im Foyer</strong>. Sobald das erledigt ist, bekommst du ${plural ? 'die Tickets' : 'dein Ticket'} mit QR-Code in einer separaten Mail zugeschickt.`;

  return `
  <div style="background:#0a0e1a;padding:40px 16px;font-family:'Segoe UI',system-ui,sans-serif;">
    <div style="max-width:420px;margin:0 auto;background:linear-gradient(180deg,#131c30,#1c2a45);border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,0.1);">
      <div style="padding:36px 28px;text-align:center;">
        <div style="color:#eef2fb;font-size:13px;letter-spacing:2px;text-transform:uppercase;opacity:0.6;margin-bottom:4px;">Anmeldung eingegangen</div>
        <div style="margin-bottom:16px;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer" style="color:#ffffff;text-decoration:none;font-size:30px;font-style:italic;font-family:Georgia,serif;">Winter Ball</a>
        </div>
        <div style="color:#eef2fb;font-size:16px;margin-top:8px;">${greetingLine}</div>
        <div style="color:#9aa7c2;font-size:14px;margin-top:10px;line-height:1.7;text-align:left;">
          ${introText}${othersLine}<br><br>
          ${payText}
        </div>
        
        <div style="margin:26px 0 16px;text-align:center;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer" 
             style="background:#8fb4ff;background:linear-gradient(135deg,#8fb4ff,#c2d8ff);color:#0a0e1a;padding:13px 30px;border-radius:100px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;letter-spacing:0.3px;box-shadow:0 6px 20px rgba(143,180,255,0.35);">
            winterball27.de besuchen &rarr;
          </a>
        </div>

        <div style="color:#eef2fb;font-size:15px;margin-top:20px;">30. Januar 2027 · 17:30 Uhr</div>
        ${signoffHtml(plural, formal)}
        ${wrongRecipientHtml(formal)}
      </div>
    </div>
  </div>`;
}

function buildConfirmationEmailText({ name, attendeeNames, formal, greeting }) {
  const others = attendeeNames.filter(n => n !== name);
  const plural = attendeeNames.length > 1;
  const othersLine = others.length ? `\nMit dabei: ${others.join(', ')}\n` : '';

  const greetingLine = greeting
    ? greeting
    : (formal ? `Guten Tag ${name},` : `Hallo ${name},`);

  const introText = formal
    ? (plural ? 'Ihre Anmeldungen sind bei uns eingegangen.' : 'Ihre Anmeldung ist bei uns eingegangen.')
    : (plural ? 'eure Anmeldungen sind bei uns eingegangen.' : 'deine Anmeldung ist bei uns eingegangen.');

  const payText = formal
    ? `Bitte bezahlen Sie ${plural ? 'die Tickets' : 'Ihr Ticket'} bar am 14.12.2026 in allen Pausen im Foyer.\nSobald das erledigt ist, erhalten Sie ${plural ? 'die Tickets' : 'Ihr Ticket'} mit QR-Code in einer separaten Mail zugeschickt.`
    : `Bitte bezahle ${plural ? 'die Tickets' : 'dein Ticket'} bar am 14.12.2026 in allen Pausen im Foyer.\nSobald das erledigt ist, bekommst du ${plural ? 'die Tickets' : 'dein Ticket'} mit QR-Code in einer separaten Mail zugeschickt.`;

  return `WINTER BALL — Anmeldung eingegangen

${greetingLine}

${introText}${othersLine}
${payText}

Website: https://winterball27.de

30. Januar 2027 · 17:30 Uhr

${signoffText(plural, formal)}
${wrongRecipientText(formal)}`;
}

// ---------- Status-Mail (für "Bin ich schon angemeldet?" Check) ----------

function buildStatusEmailHtml({ name, companionNames, paid, formal }) {
  const totalTickets = 1 + companionNames.length;
  const plural = totalTickets > 1;
  const greetingLine = formal ? `Guten Tag ${escapeHtml(name)},` : `Hallo ${escapeHtml(name)},`;
  const companionLine = companionNames.length
    ? `<div style="color:#9aa7c2;font-size:13.5px;margin-top:8px;">Begleitperson${companionNames.length > 1 ? 'en' : ''}: <strong style="color:#eef2fb;">${companionNames.map(escapeHtml).join(', ')}</strong></div>`
    : '';

  const statusBadge = paid
    ? `<div style="display:inline-block;padding:8px 16px;border-radius:100px;background:rgba(127,224,168,0.14);border:1px solid rgba(127,224,168,0.4);color:#7fe0a8;font-size:13px;font-weight:700;margin:14px 0;">✓ Angemeldet &amp; bezahlt</div>`
    : `<div style="display:inline-block;padding:8px 16px;border-radius:100px;background:rgba(255,210,127,0.14);border:1px solid rgba(255,210,127,0.4);color:#ffd27f;font-size:13px;font-weight:700;margin:14px 0;">✓ Angemeldet · Zahlung offen</div>`;

  const bodyText = paid
    ? (formal
      ? `Ihre Anmeldung für den Winter Ball 2027 ist vollständig bestätigt (${totalTickets} Ticket${plural ? 's' : ''}) und bereits bezahlt. Ihre Tickets mit QR-Code wurden bereits versendet — falls Sie die Mail nicht finden, schauen Sie bitte kurz im Spam-Ordner oder schreiben Sie an info@winterball27.de.`
      : `deine Anmeldung für den Winter Ball 2027 ist vollständig bestätigt (${totalTickets} Ticket${plural ? 's' : ''}) und bereits bezahlt. Deine Tickets mit QR-Code wurden bereits verschickt — falls du die Mail nicht findest, schau bitte kurz im Spam-Ordner oder schreib an info@winterball27.de.`)
    : (formal
      ? `Ihre Anmeldung für den Winter Ball 2027 ist im System gespeichert (${totalTickets} Ticket${plural ? 's' : ''}). Die Bezahlung ist noch offen: Kommen Sie dafür bitte am <strong>Montag, 14.12.2026 in allen Pausen ins Foyer</strong> des Gymnasium Wilsdruff.`
      : `deine Anmeldung für den Winter Ball 2027 ist im System gespeichert (${totalTickets} Ticket${plural ? 's' : ''}). Die Bezahlung ist noch offen: Komm dafür bitte am <strong>Montag, 14.12.2026 in allen Pausen ins Foyer</strong> des Gymnasium Wilsdruff.`);

  return `
  <div style="background:#0a0e1a;padding:40px 16px;font-family:'Segoe UI',system-ui,sans-serif;">
    <div style="max-width:420px;margin:0 auto;background:linear-gradient(180deg,#131c30,#1c2a45);border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,0.1);">
      <div style="padding:36px 28px;text-align:center;">
        <div style="color:#eef2fb;font-size:13px;letter-spacing:2px;text-transform:uppercase;opacity:0.6;margin-bottom:4px;">Anmeldestatus</div>
        <div style="margin-bottom:12px;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer" style="color:#ffffff;text-decoration:none;font-size:30px;font-style:italic;font-family:Georgia,serif;">Winter Ball</a>
        </div>
        ${statusBadge}
        <div style="color:#eef2fb;font-size:16px;margin-top:8px;">${greetingLine}</div>
        <div style="color:#9aa7c2;font-size:14px;margin-top:10px;line-height:1.7;text-align:left;">
          ${bodyText}
          ${companionLine}
        </div>
        <div style="margin:26px 0 16px;text-align:center;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer"
             style="background:#8fb4ff;background:linear-gradient(135deg,#8fb4ff,#c2d8ff);color:#0a0e1a;padding:13px 30px;border-radius:100px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;letter-spacing:0.3px;box-shadow:0 6px 20px rgba(143,180,255,0.35);">
            winterball27.de besuchen &rarr;
          </a>
        </div>
        <div style="color:#eef2fb;font-size:15px;margin-top:20px;">30. Januar 2027 · 17:30 Uhr</div>
        ${signoffHtml(plural, formal)}
        ${wrongRecipientHtml(formal)}
      </div>
    </div>
  </div>`;
}

function buildStatusEmailText({ name, companionNames, paid, formal }) {
  const totalTickets = 1 + companionNames.length;
  const plural = totalTickets > 1;
  const greetingLine = formal ? `Guten Tag ${name},` : `Hallo ${name},`;
  const companionLine = companionNames.length
    ? `\nBegleitperson${companionNames.length > 1 ? 'en' : ''}: ${companionNames.join(', ')}\n`
    : '';
  const statusLine = paid ? 'Status: Angemeldet & bezahlt' : 'Status: Angemeldet (Zahlung noch offen)';
  const bodyText = paid
    ? (formal
      ? `Ihre Anmeldung für den Winter Ball 2027 ist bestätigt (${totalTickets} Ticket${plural ? 's' : ''}) und bereits bezahlt.`
      : `deine Anmeldung für den Winter Ball 2027 ist bestätigt (${totalTickets} Ticket${plural ? 's' : ''}) und bereits bezahlt.`)
    : (formal
      ? `Ihre Anmeldung für den Winter Ball 2027 ist gespeichert (${totalTickets} Ticket${plural ? 's' : ''}). Bitte bezahlen Sie bar am Montag, 14.12.2026 in allen Pausen im Foyer.`
      : `deine Anmeldung für den Winter Ball 2027 ist gespeichert (${totalTickets} Ticket${plural ? 's' : ''}). Bitte bezahle bar am Montag, 14.12.2026 in allen Pausen im Foyer.`);

  return `WINTER BALL — Anmeldestatus
${statusLine}

${greetingLine}

${bodyText}
${companionLine}
Website: https://winterball27.de

30. Januar 2027 · 17:30 Uhr

${signoffText(plural, formal)}
${wrongRecipientText(formal)}`;
}

// ---------- Individuelle Erinnerungs- / Info-Mail (Brevo) ----------

function applyReminderPlaceholders(template, vars) {
  return String(template || "")
    .replace(/\{name\}/gi, vars.name)
    .replace(/\{vorname\}/gi, vars.firstName)
    .replace(/\{tickets\}/gi, vars.ticketsLabel)
    .replace(/\{anzahl\}/gi, String(vars.ticketCount))
    .replace(/\{betrag\}/gi, vars.dueAmount)
    .replace(/\{personen\}/gi, vars.unpaidNames);
}

function buildCustomReminderEmailHtml({
  name,
  badgeLabel = "Zahlungserinnerung",
  message,
  formal = false,
  plural = false,
  includeGreeting = true,
  showStatusBadge = true,
  statusBadgeText = "Zahlung noch offen",
}) {
  const greetingLine = formal ? `Guten Tag ${escapeHtml(name)},` : `Hallo ${escapeHtml(name)},`;
  const greetingHtml = includeGreeting
    ? `<div style="color:#eef2fb;font-size:16px;margin-top:8px;">${greetingLine}</div>`
    : "";

  const statusPillHtml = showStatusBadge && statusBadgeText
    ? `<div style="display:inline-block;padding:8px 16px;border-radius:100px;background:rgba(255,210,127,0.14);border:1px solid rgba(255,210,127,0.4);color:#ffd27f;font-size:13px;font-weight:700;margin:10px 0 6px;">${escapeHtml(statusBadgeText)}</div>`
    : "";

  const formattedMessageHtml = String(message || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(line => escapeHtml(line))
    .join("<br>");

  return `
  <div style="background:#0a0e1a;padding:40px 16px;font-family:'Segoe UI',system-ui,sans-serif;">
    <div style="max-width:420px;margin:0 auto;background:linear-gradient(180deg,#131c30,#1c2a45);border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,0.1);">
      <div style="padding:36px 28px;text-align:center;">
        <div style="color:#eef2fb;font-size:13px;letter-spacing:2px;text-transform:uppercase;opacity:0.6;margin-bottom:4px;">${escapeHtml(badgeLabel || "Hinweis")}</div>
        <div style="margin-bottom:12px;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer" style="color:#ffffff;text-decoration:none;font-size:30px;font-style:italic;font-family:Georgia,serif;">Winter Ball</a>
        </div>
        ${statusPillHtml}
        ${greetingHtml}
        <div style="color:#9aa7c2;font-size:14px;margin-top:12px;line-height:1.7;text-align:left;">
          ${formattedMessageHtml}
        </div>
        <div style="margin:26px 0 16px;text-align:center;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer"
             style="background:#8fb4ff;background:linear-gradient(135deg,#8fb4ff,#c2d8ff);color:#0a0e1a;padding:13px 30px;border-radius:100px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;letter-spacing:0.3px;box-shadow:0 6px 20px rgba(143,180,255,0.35);">
            winterball27.de besuchen &rarr;
          </a>
        </div>
        <div style="color:#eef2fb;font-size:15px;margin-top:20px;">30. Januar 2027 · 17:30 Uhr</div>
        ${signoffHtml(plural, formal)}
        ${wrongRecipientHtml(formal)}
      </div>
    </div>
  </div>`;
}

function buildCustomReminderEmailText({
  name,
  badgeLabel = "Zahlungserinnerung",
  message,
  formal = false,
  plural = false,
  includeGreeting = true,
  showStatusBadge = true,
  statusBadgeText = "Zahlung noch offen",
}) {
  const greetingLine = formal ? `Guten Tag ${name},` : `Hallo ${name},`;
  const parts = [`WINTER BALL — ${badgeLabel || "Hinweis"}`];
  if (showStatusBadge && statusBadgeText) {
    parts.push(`Status: ${statusBadgeText}`);
  }
  if (includeGreeting) {
    parts.push("", greetingLine);
  }
  parts.push(
    "",
    String(message || "").replace(/\r\n/g, "\n"),
    "",
    "Website: https://winterball27.de",
    "",
    "30. Januar 2027 · 17:30 Uhr",
    "",
    signoffText(plural, formal),
    wrongRecipientText(formal)
  );
  return parts.join("\n");
}

// ---------- Kontaktformular-E-Mails ----------

function buildContactAdminEmailHtml({ name, email, subject, message }) {
  return `
  <div style="background:#0a0e1a;padding:40px 16px;font-family:'Segoe UI',system-ui,sans-serif;color:#eef2fb;">
    <div style="max-width:560px;margin:0 auto;background:linear-gradient(180deg,#131c30,#1c2a45);border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,0.1);padding:32px 28px;">
      <div style="color:#8fb4ff;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:6px;">Winterball 2027 · Kontaktanfrage</div>
      <h2 style="margin:0 0 16px;font-size:20px;color:#fff;font-weight:600;">Neue Nachricht über das Kontaktformular</h2>
      <div style="background:rgba(255,255,255,0.05);border-radius:12px;padding:16px;margin-bottom:20px;font-size:14px;line-height:1.6;">
        <div><strong>Absender:</strong> ${escapeHtml(name)}</div>
        <div><strong>E-Mail:</strong> <a href="mailto:${escapeHtml(email)}" style="color:#8fb4ff;">${escapeHtml(email)}</a></div>
        <div><strong>Betreff:</strong> ${escapeHtml(subject)}</div>
      </div>
      <div style="font-size:11px;color:#9aa7c2;margin-bottom:8px;font-weight:600;text-transform:uppercase;letter-spacing:1px;">Nachricht:</div>
      <div style="background:rgba(0,0,0,0.25);border-radius:12px;padding:18px;font-size:14px;line-height:1.7;color:#eef2fb;white-space:pre-wrap;border:1px solid rgba(255,255,255,0.06);">${escapeHtml(message)}</div>
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid rgba(255,255,255,0.08);font-size:12px;color:#7c8aa3;">
        Du kannst direkt auf diese E-Mail antworten, um an ${escapeHtml(name)} (${escapeHtml(email)}) zu schreiben.
      </div>
    </div>
  </div>`;
}

function buildContactSenderConfirmationHtml({ name, subject, message }) {
  return `
  <div style="background:#0a0e1a;padding:40px 16px;font-family:'Segoe UI',system-ui,sans-serif;color:#eef2fb;">
    <div style="max-width:500px;margin:0 auto;background:linear-gradient(180deg,#131c30,#1c2a45);border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,0.1);padding:32px 28px;text-align:center;">
      <div style="color:#8fb4ff;font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-bottom:6px;">Winterball 2027</div>
      <h2 style="margin:0 0 16px;font-size:22px;color:#fff;font-weight:600;">Nachricht erhalten!</h2>
      <p style="color:#9aa7c2;font-size:14px;line-height:1.7;text-align:left;">
        Hallo ${escapeHtml(name)},<br><br>
        vielen Dank für deine Kontaktaufnahme zum Thema <strong>„${escapeHtml(subject)}“</strong>! Wir haben deine Nachricht erhalten und melden uns so schnell wie möglich bei dir.
      </p>
      <div style="background:rgba(0,0,0,0.25);border-radius:12px;padding:16px;margin:20px 0;text-align:left;font-size:13px;line-height:1.6;color:#cfd9eb;border:1px solid rgba(255,255,255,0.06);white-space:pre-wrap;">${escapeHtml(message)}</div>
      <div style="color:#7c8aa3;font-size:12px;margin-top:20px;">
        Winter Ball 2027 · Klassenstufe 12 Gymnasium Wilsdruff<br>
        <a href="https://winterball27.de" style="color:#8fb4ff;text-decoration:none;">winterball27.de</a>
      </div>
    </div>
  </div>`;
}

// ---------- Ticket-Mail (nach Bezahlung) ----------

function buildTicketCardHtml({ name, ticketId }) {
  const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=20&color=10-14-26&bgcolor=242-245-250&data=${encodeURIComponent(ticketId)}`;
  return `
    <div style="background:#ffffff;border-radius:16px;padding:22px;text-align:center;margin-bottom:16px;">
      <img src="${qrUrl}" width="180" height="180" alt="QR Code" style="display:block;margin:0 auto 14px;border-radius:8px;">
      <div style="color:#0a0e1a;font-size:17px;font-weight:600;">${escapeHtml(name)}</div>
      <div style="color:#8a93a8;font-size:11px;margin-top:10px;letter-spacing:1px;">TICKET-ID: ${escapeHtml(ticketId)}</div>
    </div>`;
}

async function buildOrderEmailHtml({ ordererName, attendees, formal, greeting }, env) {
  const cards = attendees.map(a => buildTicketCardHtml(a)).join('');
  const plural = attendees.length > 1;

  const headerTitle = formal
    ? (plural ? `${attendees.length} Tickets` : 'Ihr Ticket')
    : (plural ? `${attendees.length} Tickets` : 'Dein Ticket');

  const greetingLine = greeting
    ? escapeHtml(greeting)
    : (formal ? `Guten Tag ${escapeHtml(ordererName)},` : `Hallo ${escapeHtml(ordererName)},`);

  const forPersonText = formal ? 'Sie' : 'dich';
  const receiptText = formal ? 'Ihre Quittung liegt' : (plural ? 'Eure Quittung liegt' : 'Deine Quittung liegt');

  return `
  <div style="background:#0a0e1a;padding:40px 16px;font-family:'Segoe UI',system-ui,sans-serif;">
    <div style="max-width:420px;margin:0 auto;background:linear-gradient(180deg,#131c30,#1c2a45);border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,0.1);">
      <div style="padding:36px 28px 20px;text-align:center;">
        <div style="color:#eef2fb;font-size:13px;letter-spacing:2px;text-transform:uppercase;opacity:0.6;margin-bottom:4px;">${headerTitle}</div>
        <div>
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer" style="color:#ffffff;text-decoration:none;font-size:30px;font-style:italic;font-family:Georgia,serif;">Winter Ball</a>
        </div>
        <div style="color:#eef2fb;font-size:16px;margin-top:14px;">${greetingLine}</div>
      </div>
      <div style="padding:8px 20px 0;">${cards}</div>
      <div style="padding:16px 28px 32px;text-align:center;color:#9aa7c2;font-size:13px;line-height:1.7;">
        <div style="color:#eef2fb;font-size:15px;margin-bottom:6px;">30. Januar 2027 · 17:30 Uhr</div>
        Bitte den passenden QR-Code am Einlass für ${plural ? 'jede Person' : forPersonText} bereithalten (auch als PDF im Anhang).<br>
        ${receiptText} ebenfalls als PDF bei.
        
        <div style="margin:24px 0 8px;text-align:center;">
          <a href="https://winterball27.de" target="_blank" rel="noopener noreferrer" 
             style="background:#8fb4ff;background:linear-gradient(135deg,#8fb4ff,#c2d8ff);color:#0a0e1a;padding:13px 30px;border-radius:100px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;letter-spacing:0.3px;box-shadow:0 6px 20px rgba(143,180,255,0.35);">
            winterball27.de besuchen &rarr;
          </a>
        </div>

        ${noCancelHtml(plural, formal)}
        ${signoffHtml(plural, formal)}
        ${wrongRecipientHtml(formal)}
      </div>
    </div>
  </div>`;
}

function buildOrderEmailText({ ordererName, attendees, formal, greeting }) {
  const plural = attendees.length > 1;
  const ticketsText = plural ? `Ihre ${attendees.length} Tickets` : 'Dein Ticket';
  const greetingLine = greeting
    ? greeting
    : (formal ? `Guten Tag ${ordererName},` : `Hallo ${ordererName},`);
  const forPersonText = formal ? 'Sie' : 'dich';
  const receiptText = formal ? 'Ihre Quittung liegt' : (plural ? 'Eure Quittung liegt' : 'Deine Quittung liegt');

  return `WINTER BALL — ${plural ? 'Tickets' : 'Ticket'}

${greetingLine}

${ticketsText} mit QR-Code ${plural ? 'liegen' : 'liegt'} dieser Mail als PDF bei. Bitte den passenden Code
am Einlass für ${plural ? 'jede Person' : forPersonText} bereithalten. ${receiptText} ebenfalls als PDF bei.

Website: https://winterball27.de

30. Januar 2027 · 17:30 Uhr
${noCancelText(plural, formal)}
${signoffText(plural, formal)}
${wrongRecipientText(formal)}`;
}

// ---------- Planungshub: Mitglieder, Auth & Firestore-CRUD ----------

const DEFAULT_PLANUNG_MEMBERS = [
  { firstName: "Luca", lastName: "Behnert", email: "behnertlu2019@gymwilsdruff.lernsax.de" },
  { firstName: "Lisa", lastName: "Böhmer", email: "boehmerli2019@gymwilsdruff.lernsax.de" },
  { firstName: "Kian", lastName: "Clauß", email: "clausski2019@gymwilsdruff.lernsax.de" },
  { firstName: "Paulina", lastName: "Dornig", email: "dornigpa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Julia", lastName: "Finsterbusch", email: "finsterbuschju2019@gymwilsdruff.lernsax.de" },
  { firstName: "Franziska", lastName: "Freese", email: "freesefr2019@gymwilsdruff.lernsax.de" },
  { firstName: "Isabella", lastName: "Fuchs", email: "fuchsis2019@gymwilsdruff.lernsax.de" },
  { firstName: "Nele", lastName: "Grimmer", email: "grimmerne2019@gymwilsdruff.lernsax.de" },
  { firstName: "Elisabeth Marie", lastName: "Grünberg", email: "gruenbergel2019@gymwilsdruff.lernsax.de" },
  { firstName: "Mary", lastName: "Guhlke", email: "guhlkema2019@gymwilsdruff.lernsax.de" },
  { firstName: "Elenor", lastName: "Heinrich", email: "heinrichel2019@gymwilsdruff.lernsax.de" },
  { firstName: "Anton", lastName: "Herold", email: "heroldan2019@gymwilsdruff.lernsax.de" },
  { firstName: "Mia", lastName: "Heß", email: "hessmi2019@gymwilsdruff.lernsax.de" },
  { firstName: "Rudi", lastName: "Hitschfeld", email: "hitschfeldru2019@gymwilsdruff.lernsax.de" },
  { firstName: "Oskar", lastName: "Jehmlich", email: "jehmlichos2019@gymwilsdruff.lernsax.de" },
  { firstName: "Hans-Peter", lastName: "Kaiser", email: "kaiserha2019@gymwilsdruff.lernsax.de" },
  { firstName: "Melissa", lastName: "Kellner", email: "kellnerme2019@gymwilsdruff.lernsax.de" },
  { firstName: "Lenny", lastName: "Köllner", email: "koellnerle2019@gymwilsdruff.lernsax.de" },
  { firstName: "Pauline", lastName: "Kohl", email: "kohlpa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Noah", lastName: "Krause", email: "krauseno2019@gymwilsdruff.lernsax.de" },
  { firstName: "Moritz", lastName: "Krauß", email: "kraussmo2019@gymwilsdruff.lernsax.de" },
  { firstName: "Erik", lastName: "Kühnemund", email: "kuehnemunder2019@gymwilsdruff.lernsax.de" },
  { firstName: "Jeremy", lastName: "Kunzmann", email: "kunzmannje2019@gymwilsdruff.lernsax.de" },
  { firstName: "Carolin", lastName: "Leipner", email: "leipnerca2019@gymwilsdruff.lernsax.de" },
  { firstName: "Jason", lastName: "Mazur", email: "mazurja2019@gymwilsdruff.lernsax.de" },
  { firstName: "Leonie", lastName: "Meirowski", email: "meirowskile2019@gymwilsdruff.lernsax.de" },
  { firstName: "Marie-Theres", lastName: "Moldenhauer", email: "moldenhauerma2019@gymwilsdruff.lernsax.de" },
  { firstName: "Marielle", lastName: "Morgenstern", email: "morgensternma2019@gymwilsdruff.lernsax.de" },
  { firstName: "Isabel", lastName: "Naumann", email: "naumannis2019@gymwilsdruff.lernsax.de" },
  { firstName: "Carlo", lastName: "Pöthig", email: "poethigca2019@gymwilsdruff.lernsax.de" },
  { firstName: "Johanna", lastName: "Preuß", email: "preussjo2019@gymwilsdruff.lernsax.de" },
  { firstName: "Till", lastName: "Schober", email: "schoberti2019@gymwilsdruff.lernsax.de" },
  { firstName: "Hannah", lastName: "Seifert", email: "seifertha2019@gymwilsdruff.lernsax.de" },
  { firstName: "Aaron", lastName: "Siegmund", email: "siegmundaa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Charlotte", lastName: "Sitar", email: "sitarch2019@gymwilsdruff.lernsax.de" },
  { firstName: "Olivia", lastName: "Sparmann", email: "sparmannol2019@gymwilsdruff.lernsax.de" },
  { firstName: "Johann", lastName: "Stemmler", email: "stemmlerjo2019@gymwilsdruff.lernsax.de" },
  { firstName: "Luise", lastName: "Tanfeld", email: "tanfeldlu2019@gymwilsdruff.lernsax.de" },
  { firstName: "Sarah", lastName: "Thomas", email: "thomassa2019@gymwilsdruff.lernsax.de" },
  { firstName: "Cajus", lastName: "Thümmler", email: "thuemmlerca2019@gymwilsdruff.lernsax.de" },
  { firstName: "Amy", lastName: "Tränkner", email: "traenkneram2019@gymwilsdruff.lernsax.de" },
  { firstName: "Stefan", lastName: "Urban", email: "urbanst2019@gymwilsdruff.lernsax.de" },
  { firstName: "Janina", lastName: "Wache", email: "wacheja2019@gymwilsdruff.lernsax.de" },
  { firstName: "Carlo", lastName: "Wagner", email: "wagnerca2019@gymwilsdruff.lernsax.de" },
];

const planungLoginAttempts = new Map();

function checkPlanungRateLimit(clientKey) {
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entry = planungLoginAttempts.get(clientKey);
  if (!entry || (now - entry.firstAt) > windowMs) {
    return 0;
  }
  if (entry.count >= 12) {
    return Math.max(1, Math.ceil((windowMs - (now - entry.firstAt)) / 1000));
  }
  return 0;
}

function recordPlanungFailure(clientKey) {
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entry = planungLoginAttempts.get(clientKey);
  if (!entry || (now - entry.firstAt) > windowMs) {
    planungLoginAttempts.set(clientKey, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

function clearPlanungFailures(clientKey) {
  planungLoginAttempts.delete(clientKey);
}

function timingSafeEqualStr(a, b) {
  const strA = String(a || "");
  const strB = String(b || "");
  const maxLen = Math.max(strA.length, strB.length, 1);
  let diff = strA.length ^ strB.length;
  for (let i = 0; i < maxLen; i++) {
    const cA = i < strA.length ? strA.charCodeAt(i) : 0;
    const cB = i < strB.length ? strB.charCodeAt(i) : 0;
    diff |= (cA ^ cB);
  }
  return diff === 0;
}

function base64UrlDecode(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getPlanungHmacKey(env) {
  const seed = String(env?.PLANUNG_SESSION_SECRET || "") || `${String(env?.PLANUNG_ACCESS_CODE || "")}:${String(env?.FIREBASE_SERVICE_ACCOUNT || "").slice(0, 64)}`;
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(seed),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signPlanungToken(env) {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = 30 * 24 * 3600;
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadB64 = base64UrlEncode(JSON.stringify({ scope: "planung", iat: nowSec, exp: nowSec + ttl }));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await getPlanungHmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return { token: `${signingInput}.${base64UrlEncode(sig)}`, expiresInSec: ttl };
}

async function requirePlanungAuth(request, env) {
  const configuredCode = String(env?.PLANUNG_ACCESS_CODE || "").trim();
  if (!configuredCode) {
    throw new Error("Planungshub-Secret fehlt");
  }
  const authHeader = request.headers.get("Authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Nicht eingeloggt");
  const signingInput = `${parts[0]}.${parts[1]}`;
  const key = await getPlanungHmacKey(env);
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlDecode(parts[2]),
    new TextEncoder().encode(signingInput)
  );
  if (!ok) throw new Error("Ungültiger Token");
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
  if (payload?.scope !== "planung" || Number(payload?.exp || 0) < Math.floor(Date.now() / 1000)) {
    throw new Error("Sitzung abgelaufen");
  }
  return payload;
}

async function requireServiceAccountToken(env) {
  const token = await getGoogleAccessToken(env);
  if (!token) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT nicht konfiguriert");
  }
  return token;
}

async function firestoreListCollection(collectionName, accessToken) {
  const docs = [];
  let pageToken = "";
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${encodeURIComponent(collectionName)}`;
  for (let page = 0; page < 25; page++) {
    const url = pageToken ? `${baseUrl}?pageSize=300&pageToken=${encodeURIComponent(pageToken)}` : `${baseUrl}?pageSize=300`;
    const res = await fetch(url, { headers: { "Authorization": `Bearer ${accessToken}` } });
    if (!res.ok) {
      throw new Error(`Firestore list ${collectionName} Fehler (${res.status})`);
    }
    const data = await res.json();
    if (Array.isArray(data.documents)) {
      for (const doc of data.documents) {
        const parsed = parseFirestoreDoc(doc);
        if (parsed) docs.push(parsed);
      }
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return docs;
}

async function firestoreGetDoc(collectionName, docId, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, { headers: { "Authorization": `Bearer ${accessToken}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore get ${collectionName}/${docId} Fehler (${res.status})`);
  const rawDoc = await res.json();
  return { parsed: parseFirestoreDoc(rawDoc), updateTime: rawDoc.updateTime || null };
}

async function firestoreSaveDoc(collectionName, docId, dataObj, accessToken, updateTimePrecondition = null) {
  let url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  if (updateTimePrecondition) {
    url += `?currentDocument.updateTime=${encodeURIComponent(updateTimePrecondition)}`;
  }
  const cleanData = { ...dataObj };
  delete cleanData.id;
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toFirestoreFields(cleanData) }),
  });
  if (res.status === 409 || res.status === 412) {
    const conflictErr = new Error("CONCURRENT_UPDATE");
    conflictErr.isConflict = true;
    throw conflictErr;
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Firestore save ${collectionName}/${docId} Fehler (${res.status}): ${errText}`);
  }
  return parseFirestoreDoc(await res.json());
}

async function firestoreDeleteDoc(collectionName, docId, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: { "Authorization": `Bearer ${accessToken}` },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Firestore delete ${collectionName}/${docId} Fehler (${res.status})`);
  }
}

const PLANUNG_ADMIN_EMAILS = new Set([
  "admin@winterball27.de",
  "charlotte@winterball27.de",
  "gruenbergel2019@gymwilsdruff.lernsax.de",
  "lenny.koellner@gmail.com",
  "pauline@winterball27.de",
]);

const PLANUNG_ADMIN_UIDS = new Set([
  "ylF8dIY0PXgl9Zellmj5APIUTzn2",
]);

async function requirePlanungAdmin(request) {
  const rawHeader = request.headers.get("X-Admin-Token") || "";
  const idToken = rawHeader.startsWith("Bearer ") ? rawHeader.slice(7).trim() : rawHeader.trim();
  if (!idToken) {
    const err = new Error("Nur Admins dürfen Listen erstellen oder bearbeiten.");
    err.statusCode = 403;
    throw err;
  }
  await verifyFirebaseIdToken(idToken, FIREBASE_PROJECT_ID);
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    const err = new Error("Ungültiger Admin-Token.");
    err.statusCode = 403;
    throw err;
  }
  const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
  const email = String(claims?.email || "").trim().toLowerCase();
  const uid = String(claims?.user_id || claims?.sub || "").trim();
  if (!PLANUNG_ADMIN_EMAILS.has(email) && !PLANUNG_ADMIN_UIDS.has(uid)) {
    const err = new Error("Dieser Account hat keine Admin-Berechtigung.");
    err.statusCode = 403;
    throw err;
  }
  return { email, uid };
}

async function firestoreBatchWriteDocs(collectionName, entries, accessToken) {
  if (!entries || entries.length === 0) return;
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:commit`;
  for (let i = 0; i < entries.length; i += 400) {
    const chunk = entries.slice(i, i + 400);
    const writes = chunk.map(({ id, data }) => {
      const cleanData = { ...data };
      delete cleanData.id;
      return {
        update: {
          name: `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${collectionName}/${id}`,
          fields: toFirestoreFields(cleanData),
        },
      };
    });
    const res = await fetch(commitUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ writes }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Firestore batchWrite ${collectionName} Fehler (${res.status}): ${errText}`);
    }
  }
}

async function ensureDefaultPlanungMembers(accessToken) {
  const existing = await firestoreListCollection("planning_members", accessToken);
  const existingKeys = new Set();
  existing.forEach(m => {
    if (m.id) existingKeys.add(String(m.id).toLowerCase());
    if (m.email) existingKeys.add(String(m.email).toLowerCase());
    const fn = String(m.fullName || `${m.firstName || ""} ${m.lastName || ""}`.trim()).toLowerCase();
    if (fn) existingKeys.add(fn);
  });

  const nowIso = new Date().toISOString();
  const toCreate = [];
  for (let i = 0; i < DEFAULT_PLANUNG_MEMBERS.length; i++) {
    const m = DEFAULT_PLANUNG_MEMBERS[i];
    const id = String(m.email.split("@")[0] || `member_${i}`).replace(/[^a-z0-9_-]/gi, "_");
    const fullName = `${m.firstName} ${m.lastName}`.trim();
    if (
      existingKeys.has(id.toLowerCase()) ||
      existingKeys.has(m.email.toLowerCase()) ||
      existingKeys.has(fullName.toLowerCase())
    ) {
      continue;
    }
    toCreate.push({
      id,
      data: {
        firstName: m.firstName,
        lastName: m.lastName,
        fullName,
        email: m.email,
        createdAt: nowIso,
      },
    });
  }

  if (toCreate.length > 0) {
    await firestoreBatchWriteDocs("planning_members", toCreate, accessToken);
    return [...existing, ...toCreate.map(e => ({ id: e.id, ...e.data }))];
  }
  return existing;
}

function normalizeIsoDate(raw) {
  const s = String(raw || "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function formatDeDate(isoDate) {
  const d = normalizeIsoDate(isoDate);
  if (!d) return "gleichem Tag";
  const [y, m, day] = d.split("-");
  return `${day}.${m}.${y}`;
}

function normalizePlanTimeStr(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  const m = clean.match(/^(\d{1,2})(?::(\d{1,2}))?/);
  if (!m) return "";
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mm = Math.min(59, Math.max(0, Number(m[2] || 0)));
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function parsePlanTimeMins(raw) {
  const norm = normalizePlanTimeStr(raw);
  if (!norm) return null;
  const [h, m] = norm.split(":").map(Number);
  return h * 60 + m;
}

function getShiftIntervalAbs(dateStr, timeFrom, timeTo) {
  const s = parsePlanTimeMins(timeFrom);
  let e = parsePlanTimeMins(timeTo);
  if (s === null || e === null) return null;
  if (e <= s) e += 1440;
  const d = normalizeIsoDate(dateStr);
  const dayOffset = d ? Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400000) * 1440 : null;
  return {
    date: d,
    dayOffset,
    start: (dayOffset ?? 0) + s,
    end: (dayOffset ?? 0) + e,
  };
}

function isSamePlanMember(signup, memberId, memberName) {
  if (!signup) return false;
  if (memberId && signup.memberId && String(signup.memberId).trim() === memberId) return true;
  const sn = String(signup.name || "").trim().toLowerCase();
  const mn = String(memberName || "").trim().toLowerCase();
  return Boolean(sn && mn && sn === mn);
}

function findShiftConflictAcrossLists(allLists, targetList, targetSec, targetRow, memberId, memberName) {
  const candDate = normalizeIsoDate(targetSec?.day) || normalizeIsoDate(targetList?.eventDate);
  const candInt = getShiftIntervalAbs(candDate, targetRow?.timeFrom, targetRow?.timeTo);
  if (!candInt) return null;

  for (const list of (allLists || [])) {
    if (!list || list.type !== "shifts") continue;
    for (const sec of (Array.isArray(list.sections) ? list.sections : [])) {
      for (const row of (Array.isArray(sec.rows) ? sec.rows : [])) {
        if (list.id === targetList.id && sec.id === targetSec.id && row.id === targetRow.id) continue;
        const signups = Array.isArray(row.signups) ? row.signups : [];
        if (!signups.some(s => isSamePlanMember(s, memberId, memberName))) continue;

        const otherDate = normalizeIsoDate(sec?.day) || normalizeIsoDate(list?.eventDate);
        const otherInt = getShiftIntervalAbs(otherDate, row.timeFrom, row.timeTo);
        if (!otherInt) continue;

        const comparable = (candInt.dayOffset !== null && otherInt.dayOffset !== null) ||
          (candInt.dayOffset === null && otherInt.dayOffset === null && list.id === targetList.id);
        if (!comparable) continue;

        if (candInt.start < otherInt.end && otherInt.start < candInt.end) {
          return {
            listTitle: list.title || "Liste",
            task: row.task || "Dienst",
            timeFrom: row.timeFrom || "",
            timeTo: row.timeTo || "",
            date: candDate || otherDate || "",
          };
        }
      }
    }
  }
  return null;
}

function sanitizePlanningListPayload(raw = {}, existingCreatedAt = null) {
  const nowIso = new Date().toISOString();
  const id = String(raw.id || `list_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  const type = raw.type === "table" ? "table" : "shifts";
  const title = String(raw.title || "Unbenannte Liste").trim().slice(0, 140) || "Unbenannte Liste";
  const subtitle = String(raw.subtitle || "").trim().slice(0, 240);
  const eventDate = normalizeIsoDate(raw.eventDate);
  const createdBy = String(raw.createdBy || "Orga-Team").trim().slice(0, 100);
  const updatedBy = String(raw.updatedBy || createdBy).trim().slice(0, 100);

  const sectionsRaw = Array.isArray(raw.sections) ? raw.sections.slice(0, 25) : [];
  const sections = sectionsRaw.map((sec, sIdx) => ({
    id: String(sec?.id || `sec_${sIdx}_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64),
    heading: String(sec?.heading || "Abschnitt").trim().slice(0, 140),
    day: normalizeIsoDate(sec?.day),
    rows: (Array.isArray(sec?.rows) ? sec.rows.slice(0, 60) : []).map((r, rIdx) => {
      const maxPeople = Math.max(1, Math.min(50, Math.round(Number(r?.maxPeople || 1))));
      const signupsRaw = Array.isArray(r?.signups) ? r.signups.slice(0, 50) : [];
      const signups = signupsRaw
        .filter(s => s && String(s.name || "").trim())
        .map(s => ({
          memberId: String(s.memberId || "").trim().slice(0, 80),
          name: String(s.name || "").trim().slice(0, 120),
          email: String(s.email || "").trim().toLowerCase().slice(0, 254),
          signedAt: String(s.signedAt || nowIso).slice(0, 40),
        }));
      return {
        id: String(r?.id || `row_${rIdx}_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64),
        task: String(r?.task || "").trim().slice(0, 140),
        area: String(r?.area || "").trim().slice(0, 140),
        timeFrom: String(r?.timeFrom || "").trim().slice(0, 20),
        timeTo: String(r?.timeTo || "").trim().slice(0, 20),
        maxPeople,
        signups,
      };
    }),
  }));

  const columnsRaw = Array.isArray(raw.columns) ? raw.columns.slice(0, 12) : ["Aufgabe", "Zuständig", "Info / Menge", "Status"];
  const columns = columnsRaw.map(c => String(c || "").trim().slice(0, 80)).filter(Boolean);
  if (columns.length === 0) columns.push("Eintrag");

  const tableRowsRaw = Array.isArray(raw.tableRows) ? raw.tableRows.slice(0, 150) : [];
  const tableRows = tableRowsRaw.map((tr, idx) => ({
    id: String(tr?.id || `tr_${idx}_${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64),
    sectionHeading: String(tr?.sectionHeading || "").trim().slice(0, 140),
    cells: columns.map((_, cIdx) => String(Array.isArray(tr?.cells) ? (tr.cells[cIdx] ?? "") : "").slice(0, 300)),
  }));

  return {
    id,
    title,
    subtitle,
    eventDate,
    type,
    createdBy,
    updatedBy,
    createdAt: existingCreatedAt || String(raw.createdAt || nowIso).slice(0, 40),
    updatedAt: nowIso,
    sections,
    columns,
    tableRows,
  };
}

// ---------- Router ----------

export default {
  async fetch(request, env) {
    currentOrigin = request.headers.get("Origin");

    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/wallet-logo.png") {
      return new Response(base64ToUint8Array(WALLET_LOGO_PNG_BASE64), {
        headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
      });
    }
    if (request.method === "GET" && url.pathname === "/wallet-hero.jpg") {
      return new Response(base64ToUint8Array(WALLET_HERO_JPG_BASE64), {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
      });
    }

    // ---------- PLANUNGSHUB ROUTEN ----------
    if (url.pathname === "/planung/auth-status" && request.method === "GET") {
      const configured = Boolean(String(env?.PLANUNG_ACCESS_CODE || "").trim());
      return json({ configured, canSelfInitialize: false });
    }

    if (url.pathname === "/planung/login" && request.method === "POST") {
      try {
        const configuredCode = String(env?.PLANUNG_ACCESS_CODE || "").trim();
        if (!configuredCode) {
          return json({
            error: "Planungshub-Zugangscode ist im Cloudflare Worker noch nicht hinterlegt (Secret PLANUNG_ACCESS_CODE).",
            needsSecretSetup: true,
          }, 503);
        }

        const clientKey = request.headers.get("CF-Connecting-IP") || "unknown";
        const waitSec = checkPlanungRateLimit(clientKey);
        if (waitSec > 0) {
          return json({ error: `Zu viele Fehlversuche. Bitte warte ${waitSec} Sekunden.`, retryAfter: waitSec }, 429);
        }

        const payload = await request.json().catch(() => ({}));
        const submitted = String(payload?.code || "").trim();
        if (!submitted || !timingSafeEqualStr(submitted, configuredCode)) {
          recordPlanungFailure(clientKey);
          return json({ error: "Zugangscode ist falsch." }, 401);
        }

        clearPlanungFailures(clientKey);
        const session = await signPlanungToken(env);
        return json({ success: true, ...session });
      } catch (err) {
        console.error("planung/login error:", err);
        return json({ error: "Login fehlgeschlagen" }, 500);
      }
    }

    if (url.pathname === "/planung/admin-verify" && request.method === "GET") {
      try {
        await requirePlanungAuth(request, env);
        const adminInfo = await requirePlanungAdmin(request);
        return json({ isAdmin: true, email: adminInfo.email });
      } catch (err) {
        return json({ isAdmin: false, error: err?.message || "Keine Admin-Berechtigung" }, err?.statusCode || 403);
      }
    }

    if (url.pathname === "/planung/bootstrap" && request.method === "GET") {
      try {
        await requirePlanungAuth(request, env);
        const accessToken = await requireServiceAccountToken(env);

        const [rawMembers, rawLists] = await Promise.all([
          ensureDefaultPlanungMembers(accessToken),
          firestoreListCollection("planning_lists", accessToken),
        ]);

        // Nur Namen zurückgeben (keine LernSax-E-Mail-Adressen an Clients)
        const members = rawMembers.map(m => ({
          id: m.id,
          firstName: m.firstName || "",
          lastName: m.lastName || "",
          fullName: m.fullName || `${m.firstName || ""} ${m.lastName || ""}`.trim(),
          createdAt: m.createdAt || "",
        }));

        const lists = rawLists.map(l => ({
          ...l,
          sections: Array.isArray(l.sections)
            ? l.sections.map(sec => ({
                ...sec,
                rows: Array.isArray(sec.rows)
                  ? sec.rows.map(r => ({
                      ...r,
                      signups: Array.isArray(r.signups)
                        ? r.signups.map(s => ({
                            memberId: s.memberId || "",
                            name: s.name || "",
                            signedAt: s.signedAt || "",
                          }))
                        : [],
                    }))
                  : [],
              }))
            : [],
        }));

        members.sort((a, b) => String(a.lastName || "").localeCompare(String(b.lastName || ""), "de", { sensitivity: "base" }) || String(a.firstName || "").localeCompare(String(b.firstName || ""), "de", { sensitivity: "base" }));
        lists.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

        return json({
          members,
          lists,
          generatedAt: new Date().toISOString(),
        });
      } catch (err) {
        console.error("planung/bootstrap error:", err);
        const msg = err?.message || "";
        const status = (msg.includes("eingeloggt") || msg.includes("Token") || msg.includes("Sitzung")) ? 401 : 500;
        return json({ error: status === 401 ? "Sitzung abgelaufen — bitte neu anmelden." : (msg || "Fehler beim Laden") }, status);
      }
    }

    if (url.pathname === "/planung/lists/save" && request.method === "POST") {
      try {
        await requirePlanungAuth(request, env);
        await requirePlanungAdmin(request);
        const accessToken = await requireServiceAccountToken(env);
        const payload = await request.json();

        let existingCreatedAt = null;
        if (payload?.id) {
          const cleanId = String(payload.id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
          if (cleanId) {
            const existing = await firestoreGetDoc("planning_lists", cleanId, accessToken);
            if (existing?.parsed?.createdAt) existingCreatedAt = existing.parsed.createdAt;
          }
        }

        const listDoc = sanitizePlanningListPayload(payload, existingCreatedAt);
        const saved = await firestoreSaveDoc("planning_lists", listDoc.id, listDoc, accessToken);
        return json({ success: true, list: saved });
      } catch (err) {
        console.error("planung/lists/save error:", err);
        const msg = err?.message || "";
        const status = err?.statusCode || ((msg.includes("eingeloggt") || msg.includes("Token") || msg.includes("Sitzung")) ? 401 : 500);
        return json({ error: msg || "Liste konnte nicht gespeichert werden" }, status);
      }
    }

    if (url.pathname === "/planung/lists/delete" && request.method === "POST") {
      try {
        await requirePlanungAuth(request, env);
        await requirePlanungAdmin(request);
        const accessToken = await requireServiceAccountToken(env);
        const payload = await request.json();
        const listId = String(payload?.listId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (!listId) return json({ error: "Fehlende Listen-ID" }, 400);
        await firestoreDeleteDoc("planning_lists", listId, accessToken);
        return json({ success: true });
      } catch (err) {
        console.error("planung/lists/delete error:", err);
        const msg = err?.message || "";
        const status = err?.statusCode || ((msg.includes("eingeloggt") || msg.includes("Token") || msg.includes("Sitzung")) ? 401 : 500);
        return json({ error: msg || "Löschen fehlgeschlagen" }, status);
      }
    }

    if (url.pathname === "/planung/shifts/signup" && request.method === "POST") {
      try {
        await requirePlanungAuth(request, env);
        const accessToken = await requireServiceAccountToken(env);
        const payload = await request.json();

        const listId = String(payload?.listId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const sectionId = String(payload?.sectionId || "").trim();
        const rowId = String(payload?.rowId || "").trim();
        const action = payload?.action === "leave" ? "leave" : "join";
        const memberName = String(payload?.member?.name || "").trim().slice(0, 120);
        const memberId = String(payload?.member?.id || "").trim().slice(0, 80);

        if (!listId || !sectionId || !rowId || !memberName) {
          return json({ error: "Ungültige Dienst-Angaben" }, 400);
        }

        for (let attempt = 0; attempt < 3; attempt++) {
          const existing = await firestoreGetDoc("planning_lists", listId, accessToken);
          if (!existing?.parsed) {
            return json({ error: "Liste nicht gefunden" }, 404);
          }

          const listData = existing.parsed;
          const sections = Array.isArray(listData.sections) ? listData.sections : [];
          const sec = sections.find(s => s.id === sectionId);
          const row = sec && Array.isArray(sec.rows) ? sec.rows.find(r => r.id === rowId) : null;
          if (!row) {
            return json({ error: "Dienst-Zeile nicht gefunden" }, 404);
          }

          const signups = Array.isArray(row.signups) ? [...row.signups] : [];
          const matchIdx = signups.findIndex(s =>
            (memberId && s.memberId && s.memberId === memberId) ||
            (String(s.name || "").trim().toLowerCase() === memberName.toLowerCase())
          );

          if (action === "join") {
            if (matchIdx !== -1) {
              return json({ success: true, list: listData, alreadySignedUp: true });
            }
            const maxP = Math.max(1, Number(row.maxPeople || 1));
            if (signups.length >= maxP) {
              return json({ error: `Dieser Dienst ist bereits voll (${signups.length}/${maxP} Personen).` }, 409);
            }
            const allLists = await firestoreListCollection("planning_lists", accessToken);
            const conflict = findShiftConflictAcrossLists(allLists, listData, sec, row, memberId, memberName);
            if (conflict) {
              return json({
                error: `Zeit-Überschneidung am ${formatDeDate(conflict.date)}: ${memberName} ist bereits von ${conflict.timeFrom}–${conflict.timeTo} Uhr bei „${conflict.task}“ (${conflict.listTitle}) eingetragen.`,
                conflict,
              }, 409);
            }
            signups.push({
              memberId,
              name: memberName,
              signedAt: new Date().toISOString(),
            });
          } else {
            if (matchIdx === -1) {
              return json({ success: true, list: listData });
            }
            signups.splice(matchIdx, 1);
          }

          row.signups = signups;
          listData.updatedAt = new Date().toISOString();
          listData.updatedBy = memberName;

          try {
            const saved = await firestoreSaveDoc("planning_lists", listId, listData, accessToken, existing.updateTime);
            return json({ success: true, list: saved });
          } catch (saveErr) {
            if (saveErr?.isConflict && attempt < 2) continue;
            throw saveErr;
          }
        }

        return json({ error: "Gleichzeitige Änderung — bitte kurz erneut klicken." }, 409);
      } catch (err) {
        console.error("planung/shifts/signup error:", err);
        const msg = err?.message || "";
        const status = (msg.includes("eingeloggt") || msg.includes("Token") || msg.includes("Sitzung")) ? 401 : 500;
        return json({ error: msg || "Eintragung fehlgeschlagen" }, status);
      }
    }

    if (url.pathname === "/planung/members/save" && request.method === "POST") {
      try {
        await requirePlanungAuth(request, env);
        await requirePlanungAdmin(request);
        const accessToken = await requireServiceAccountToken(env);
        const payload = await request.json();

        const firstName = String(payload?.firstName || "").trim().slice(0, 80);
        const lastName = String(payload?.lastName || "").trim().slice(0, 80);
        if (!firstName || !lastName) {
          return json({ error: "Vorname und Nachname sind erforderlich." }, 400);
        }
        const id = String(payload?.id || `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
          .replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

        const memberData = {
          firstName,
          lastName,
          fullName: `${firstName} ${lastName}`.trim(),
          createdAt: String(payload?.createdAt || new Date().toISOString()).slice(0, 40),
        };
        const saved = await firestoreSaveDoc("planning_members", id, memberData, accessToken);
        return json({ success: true, member: saved });
      } catch (err) {
        console.error("planung/members/save error:", err);
        const msg = err?.message || "";
        const status = err?.statusCode || ((msg.includes("eingeloggt") || msg.includes("Token") || msg.includes("Sitzung")) ? 401 : 500);
        return json({ error: msg || "Mitglied konnte nicht gespeichert werden" }, status);
      }
    }

    if (url.pathname === "/planung/members/delete" && request.method === "POST") {
      try {
        await requirePlanungAuth(request, env);
        await requirePlanungAdmin(request);
        const accessToken = await requireServiceAccountToken(env);
        const payload = await request.json();
        const memberId = String(payload?.memberId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (!memberId) return json({ error: "Fehlende Mitglieder-ID" }, 400);
        await firestoreDeleteDoc("planning_members", memberId, accessToken);
        return json({ success: true });
      } catch (err) {
        console.error("planung/members/delete error:", err);
        const msg = err?.message || "";
        const status = err?.statusCode || ((msg.includes("eingeloggt") || msg.includes("Token") || msg.includes("Sitzung")) ? 401 : 500);
        return json({ error: msg || "Löschen fehlgeschlagen" }, status);
      }
    }

    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: corsHeaders() });

    // 1. ANMELDE-BESTÄTIGUNG
    if (url.pathname === "/send-confirmation") {
      try {
        const payload = await request.json();
        const name = String(payload?.name || "").trim().slice(0, 120);
        const email = String(payload?.email || "").trim().toLowerCase();
        const rawAttendees = Array.isArray(payload?.attendeeNames) ? payload.attendeeNames : [];
        const attendeeNames = rawAttendees.slice(0, 15).map(n => String(n || "").trim().slice(0, 120)).filter(Boolean);
        const useLernSax = Boolean(payload?.useLernSax);
        const greeting = payload?.greeting ? String(payload.greeting).trim().slice(0, 160) : "";

        if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || attendeeNames.length === 0) {
          return json({ error: "Ungültige oder fehlende Felder" }, 400);
        }

        const retryAfter = await checkAndSetEmailCooldown("send-confirmation", email, 60);
        if (retryAfter > 0) {
          return json({ error: `Bitte warte ${retryAfter} Sekunden vor einem erneuten Versand.` }, 429);
        }

        const formal = isFormalSalutation(payload);
        const subject = "✨ Anmeldung zum Winter Ball eingegangen ✨";
        const html = buildConfirmationEmailHtml({ name, attendeeNames, formal, greeting });
        const text = buildConfirmationEmailText({ name, attendeeNames, formal, greeting });

        if (useLernSax) {
          try {
            await sendViaLernSax(env, { to: email, subject, text, html, attachments: [] });
            return json({ success: true, via: "lernsax" });
          } catch (smtpErr) {
            console.error("LernSax-Versand fehlgeschlagen, weiche auf Brevo aus:", smtpErr);
          }
        }

        const sender = parseSender(env.SENDER_EMAIL);
        const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            sender,
            to: [{ email }],
            subject,
            htmlContent: html,
            textContent: text,
          }),
        });

        if (!brevoRes.ok) {
          const errMsg = await describeBrevoError(brevoRes);
          return json({ error: errMsg }, 502);
        }
        return json({ success: true, via: "brevo" });
      } catch (err) {
        console.error(err);
        return json({ error: "Serverfehler" }, 500);
      }
    }

    // 1x. KONTAKTFORMULAR E-MAIL VERSAND
    if (url.pathname === "/send-contact" || url.pathname === "/contact") {
      try {
        const payload = await request.json();
        const name = String(payload?.name || "").trim().slice(0, 150);
        const email = String(payload?.email || "").trim().toLowerCase();
        const subject = String(payload?.subject || "Allgemeine Anfrage").trim().slice(0, 200);
        const message = String(payload?.message || "").trim().slice(0, 5000);

        if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !message) {
          return json({ error: "Ungültige oder unvollständige Eingaben." }, 400);
        }

        const sender = parseSender(env.SENDER_EMAIL || "Winter Ball <info@winterball27.de>");
        const adminHtml = buildContactAdminEmailHtml({ name, email, subject, message });
        const senderHtml = buildContactSenderConfirmationHtml({ name, subject, message });

        // 1. E-Mail an das Organisationsteam / Admin senden
        const adminDestEmail = (env.ADMIN_NOTIFICATION_EMAIL || "info@winterball27.de").trim();
        await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            sender,
            to: [{ email: adminDestEmail, name: "Winterball Team" }],
            replyTo: { email, name },
            subject: `[Winterball Anfrage] ${subject} - ${name}`,
            htmlContent: adminHtml,
            textContent: `Neue Nachricht von ${name} (${email}):\n\nBetreff: ${subject}\n\n${message}`
          })
        }).catch(err => console.error("Team-Mail Fehler:", err));

        // 2. Bestätigung an den Absender
        const userRes = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            sender,
            to: [{ email, name }],
            subject: `Deine Anfrage beim Winterball-Team: ${subject}`,
            htmlContent: senderHtml,
            textContent: `Hallo ${name},\n\nvielen Dank für deine Nachricht an das Winterball-Team zum Thema "${subject}". Wir melden uns so schnell wie möglich bei dir!\n\nDeine Nachricht:\n${message}\n\nWinter Ball 2027\nhttps://winterball27.de`
          })
        });

        if (!userRes.ok) {
          const errMsg = await describeBrevoError(userRes);
          console.warn("User-Mail Brevo-Antwort:", errMsg);
        }

        return json({ success: true });
      } catch (err) {
        console.error("send-contact error:", err);
        return json({ error: "Fehler beim E-Mail-Versand" }, 500);
      }
    }

    // 1a. E-MAIL-DUPLIKATPRÜFUNG FÜR DAS ANMELDEFORMULAR (gibt ausschließlich { exists } zurück)
    if (url.pathname === "/check-email") {
      try {
        const payload = await request.json();
        const email = String(payload?.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
          return json({ error: "Ungültige E-Mail-Adresse." }, 400);
        }
        const reg = await lookupRegistrationByEmail(email, env);
        return json({ exists: Boolean(reg) });
      } catch (err) {
        console.error("check-email error:", err);
        return json({ error: "Prüfung fehlgeschlagen" }, 500);
      }
    }

    // 1b. DSGVO-KONFORMER ANMELDESTATUS-CHECK ("Bin ich schon angemeldet?")
    // Antwortet immer neutral { success: true }, damit fremde E-Mail-Adressen nicht ausgespäht werden können.
    if (url.pathname === "/check-status") {
      try {
        const payload = await request.json();
        const email = String(payload?.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
          return json({ error: "Bitte gib eine gültige E-Mail-Adresse ein." }, 400);
        }

        const retryAfter = await checkAndSetStatusCooldown(email);
        if (retryAfter > 0) {
          return json({
            error: `Für diese E-Mail-Adresse wurde gerade erst eine Anfrage gesendet. Bitte warte noch ${retryAfter} Sekunden und schau auch im Spam-Ordner nach.`,
            retryAfter,
          }, 429);
        }

        const reg = await lookupRegistrationByEmail(email, env);
        if (!reg) {
          return json({ success: true });
        }

        const formal = reg.salutation.toLowerCase() === "sie";
        const companionNames = reg.companions.map(c => String(c?.name || "").trim()).filter(Boolean);
        const subject = formal
          ? "✨ Ihr Anmeldestatus für den Winter Ball ✨"
          : "✨ Dein Anmeldestatus für den Winter Ball ✨";
        const html = buildStatusEmailHtml({
          name: reg.name || "Gast",
          companionNames,
          paid: reg.paid,
          formal,
        });
        const text = buildStatusEmailText({
          name: reg.name || "Gast",
          companionNames,
          paid: reg.paid,
          formal,
        });

        const domain = email.split("@")[1] || "";
        const isLernSax = domain === "lernsax.de" || domain.endsWith(".lernsax.de");
        let useLernSax = false;
        if (isLernSax) {
          const threshold = await lookupLernSaxThreshold(env);
          const clMatch = String(reg.schoolClass || "").match(/(\d+)/);
          const classGrade = clMatch ? parseInt(clMatch[1], 10) : null;
          const effectiveGrade = classGrade || gradeFromEmail(email);
          useLernSax = !!(threshold && effectiveGrade !== null && effectiveGrade <= threshold);
        }

        if (useLernSax) {
          try {
            await sendViaLernSax(env, { to: email, subject, text, html, attachments: [] });
            return json({ success: true });
          } catch (smtpErr) {
            console.error("Status-Mail über LernSax fehlgeschlagen, weiche auf Brevo aus:", smtpErr);
          }
        }

        const sender = parseSender(env.SENDER_EMAIL);
        const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            sender,
            to: [{ email }],
            subject,
            htmlContent: html,
            textContent: text,
          }),
        });

        if (!brevoRes.ok) {
          const errMsg = await describeBrevoError(brevoRes);
          return json({ error: errMsg }, 502);
        }

        return json({ success: true });
      } catch (err) {
        console.error("check-status error:", err);
        return json({ error: "Serverfehler" }, 500);
      }
    }

    // 2. TICKETS-PDF DOWNLOAD
    if (url.pathname === "/generate-pdf") {
      try {
        await requireAdmin(request);
        const { attendees } = await request.json();
        if (!Array.isArray(attendees) || attendees.length === 0) {
          return json({ error: "Fehlende Felder" }, 400);
        }
        const pdfBytes = await buildTicketsPdf(attendees);
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            ...corsHeaders(),
            "Content-Type": "application/pdf",
            "Content-Disposition": 'attachment; filename="Winterball-Tickets.pdf"',
          },
        });
      } catch (err) {
        console.error(err);
        const status = err.message.includes("Token") || err.message.includes("Login") ? 401 : 500;
        return json({ error: status === 401 ? "Nicht eingeloggt" : "PDF-Erstellung fehlgeschlagen" }, status);
      }
    }

    // 3. QUITTUNG-PDF DOWNLOAD
    if (url.pathname === "/generate-invoice") {
      try {
        await requireAdmin(request);
        const payload = await request.json();
        const { ordererName, attendees, donation, donationAmount } = payload;
        if (!ordererName || !Array.isArray(attendees) || attendees.length === 0) {
          return json({ error: "Fehlende Felder" }, 400);
        }
        const effectiveDonation = Number(donation || donationAmount || 0);
        const invoiceBytes = await buildInvoicePdf({ ordererName, attendees, donation: effectiveDonation });
        return new Response(invoiceBytes, {
          status: 200,
          headers: {
            ...corsHeaders(),
            "Content-Type": "application/pdf",
            "Content-Disposition": 'attachment; filename="Winterball-Quittung.pdf"',
          },
        });
      } catch (err) {
        console.error(err);
        const status = err.message.includes("Token") || err.message.includes("Login") ? 401 : 500;
        return json({ error: status === 401 ? "Nicht eingeloggt" : "Quittung konnte nicht erstellt werden" }, status);
      }
    }

    // 4. TICKET-MAIL VERSAND (NACH BEZAHLUNG)
    if (url.pathname === "/send-tickets") {
      try {
        await requireAdmin(request);
        const payload = await request.json();
        const { email, ordererName, attendees, useLernSax, greeting, donation, donationAmount } = payload;
        if (!email || !ordererName || !Array.isArray(attendees) || attendees.length === 0) {
          return json({ error: "Fehlende Felder" }, 400);
        }

        const formal = isFormalSalutation(payload);
        const plural = attendees.length > 1;

        const effectiveDonation = Number(donation || donationAmount || 0);

        const pdfBytes = await buildTicketsPdf(attendees);
        const pdfBase64 = uint8ToBase64(pdfBytes);
        const invoiceBytes = await buildInvoicePdf({ ordererName, attendees, donation: effectiveDonation });
        const invoiceBase64 = uint8ToBase64(invoiceBytes);

        const subject = formal
          ? (plural ? `✨ Ihre ${attendees.length} Tickets für den Winter Ball ✨` : "✨ Ihr Ticket für den Winter Ball ✨")
          : (plural ? `✨ Eure ${attendees.length} Tickets für den Winter Ball ✨` : "✨ Dein Ticket für den Winter Ball ✨");

        const html = await buildOrderEmailHtml({ ordererName, attendees, formal, greeting }, env);
        const text = buildOrderEmailText({ ordererName, attendees, formal, greeting });
        const attachments = [
          { filename: "Winterball-Tickets.pdf", content: pdfBase64 },
          { filename: "Winterball-Quittung.pdf", content: invoiceBase64 },
        ];

        if (useLernSax) {
          try {
            await sendViaLernSax(env, { to: email, subject, text, html, attachments });
            return json({ success: true, via: "lernsax" });
          } catch (smtpErr) {
            console.error("LernSax-Versand fehlgeschlagen, weiche auf Brevo aus:", smtpErr);
          }
        }

        const sender = parseSender(env.SENDER_EMAIL);
        const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            sender,
            to: [{ email }],
            subject,
            htmlContent: html,
            textContent: text,
            attachment: attachments.map(a => ({ name: a.filename, content: a.content })),
          }),
        });

        if (!brevoRes.ok) {
          const errMsg = await describeBrevoError(brevoRes);
          return json({ error: errMsg }, 502);
        }
        return json({ success: true, via: "brevo" });
      } catch (err) {
        console.error(err);
        const status = err.message.includes("Token") || err.message.includes("Login") ? 401 : 500;
        return json({ error: status === 401 ? "Nicht eingeloggt" : "Serverfehler: " + (err.message || "") }, status);
      }
    }

    // 5. INDIVIDUELLE ZAHLUNGSERINNERUNG / ADMIN-MAIL (AUSSCHLIESSLICH ÜBER BREVO)
    if (url.pathname === "/send-reminder") {
      try {
        await requireAdmin(request);
        const authHeader = request.headers.get("Authorization") || "";
        const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const tokenParts = idToken.split(".");
        if (tokenParts.length !== 3) {
          return json({ error: "Ungültiger Login-Token" }, 401);
        }
        const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(tokenParts[1])));
        const adminEmail = String(claims?.email || "").trim().toLowerCase();
        const adminUid = String(claims?.user_id || claims?.sub || "").trim();
        if (!PLANUNG_ADMIN_EMAILS.has(adminEmail) && !PLANUNG_ADMIN_UIDS.has(adminUid)) {
          return json({ error: "Keine Admin-Berechtigung" }, 403);
        }

        const payload = await request.json();
        const email = String(payload?.email || "").trim().toLowerCase();
        const name = String(payload?.name || "Gast").trim().slice(0, 150) || "Gast";
        const firstName = String(payload?.firstName || name.split(/\s+/)[0] || name).trim().slice(0, 80) || name;
        const rawSubject = String(payload?.subject || "").trim().slice(0, 200);
        const rawMessage = String(payload?.message || "").trim().slice(0, 5000);
        const badgeLabel = String(payload?.badgeLabel || "Zahlungserinnerung").trim().slice(0, 60) || "Zahlungserinnerung";
        const statusBadgeText = String(payload?.statusBadgeText || "Zahlung noch offen").trim().slice(0, 60);
        const ticketCount = Math.max(1, Math.min(50, Number(payload?.ticketCount || 1) || 1));
        const dueAmount = String(payload?.dueAmount || "").trim().slice(0, 40) || "offen";
        const unpaidNames = String(payload?.unpaidNames || name).trim().slice(0, 400) || name;
        const includeGreeting = payload?.includeGreeting !== false;
        const showStatusBadge = payload?.showStatusBadge !== false;

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
          return json({ error: "Ungültige Empfänger-E-Mail-Adresse" }, 400);
        }
        if (!rawSubject || !rawMessage) {
          return json({ error: "Betreff und Nachrichtentext dürfen nicht leer sein" }, 400);
        }

        const formal = isFormalSalutation(payload);
        const plural = typeof payload?.plural === "boolean" ? payload.plural : ticketCount > 1;
        const placeholderVars = {
          name,
          firstName,
          ticketCount,
          ticketsLabel: `${ticketCount} ${ticketCount === 1 ? "Ticket" : "Tickets"}`,
          dueAmount,
          unpaidNames,
        };

        const subject = applyReminderPlaceholders(rawSubject, placeholderVars).slice(0, 200);
        const message = applyReminderPlaceholders(rawMessage, placeholderVars).slice(0, 6000);

        const html = buildCustomReminderEmailHtml({
          name,
          badgeLabel,
          message,
          formal,
          plural,
          includeGreeting,
          showStatusBadge,
          statusBadgeText,
        });
        const text = buildCustomReminderEmailText({
          name,
          badgeLabel,
          message,
          formal,
          plural,
          includeGreeting,
          showStatusBadge,
          statusBadgeText,
        });

        const sender = parseSender(env.SENDER_EMAIL || "Winter Ball <info@winterball27.de>");
        const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: {
            "api-key": env.BREVO_API_KEY,
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body: JSON.stringify({
            sender,
            to: [{ email, name }],
            subject,
            htmlContent: html,
            textContent: text,
          }),
        });

        if (!brevoRes.ok) {
          const errMsg = await describeBrevoError(brevoRes);
          return json({ error: errMsg }, brevoRes.status === 429 ? 429 : 502);
        }

        return json({ success: true, via: "brevo" });
      } catch (err) {
        console.error("send-reminder error:", err);
        const msg = String(err?.message || "");
        const status = msg.includes("Token") || msg.includes("Login") ? 401 : 500;
        return json({ error: status === 401 ? "Nicht eingeloggt" : ("Serverfehler: " + msg) }, status);
      }
    }

    return new Response("Not found", { status: 404, headers: corsHeaders() });
  },
};
