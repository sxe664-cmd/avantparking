import "server-only";
import Stripe from "stripe";
import { AppError } from "./errors";

let stripe: Stripe | undefined;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) {
    throw new AppError("configuration_error", "STRIPE_SECRET_KEY must be a Stripe test secret key.");
  }
  if (stripe) return stripe;

  const base = process.env.STRIPE_API_BASE;
  const timeouts = { timeout: 5_000, maxNetworkRetries: 0 };
  if (!base) return (stripe = new Stripe(key, timeouts));
  if (!URL.canParse(base)) {
    throw new AppError("configuration_error", "STRIPE_API_BASE must be an HTTP(S) Stripe API base URL.");
  }
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || !["/", "/v1", "/v1/"].includes(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new AppError("configuration_error", "STRIPE_API_BASE must be an HTTP(S) Stripe API base URL.");
  }
  return (stripe = new Stripe(key, {
    ...timeouts,
    host: url.hostname,
    port: url.port,
    protocol: url.protocol === "http:" ? "http" : "https",
  }));
}
