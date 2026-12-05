// Customer and internal mail through the Email Service binding (env.EMAIL, `send_email` in wrangler.toml).
//
// Route: POST /mail/send (box-only, Ed25519-signed with MAIL_PUBKEY; see handleMail in handler.js).
// There is NO free-text mail API. The caller picks a `kind` and sends only structured fields; this
// file owns every word of every mail, the sender and the Reply-To:
//   From      "SolWhale Labs" <support@solwhalelabs.com>   (also locked by allowed_sender_addresses)
//   Reply-To  support@solwhalelabs.com
//   To        the one customer address, or hello@solwhalelabs.com for the internal kind
//   No CC, no BCC, no marketing, never from any other address.
//
// Kinds:
//   cc_payment_received  customer   Contract Check paid: "payment received, we will start your check"
//   report_delivered     customer   the written report, one attachment
//   internal_cc_paid     internal   to hello@ only: a Contract Check order was paid
// Each (kind, order_id, seq) is sent once: a KV marker is claimed before the send and released if the
// send fails, so a retry is safe and a duplicate is refused with 409 already_sent.
import { ORDER_ID_RE } from "./config.js";

export const MAIL_FROM = Object.freeze({ email: "support@solwhalelabs.com", name: "SolWhale Labs" });
export const MAIL_REPLY_TO = "support@solwhalelabs.com";
export const INTERNAL_TO = "hello@solwhalelabs.com";
export const MAIL_KINDS = Object.freeze(["cc_payment_received", "report_delivered", "internal_cc_paid"]);
export const MAIL_MARKER_TTL = 90 * 24 * 3600;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_MAIL_BODY = 7 * 1024 * 1024;

