// Locked price list and payment constants. The client never sets an amount: every amount the
// Worker returns is computed here from these values (USDC) or from an on-chain price (SOL).
// Keep PRODUCTS in step with the checkout's config.json "tiers" (test/prices.test.js checks a copy).

export const SALES_SOL = "EswD7FenHrwKLHpfNkEXZctd1Luz5yLKEsUjFv1TCA4H";
export const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// Base (EVM) USDC, Phase 2. Only the Sales EVM address may receive; the token is Circle's native USDC on Base
// (https://developers.circle.com/stablecoins/usdc-contract-addresses). Orders on Base are accepted only when
// the EVM_ENABLED=1 variable is set; the poller has its own switch and the same one-address allowlist.
export const SALES_EVM = "0x672791c02ff009e8ba37A4C59ed9E2e0F67D201d";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_CHAIN_ID = 8453;
export const EVM_MAX_UNIQUE = 9999;              // micro-USDC added to the list price to identify the order (under 1 cent)
export const USDC_DECIMALS = 6;
export const SOL_DECIMALS = 9;

// id -> { name, usdc (exact decimal string), target: "wallet" | "token" | null }
export const PRODUCTS = Object.freeze({
  wallet_report: Object.freeze({ name: "Wallet report", usdc: "5.00", target: "wallet" }),
  token_report: Object.freeze({ name: "Token report", usdc: "3.00", target: "token" }),
  bundle_5: Object.freeze({ name: "5 report credits", usdc: "12.00", target: null, online: false }),
  alerts_30d: Object.freeze({ name: "30 days of whale alerts", usdc: "9.00", target: null, online: false }),
});

export const ORDER_TTL_SECONDS = 24 * 3600;      // same as the poller's order_ttl_minutes (1440)
export const QUOTE_TTL_SECONDS = 15 * 60;        // SOL (and ETH) quotes are valid for 15 minutes
export const MAX_SOL_LAMPORTS = 500000000n;      // same 0.5 SOL cap as wallet-pay-core.js

// SOL/USD from Raydium AMM v4 SOL/USDC pool reserves: the same on-chain source as the poller's
// quote.py and the checkout's wallet-pay-core.js.
export const RAYDIUM_SOL_VAULT = "DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz";
export const RAYDIUM_USDC_VAULT = "HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz";
export const DEFAULT_SOLANA_RPC = "https://solana-rpc.publicnode.com";

export const DEFAULT_ALLOWED_ORIGIN = "https://solwhalelabs.com";
export const ORDER_ID_RE = /^SWP-[A-Z0-9]{8}$/;

// ---- Contract Check (separate products, separate policy; never the Watch refund text) ----
export const CC_DISCLAIMER = "Prepared by SolWhale Labs with AI-assisted review. We are not an independent audit firm.";
// CEO-approved Contract Check refund policy (29 Nov 2026, own delivery times), the only refund wording the Worker returns.
export const CC_REFUND_POLICY = "If your Contract Check isn't delivered within its stated time (48 hours for Quick, 3–4 days for Standard, from on-chain confirmation), we deliver it or credit you for a future Contract Check. Refund requests are reviewed case by case at support@solwhalelabs.com. Paid after your order expired? Send us the transaction ID and we will match it.";
export const CC_RECHECK = "Re-check included: one re-check if a fix commit arrives within 14 days.";
export const CC_REFUND_TERMS = Object.freeze([CC_REFUND_POLICY, CC_RECHECK, CC_DISCLAIMER]);
// tier -> product id used in the order block and the poller config (config/contract_check.json)
export const CC_TIERS = Object.freeze({
  quick: Object.freeze({ product: "cc_quick", name: "Contract Check Quick", usdc: "49.00", quoted: false }),
  standard: Object.freeze({ product: "cc_standard", name: "Contract Check Standard", usdc: "149.00", quoted: false }),
  custom: Object.freeze({ product: "cc_custom", name: "Contract Check Custom", usdc: "299.00", quoted: true }),
});
export const CC_MIN_CUSTOM_USDC = "299.00";
export const CC_MAX_CUSTOM_USDC = "5000.00";      // hard ceiling for a signed quote
export const CC_SESSION_SECONDS = 24 * 3600;      // checkout session; the SOL quote inside it is 15 minutes
export const CC_QUOTE_VALID_SECONDS = 7 * 24 * 3600;
export const CC_MAX_SOL_LAMPORTS = 100000000000n; // 100 SOL ceiling for Contract Check SOL quotes
