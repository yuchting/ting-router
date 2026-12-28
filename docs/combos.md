# Combos and context modifiers

## Combos

A Combo is a public model name that stands for an ordered list of direct models. Clients use it like any other model, on every endpoint and in every protocol. The first model that begins a valid answer serves the request.

Create Combos on the Combo Models page, which also lists all public models of providers and accounts. Models of an OAuth account can be chosen after [Refresh Models](accounts.md#refresh-models). The order in the editor is the order in which models are tried by default. There is no load balancing, no random choice, no round-robin across models, and no parallel request. A Combo cannot contain another Combo.

**Prefer matching protocol (off by default).** Each Combo has an optional `preferMatchingProtocol` switch. When turned on, candidates whose provider API format matches the client's request endpoint (`openai-chat`, `openai-responses`, or `anthropic-messages`) are tried first in their listed order, and remaining cross-protocol candidates act as fallback in their listed order. This is useful when the same upstream (such as DeepSeek) is configured under both OpenAI- and Anthropic-compatible providers inside one Combo so clients like Claude Code, Codex, and OpenAI SDKs automatically use their native protocol without translation loss and with stable prompt caching. Because matching candidates jump ahead of higher-listed cross-protocol candidates, leave it off if strict top-to-bottom cost or quality priority matters more.

| Limit | Value |
| --- | --- |
| Combos | 200 |
| Models per Combo | 1 to 16 |
| Time for one model to begin a stream, or to finish an answer that is not streamed | 10 minutes |
| The same for all models of a request together | 15 minutes |
| Events held back while waiting for a valid beginning | 256 KiB |

**Names.** Models and Combos share one set of public names. A name that one of them has is refused for the other, also while a Combo is disabled. `/v1/models` lists enabled Combos, except those that have only models of unavailable [accounts](accounts.md) left.

**Models in a Combo** are remembered by an internal ID, not by name. A model can be renamed without any effect on the Combo.

| Change | Effect on Combos |
| --- | --- |
| Provider disabled | Its models are skipped and marked in the list |
| Model deselected, or provider deleted | The entry is skipped and shown as removed until you take it out. Selecting the model again creates a new one, which you have to add. |
| Credential unreadable | The model is skipped |
| Provider uses an [account](accounts.md) that this release cannot use | The model is skipped and marked. It cannot be added to a Combo. |

If no model is available, the client gets status 503 `provider_unavailable`.

### When the next model is tried

Only before the client has received anything:

| Failure | Next model |
| --- | --- |
| No connection, connection lost, or no answer in time | yes |
| Status 408, 429, 500, 502, 503, 504, 520 to 524, 529, or the same kind of error inside a response or stream | yes |
| Answer that is not in the provider's format, cannot be translated, or is a redirect | yes |
| Failure reported inside a response with status 200, or inside one of its choices | yes, unless it is a refusal |
| Response with status 200 that is still `queued` or `in_progress`, or has no finish reason | yes |
| Response that was canceled at the provider | no |
| Model unavailable, or it cannot express a feature of the request | yes, without contacting it |
| Any other status, such as 400, 401, 403, 404 | no |
| Refusal by policy, permission, or billing, whatever the status. This includes `insufficient_quota` and `enforced_spend_limit_reached`, which arrive with status 429. | no |
| Error inside a response or stream with an unknown label | no |
| Malformed or too complex request | no; no provider is contacted |
| Request with state of a provider account | no; no provider is contacted, see below |
| Answer above a limit of this server, or with the provider's credential in it | no |
| Client canceled | no |

**Once a stream has begun, its model is final.** The beginning is the first valid event, even if it contains no text yet: `response.created`, `message_start`, or the first chunk whose choice has a `delta` or a finish reason. An event that reports a failure, a bare end marker, or a choice without either does not count. A later failure ends the stream with an error. Answers of two models are never joined. Heartbeats do not count as a beginning.

The connection of a failed attempt is closed on this side before the next model is contacted, also while it is still being established through a SOCKS5 proxy. With an HTTPS proxy, a connection that is still being established can end a little later; the abandoned request is not sent on it. A closed connection does not mean that the provider has not processed or billed the request.

A failed attempt can have been billed by its provider. This holds in particular for timeouts and broken answers.

**When every model fails,** the client gets the last temporary failure with its status and `retry-after`. If there was none, it gets the last problem of a provider. Only if no model can express the request does it get status 400 with the name of the field.

Refusals by policy or billing carry `x-should-retry: false`, so that the official SDKs do not repeat them.

### What is checked first

Before a session is pinned or any provider is contacted, a Combo checks the common fields of the request: messages or input, tools, tool choice, stream settings, output limit, sampling values, and stop sequences. A wrong type or a value outside the range of the client's protocol gets status 400. Unknown fields, item types, and tool types are left to the providers. A direct model of the same protocol leaves all of this to its provider.

What is sound but cannot be translated for one model only skips that model.

### State of a provider account

`previous_response_id` and the other fields that [no model accepts](providers.md#same-protocol-on-both-sides) are refused for Combos too.

Some other input can be used only by the provider account that issued it. **Every Combo refuses it with status 400 `account_bound_input`, even if it has one model or one provider.** ting-router does not record which account issued what, and the address, key, or headers of a provider can change between two turns. The error names the field.

| Protocol | Refused |
| --- | --- |
| Responses | `encrypted_content` of reasoning, compaction, and other items; reasoning, image, and other items that consist of their ID only; MCP approval requests and responses; `program` fingerprints; acknowledged safety checks |
| Messages | `signature` of thinking and compaction blocks, `redacted_thinking`, encrypted results and citations of server tools, `previous_message_id` |
| Chat Completions | Earlier audio by ID, custom voices by ID |
| All | IDs of files, containers, vector stores, custom skills, and MCP tunnels, wherever the protocol has a place for them, including the output of tools |

Tool arguments, tool schemas, and texts are not searched. The places are those in the types of the OpenAI SDK 7.82.1 and the Anthropic SDK 1.25.0. Extensions with which some servers carry signed state in Chat Completions are not recognized.

What this means for clients:

- **A client that sends encrypted reasoning or signed thinking back needs the direct model** from which it came. Responses models of OpenAI return encrypted reasoning by default, and Claude models sign their thinking. A client that repeats such an answer is refused in its second turn on a Combo.
- Nothing is removed silently, because an answer without its reasoning can be worse. A client can leave these parts out itself, if the provider allows that. One exception applies during Combo recovery: when an Anthropic Messages request hits a native Anthropic candidate in a Combo, unsigned or empty-signature `thinking` blocks (such as those emitted after a cross-protocol fallback turn) are stripped so the recovered provider does not return 400; a turn that contained only unsigned thinking blocks, or an active manual-thinking tool-use continuation whose assistant turn lacks a leading signed thinking block, is skipped as incompatible without fabricating signatures. Texts, tool calls, and tool results with their content continue on any model.
- The pinned revision of a context modifier says nothing about providers. A pinned session can be served by another model in each turn.

### Changes while requests are running

A request reads the order, the provider settings, and the context modifier once, at its beginning. It keeps no database transaction open while it waits for providers.

| Change | Running request | Next request |
| --- | --- | --- |
| Order, name, context modifier, provider address, key, or headers | not affected | affected |
| Provider disabled or deleted, model deselected | skipped if its turn has not come yet | affected |
| Combo disabled or deleted | no further attempt; status 404 | affected |
| API key disabled or revoked | no further attempt; status 401 | affected |
| Proxy settings | affect the next attempt | affected |

Key, Combo, and model are checked again right before each attempt, including the first. An attempt that is already running, or an answer that has begun, continues. To end it, stop the server.

## Context modifiers

A context modifier profile holds rules that change a request before it is sent to a provider.

**This release contains no rules.** Profiles, revisions, and session pinning work, but every request passes unchanged. Nothing is compressed and no tokens are saved. Later releases can add rules; they cannot be loaded from configuration or files.

- A profile has a fixed ID, a name, and numbered revisions. Changed rules create the next revision. Revisions never change.
- A Combo uses one profile or none. Direct models use none.
- Rules run once per request, before the first model is tried. All models get the same result.
- If a rule fails, the request ends with `context_modifier_failed`. It is never sent without the rule.
- Each rule states how large its result can become. That much memory is [reserved](providers.md#limits) before it runs, in addition to the copy that it works on. Without room, the request gets status 503 `server_busy`.

| Limit | Value |
| --- | --- |
| Profiles, including archived ones that are still in use | 200 |
| Revisions per profile | 500 |
| Rules per revision | 32, together 16 KiB |

### Sessions keep their revision

The first request of a client session decides which revision the session uses: the newest one of the Combo's profile, or none. The session keeps it for good, over restarts and backups. Editing, renaming, disabling, or archiving the profile, or choosing another one for the Combo, affects new sessions only. "None" is kept in the same way.

A session is identified by three things together: the API key, the Combo, and the ID that the client sends. The same ID under another key or Combo is another session. Sessions belong to the Combo itself, not to its name: a new Combo with an old name starts without any.

An archived profile is deleted once no Combo and no session uses it. This is checked when a profile is archived, a Combo is changed or deleted, an API key is revoked, or sessions are removed with the command below.

### How a session is recognized

| Client | Field | Used on |
| --- | --- | --- |
| Claude Code | `X-Claude-Code-Session-Id` | all endpoints |
| Claude Code | session part of `metadata.user_id`, only in the two exact forms of Claude Code | `/v1/messages` |
| Codex | `Session-Id` or `Session_id` | `/v1/responses` |
| OpenCode | `X-Session-Affinity` | all endpoints |
| Any other | `X-Ting-Session-Id` | all endpoints |

- An ID has 1 to 256 visible ASCII characters without spaces. Upper and lower case differ.
- The client's own ID is used if there is exactly one. If a request contains contradicting, malformed, or several clients' IDs, none of them is used, and `X-Ting-Session-Id` decides.
- An invalid, contradictory, or empty `X-Ting-Session-Id` is refused with status 400. A request without the header is fine.
- The JSON form of `metadata.user_id` counts only with exactly the three members `device_id`, `account_uuid`, and `session_id`, all plain strings, and without any backslash. A repeated member, however its name is spelled, therefore never selects a session. Any other text is treated like a missing ID.
- **Without a usable ID, nothing is remembered.** Each request then gets the current revision. ting-router never guesses a session from content, addresses, user names, request IDs, `previous_response_id`, or `prompt_cache_key`.
- Session headers are not sent to providers. `metadata.user_id` is part of the request and goes to Anthropic providers as before.
- Only a digest of the ID is stored. IDs are not logged.
- Some proxies drop headers with an underscore. nginx does so unless `underscores_in_headers on` is set.

What has been verified:

| Client | Status |
| --- | --- |
| OpenCode 2.6.7 | Tested with the real program against a local fake provider: two turns and a new session, over Chat Completions, Responses, and Messages. Its source shows that subagents and forks send the ID of the session they come from, so they share its revision; this was not tested. |
| Claude Code | Not tested with the real program. The fields follow [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI); tests use synthetic requests. |
| Codex | The same as Claude Code |

Other versions, providers, or transports of these clients may not send the fields. Set `X-Ting-Session-Id` yourself then, with a new value for each session.

### Stored sessions

Sessions do not expire. Up to 100,000 per API key and 250,000 in total are stored. Beyond that, requests that would start a new session get status 503 `session_storage_full`. Existing sessions and requests without an ID keep working, and nothing is dropped to make room.

To make room:

1. Make a backup.
2. Revoke API keys and delete Combos that are no longer used. Their sessions are deleted with them.
3. If that is not enough, delete sessions that were not used for a number of days. The server can keep running.

   ```sh
   npm run admin -- forget-sessions 180 --accept-session-loss
   ```

These limits and those of Combos, profiles, revisions, and rules are also checked when a database is opened, backed up, or restored. A database beyond them is refused.

If a deleted session continues later, it is treated as new and gets the current revision. The time of the last use is recorded about once a day.

## What is recorded

Each request is recorded once, with one attempt for each model whose turn came. See [Usage, prices and logs](usage.md). A trace ID links them, and attempts are numbered by their position in the Combo. That an answer has begun, or has status 200, does not count as success.

| Outcome | Attempt | Request |
| --- | --- | --- |
| `completed` | The provider finished, and the client got everything | the same |
| `incomplete` | Regular end, but cut off by a limit, a filter, or a pause | the same |
| `unknown` | Regular end for a reason that this release does not know | the same |
| `failed` | An error before or after the beginning, or a failure that the provider reported in a regular answer, such as `response.failed` | An error response, or such a reported failure |
| `canceled` | The client left or stopped reading, or the answer was canceled at the provider | The client left, or an answer that says it was canceled was delivered |
| `interrupted` | - | The answer had begun and broke off, or the client stopped reading |
| `skipped` | The model was not available | - |
| `denied` | - | Refused before its content was read, for example without a valid key |
