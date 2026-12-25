import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

/**
 * The page to which a vendor sends the browser back. The session cookie is
 * SameSite=Strict, so the browser does not send it with that visit. The page
 * itself therefore changes nothing: it takes the answer out of the address and
 * hands it to the admin API, whose request carries the cookie and an Origin.
 * It loads nothing else, so that the address appears in no other request.
 */
export function sendCallbackPage(res: ServerResponse, trusted: boolean): void {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Referrer-Policy": "no-referrer",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Account sign-in - ting-router</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">
body { margin: 0; background: #f1f5f9; color: #0f172a; font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 34rem; margin: 3rem auto; padding: 2rem; background: #fff; border: 1px solid #cbd5e1; border-radius: .5rem; }
h1 { margin-top: 0; font-size: 1.4rem; }
a { color: #115e59; }
</style>
</head>
<body>
<main>
<h1>Account sign-in</h1>
<p id="message" role="status">${trusted ? "Finishing the sign-in." : "This connection may not be encrypted, so the sign-in was not finished. Open the console at its configured address and start again."}</p>
<p><a href="./accounts">Back to accounts</a></p>
</main>
${trusted ? script(nonce) : ""}
</body>
</html>
`);
}

const script = (nonce: string) => `<script nonce="${nonce}">
const say = (text) => { document.getElementById("message").textContent = text; };
const response = window.location.search.slice(1);
window.history.replaceState(null, "", window.location.pathname);
(async () => {
  if (!window.isSecureContext) return say("This connection is not encrypted, so the sign-in was not finished.");
  if (response === "") return say("There is nothing to finish here.");
  const answer = await fetch("./api/accounts/authorizations/callback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ response }),
  });
  const result = await answer.json();
  if (!answer.ok) return say(result.error.message);
  const { state, message, revocation } = result.authorization;
  say(state === "completed" ? "The account is signed in. You can close this page." : (message ?? "The sign-in was not finished.") + (revocation && revocation !== "confirmed" ? " The vendor had already issued access, and it is not confirmed that it was revoked. End it in the account settings of the vendor." : ""));
})().catch(() => say("The server could not be reached. Start the sign-in again."));
</script>`;
