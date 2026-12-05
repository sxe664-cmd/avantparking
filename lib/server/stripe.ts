import "server-only";
import Stripe from "stripe";
import { AppError } from "./errors";

let stripe: Stripe | undefined;

export const STRIPE_REQUEST_TIMEOUT_MS = 5_000;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_") && !key?.startsWith("rk_test_")) {
    throw new AppError("configuration_error", "STRIPE_SECRET_KEY must start with sk_test_ or rk_test_ (Stripe test mode only).");
  }
  if (stripe) return stripe;

  const base = process.env.STRIPE_API_BASE;
  const options = {
    timeout: STRIPE_REQUEST_TIMEOUT_MS,
    maxNetworkRetries: 0,
    // The fetch client's timeout covers the whole request, including the response body.
    httpClient: Stripe.createFetchHttpClient(),
  };
  if (!base) return (stripe = new Stripe(key, options));
  if (!URL.canParse(base)) {
    throw new AppError("configuration_error", "STRIPE_API_BASE must be an HTTP(S) Stripe API base URL.");
  }
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || !["/", "/v1", "/v1/"].includes(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new AppError("configuration_error", "STRIPE_API_BASE must be an HTTP(S) Stripe API base URL.");
  }
  return (stripe = new Stripe(key, {
    ...options,
    host: url.hostname,
    port: url.port,
    protocol: url.protocol === "http:" ? "http" : "https",
  }));
}
