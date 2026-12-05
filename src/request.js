// POST /request: "Request a tool" form on solwhalelabs.com/request/.
// Kept apart from the order pipeline on purpose: no order ID, no signing, no KV writes, nothing the
// poller imports. The request is emailed to REQUEST_TO (an address, not a secret). Until REQUEST_TO is
// set, the route answers 503 and the site's form keeps using its mailto fallback.
export const REQUEST_LIMITS = { tool_name: 80, what: 1000, who: 300, email: 254 };
export const COST = { no_charge: "No charge", paid: "Paid" };
export const PRICE_BANDS = { under_10: "Under $10", "10_50": "$10 to $50", "50_plus": "$50 or more", custom: "Custom quote" };
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;

export class RequestError extends Error {
  constructor(field, message) { super(message); this.field = field; }
}

// Plain text only: drop control characters (keep newlines in the long field), trim, cap length.
function clean(v, max, multiline) {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new RequestError("bad_request", "Invalid request.");
  const s = v.replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ").trim();
  if (s.length > max) throw new RequestError("too_long", "Please keep each answer shorter.");
  return s;
}

export function validateToolRequest(body) {
  const tool_name = clean(body.tool_name, REQUEST_LIMITS.tool_name, false);
  const what = clean(body.what, REQUEST_LIMITS.what, true);
  const who = clean(body.who, REQUEST_LIMITS.who, false);
  if (!tool_name) throw new RequestError("tool_name", "Please name the tool.");
  if (!what) throw new RequestError("what", "Please say what the tool should do.");
  if (!who) throw new RequestError("who", "Please say who the tool is for.");
  if (!Object.prototype.hasOwnProperty.call(COST, body.cost)) throw new RequestError("cost", "Please choose No charge or Paid.");
  let price_band = "";
  if (body.cost === "paid") {
    if (!Object.prototype.hasOwnProperty.call(PRICE_BANDS, body.price_band)) throw new RequestError("price_band", "Please choose a price range.");
    price_band = body.price_band;
  } else if (body.price_band) {
    throw new RequestError("price_band", "A price range only applies to a paid tool.");
  }
  const email = clean(body.email, REQUEST_LIMITS.email, false);
  if (email && !EMAIL_RE.test(email)) throw new RequestError("email", "Please check the email address, or leave it empty.");
  return { tool_name, what, who, cost: body.cost, price_band, email };
}

export function requestText(r, nowMs) {
  return [
    "New tool request from solwhalelabs.com/request/ (not an order; nothing to import).",
    "Received: " + new Date(nowMs).toISOString(),
    "",
    "Tool name: " + r.tool_name,
    "Who it is for: " + r.who,
    "Cost model: " + COST[r.cost] + (r.price_band ? " (" + PRICE_BANDS[r.price_band] + ")" : ""),
    "Contact email: " + (r.email || "(none given)"),
    "",
    "What it should do:",
    r.what,
    "",
    "Reply only if the requester gave an email. Never publish the email or the text as written;",
    "the requests board shows only reviewed entries from data/requests.json.",
  ].join("\n");
}