const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
const CC_TIER_NAMES = Object.freeze({ cc_quick: "Quick", cc_standard: "Standard", cc_custom: "Custom" });
const DUE_LOCAL_RE = /^\d{1,2} [A-Z][a-z]{2,8} \d{4}, \d{2}:\d{2} Asia\/Nicosia \(UTC\+[23]\)$/;
const SAFE_LINE_RE = /^[A-Za-z0-9 .,:;()\/+%'’–—_-]{1,200}$/;          // one line, no control characters
const REPO_RE = /^[A-Za-z0-9 .,:;()\/+%@#?&=~_-]{1,200}$/;
const AMOUNT_RE = /^(\d{1,6}\.\d{2} USDC|\d{1,4}\.\d{9} SOL)$/;
const TX_RE = /^([1-9A-HJ-NP-Za-km-z]{64,90}|0x[0-9a-f]{64})$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const ATTACHMENT_TYPES = Object.freeze(["application/pdf", "text/markdown", "text/plain", "text/html"]);

export class MailError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const bad = (code) => { throw new MailError(400, code); };

function line(v, re, code, { optional = false } = {}) {
  if (v === undefined || v === null || v === "") { if (optional) return null; bad(code); }
  if (typeof v !== "string" || !re.test(v)) bad(code);
  return v;
}
function ccTierName(f) {
  const t = CC_TIER_NAMES[f.tier];
  if (!t) bad("tier");
  return t;
}
function customer(f) {
  const to = line(f.to, EMAIL_RE, "to");
  if (to.length > 64) bad("to");
  return to.toLowerCase() === MAIL_REPLY_TO ? bad("to") : to;
}

const SIGN_OFF = "SolWhale Labs\nsupport@solwhalelabs.com\n";
const QUESTION = "If you have a question, reply to this email or write to support@solwhalelabs.com.";
const PREPARED = "Prepared by SolWhale Labs with AI-assisted review. We are not an independent audit firm. Scope and limits are set out in our Terms: https://solwhalelabs.com/terms/#contract-check";

// Returns { to, subject, text, attachments? } for a validated field set.
export function renderMail(kind, f) {
  if (!f || typeof f !== "object" || Array.isArray(f)) bad("fields");
  const id = line(f.order_id, ORDER_ID_RE, "order_id");
  if (kind === "cc_payment_received") {
    const to = customer(f);
    const tier = ccTierName(f);
    const repo = line(f.repo_or_address, REPO_RE, "repo_or_address");
    let subject, when;
    if (f.tier === "cc_quick") {
      subject = "Your Contract Check Quick (order " + id + ") is confirmed — report due within 48 hours";
      when = "within 48 hours of this confirmation, by " + line(f.due_local, DUE_LOCAL_RE, "due_local");
    } else if (f.tier === "cc_standard") {
      subject = "Your Contract Check Standard (order " + id + ") is confirmed — report due in 3 to 4 days";
      when = "within 3 to 4 days of this confirmation, by " + line(f.due_local, DUE_LOCAL_RE, "due_local");
    } else {
      subject = "Your Contract Check Custom (order " + id + ") is confirmed";
      when = "on the delivery terms in your accepted quote: " + line(f.quote_delivery, SAFE_LINE_RE, "quote_delivery");
    }
    const text =
      "Hello,\n\n" +
      "Your payment for SolWhale Labs Contract Check " + tier + " (order " + id + ") is confirmed on-chain.\n\n" +
      "We will email your written report to this address " + when + ". " +
      "The report lists each finding with its location, severity, impact and a recommended fix. " +
      "One re-check of the listed findings is included if you send a fix commit within 14 days of delivery.\n\n" +
      "The repository or contract in this order: " + repo + "\n\n" +
      PREPARED + "\n\n" +
      QUESTION + "\n\n" + SIGN_OFF;
    return { to, subject, text };
  }
  if (kind === "report_delivered") {
    const to = customer(f);
    const tier = ccTierName(f);
    const a = f.attachment;
    if (!a || typeof a !== "object") bad("attachment");
    const filename = line(a.filename, FILE_RE, "attachment");
    if (!ATTACHMENT_TYPES.includes(a.type)) bad("attachment");
    if (typeof a.content_b64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(a.content_b64) || a.content_b64.length % 4 !== 0) bad("attachment");
    const bytes = (a.content_b64.length / 4) * 3 - (a.content_b64.endsWith("==") ? 2 : a.content_b64.endsWith("=") ? 1 : 0);
    if (bytes < 1 || bytes > MAX_ATTACHMENT_BYTES) bad("attachment");
    return {
      to,
      subject: "Your Contract Check report (order " + id + ") is ready",
      text: "Hello,\n\n" +
        "Your SolWhale Labs Contract Check " + tier + " report for order " + id + " is attached to this email.\n\n" +
        "The report lists each finding with its location, severity, impact and a recommended fix. " +
        "One re-check of the listed findings is included if you send a fix commit within 14 days of this email.\n\n" +
        PREPARED + "\n\n" +
        QUESTION + "\n\n" + SIGN_OFF,
      attachments: [{ content: a.content_b64, filename, type: a.type, disposition: "attachment" }],
    };
  }
  if (kind === "internal_cc_paid") {
    const tier = ccTierName(f);
    const amount = line(f.amount, AMOUNT_RE, "amount");
    const tx = line(f.tx, TX_RE, "tx");
    const due = line(f.due_label, SAFE_LINE_RE, "due_label");
    const test = f.test === true;
    return {
      to: INTERNAL_TO,
      subject: "[Contract Check paid] " + tier + " " + id + (test ? " (TEST)" : ""),
      text: "Contract Check payment confirmed on-chain.\n\n" +
        "Order:   " + id + "\nTier:    " + tier + "\nAmount:  " + amount + "\n" +
        "Tx:      " + (tx.startsWith("0x") ? "https://basescan.org/tx/" : "https://solscan.io/tx/") + tx + "\nReport:  " + due + "\n\n" +
        "The customer confirmation goes out from support@ on its own. Fulfilment is manual: write the report and QA it.\n" +
        (test ? "TEST order: not revenue.\n" : ""),
    };
  }
  bad("kind");
}

export function markerKey(kind, orderId, seq) { return "mail:" + kind + ":" + orderId + ":" + seq; }

// body: { kind, seq?, fields: {...} }. Throws MailError. Returns { messageId, to, kind }.
export async function sendTemplatedMail(env, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) bad("bad_request");
  const kind = body.kind;
  if (!MAIL_KINDS.includes(kind)) bad("kind");
  const seq = body.seq === undefined ? 1 : body.seq;
  if (!Number.isInteger(seq) || seq < 1 || seq > 9) bad("seq");
  const fields = body.fields;
  const msg = renderMail(kind, fields);
  if (!env.EMAIL || typeof env.EMAIL.send !== "function") throw new MailError(503, "not_configured");
  if (!env.ORDERS_INTAKE) throw new MailError(503, "not_configured");   // the once-only marker needs the KV namespace
  const key = markerKey(kind, fields.order_id, seq);
  let hit = null;
  try { hit = await env.ORDERS_INTAKE.get(key); } catch { throw new MailError(503, "not_configured"); }
  if (hit) throw new MailError(409, "already_sent");
  await env.ORDERS_INTAKE.put(key, "1", { expirationTtl: MAIL_MARKER_TTL });
  const out = { to: msg.to, from: MAIL_FROM, replyTo: MAIL_REPLY_TO, subject: msg.subject, text: msg.text };
  if (msg.attachments) out.attachments = msg.attachments;
  try {
    const r = await env.EMAIL.send(out);
    return { messageId: (r && r.messageId) || null, to: msg.to, kind };
  } catch (e) {
    try { await env.ORDERS_INTAKE.delete(key); } catch { /* the marker expires on its own */ }
    console.warn("mail_send_failed kind=" + kind + " order=" + fields.order_id + " code=" + ((e && e.code) || "unknown"));
    throw new MailError(502, "send_failed");
  }
}
