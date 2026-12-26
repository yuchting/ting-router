import assert from "node:assert/strict";
import { test } from "node:test";
import { UNLICENSED_NOTICE } from "../../shared/account-types.ts";
import { Client, startTing } from "../support/ting.ts";

test("every unofficial vendor states its risk notice, except Google AI Ultra, whose confirmation stays", async () => {
  const ting = await startTing();
  try {
    const admin = new Client(ting.origin);
    await admin.login();
    const { vendors } = (await admin.send("GET", "/api/accounts")).json;
    const notices = Object.fromEntries(vendors.map(({ id, signIn }: any) => [id, signIn.riskNotice]));
    assert.deepEqual(notices, {
      chatgpt: null, codex: UNLICENSED_NOTICE, "github-copilot": UNLICENSED_NOTICE, claude: UNLICENSED_NOTICE, "google-ai-ultra": null, "google-antigravity": UNLICENSED_NOTICE, "google-gemini-cli": UNLICENSED_NOTICE, xai: UNLICENSED_NOTICE,
    });
    const refused = await admin.send("POST", "/api/accounts/authorizations", { vendor: "google-ai-ultra", flow: "paste", label: "Ultra" });
    assert.equal(refused.status, 422, "the admin still has to confirm the sign-in");
    const ultra = vendors.find(({ id }: any) => id === "google-ai-ultra");
    assert.deepEqual([ultra.signIn.flows, ultra.signIn.appOptional, ultra.signIn.callback], [["paste", "callback"], true, "http://127.0.0.1:8787/oauth2callback"]);
  } finally {
    await ting.stop();
  }
});
