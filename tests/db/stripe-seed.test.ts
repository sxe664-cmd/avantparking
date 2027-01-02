import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { separationProblems } from "../../scripts/property-separation";
import { seedStripeAccount } from "../../scripts/setup-supabase";
import { accountEncryptionKey, decryptAccountSecret } from "../../lib/server/account-cipher";
import { startDatabase } from "./harness";

// The Supabase setup script still seeds the first key into Postgres; these go when it does.
let db: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => { db = await startDatabase(); });
afterAll(async () => { await db?.stop(); });
beforeEach(async () => {
  vi.stubEnv("MAIL_SECRET_KEY", "stripe account encryption secret for tests");
  vi.stubEnv("STRIPE_API_BASE", "http://127.0.0.1:4321");
  await db.ownerPool.query("TRUNCATE stripe_accounts, audit_events");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "we_test", charges_enabled: true })));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const saved = async () => (await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows;

test("setup copies the environment key once without overwriting it", async () => {
  await db.ownerPool.query("DELETE FROM stripe_accounts WHERE property_id=1");
  const env = { STRIPE_SECRET_KEY: "sk_test_seeded", MAIL_SECRET_KEY: process.env.MAIL_SECRET_KEY, STRIPE_API_BASE: process.env.STRIPE_API_BASE };
  const client = await db.ownerPool.connect();
  try { await seedStripeAccount(client, env); } finally { client.release(); }
  const first = (await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows;
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({charges_enabled:true, details_reason:null, stripe_account_id:"we_test"});
  const retry = await db.ownerPool.connect();
  try { await seedStripeAccount(retry, env); const log = vi.fn(); await seedStripeAccount(retry, { ...env, STRIPE_SECRET_KEY: "sk_test_replacement" }, log); expect(log).toHaveBeenCalledWith("Property 1 keeps the Stripe key saved in its Settings. To change it, paste the new key there."); } finally { retry.release(); }
  expect((await db.ownerPool.query("SELECT * FROM stripe_accounts WHERE property_id=1")).rows).toEqual(first);
  expect(decryptAccountSecret(first[0].secret_key_ciphertext, "stripe:1:secret-key", accountEncryptionKey(process.env.MAIL_SECRET_KEY!))).toBe("sk_test_seeded");
  expect((await db.ownerPool.query("SELECT property_id,permit_id,actor,action FROM audit_events WHERE action='stripe_account_saved'")).rows)
    .toEqual([{ property_id: 1, permit_id: null, actor: "system", action: "stripe_account_saved" }]);
});

test("new credentials obey property separation and public exposure rules", async () => {
  const client = await db.ownerPool.connect();
  try { expect(await separationProblems(client)).toEqual([]); } finally { client.release(); }
  for (const role of ["anon", "authenticated"]) {
    expect((await db.ownerPool.query("SELECT has_table_privilege($1,'stripe_accounts','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
  }
  await expect(db.pool.query("INSERT INTO audit_events(actor,action) VALUES ('system','cancel')")).rejects.toMatchObject({ code: "23514" });
});

test("seed refuses a rejected key with plain wording and stores nothing", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({error:{type:"invalid_request_error",message:"bad key"}}, {status:401})));
  const client = await db.ownerPool.connect();
  try { await expect(seedStripeAccount(client, {STRIPE_SECRET_KEY:"sk_test_rejected",MAIL_SECRET_KEY:process.env.MAIL_SECRET_KEY,STRIPE_API_BASE:process.env.STRIPE_API_BASE})).rejects.toThrow("Stripe could not verify the payment key"); }
  finally { client.release(); }
  expect(await saved()).toEqual([]);
});

test("seed stores disabled readiness and reason returned by Stripe", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({id:"acct_seed",charges_enabled:false,requirements:{disabled_reason:"requirements.past_due"}})));
  const client = await db.ownerPool.connect();
  try { await seedStripeAccount(client, {STRIPE_SECRET_KEY:"sk_test_disabled",MAIL_SECRET_KEY:process.env.MAIL_SECRET_KEY,STRIPE_API_BASE:process.env.STRIPE_API_BASE}); }
  finally { client.release(); }
  expect(await saved()).toEqual([expect.objectContaining({charges_enabled:false,details_reason:"requirements.past_due",stripe_account_id:"acct_seed"})]);
});
