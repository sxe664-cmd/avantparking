import { expect, test } from "vitest";
import { fakeStripe } from "../e2e/local-stack";
import { once } from "node:events";
import { createFakeStripeServer } from "../../scripts/local-stack";
test("fake restricted account cannot create checkout sessions", async () => {
 const server=createFakeStripeServer("http://127.0.0.1/hook","whsec_test");
 server.listen(0,"127.0.0.1"); await once(server,"listening");
 const address=server.address(); if(!address || typeof address === "string") throw new Error("No port");
 try {
  const response=await fetch(`http://127.0.0.1:${address.port}/v1/checkout/sessions`,{method:"POST",headers:{authorization:`Bearer ${fakeStripe.restrictedKey}`},body:""});
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({error:{type:"invalid_request_error",code:"account_invalid",message:expect.any(String)}});
 } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});

