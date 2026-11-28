// Cloudflare Workers entry point. The send_email binding (ORDER_EMAIL) can only deliver to
// verified Email Routing destination addresses, so the intake address is fixed in wrangler.toml.
import { EmailMessage } from "cloudflare:email";
import { handle } from "./handler.js";

export default {
  async fetch(request, env) {
    return handle(request, env, {
      now: () => Date.now(),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      fetch: (u, init) => fetch(u, init),
      sendIntake: async ({ from, to, raw }) => {
        if (!env.ORDER_EMAIL) throw new Error("send_email binding missing");
        await env.ORDER_EMAIL.send(new EmailMessage(from, to, raw));
      },
    });
  },
};
