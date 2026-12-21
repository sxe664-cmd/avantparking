import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { startDatabase } from "../db/harness";
import { withProperty, useTestProperty } from "../../lib/db";
import { getStripe, stripeIdempotencyKey } from "../../lib/server/stripe";
import { getStripeAccount, saveStripeAccount } from "../../lib/server/stripe-account";
import { seedStripeAccount } from "../../scripts/setup-supabase";
import { separationProblems } from "../../scripts/property-separation";

let db: Awaited<ReturnType<typeof startDatabase>>;
const staffId = "00000000-0000-0000-0000-000000000001";
beforeAll(async () => {
  db = await startDatabase();
  vi.stubEnv("DATABASE_URL", `postgres://postgres:test-only@127.0.0.1:${db.pool.options.port}/postgres`);
  vi.stubEnv("MAIL_SECRET_KEY", "stripe encryption secret for isolated tests");
  useTestProperty(1);
});
afterAll(async () => { await db?.stop(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321/v1");
  await db.ownerPool.query("DELETE FROM stripe_accounts; DELETE FROM audit_events WHERE action='stripe_account_saved'");
});
afterEach(() => vi.unstubAllGlobals());

test("properties send their own key, rotate cached clients and keep status free of keys", async () => {
  const requests: { authorization?: string; url?: string }[] = [];
  const fake = createServer((request, response) => {
    requests.push({ authorization: request.headers.authorization, url: request.url });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: "cs_example" }));
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const address = fake.address();
  if (!address || typeof address === "string") throw new Error("Fake Stripe did not listen.");
  vi.stubEnv("STRIPE_API_BASE", `http://127.0.0.1:${address.port}/v1`);
  try {
    await withProperty(1, () => saveStripeAccount({ secretKey: "sk_test_first", stripeAccountId: "acct_1", chargesEnabled: true }, staffId));
    await withProperty(101, () => saveStripeAccount({ secretKey: "rk_test_second", stripeAccountId: "acct_101", chargesEnabled: true }, staffId));
    for (const [property, key] of [[1, "sk_test_first"], [101, "rk_test_second"], [1, "sk_test_rotated"]] as const) {
      await withProperty(property, async () => {
        if (key === "sk_test_rotated") await saveStripeAccount({ secretKey: key, stripeAccountId: `acct_${property}`, chargesEnabled: true }, staffId);
        await (await getStripe()).checkout.sessions.retrieve("cs_example");
        expect(requests.at(-1)).toEqual({ authorization: `Bearer ${key}`, url: "/v1/checkout/sessions/cs_example" });
        expect(await getStripeAccount()).toMatchObject({ propertyId: property, chargesEnabled: true });
        expect(JSON.stringify(await getStripeAccount())).not.toContain(key);
      });
    }
    expect(requests).toHaveLength(3);
  } finally { await new Promise<void>((resolve, reject) => fake.close(error => error ? reject(error) : resolve())); }

});

test("a credential copied to another property cannot decrypt", async () => {
  await withProperty(1, () => saveStripeAccount({ secretKey: "sk_test_copy_source" }, staffId));
  await withProperty(101, () => saveStripeAccount({ secretKey: "sk_test_copy_target" }, staffId));
  await db.ownerPool.query("UPDATE stripe_accounts SET secret_key_ciphertext=(SELECT secret_key_ciphertext FROM stripe_accounts WHERE property_id=1) WHERE property_id=101");
  await expect(withProperty(101, () => getStripe())).rejects.toMatchObject({ code: "configuration_error" });
});

test("idempotency keys for the same order differ by property and keep legacy retries stable", async () => {
  const first = await withProperty(1, async () => stripeIdempotencyKey("checkout:same-order"));
  const second = await withProperty(101, async () => stripeIdempotencyKey("checkout:same-order"));
  expect(first).toBe("checkout:same-order");
  expect(second).toBe("property:101:checkout:same-order");
});

test("setup copies the environment key once without overwriting it", async () => {
  await db.ownerPool.query("DELETE FROM stripe_accounts WHERE property_id=1");
  const env = { STRIPE_SECRET_KEY: "sk_test_seeded", MAIL_SECRET_KEY: process.env.MAIL_SECRET_KEY };
  const client = await db.ownerPool.connect();
  try { await seedStripeAccount(client, env); } finally { client.release(); }
  const first = (await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows;
  expect(first).toHaveLength(1);
  const retry = await db.ownerPool.connect();
  try { await seedStripeAccount(retry, { ...env, STRIPE_SECRET_KEY: "sk_test_replacement" }); } finally { retry.release(); }
  expect((await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows).toEqual(first);
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_example" }));
  vi.stubGlobal("fetch", fetchStripe);
  await (await getStripe()).checkout.sessions.retrieve("cs_example");
  expect(new Headers(fetchStripe.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer sk_test_seeded");
  expect((await db.ownerPool.query("SELECT property_id,permit_id,actor,action FROM audit_events WHERE action='stripe_account_saved'")).rows)
    .toEqual([{ property_id: 1, permit_id: null, actor: "system", action: "stripe_account_saved" }]);
});

test.each(["sk_test_synthetic", "rk_test_synthetic", "sk_live_synthetic", "rk_live_synthetic"])("key %s uses the real Stripe API by default", async secretKey => {
  vi.stubEnv("STRIPE_API_BASE", "");
  const fetchStripe = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "cs_example" }));
  vi.stubGlobal("fetch", fetchStripe);
  await saveStripeAccount({ secretKey }, staffId);
  await (await getStripe()).checkout.sessions.retrieve("cs_example");
  expect(String(fetchStripe.mock.calls[0][0])).toBe("https://api.stripe.com/v1/checkout/sessions/cs_example");
  expect(new Headers(fetchStripe.mock.calls[0][1]?.headers).get("authorization")).toBe(`Bearer ${secretKey}`);
});

test.each(["sk_live_synthetic", "rk_live_synthetic"])("live key %s cannot use an API override", async secretKey => {
  const fetchStripe = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchStripe);
  await saveStripeAccount({ secretKey }, staffId);
  await expect(getStripe()).rejects.toMatchObject({ code: "configuration_error" });
  expect(fetchStripe).not.toHaveBeenCalled();
});

test.each(["pk_test_invalid", "", "sk_test_"])("invalid key %s is refused without leaking it", async secretKey => {
  await expect(saveStripeAccount({ secretKey }, staffId)).rejects.toMatchObject({ code: "configuration_error" });
});

test("new credentials obey property separation and public exposure rules", async () => {
  const client = await db.ownerPool.connect();
  try { expect(await separationProblems(client)).toEqual([]); } finally { client.release(); }
  for (const role of ["anon", "authenticated"]) {
    expect((await db.ownerPool.query("SELECT has_table_privilege($1,'stripe_accounts','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
  }
  await expect(db.pool.query("INSERT INTO audit_events(actor,action) VALUES ('system','cancel')")).rejects.toMatchObject({ code: "23514" });
});

test("saving a key atomically writes a property audit event", async () => {
  await db.pool.query("DELETE FROM audit_events WHERE action='stripe_account_saved'");
  await saveStripeAccount({secretKey:"sk_test_audit"}, staffId);
  expect((await db.pool.query("SELECT permit_id,actor,action,details FROM audit_events WHERE action='stripe_account_saved'")).rows)
    .toEqual([{permit_id:null,actor:staffId,action:"stripe_account_saved",details:{}}]);
});
