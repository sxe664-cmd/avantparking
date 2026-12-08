import "server-only";
import Stripe from "stripe";
import { AppError } from "./errors";

let stripe: { key: string; base: string | undefined; client: Stripe } | undefined;

export const STRIPE_REQUEST_TIMEOUT_MS = 5_000;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || !/^(sk|rk)_(test|live)_/.test(key)) {
    throw new AppError("configuration_error", "STRIPE_SECRET_KEY must start with sk_test_, rk_test_, sk_live_ or rk_live_.");
  }
  const base = process.env.STRIPE_API_BASE;
  if (base && /^(sk|rk)_live_/.test(key)) {
    throw new AppError("configuration_error", "STRIPE_API_BASE cannot be used with a live Stripe key.");
  }
  if (stripe?.key === key && stripe.base === base) return stripe.client;

  const options = {
    timeout: STRIPE_REQUEST_TIMEOUT_MS,
    maxNetworkRetries: 0,
    // The fetch client's timeout covers the whole request, including the response body.
    httpClient: Stripe.createFetchHttpClient(),
  };
  if (!base) return (stripe = { key, base, client: new Stripe(key, options) }).client;
  if (!URL.canParse(base)) {
    throw new AppError("configuration_error", "STRIPE_API_BASE must be an HTTP(S) Stripe API base URL.");
  }
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || !["/", "/v1", "/v1/"].includes(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new AppError("configuration_error", "STRIPE_API_BASE must be an HTTP(S) Stripe API base URL.");
  }
  return (stripe = { key, base, client: new Stripe(key, {
    ...options,
    host: url.hostname,
    port: url.port,
    protocol: url.protocol === "http:" ? "http" : "https",
  }) }).client;
}
