# Accounts and quotas

**Signing in with a subscription is unavailable in this release.** No vendor account can be connected, no request is sent with a subscription, and no quota is read. The Accounts page says why for each vendor. There is no setting that changes this. Use providers with API keys.

The program contains a framework for account sign-ins, which is tested with a synthetic vendor only. This document says what is missing, and how the framework behaves for whoever continues it.

## Why nothing is offered

Checked against the vendors' public documentation on December 25, 2026. Vendors change their rules, so read the linked pages before you rely on them.

| Vendor | Authorization | Inference | Quota | In this release |
| --- | --- | --- | --- | --- |
| ChatGPT Plus and Pro | [preview for open-source and locally hosted apps](https://developers.openai.com/siwc/token-sharing-open-source) | same, public Responses API | no documented way to read it | unavailable |
| GitHub Copilot | [documented for a registered app](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth) | agent sessions of the Copilot CLI only | experimental SDK method, only through the running CLI | unavailable |
| Claude subscriptions | [not permitted](https://code.claude.com/docs/en/legal-and-compliance) | not permitted | - | unavailable |
| Google AI Ultra | [a pilot for a fixed list of applications](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) | only for that list | only for that list | unavailable |
| Google Antigravity, Gemini CLI | [not permitted in other software](https://antigravity.google/docs/faq) | not permitted as a model proxy | - | unavailable |
| Grok subscriptions | [OAuth for selected partners](https://docs.grok.com/build/agents-window/security/oauth-applications) | [agent process only](https://docs.x.ai/build/cli/headless-scripting) | Management API, for API teams | unavailable |

### ChatGPT plans

OpenAI's preview is real, and its pages distinguish three cases:

1. An open-source app that runs locally, for the person who uses it.
2. The same app on a [private VM](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms), for the same user and workspace. The sign-in is completed locally, and the credentials are transferred to the VM.
3. A paid or remotely hosted app. For this, OpenAI asks for an [interest form](https://openai.com/form/sign-in-with-chatgpt-interest/).

ting-router has a public HTTPS address and hands out API keys, and every key can use every model. A plan behind it would be shared, whoever confirmed what during the sign-in. That a callback at `127.0.0.1` can be reached, directly or through a tunnel, says nothing about approval.

Before a plan could be used, all of this has to exist:

- a written answer from OpenAI for this kind of deployment, or a mode of ting-router that is limited to cases 1 and 2;
- an owner for each account, and inference keys and Combos that are bound to this owner, checked for every request;
- no use of such a model through a shared key or by another person, also not as a later choice in a Combo;
- the documented transfer of credentials for a VM, with a host ID of its own;
- a decision on OpenAI's [preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), for example that no output limit is accepted;
- a test with a real account and its owner's consent, including renewal, revocation, and error answers.

### GitHub Copilot

The SDK starts the Copilot CLI or connects to one, and sends prompts to an agent. It has no documented interface that takes the messages and tools of an OpenAI or Anthropic request. The CLI also opens its own connections, and the SDK's proxy callback is experimental and skips SOCKS proxies, so the [proxy setting](providers.md#network-access) could not be guaranteed. A sign-in without a use is not offered.

The Codex SDK controls coding threads and is not used either.

### Supported alternatives

An API key works for each of these vendors. Enter it on the Providers page:

| Vendor | API format | Base URL |
| --- | --- | --- |
| OpenAI | OpenAI Responses | `https://api.openai.com/v1` |
| Anthropic | Anthropic Messages | `https://api.anthropic.com` |
| Google | OpenAI Chat Completions | `https://generativelanguage.googleapis.com/v1beta/openai` |
| xAI | OpenAI Responses | `https://api.grok.com/v1` |

## Accounts of a development version

A database can contain accounts, their providers, and registered applications from a version that had an adapter. The server starts normally and keeps them, but does not use them:

- Their models are not in `/v1/models` and get status 404. A Combo skips them, and is not listed if it has no other model that works.
- They are not renewed, checked, or asked for a quota, and their providers cannot discover or test models. No model can be added.
- Stored sign-ins are not converted.

To clean up, disconnect the account, delete its provider, and remove the account. Disconnecting deletes the tokens here. **Without an adapter, the vendor is not asked to revoke them**, so end the access in the account settings of the vendor. Registered applications can be deleted on the same page.

## The framework

The rest of this document describes code that this release does not offer. Everything was tested with a synthetic vendor on the same machine: sign-in, renewal, revocation, inference, and quota states. **No live account, no real sign-in, and no answer of a real vendor was tested.** An adapter can only be passed to the server by a test.

`server/accounts/chatgpt.ts` is a dormant adapter that follows OpenAI's documentation. No file of the server imports it. Its rules for requests, in `server/inference/chatgpt-plan.ts`, are not ready for production:

- Fields that the preview does not accept are refused with status 400, among them every output limit. **Clients of the Messages protocol, which demands `max_tokens`, therefore cannot use a plan.**
- Only function and custom tools, namespaces of them, and web search are passed on. Other tools are refused.
- An answer counts as finished only with its final event. For a client that did not ask for a stream it is collected first, and refused if a part of it is missing.
- The use of an account has no price. Its tokens are counted, and its cost is "unknown", because it counts against a plan and is not a cost of the API.

### How a sign-in is protected

- Only a signed-in admin can begin one, and it belongs to that session. It ends after 10 minutes, when it is canceled, when the session ends, and when the server restarts. Session and time are checked when an answer arrives, and once more under the lock with which the result is stored. A late timer therefore changes nothing.
- The state works once. The code is bound to a PKCE secret that never leaves the server's memory. ID tokens are checked with their signature, issuer, audience, and nonce.
- The addresses of a vendor are fixed in the program. Answers cannot change them, and redirects are not followed.
- The callback page takes the answer out of the address and hands it to the admin API. An address that is pasted, where a vendor supports that, is only taken apart and never requested.
- All of it uses the [proxy setting](providers.md#network-access). If the proxy fails, the sign-in or renewal fails.
- What was granted is taken from the vendor's answer, never from the request. An answer without a scope, or without a positive lifetime, is refused. A plan also has to grant all documented permissions and bring a refresh token.
- Tokens that were issued but not stored, for example after a cancellation, are revoked if the vendor documents a way. The result of the sign-in says whether the vendor confirmed that.
- Tokens are encrypted, together with their scope and end, like [other credentials](providers.md#stored-credentials) and never shown. The access token is also removed from errors and answers in the same way as an API key.

### Renewal, disconnecting, and problems

Access is renewed shortly before it ends, when a request needs it. Only one renewal runs at a time, also with several processes. If the vendor cannot be reached, the next attempts wait longer each time, from 15 seconds up to 15 minutes. If the vendor has ended the sign-in, the page asks for a new one; the provider and its public models stay.

A renewal is checked like a sign-in. A plan has to state scope and lifetime and to bring a new refresh token each time. A vendor that follows only the general standard may leave out the scope and the refresh token of a renewal; the ones validated before then stay. If the answer is unusable, its tokens are revoked and the account has to be signed in again. A token is used after a failed renewal only if the account was neither disconnected nor signed in again meanwhile.

**Disconnect** deletes the tokens at once and then asks the vendor to revoke the sign-in, including tokens that a running renewal still brings. The account shows the result:

| Result | Meaning |
| --- | --- |
| Confirmed | The vendor confirmed it for every token that it can have issued. |
| In progress | The vendor has not answered within 8 seconds. The attempt goes on. |
| Not confirmed | It failed, the server was stopped meanwhile, or a renewal without an answer can have brought a token that is not known here. End the access in the account settings of the vendor. |
| Not supported | The vendor documents no way. |

Answers that are already being sent are finished. If an account is signed in again without disconnecting it first, its earlier sign-in is not revoked.

**Backups contain accounts without their sign-in.** Vendors replace the refresh token with each use, and an old one that is used again can end the current sign-in too. So after a restore, every account has to be signed in again, also those that were signed in before. The restore does not revoke the earlier sign-ins at the vendor. Secrets of registered applications are in backups, encrypted.

After `discard-provider-secrets`, all accounts have to be signed in again as well.

### Registered applications and the public address

For a vendor that needs one, the admin registers an application there and enters its client ID and secret on the Accounts page. The page shows the callback address to register, `<public URL>/oauth-callback`. A device code needs no callback.

The callback contains the public address with its prefix. A [change of the public URL](../README.md#public-base-url-and-reverse-proxy) takes effect without a rebuild, but the vendor still knows the old address and refuses new sign-ins:

- With a registered application, the page shows both addresses. Change the address at the vendor, then save the application again. Accounts that are signed in keep working.
- With the dormant ChatGPT adapter, the prefix is part of the registration. To sign in again to the same account, return to the earlier prefix, or add the account as a new one.

A reverse proxy in front of the public address sees the callback with its code. The code is of no use without the PKCE secret and works once, but it is better not to log the query of `/oauth-callback`.

## Quota tracker

**All quotas are unknown in this release**, and the page says so. The states below exist for vendors to come.

The page shows what a vendor reports for an account: period, limit, used, remaining, unit, and reset. Everything is shown as reported. A quantity that the vendor leaves out is "not reported" and never calculated. Quotas have nothing to do with the [estimated costs](usage.md#prices) on the Usage page.

| State | Meaning |
| --- | --- |
| Unknown | There is no documented way to read it, or this release cannot use the account. |
| Not read yet | Supported, but nobody has asked. Opening the page reads nothing. |
| Current | Read recently. |
| Old numbers | Older than the vendor's numbers are good for, or the last reading failed. |
| Period ended | Every reported period is over. |
| Too many readings | The vendor asked to wait. |
| Sign-in required | The account has no access, or the vendor refused to report. |
| Reading failed | There was no usable answer yet. |

Quotas are read only with the Refresh button, at most once per minute and account, and less often after failures. They are kept in memory only.
