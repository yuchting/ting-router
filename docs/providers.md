# Providers and inference

## Connect a provider

In the **Custom Providers** section of the Providers page, choose **Add Anthropic Compatible** or **Add OpenAI Compatible**. Enter a name, the API URL (the base URL below), and the API key, or no key if the server needs none. For an OpenAI-compatible provider, also choose between Chat Completions and Responses. After saving, the page of the provider has the rest: its models, headers, and every setting. OAuth vendors have a [section of their own](accounts.md).

| API format | Base URL | Requests go to |
| --- | --- | --- |
| OpenAI Chat Completions | Usually ends in `/v1` | `<base>/chat/completions`, `<base>/models` |
| OpenAI Responses | Usually ends in `/v1` | `<base>/responses`, `<base>/models` |
| Anthropic Messages | Without `/v1` | `<base>/v1/messages`, `<base>/v1/models` |

OpenAI formats authenticate with `Authorization: Bearer`, Anthropic Messages with `X-API-Key`. Anthropic-compatible servers that accept only a Bearer token are not supported yet.

**Test before saving.** "Test" in the dialog uses the values as they are entered, stores none of them, and sends no request to a model. It reads the list of models through the same [network rules](#network-access) as every request, for at most 20 seconds and without following redirects.

| Result | Meaning |
| --- | --- |
| Connection and API key accepted | Models are listed with the key, and the provider explicitly demands one when the same request comes without it |
| Connection works, no key confirmed | Models are listed, but no key was entered, or the request without it shows nothing about the key. The text says why: the list is public, the request was denied without a demand for a key, it failed, or it got no answer. |
| Access refused | Status 401 or 403. The text says whether the provider gave the key as the reason. |
| Not testable | The address answers, but has no list of models. That includes a status of 200 with any other content, such as a health check. Nothing is confirmed, and the provider can still be saved. |
| Test failed | No connection, a redirect, or another error |

An explicit demand is a refusal in the way of the API format, in a form made for programs: status 401 with a `WWW-Authenticate` challenge whose scheme is `Bearer`, or for Anthropic Messages also an API key scheme, or an error object with the type or code `authentication_error`, or for OpenAI formats also `invalid_api_key`, `missing_api_key`, or `no_api_key`. A plain 401 or 403, for example of a firewall, is none. Neither are parameters of a challenge, such as its realm, or the text of an error. A provider that refuses a missing key only in words is therefore reported as "no key confirmed", even if the key is right. Texts of the provider are never part of the result.

Four drafts can be tested at the same time. Each one has connections of its own, and keeps its place until its test has ended or was canceled and all of these are closed, also those that still wait for the proxy. A further one gets status 503 `draft_tests_busy` with `retry-after`, before its content is read. The content has to arrive within 10 seconds.

None of them says that a model answers. Use the test of a model for that, after saving.

**Connections and Round Robin.** Each custom provider can hold up to 50 named API-key connections (`provider_connections`). Requests use the first enabled connection by default, or cycle across enabled connections when **Round Robin** is turned on. Connections can be added, renamed, edited, toggled, reordered, deleted, and tested sequentially with **Test One-by-One**. When all connections of a custom provider are disabled, its models are not served.

**Models.** Enter a **Model ID** and choose **Add** to store it immediately, or use **Import from /models** to discover and add models immediately without a separate save step. Each model row lets you copy its public name, run a direct test request (which the provider can bill), or delete the model. An empty public name becomes the provider's own name, or `<provider>/<model>` if that is taken. Scripts can still replace the full list atomically with `PUT /api/providers/<id>/models`:

| Field | Meaning |
| --- | --- |
| `models` | The new selection: `upstreamModel`, and optionally `alias` |
| `base` | Optional. The `models` of the provider as they were loaded, each with `id`, `upstreamModel`, and `alias`, in any order. If they are not the current ones, the answer is status 409 `models_changed`, and nothing is changed. A model that was removed and added again has another `id`, so it counts as a change even if its names are the same. |

Without `base`, the request replaces whatever is there, as in earlier releases. This is intended for scripts that own the complete list, and it also removes models that a refresh has added since. The answer names every model that was removed in `removed`. A model that stays keeps its ID, and so its place in Combos.

Names in the list come from the provider and are treated as untrusted. Names with control, invisible, or direction-changing characters are left out, and so are names that contain the provider's API key or a header value. The page says how many. You can still add a name manually.

**Test.** The test button sends one short, real request that the provider can bill. For OpenAI Chat Completions it sets no output limit, because servers disagree on the name of that field.

| Result | Meaning |
| --- | --- |
| Passed | Status 200 and a finished answer in the selected API format |
| Incomplete | Status 200, but the answer was cut off or filtered. The address, key, and model name were accepted. Whether the model can finish an answer is not confirmed. Reasoning models often end here, because the test allows only 16 output tokens. |
| Failed | Everything else, including status 200 with an error or a failed status inside |

**Headers.** Extra headers are either a *default* (a protocol header from the client wins) or an *override*. The page lists every header that is sent, with entered values hidden. Headers for authentication, framing, forwarding, cookies, client identity, and `X-Ting-` headers cannot be set. ting-router always identifies itself as `User-Agent: ting-router`.

**Changing the host.** Credentials are bound to the scheme, host, and port they were entered for. When you change any of these in the base URL, the form asks for each stored value: enter it for the new host, or remove it. Stored values are never shown, filled in, or sent to the new host. The address, name, format, key, and headers are saved in one transaction. If any part is refused, nothing changes. Models and their public names stay, so check that the new host offers the same models. A change of the path alone keeps the credentials.

## Network access

| Setting | Where | Meaning |
| --- | --- | --- |
| Proxy | Settings page | One SOCKS5 or HTTPS proxy for everything sent to providers and, for [accounts](accounts.md), to vendors |
| `TING_PRIVATE_UPSTREAMS` | Environment | Comma-separated exact origins, such as `http://127.0.0.1:11434`, that may use plain HTTP or a non-public address |

Without a proxy:

- Providers need HTTPS and a public address. Every address in the DNS answer must be public, and the connection uses exactly the addresses that were checked.
- Origins in `TING_PRIVATE_UPSTREAMS` are exempt. The match is on scheme, host, and port.
- Some local VPN clients answer DNS with addresses in `198.18.0.0/15`. These are not public. List the provider's origin, or configure the VPN client as a proxy instead.

With a proxy:

- Every request uses it, including those to private origins. If it fails, the request fails. Nothing is ever sent directly.
- **The proxy resolves host names.** ting-router checks the name, and literal addresses, but cannot verify which address the proxy connects to. You trust the proxy with that.
- TLS to the provider is verified through the tunnel, and so is the certificate of an HTTPS proxy. There is no option to turn verification off, and `NODE_TLS_REJECT_UNAUTHORIZED=0` has no effect on these connections. TLS 1.2 or newer is required. For a private certificate authority, start the server with Node's `NODE_EXTRA_CA_CERTS`; it then counts for providers and proxies alike.
- SOCKS5 sends the proxy credential unencrypted. Use it on the same machine or a trusted network.
- A change applies to new requests. Streams that are already open finish on the old route.

Redirects are never followed. The proxy address itself is not restricted, because only an administrator can set it.

## Stored credentials

Provider API keys, header values, the proxy credential, and the tokens of [accounts](accounts.md) are encrypted with AES-256-GCM. The key is in a separate file, `provider.key` in the data directory, or the path in `TING_KEY_FILE`. It is created when it is first needed: when the first credential is stored, or, on a server without one, when a Headroom profile first writes to the [context store](../README.md#context-store) or a Combo first captures a signed `thinking` or encrypted `reasoning` block (never for `store: false`, and never replacing a lost key while credentials or context ciphertext exist). It must belong to the server's user, and must not be accessible to others (mode `0600`).

- **Backups do not contain the key file.** Copy it once and keep it apart from the backups. Whoever has both can read the credentials.
- To restore on another machine, put the key file in place as well. Backups from before this release restore normally and need no key file.
- A backup proves nothing about where it came from. Restore only files you trust: the provider and proxy addresses in it decide where prompts are sent. Credentials are bound to their address, so a changed address makes them unreadable, but a provider without credentials would still receive requests.
- If the key file is missing or wrong, ting-router keeps running but does not use the affected providers. It never creates a new key while credentials encrypted with another one exist. Put the original file back; no restart is needed.
- If the key is lost for good, run the command below. It deletes the stored credentials and disables the affected providers. Then enter the credentials again.

  ```sh
  npm run admin -- discard-provider-secrets --accept-secret-loss
  ```
  If the [context store](../README.md#context-store) has entries, they need the lost key too, and no new key is created for new credentials until they are deleted with `purge-context --all --accept-context-loss`.
- If a proxy credential is deleted this way, the proxy is **blocked**: provider requests are neither sent directly nor through the proxy without its credential, even if the proxy would accept that. This survives restarts, backups, and restores. To end it, open the Settings page and enter the credential again, or choose "This proxy needs no credential". Turning the proxy off is also possible and means that requests go out directly.

## Client endpoints

| Endpoint | Client base URL |
| --- | --- |
| `GET /v1/models` | `<public URL>/v1` (also `<public URL>`) |
| `POST /v1/chat/completions` | `<public URL>/v1` |
| `POST /v1/responses` | `<public URL>/v1` |
| `POST /v1/messages` | `<public URL>/v1` (also `<public URL>`) |

Send an API key from the console as `Authorization: Bearer` or `X-API-Key`. Two different credentials in one request are refused, and so is a repeated `Authorization` or `X-API-Key` header, even with the same value. Keys are accepted at every address that reaches the server, also over plain HTTP. There, everyone on the network between can read the key; see [Network access and encryption](../README.md#network-access-and-encryption). Only the optional listener for TLS proxies answers with status 403 if the proxy does not say that the client used HTTPS.

One redundant `/v1` prefix is collapsed on inference routes, so `/v1/v1/messages`, `/v1/v1/models`, `/v1/v1/chat/completions`, and `/v1/v1/responses` route identically to `/v1/...`. This lets OpenAI- and Anthropic-compatible SDKs share `<public URL>/v1`, while keeping `<public URL>` (without `/v1`) working for existing Anthropic clients. Only one extra `/v1` is collapsed; `/v1/v1/v1/...` and `/v1/v1` return `404`.

`/v1/messages` accepts `anthropic-version` `2023-06-01` and `2026-10-21`. `/v1/models` answers in the Anthropic format when that header is present.

### Same protocol on both sides

The request is forwarded with only the model name changed, and the answer with only the public name put back. The one exception is the request of a Combo session that is pinned to a [context modifier](combos.md#context-modifiers) profile, with or without rules; its answer is passed on in the same way. Unknown fields, numbers, stream event names, and event order are kept. SSE comments are shortened, and SSE `id` and `retry` fields are dropped.

A stream is forwarded once the provider has sent a valid beginning: `message_start`, `response.created` (or `queued`, `in_progress`), or a chunk whose choice has a `delta` or a finish reason. Heartbeats and unknown events before that wait, so that an early failure still becomes a normal error response. The end is checked as well: a stop reason, a final event that matches its status, and no open tool call. A stream that violates this ends with an error instead of a completion marker. A single Responses answer that is still `queued` or `in_progress` is refused as well. An answer that reports its own failure, such as `response.failed`, is passed on as it is, without secrets.

Refused, because this server cannot honor them or the provider is known to refuse them:

- Responses: `previous_response_id`, `conversation`, `background`, `prompt`, and `item_reference` items. They refer to state in one provider account.
- All protocols: `models`, `provider`, `route`, `fallbacks`, `base_url`, `api_base`, `api_key`, `headers`, and `extra_headers`. Some servers let a request choose another model, route, or account with them.
- Messages, only for a provider with the origin `https://api.anthropic.com` and for a Claude account: `cache_control` markers that the Claude API is documented to refuse. That is more than 4 cache breakpoints, where one at the top level of the request counts as well, a `ttl` of `1h` after a breakpoint of 5 minutes in the order `tools`, `system`, `messages`, and a marker on a tool with `defer_loading`. The markers are never changed. A Combo skips the model. Every other provider can have rules of its own, so it gets the markers unchecked, even if its address is similar or its model has a Claude name. What the documentation leaves open is up to the provider as well: markers inside a content block such as a tool result, the defaults of MCP toolsets, and a top-level marker for a last block that already has one with the same `ttl`.

Everything else is up to the provider, including media, reasoning, structured output, and server tools. File, container, and similar IDs belong to the provider account, which all clients of that provider share. Model names nested inside provider tools are not checked.

### Different protocols

Any of the three client protocols works with any of the three provider formats. **For a direct model,** this subset is translated, and anything else is refused. **A Combo** refuses hardly anything: it leaves out what has no equivalent and keeps to its order; see [Models of another protocol](combos.md#models-of-another-protocol).

| Feature | Translated |
| --- | --- |
| Text, system instructions before the conversation | yes |
| Function tools, tool choice, parallel tool setting, `strict` | yes |
| Tool calls and text results, with streamed arguments | yes, when calls arrive one after another |
| Readable thinking and reasoning output (`thinking` blocks, `reasoning_content` / `reasoning` alias, Responses `reasoning` summary/text) | yes, in single responses and streams; signatures and encrypted blobs stay provider-bound |
| Reasoning settings (`reasoning_effort`, Responses `reasoning`, Anthropic `thinking` / `output_config.effort`) | yes; explicit Anthropic `max_tokens` is never inflated, `display: "omitted"` hides thinking in JSON/SSE (omitting `summary` rather than sending unsupported `summary: "none"` to Responses), Claude 4.7+ / 5+ / Fable / Mythos use `thinking: { type: "adaptive" }` + `output_config.effort` (rejecting fixed `budget_tokens` and unsupported disablement), and DeepSeek Messages uses `thinking: { type: "enabled" }` + `output_config.effort` |
| Output limit, `temperature`, `top_p` | yes; `temperature` above 1 is refused for Anthropic providers |
| Stop sequences | yes, except to Responses providers |
| Finish reasons and token usage (including reasoning tokens) | yes; see below |
| Errors before and during a stream, cancellation | yes |
| Images, audio, documents, citations | refused |
| Structured output, log probabilities, seeds, penalties | refused |
| Server and custom tools, native web search | refused |
| Client prompt cache markers, metadata, `anthropic-beta` | refused |
| Tool results marked as errors (`is_error`) | refused |
| History items of a Responses client with the status `in_progress` or `incomplete`, or encrypted reasoning items | refused |

"Refused" means status 400 that names the field, or status 502 if the provider's answer cannot be expressed. For a direct model, nothing is left out silently, with these documented exceptions:

- Thinking and reasoning blocks **without readable text** are skipped, and readable reasoning blocks in **outbound cross-protocol assistant history** are omitted by default so target APIs never reject foreign or unsigned thinking state. For OpenAI Chat custom providers that require echoed `reasoning_content` on multi-turn tool loops (such as DeepSeek, Kimi/Moonshot, GLM, and MiniMax), enable **Thinking history compatibility** (`thinkingCompat`) on the provider; when enabled, real `reasoning_content` is echoed (including default-on mode and non-tool assistant turns on tool-bearing requests), missing thinking history is refused with status 400 rather than replaced with a fabricated placeholder, and native Combo OpenAI Chat passthrough also validates `reasoning_content` pre-outbound using vendor toggle precedence (`thinking.type` over `reasoning_effort` on DeepSeek/GLM/Kimi, never OR-ing conflicting enable/disable switches) so incompatible candidates are skipped cleanly. The console auto-enables it for new matching providers while preserving saved choices when switching formats in Edit.
- OpenAI Responses reasoning summaries are opt-in: translated JSON and SSE outputs emit reasoning summary items/events only when `reasoning.summary` (or legacy `generate_summary`) is explicitly set to `"auto"`, `"concise"`, or `"detailed"`, while `output_tokens_details.reasoning_tokens` is still reported. Explicit `summary: null` preserves omitted display independently of `effort`. On Anthropic targets without `effort`, always-on adaptive Claude models (Fable, Mythos, 5.5+) forward `thinking: { type: "adaptive", display }` without altering effort; off-by-default Claude models and DeepSeek Messages leave `thinking` omitted for `summary: null` and refuse display-only `summary: "auto" | "concise" | "detailed"` with status 400 instead of enabling thinking or inventing a budget.
- Cross-protocol `OpenAI -> Anthropic` requests deterministically attach standard 5-minute `cache_control: { type: "ephemeral" }` breakpoints at the end of `system`, the end of `tools`, and the last non-empty block of the penultimate history message (at most 3 breakpoints). Same-protocol `Anthropic -> Anthropic` requests keep the client's `cache_control` markers untouched.
- A Chat Completions or Responses client that sets no output limit gets `max_tokens: 8192` from an Anthropic provider, which requires one (raised above `budget_tokens` only when no explicit output limit was sent). Explicit `max_tokens` / `max_completion_tokens` caps are never inflated: for budget-based Anthropic targets, level/auto budgets shrink to `max_tokens - 1` when `max_tokens > 1024`, while explicit `budget_tokens >= max_tokens` or `max_tokens <= 1024` are refused with status 400. A cut-off answer is reported as such.
- The stop sequence that ended an answer is not reported to Messages clients.
- To Responses providers, `store: false` is always sent, and tools are non-strict unless the client says otherwise. In the other direction, a Responses client that leaves out `strict` does not get the schema enforcement that OpenAI applies by default; send `strict: true` to ask for it.
- A tool call that the output limit or a filter cut off is left out of a non-streamed Messages answer, because its input is not valid JSON. The stop reason tells the client. In streams, and for the other clients, its partial arguments are passed on with the finish reason `length` or `content_filter`, or the status `incomplete`.
- Fields that providers add outside the message, such as system fingerprints, are not translated.

**Tool arguments** must be one complete JSON object when the answer is reported as complete. Otherwise the answer is an error.

**Streams from Responses providers** can contain a text several times: in deltas, in closing events, and in the final response. Each text is passed on once. A later copy may repeat or continue it. If it contradicts what was already sent, or contains annotations or log probabilities, the stream ends with an error.

**Usage** is translated, never estimated. If the provider reports none, Chat Completions clients get no usage, Responses clients `null`, and Messages clients `null` counts. In a Messages stream the first event shows zero, and the final counts follow at the end. Responses requires detail counts, so an unknown detail is shown to the client as `0`. The [usage records](usage.md) are read from the provider's own answer and keep it as unknown.

For OpenAI Chat providers the output limit is sent as `max_tokens`. OpenAI's reasoning models refuse that name; connect them with the Responses format.

### What providers send back

A provider knows the credentials that ting-router uses for it. The following keeps them from reaching clients by accident, for example when a server repeats request headers in an error.

| Where | Guarantee |
| --- | --- |
| Errors | Only status, message, code, parameter name, and the `error_code` detail are taken over, with limited length. Other fields and field names are dropped. The API key, all header values, long words within them (such as the token of `Bearer <token>`), and the provider's address are replaced by `[hidden]`. Values of 1 to 3 characters are replaced only where they stand alone; otherwise a header value such as `1` would garble every message. |
| Response headers | Only `retry-after`, `retry-after-ms`, `request-id`, and `x-request-id` are passed on. One that contains a credential is left out. |
| Discovered model names | Names that contain a credential are left out. Credentials below 8 characters are compared with the whole name only. |
| Answers | The content is never rewritten. If any text or field name contains the complete credential, the answer is refused, or the stream ends with an error. |

The check of answers covers credentials that cannot be confused with ordinary text:

- the API key
- values of headers whose name contains a word such as `auth`, `key`, `token`, `secret`, `credential`, `password`, or `signature`

In both, every word of at least 16 characters is looked for, and from 8 characters on if it has letters and digits. Shorter values and other headers are not looked for in answers. A key such as `lm-studio`, a version, or a model name can appear in an ordinary answer, which the client would then lose after paying for it. Use long, random credentials, and give a secret header a name that says so.

In streams, the check also finds a credential that is split across the deltas of one text or one tool call. While the end of a text looks like the beginning of a credential (8 characters), the event waits for the next one, for at most 64 events. So at most a beginning of it can be delivered.

**What is not guaranteed.** ting-router cannot censor a provider. A credential that is encoded, translated, spelled out, spread over different texts, or split in streams that do not use `delta` fields is not recognized. Nothing else in an answer is checked for truth or safety. Use only providers you trust with your prompts and with the credential you gave them.

### Not available

WebSocket, `/v1/messages/count_tokens`, stored responses, batches, files, embeddings, and automatic retries with the same provider. A direct model uses one provider only; [Combos](combos.md) can fall back to another one.

### Limits

| Limit | Value |
| --- | --- |
| Requests at the same time, including open streams | 128 |
| Estimated memory of all requests together | 512 MiB; see below |
| Request body | 16 MiB |
| Response that is not streamed | 24 MiB |
| One stream event | 16 MiB |
| Structure of one JSON text: a request, a response, a stream event, or the arguments of a tool call that is translated | 500,000 values, 256 levels |
| One stream in total | 256 MiB |
| Text and tool arguments kept while a stream is translated | 16 million characters |
| Output items, content parts, tool calls, and choices remembered per stream | 16,384 entries; a translated tool call takes up to four |
| One tool call ID or name | 8,192 characters |
| Wait for the provider to start answering | 10 minutes |
| Pause within an answer, by the provider or the client | 5 minutes |
| Providers, models per provider, headers per provider | 200, 2,000, 32 |

**Structure.** Small JSON values need far more memory than their text. So the values of a text are counted before it is parsed: one for each list and each comma, two for each object. The content of strings does not count. A request above the limit gets status 413 `request_too_complex`, which clients should not repeat unchanged. A response or stream event above it is refused with `provider_response_too_large`. Ordinary conversations stay far below: a message with a text takes about 4 values. Log probabilities are the exception. With 20 alternatives they take about 125 values per token, so an answer that is not streamed can have about 4,000 such tokens. Streams count each event on its own.

**Memory.** Requests reserve memory from one shared allowance before they use it:

| What | Reserved | Until |
| --- | --- | --- |
| Request | 8 bytes per byte, 192 per JSON value | the provider has answered: the complete response, or the first event of a stream. A Combo reserves this once for all its attempts. |
| Copy of a request that a context modifier changed | the same. While a rule runs, also the largest result it can have. The texts of all [prompt packs](combos.md#prompt-packs) of the session, before they are read and until the last rule has run. | the same |
| Canonical form of a request, which a translation and a context modifier need | 256 bytes for each message, content part, and tool that is read, and for each field, message, tool, and part that is kept as it came. A Combo makes it once for all its attempts. | the same |
| Thinking and reasoning of earlier turns in a Combo | 2 bytes per character of the request, 2 MiB while the stored parts are listed and then 512 bytes for each, and for each part that is put back 4 MiB while it is read and then as for a request. Without room, these parts are left out and the request goes on. | the provider has answered |
| The same in a new answer | 4 bytes per character of the block that is received, and 2 per byte of each part | the answer has ended |
| Digests for `store: false` | 512 bytes for each of at most 8,192 | they expire |
| Response that is not streamed | the same as a request, then the size of the finished answer | the client has received it |
| Stream event | 12 bytes per character, 192 per JSON value | it was processed and its output taken; the JSON values only while it is processed |
| Text and tool arguments kept in a stream | 12 bytes per character, 512 per remembered item | the stream ends |
| Request settings that a translated Responses stream repeats | 12 bytes per character, 192 per JSON value | the stream ends |
| Output held back until a later event | 4 bytes per character | it is sent |
| Tool arguments that a translation has to parse | 2 bytes per character, 192 per JSON value | they were translated |

When the allowance is used up, new requests get status 503 `server_busy` with `retry-after`. An answer that no longer fits is refused with the same code but `x-should-retry: false`, because the provider has already billed it. A stream that no longer fits ends with that error. The share is returned when the answer was delivered, failed, or was canceled. The largest request and the largest response fit together, but then almost nothing else does, and a translated request of that size only if it does not consist of very many small parts.

These numbers decide what is admitted. They are estimates on the high side of measurements with Node 24, not a limit on the memory of the process. Garbage that is not collected yet, the base memory of Node, and network buffers come on top, and the garbage collector decides when memory is returned. Error responses of providers (at most 64 KiB) and the model list and test in the console (at most 4 MiB and 1 MiB) have the structure limit but are not part of the allowance. Give the process at least 2 GB, or start Node with a larger `--max-old-space-size` if it handles many large requests.

If a provider fails before the first event, the client gets a normal error response. If it fails later, the stream ends with an error event of the client's protocol and without a completion marker. Failures that a repetition cannot fix, including an exhausted quota or spend limit, carry `x-should-retry: false`, so that the official SDKs do not cause extra cost. Request and response bodies are not stored or logged, unless an admin turns on [detail logs](usage.md#detail-logs).
