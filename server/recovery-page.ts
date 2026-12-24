import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

/**
 * The /setup page is plain HTML without Next or any asset request. It keeps
 * working when the public URL, the proxy or the frontend build is broken.
 */
export function sendRecoveryPage(res: ServerResponse, signInAllowed: boolean): void {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  });
  res.end(render(nonce, signInAllowed ? controls(nonce) : NOTICE));
}

const NOTICE = `<p>Sign-in and setup are disabled on this connection because it may not be encrypted.</p>
<p>Open the configured HTTPS address, or connect through an SSH tunnel and use the loopback address of this server.</p>
</main>`;

const render = (nonce: string, content: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Setup - ting-router</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">
body { margin: 0; background: #f1f5f9; color: #0f172a; font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 34rem; margin: 3rem auto; padding: 2rem; background: #fff; border: 1px solid #cbd5e1; border-radius: .5rem; }
h1 { margin-top: 0; font-size: 1.4rem; }
label { display: block; margin: 1rem 0 .25rem; font-weight: 600; }
input { box-sizing: border-box; width: 100%; padding: .55rem; font: inherit; border: 1px solid #64748b; border-radius: .3rem; }
button { margin: 1rem .5rem 0 0; padding: .55rem 1rem; font: inherit; color: #fff; background: #0f766e; border: 0; border-radius: .3rem; cursor: pointer; }
button.plain { color: #0f172a; background: #e2e8f0; }
:focus-visible { outline: 3px solid #0ea5e9; outline-offset: 2px; }
code { overflow-wrap: anywhere; }
#message { min-height: 1.5rem; margin-top: 1rem; }
</style>
</head>
<body>
<main>
<h1>ting-router setup and recovery</h1>
${content}
</body>
</html>
`;

const controls = (nonce: string) => `<form id="bootstrap" hidden>
<p>Create a one-time token on the server with <code>npm run admin -- bootstrap-token</code>, then replace the initial password.</p>
<label for="token">Bootstrap token</label><input id="token" type="password" autocomplete="off" required>
<label for="initial">Initial password</label><input id="initial" type="password" autocomplete="off" required>
<label for="replacement">New password (at least 12 characters)</label><input id="replacement" type="password" autocomplete="new-password" minlength="12" required>
<button>Set admin password</button>
</form>
<form id="login" hidden>
<label for="password">Admin password</label><input id="password" type="password" autocomplete="current-password" required>
<button>Sign in</button>
</form>
<form id="url-form" hidden>
<p>Current public URL: <code id="current"></code></p>
<label for="url">Public base URL</label><input id="url" type="url" placeholder="https://example.com/ting" required aria-describedby="hint">
<p id="hint">Your reverse proxy must forward this path unchanged. Saving signs out every admin session.</p>
<button>Save public URL</button><button type="button" class="plain" id="reset">Reset to loopback root</button><button type="button" class="plain" id="logout">Sign out</button>
</form>
<p id="message" role="status"></p>
</main>
<script nonce="${nonce}">
const $ = (id) => document.getElementById(id);
const say = (text) => { $("message").textContent = text; };
async function call(method, path, body) {
  // A misconfigured proxy can hide plain HTTP from the server, not from the browser.
  if (!window.isSecureContext) throw new Error("This connection is not encrypted. Use HTTPS or an SSH tunnel.");
  const response = await fetch("/setup/api/" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error.message);
  return result;
}
async function refresh() {
  const state = await call("GET", "session");
  $("bootstrap").hidden = state.initialized;
  $("login").hidden = !state.initialized || state.authenticated;
  $("url-form").hidden = !state.authenticated;
  if (state.authenticated) {
    const url = await call("GET", "public-url");
    $("current").textContent = url.configured ?? url.effective + " (default)";
    $("url").value = url.configured ?? "";
  }
}
async function run(action) {
  say("");
  try { await action(); } catch (error) { say(error.message); }
}
const onSubmit = (id, action) => $(id).addEventListener("submit", (event) => {
  event.preventDefault();
  run(action);
});
onSubmit("bootstrap", async () => {
  await call("POST", "bootstrap", { token: $("token").value, initialPassword: $("initial").value, newPassword: $("replacement").value });
  $("bootstrap").reset();
  await refresh();
  say("Password set. Sign in with the new password.");
});
onSubmit("login", async () => {
  await call("POST", "login", { password: $("password").value });
  $("login").reset();
  await refresh();
});
async function save(url) {
  const result = await call("PUT", "public-url", { url });
  await refresh();
  const link = document.createElement("a");
  link.id = "entry";
  link.href = result.effective + "/";
  link.textContent = result.effective + "/";
  $("message").replaceChildren(result.changed ? "Saved. Sign in at the new address: " : "No change. Address: ", link);
}
onSubmit("url-form", () => save($("url").value));
$("reset").addEventListener("click", () => run(() => save(null)));
$("logout").addEventListener("click", () => run(async () => { await call("POST", "logout", {}); await refresh(); }));
run(refresh);
</script>`;
