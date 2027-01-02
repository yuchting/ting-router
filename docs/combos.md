# Combos and context modifiers

## Combos

A Combo is a public model name that stands for an ordered list of direct models. Clients use it like any other model, on every endpoint and in every protocol. The first model that begins a valid answer serves the request.

Create Combos on the Combo Models page, which also lists all public models of providers and accounts. Models of an OAuth account can be chosen after [Refresh Models](accounts.md#refresh-models). The order in the editor is the order in which models are tried. There is no load balancing, no random choice, no round-robin across models, and no parallel request. A Combo cannot contain another Combo.

**The order is the only priority.** Every client gets the models in this order, whatever protocol it speaks. A model whose provider has the API format of the client's request (`openai-chat`, `openai-responses`, or `anthropic-messages`) supports more of the client's features, because nothing has to be translated, but it is never tried earlier for that. If one upstream, such as DeepSeek, is connected in two formats, put the one that suits your client higher, or use a Combo for each client.

Claude Code sends Anthropic Messages and works best with models of Anthropic-compatible providers. Codex CLI sends OpenAI Responses and works best with models of providers in that format. The Combo editor says so too. For a model of another format, see [Models of another protocol](#models-of-another-protocol).

Earlier releases had an option `preferMatchingProtocol`, which tried models of the client's format first. It is gone. The admin API still accepts the boolean from old scripts, ignores it, and always reports `false`. Databases and backups in which it was turned on open and restore as before, without any effect, and saving the Combo clears the stored value.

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
| Model unavailable | yes, without contacting it |
| Request that the model must not or cannot get, for one of the [few reasons below](#models-of-another-protocol) | yes, without contacting it |
| Feature that only the client's protocol has | no failure: the model is asked in its turn, without the feature |
| Status 400 from a [model of another protocol](#models-of-another-protocol), also as an error inside a response or at the beginning of a stream | yes |
| Status 400 from a model of the client's own protocol | no |
| Any other status, such as 401, 403, 404, 413, 422 | no |
| Refusal by policy, permission, or billing, whatever the status. This includes `insufficient_quota` and `enforced_spend_limit_reached`, which arrive with status 429. | no |
| Error inside a response or stream with an unknown label | no |
| Malformed or too complex request | no; no provider is contacted |
| Request with state of a provider account | no; no provider is contacted, see below. Thinking and reasoning are the exception. |
| Answer above a limit of this server, or with the provider's credential in it | no |
| Client canceled | no |

**Once a stream has begun, its model is final.** The beginning is the first valid event, even if it contains no text yet: `response.created`, `message_start`, or the first chunk whose choice has a `delta` or a finish reason. An event that reports a failure, a bare end marker, or a choice without either does not count. A later failure ends the stream with an error. Answers of two models are never joined. Heartbeats do not count as a beginning.

The connection of a failed attempt is closed on this side before the next model is contacted, also while it is still being established through a SOCKS5 proxy. With an HTTPS proxy, a connection that is still being established can end a little later; the abandoned request is not sent on it. A closed connection does not mean that the provider has not processed or billed the request.

A failed attempt can have been billed by its provider. This holds in particular for timeouts and broken answers.

**When every model fails,** the client gets the last temporary failure with its status and `retry-after`. If there was none, it gets the last problem of a provider. Only if every model was passed over because of the request, or refused its translation with status 400, does it get status 400, with the reason of the first one. A failure that ends the search is always the answer itself. For example, with a model B of another protocol:

| Failures in their order | The client gets |
| --- | --- |
| B 400, and no other model | 400 of B |
| A 529, B 400 | 529 of A, since a repetition can help |
| B 400, C 503 | 503 of C |
| B 400, C 400 of the client's own protocol | 400 of C |

Refusals by policy or billing carry `x-should-retry: false`, so that the official SDKs do not repeat them.

### What is checked first

Before a session is pinned or any provider is contacted, a Combo checks the common fields of the request: messages or input, tools, tool choice, stream settings, output limit, sampling values, and stop sequences. A wrong type or a value outside the range of the client's protocol gets status 400. Unknown fields, item types, and tool types are left to the providers. A direct model of the same protocol leaves all of this to its provider.

### Models of another protocol

A direct model refuses whatever [cannot be translated exactly](providers.md#different-protocols). A Combo keeps to its order instead. A model of another protocol gets everything that has a place there, and the rest is left out. **This is not lossless,** and the client is not told what is missing. The next model of the client's own protocol still gets the original request.

| Part of the request | For a model of another protocol |
| --- | --- |
| Texts, function tools, calls and results, reasoning settings, output limit | translated as for a direct model |
| Images, PDF files, text documents | kept in their place, also in results of tools. Chat Completions takes neither media in results nor files by address, and Google Antigravity no media at all; there, they are left out. |
| JSON schema for the answer | kept, except for Google Antigravity |
| Instructions between two turns | stay in their place for OpenAI providers. For the others they go to the end of the first instructions, never into a prompt. |
| Calls of custom tools in the history | become function calls with the text as their one argument `input` |
| Result marked as an error | the text is kept. Only Google AI Ultra has a place for the mark. |
| `allowed_tools`, or a tool that was taken away in the course of a Messages conversation | only the allowed function tools are offered |
| Cache markers, `metadata`, `anthropic-beta`, `?beta=true`, context management, the version line of Claude Code in `system` | left out |
| Server tools, custom tools, tool namespaces, audio, other files, citations, log probabilities, seeds, penalties, and unknown fields, blocks, and items | left out, and so is a demand for such a tool |
| Setting that the protocol or the model does not have, such as stop sequences for Responses, a `temperature` above 1 for Messages, or a level of thinking | left out; the default of the provider counts |
| Signatures and encrypted reasoning | never sent, see below |

The same request is always translated into the same text, so the prompt cache of the provider keeps working. Nothing is added to say that something is missing. A result that consisted of an image only is empty for Chat Completions.

**Besides a model that is unavailable or was withdrawn, a model of another protocol is passed over before any contact in these four cases only:**

- The request has a credential for another service: `authorization_token` in `mcp_servers`, `authorization` or `headers` of an MCP tool, or `domain_secrets` of a container.
- Nothing that the protocol can express is left of the newest prompt or result, such as audio alone, or the output of a tool that OpenAI hosts.
- A Messages client asks for no answer at all with `max_tokens: 0`.
- The provider demands earlier `reasoning_content` ([`thinkingCompat`](providers.md#different-protocols)), and the history has none.

If the provider refuses a translated request with status 400, the reason can be the translation, for example a setting that its model does not know. The next model is asked then, and the attempt is recorded as failed. That also holds if the request itself is wrong, so the same error can come from several models. A refusal by policy, permission, or billing ends the request as always.

An attempt that was passed over is recorded as failed without contact. If no other model can answer, the client gets status 400 with the reason.

### State of a provider account

`previous_response_id` and the other fields that [no model accepts](providers.md#same-protocol-on-both-sides) are refused for Combos too.

Some other input can be used only by the provider account that issued it. **Every Combo refuses it with status 400 `account_bound_input`, even if it has one model or one provider.** The address, key, or headers of a provider can change between two turns. The error names the field. [Thinking and reasoning](#thinking-and-reasoning-of-earlier-turns) of the assistant are the only exception.

| Protocol | Refused |
| --- | --- |
| Responses | `encrypted_content` of compaction and other items, except reasoning; reasoning, image, and other items that consist of their ID only; MCP approval requests and responses; `program` fingerprints; acknowledged safety checks |
| Messages | `signature` of compaction blocks and of anything outside the thinking of an assistant message, encrypted results and citations of server tools, `previous_message_id` |
| Chat Completions | Earlier audio by ID, custom voices by ID |
| All | IDs of files, containers, vector stores, custom skills, and MCP tunnels, wherever the protocol has a place for them, including the output of tools |

Tool arguments, tool schemas, and texts are not searched. The places are those in the types of the OpenAI SDK 7.82.1 and the Anthropic SDK 1.25.0. Extensions with which some servers carry signed state in Chat Completions are not recognized.

What this means for clients:

- A client that sends any of this back needs the direct model from which it came, or has to leave it out.
- Nothing of it is removed silently, not even for a [model of another protocol](#models-of-another-protocol). Only thinking and reasoning are, as described below. When an Anthropic Messages request hits a native Anthropic candidate in a Combo, unsigned or empty-signature `thinking` blocks (such as those emitted after a cross-protocol fallback turn) are stripped as well, so the recovered provider does not return 400; a turn that contained only unsigned thinking blocks, or an active manual-thinking tool-use continuation whose assistant turn lacks a leading signed thinking block, is skipped as incompatible without fabricating signatures. Texts, tool calls, and tool results with their content continue on any model.
- The pinned revision of a context modifier says nothing about providers. A pinned session can be served by another model in each turn.

### Thinking and reasoning of earlier turns

Claude models sign their `thinking` and send `redacted_thinking`; Responses models can return reasoning with `encrypted_content`. Only the account that issued such a part can use it. A Combo sends it to a provider only if ting-router has seen this very part in an answer, and all of this is still the same:

- the API key, the Combo, and the [session](#how-a-session-is-recognized) of the client
- the provider, its connection or the sign-in of its account, the exact address, and all headers that are sent, including those of the client such as `anthropic-beta`. A streamed and an unstreamed request differ in `accept`, except for accounts that always stream.
- the model at the provider and the protocol
- the place in the turn, and the whole prompt before it as the provider gets it: instructions, tools, and all earlier messages. Key order does not count. In Messages, `cache_control` markers do not count, and a message's `content` can be text or a list with that one text, which Anthropic [defines as equivalent](https://platform.claude.com/docs/en/api/messages/create). The same difference in `system` or a tool result still counts.
- the part itself, and the tool call IDs of its turn, or the content of a turn without tool calls

For Responses, an assistant answer item with `status: "completed"` compares equal to the same item without `status`. The [Responses API reference](https://platform.openai.com/docs/api-reference/responses/object) documents this status as optional for reasoning items. Other statuses, including `null`, are not treated as omission. No other field is ignored, and `status` is never added to or removed from the item sent upstream by this comparison.

**Anything else is left out without an error**, for this provider only. That includes every such part in a request without a recognized session, and in a request to a provider of another protocol. A change costs all parts that come after it. That a provider would accept a part never counts. What is left out can make the next answer worse, and the provider's prompt cache starts anew from that place. If a turn would be empty without the part, or manual thinking needs it in a running tool loop, the provider is skipped.

If a provider was replaced by another one for some turns, or the client has lost a part, the part is put back in its old place under the same conditions, if the rest of its turn is unchanged and the request does not turn reasoning off. Nothing is put into a turn in which another part had to be left out.

| Setting of the client | What is kept |
| --- | --- |
| Default | The parts, encrypted in the [context store](../README.md#context-store) |
| Responses with `store: false` | Digests only, in memory, for at most 24 hours after their last use and until a restart. The context store is neither read nor written, and nothing can be put back. |

- Only complete answers count. One that was cut off, canceled, or failed, or that contains kinds of content other than texts, thinking, and tool calls, proves nothing for later turns.
- An entry of the context store counts only if it can be decrypted and authenticated, together with the digest of the part and the note whether it was rejected. That is checked for each request, also if the client sends the exact part. An entry that is damaged, was changed, or has disappeared proves nothing.
- If the provider refuses a request with the code `invalid_signature`, `invalid_encrypted_content`, or `prefix_binding_mismatch`, or reports `input_transformations`, all such parts of that request are not sent again, and not put back either. The client still gets the error. The same holds for one error without a code: status 400 of a Messages provider with the type `invalid_request_error` and the sentence "The block is bound to a different conversation", which Anthropic [documents](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation#handle-the-error-in-code) as the way to recognize it. **This does not cover every refusal.** No other text is judged, so ting-router takes any other error about thinking for an ordinary one, and the client can get it again with the next request.
- A rejection is stored after the error has arrived, without waiting for it. If the server ends before that, or the machine loses power shortly after, the rejection can be lost. It also ends with its entry: when that expires, is deleted to make room, or is purged. A request that is already on its way is not called back.
- If the context store cannot be used at that moment, parts are left out and the request goes on.
- **Claude accounts never get such parts back**, because their prompt begins with a checksum of the whole request. Use the direct model to continue with signed thinking. The same happens with any client that writes something new at the beginning of its instructions in each turn.
- An `input` of the Responses protocol that is one text, not a list, never matches the list that follows it in the next turn.
- What was stored by a release with other rules for equal prompts matches nothing any more, and expires. Such parts are left out once, and new ones are recorded.
- At most 32 such parts of one answer are recorded, with at most 4 MiB each. The latest 4,096 parts of a session and provider are considered, at most 32 MiB of them are checked for one request, and up to 256 are put back into one request.
- Direct models forward everything as the client has sent it, and record nothing.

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

**This release has two rules: `prompt-pack` (v1),** which adds the text of a [prompt pack](#prompt-packs) to the instructions, and **`headroom-compress` (v1),** which compresses eligible live-zone tool outputs through a managed local [Headroom sidecar](#headroom-compression-headroom-compress1). Later releases can add rules; they cannot be loaded from configuration or files.

- A profile has a fixed ID, a name, and numbered revisions. Changed rules create the next revision. Revisions never change.
- A Combo uses one profile or none. Direct models use none.
- Rules run once per request, before the first model is tried. All models get the same result.
- A request of a session with a profile is sent in a canonical form, also to a model of the client's own protocol. Values, unknown fields, the order of lists, and cache markers stay as they are. Only whitespace and the order of the keys that belong to the protocol are normalized, so that equal conversations give equal text. Schemas, tool arguments, and other data keep the order of the client. What counts is what the session is pinned to: a revision, even one without rules, means the canonical form, and "none" means that the request is forwarded as it came.
- If a rule fails, the request ends with status 503 `context_modifier_failed`. It is never sent without the rule. The error output of the server and a [detail log](usage.md) name the rule, its version, and one of these reasons, and nothing of the request: `unavailable`, `snapshot_unavailable`, `failed`, `invalid_result`, `limit_exceeded`, `timed_out`.
- Each rule states how large its result can become. That much memory is [reserved](providers.md#limits) before it runs, in addition to the copy that it works on. Without room, the request gets status 503 `server_busy`.

| Limit | Value |
| --- | --- |
| Profiles, including archived ones that are still in use | 200 |
| Revisions per profile | 500 |
| Rules per revision | 32, together 16 KiB |
| Prompt packs, including the two presets | 50 |
| Versions per prompt pack | 100, each at most 32 KiB |

### Prompt packs

A prompt pack is a text with numbered versions. A version never changes. The rule refers to one of them:

```json
[{ "type": "prompt-pack", "version": 1, "options": { "pack": "caveman" } }]
```

The `version` next to `type` is that of the rule. When the rule is saved, the options get the version of the pack, unless you state one yourself (`"version": 2` in `options`), and the SHA-256 of its text. An optional `"mode"` field chooses `"inline"` (the default when omitted) or `"recallable"`; omitting `"mode"` stores no default into the rule. Each pack slug can appear only once in a profile. If a pinned version is missing or has another text, the request fails.

A single pure renderer (`server/modifier-injection.ts`) aggregates all `prompt-pack` rules of a revision in rule order into at most two containers, with `<ting-router-mcp>` always last, applied once at the position of the last `prompt-pack` rule (so any preceding non-pack rule runs first, and the single audit entry records actual `bytesBefore`, `bytesAfter`, and `packCount`):

- **`<ting-router-system>`** (omitted when there are no inline skills): one `<skill name="NAME">...</skill>` section per inline pack, with YAML frontmatter stripped.
- **`<ting-router-mcp>`** (omitted when there are no recallable skills or CCR guide): an ordered index of recallable packs (slug, pinned version, description, and any auxiliary `files_manifest` hints) instructing the client to call `ting_router_read_skill(skill, version, path?)`, plus the optional Headroom CCR retrieval guide when enabled.

The containers are placed at the end of the instructions:

| Protocol of the client | Place |
| --- | --- |
| Messages | Standalone text block(s) at the end of `system`. A `system` that is a text becomes the block before them. |
| Chat Completions | Standalone `system` message(s), after the `system` and `developer` messages at the beginning |
| Responses | At the end of the text in `instructions`, separated by blank lines |

Everything before it stays as the client has sent it, with its cache markers. The new part gets no marker. For a model of another protocol, the result is [translated](#models-of-another-protocol) like any other request. The rule adds the same text in each turn, so the beginning of the prompt stays the same. The text counts as input tokens and for the [limits](providers.md#limits) of the request.

**Presets.** `caveman` and `ponytail` are part of the release, each as the unchanged file of one commit, with the license next to it in `server/prompt-packs/`:

| Pack | Source | Version 1 |
| --- | --- | --- |
| `caveman` | [`JuliusBrussee/caveman`](https://github.com/JuliusBrussee/caveman), `skills/caveman/SKILL.md`, MIT | `fcf7663366c217dc8f334a11028de52ed950ceab` |
| `ponytail` | [`DietrichGebert/ponytail`](https://github.com/DietrichGebert/ponytail), `skills/ponytail/SKILL.md`, MIT | `4b36f09c2754e7663f93afe1ee8b79b684e59356` |

Nothing is fetched by itself, neither at the start nor later. An admin can fetch the same file at another full commit SHA or release tag. That request goes to `raw.githubusercontent.com` only, through the [outgoing proxy](providers.md#network-access) if one is set. Redirects are not followed. The answer must be plain UTF-8 text of at most 32 KiB without control characters. **Read a new version before you use it:** it becomes part of the instructions of your sessions.

**A new version changes no profile and no session.** To use it, save the rule again without `version` or with the new one. That is a new revision, for new sessions only. A text that the pack already has is not stored again; its version becomes the active one.

**Custom packs** have a short name of lowercase letters, digits, and inner hyphens, which never changes, and require a short description (either in YAML frontmatter or supplied explicitly). Pack content and descriptions reject reserved `<ting-router-...` and `<skill>` tags so they cannot close or forge either container; legacy rows stored before that check are neutralized at render time. Each distinct `(content, description)` pair is an immutable version (legacy `NULL` descriptions compare by their frontmatter fallback), so editing only the description also creates or reactivates a version. When `PATCH` omits `description`, new frontmatter wins and plain text keeps the previous description. A pack can be deleted once no revision of any profile refers to it.

**In the console,** the Context modifiers page lists all packs. There you upgrade a preset to a commit or tag that you enter, create and edit custom packs, and read every version. The page of a profile has a list of its rules, in which you choose the version of each pack, and the same rules as JSON. An upgrade never changes a profile: you adopt a version by choosing it there and saving.

The same through the admin API, with the session and origin checks of the console:

| Request | Meaning |
| --- | --- |
| `GET /api/prompt-packs`, `GET /api/prompt-packs/ID`, `GET /api/prompt-packs/ID/versions/N` | All packs; one with its versions; one text |
| `POST /api/prompt-packs` with `slug`, `name`, `content`, optional `description` | Create a custom pack |
| `PATCH /api/prompt-packs/ID` with `name`, `content`, or `description` | Change a custom pack |
| `DELETE /api/prompt-packs/ID` | Delete a custom pack |
| `POST /api/prompt-packs/ID/upgrade` with `ref` | Fetch another version of a preset |

### Headroom compression (`headroom-compress@1`)

`headroom-compress` (version `1`) compresses newly appended live-zone tool outputs through the managed local `headroom-ai` sidecar over a private Unix domain socket (`./data/run/headroom.sock`, `0700` directory, no TCP listener). Each profile can contain at most one `headroom-compress` rule.

```json
[{ "type": "headroom-compress", "version": 1, "options": { "mode": "ccr", "timeoutMs": 5000, "allowFailOpenOnSidecarError": false, "minLiveBytes": 512 } }]
```

- **`mode`** (default `"ccr"`): sent explicitly to Headroom's `POST /v1/compress` with the deterministic model field `"gpt-4o"` (Headroom `0.47.0` requires a non-empty `model`). **Every compression mode requires `ting-router-mcp`** (`ting_router_retrieve_context`), subject to `strictMcpCheck`. Only `ccr` injects the Headroom retrieval guide inside `<ting-router-mcp>`.
  - **`ccr`** (recommended): compresses eligible structured tool output and emits retrieval markers. Originals are immediately fetched from the sidecar over UDS `GET /v1/retrieve/{hash}` and stored in encrypted `context.db` `ccr_entries` (or a volatile RAM LRU for OpenAI Responses `store: false`) so `ting_router_retrieve_context` survives sidecar restarts and upgrades.
  - **`lossless`** (marker-free): applies format-preserving reformatting only without retrieval markers. It may save nothing on logs, prose, or already-compact JSON.
  - **`lossy_inline`** (marker-free): condenses eligible structured tool output inline without retrieval markers or archived originals. Dropped content cannot be retrieved later.
  - Without Headroom's optional ML model, **plain prose is not compressed** in any mode.
- **`timeoutMs`** (`500`–`30000`, default `5000`): IPC timeout per compress/retrieve call.
- **`minLiveBytes`** (`0`–`16777216`, default `512`): skips the sidecar call when eligible live-zone tool outputs total fewer bytes than this threshold.
- **`allowFailOpenOnSidecarError`** (default `false`):
  - When `false`, a missing/stopped sidecar, timeout, malformed reply, failed CCR capture, or seal violation returns HTTP `503 context_modifier_failed` (`x-should-retry: false`). A compress call never waits for a sidecar to start. Combos without `headroom-compress` are unaffected.
  - When `true`, the uncompressed live zone passes through, `RuleAudit.degraded` is set to `true` with `degradedReason` (`"sidecar_error"`, `"ledger_uncommitted"`, or `"sidecar_and_ledger"`, logged as `request.headroom_degraded`), and those exact uncompressed bytes are committed to the Prefix Ledger when storage allows so a later sidecar recovery never retroactively alters history.
  - Regardless of `allowFailOpenOnSidecarError`, if `commitTurn` returns `committed: false` (for example, size cap, missing/changed base lineage, or volatile budget exhaustion), ting-router never forwards unreproducible compressed bytes: it forwards the raw live zone instead, sets `degraded: true` with `degradedReason: "ledger_uncommitted"`, and logs `request.headroom_degraded`.

**Safety invariants:**

- **Prefix Freeze**: Each request resolves its content-addressed lineage over `(key_id, combo_id, session_digest, modifier_revision, cache_affinity_hash)` (encrypted `context.db`, or volatile RAM LRU when Responses `store: false`). Retries (`EXACT`) replay the committed prefix without calling Headroom; subsequent turns (`EXTEND`) freeze items `0..k` verbatim and send only newly appended live-zone tool outputs.
- **Anti-recompression guard**: Live-zone tool results matching `ting_router_retrieve_context` or `ting_router_read_skill` calls are exempt verbatim and counted in `RuleAudit.exemptToolResults`.
- **Slot-preserving view & seal checks**: `system`, `instructions`, `tools`, `thinking`, `redacted_thinking`, `reasoning.encrypted_content`, `compaction`, images, documents, unknown opaque slots, and exempted MCP tool results never enter Headroom and are verified bit-for-bit after compression.
- **Markers & CCR capture**: Markers are parsed directly from the output (not trusted from `ccr_hashes` alone). Marker-like text already present in the client's input neither triggers foreign retrievals nor fails marker-free seal checks. Only **new** markers count; in `ccr` mode, any new marker whose original cannot be retrieved and stored fails compression and is never forwarded. Headroom-injected `headroom_retrieve` declarations and new markers in marker-free modes also fail the seal check.
- **Audit**: `RuleAudit` records content-free sizes plus `frozenItems`, `liveItems`, `degraded`, optional `degradedReason`, `ccrCapturedCount`, `exemptToolResults`, and `mcpCheck`. `gateway.can_redrive: true` is forbidden, so upstream attempts and `history.db` accounting remain 1:1.

**Sidecar admin API** (same admin session and `Origin` checks as other admin routes, excluded from `/setup`):

| Request | Meaning |
| --- | --- |
| `GET /api/sidecars/headroom` | Sanitized sidecar status, active/last operation state, and mode descriptions |
| `GET /api/sidecars/headroom/health` | Runs a `/livez` probe over the Unix socket and returns sanitized health + status |
| `POST /api/sidecars/headroom/install`, `.../upgrade` | Optional `{ "version": "0.47.0" }`; returns `202 Accepted` immediately while running in the background |
| `POST /api/sidecars/headroom/start`, `.../restart` | Empty JSON object `{}`; returns `202 Accepted` (`409 headroom_not_installed` if not installed) |
| `POST /api/sidecars/headroom/stop` | Empty JSON object `{}`; awaits stop and returns `200` |

### Built-in MCP server and presence guard

When a Combo's resolved revision includes at least one effective `recallable` prompt pack (or a `headroom-compress` rule in `ccr` mode), `ting-router` serves the tools over its stateless Streamable HTTP endpoint at `<PublicUrl>/mcp` (both root `/mcp` and runtime-prefixed `/<basePath>/mcp` from the same build).

- **Protocol versions**: Serves both the stateless `2026-07-28` revision (`server/discover`, `resultType: "complete"`, `MCP-Protocol-Version` header and `_meta["io.modelcontextprotocol/protocolVersion"]`, `-32022` for unsupported versions) and legacy handshake revisions (`2025-11-25`, `2025-06-18`, `2025-03-26`) on `POST /mcp` with no server-side session state. A request uses the `2026-07-28` era when `MCP-Protocol-Version` or `_meta["io.modelcontextprotocol/protocolVersion"]` is `"2026-07-28"`, when `method` is `server/discover`, or when `Mcp-Method` / `Mcp-Name` is present without a supported legacy version; otherwise it uses the legacy era. In the `2026-07-28` era, requests must carry `MCP-Protocol-Version`, `Mcp-Method`, and (for `tools/call`, `prompts/get`, and `resources/read`) `Mcp-Name` matching the JSON-RPC body (after decoding lowercase `=?base64?...?=` UTF-8 sentinels); missing, malformed, duplicate, or mismatched headers return HTTP `400` with JSON-RPC `-32020` (`HeaderMismatch`), unsupported versions return HTTP `400` with `-32022`, and unknown methods return HTTP `404` with `-32601` (legacy era keeps HTTP `200` with `-32601`). Official references: [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28), [2026-07-28 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [2026-07-28 versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning), [2026-07-28 discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/discovery), [2025-11-25 lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle), and [2025-11-25 transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
- **Security and fixed tool surface**: `GET` and `DELETE` return `405 Method Not Allowed` (`Allow: POST`), invalid `Origin` headers return `403`, and authentication accepts `Authorization: Bearer <api-key>` only (admin session cookies and `X-API-Key` are rejected). Responses set `X-Accel-Buffering: no`. `tools/list` always returns the same two tools (`ting_router_retrieve_context` and `ting_router_read_skill`) with byte-stable output.
- **`ting_router_read_skill` authorization**: A `(skill, version)` is readable by an API key if it is `recallable` in the current revision of an active profile attached to any enabled Combo, or in a revision pinned by an active session binding of **that** API key on an enabled Combo. Inline-only skills are never readable. Without `version`, the server deterministically returns the highest authorized version for that key. Unauthorized, nonexistent, inline-only, and unstored auxiliary files return the exact same `not_found` error; auxiliary files are never read from the filesystem.
- **`ting_router_retrieve_context`**: Backed by `CcrRetrieveContextBackend`, checking the volatile RAM LRU first (for Responses `store: false`) and then encrypted `context.db` `ccr_entries` bound to the authenticated API key (`key_id`). Supports case-insensitive line filtering (`query`) and UTF-8 boundary-safe slicing (`offset`, `limit`). Cross-key, missing, expired, or unreadable entries return uniform structured `not_found`.
- **Presence guard (`strictMcpCheck`)**: Stored on `modifier_profiles.strict_mcp_check` (default `true`, exposed as `strictMcpCheck` on `/api/modifiers` and `/api/combos`). Toggling it creates no new revision and takes effect immediately on the next request, including for already-pinned sessions. Detection matches exact tool-name boundaries (bare name, `mcp__<alias>__<tool>`, `<alias>_<tool>`, allowing single interior `_`, `.`, and `-` in `<alias>`) across `tools[]`, Codex Responses `type: "namespace"` tools, Anthropic `defer_loading` and `mcp_toolset.configs` entries, and Claude Code `ToolSearch` deferred listings (both XML blocks and plain-heading line blocks).
  - When `strictMcpCheck` is `true`, missing required tools return HTTP `400` (`ting_router_mcp_required`, `x-should-retry: false`, no candidate contacted, no Combo failover) on `POST /v1/chat/completions`, `POST /v1/responses`, and `POST /v1/messages` (including normalized `/v1/v1/...`), with an error message pointing to `<PublicUrl>/mcp`.
  - When `strictMcpCheck` is `false`, requests proceed with byte-identical `<ting-router-system>` / `<ting-router-mcp>` injection and record content-free `mcpCheck: "warned"` in `RuleAudit`, request/attempt telemetry (`history.db` schema 2), and the console log (`request.mcp_warned`).
  - **OpenCode v2.7.0 configuration**: Set `"codemode": false` on the MCP server entry (see [OpenCode MCP servers](https://v2.opencode.ai/mcp-servers) and [Tools](https://v2.opencode.ai/tools)). OpenCode then exposes the tools directly as `<normalized-server>_ting_router_read_skill` and `<normalized-server>_ting_router_retrieve_context` (replacing characters outside `[A-Za-z0-9-]` with `_`, e.g., `my_docs.1` becomes `my_docs_1`), passes `strictMcpCheck: true`, and executes real `ting_router_read_skill` calls. Tool-less auxiliary title requests take the `no_tools` skip path and pass through unmodified with HTTP `200` without disabling `strictMcpCheck`. Only default Code Mode (`codemode: true`) hides individual tool names behind `execute` and `# Namespaces` (`- ting-router`), which `strictMcpCheck: true` rejects because an alias alone cannot prove tool presence.

### Preview, token quantification, and setup snippets

On the Context modifiers page (`/modifiers?id=<profile>`), operators can edit per-skill delivery modes (`inline` vs. `recallable`), toggle `strictMcpCheck` immediately (taking effect on the next request, including already-pinned sessions, without creating a revision or losing unsaved rule edits), inspect the live rendered `<ting-router-system>` and `<ting-router-mcp>` containers, compare 3-vendor token counts, choose provider and model for upstream verification, and copy MCP setup snippets populated with the runtime `<PublicUrl>/mcp` endpoint (referencing `TING_API_KEY` from the environment, never embedding a key, and including `"codemode": false` for OpenCode).

- **`POST /api/modifiers/preview`** (admin session and `Origin` checks, `64 KiB` body cap, `WorkBudget` reservation held until the tokenizer worker finishes with the texts, zero database writes): accepts either draft `rules` or saved `{ profileId, revision? }` and renders through the exact shared pure renderer (`server/modifier-injection.ts`) used by the gateway. Returns the rendered containers, per-item breakdown rows, `containerOverheadBytes` (exact UTF-8 bytes of container tags, headers, and separators not inside item rows), system injection subtotal, a separate reference row for the fixed 2-tool `ting-router-mcp` schema (`tools` list overhead, displayed outside the system subtotal table), verifier availability and eligible provider/model options, and 3-vendor local counts (bytes add up to the subtotal; token counts are non-additive across boundaries):
  - **OpenAI**: exact offline `o200k_base` count via pure-JS `gpt-tokenizer@4.1.2` (MIT, zero native addons).
  - **Google**: offline local count labeled `Estimated` using the pinned Apache-2.0 Gemma 4 vocabulary from `google/gemma-4-E2B` (revision `433813a669639fd7eaa83155828e9000ed357d53`, source `tokenizer.json` SHA-256 `9cad58a1ba9824a35574be51e8c9dcc2164a662cdfe56b1b008e06a231f80f0b`, repackaged and Brotli-compressed in `server/tokenizers/gemma4-bpe.bin.br` with license/notice files). Runs lazily in a worker thread with a bounded main-thread queue (at most one job posted to the worker at a time; canceled queued jobs are never sent, abandoned in-flight jobs keep their slot and `WorkBudget` reservation until completion or timeout) and no network at build or runtime.
  - **Anthropic**: uncalibrated linear-time local heuristic always labeled `Estimated` (`server/tokenizers/anthropic-local.ts`), because Anthropic publishes no official offline tokenizer for Claude 4/5 models.
- **`POST /api/modifiers/preview/verify-tokens`** (on-demand **"Verify Exact"**): sends only the static rendered preview text strictly through `server/egress.ts` (proxy honored, no redirects, TLS verified, `CredentialGuard` error scrubbing) to configured **API providers only** (OAuth accounts are never used). Accepts optional per-vendor `{ providerId, model }` selections (or `null` to skip), defaulting to the official host when configured:
  - **Anthropic**: `POST <base>/v1/messages/count_tokens` ([token counting guide](https://platform.claude.com/docs/en/build-with-claude/token-counting), [API reference](https://platform.claude.com/docs/en/api/messages-count-tokens)), returning `input_tokens` including message-wrapper overhead. Official `https://api.anthropic.com` results are labeled `Exact`; non-official Anthropic-compatible hosts are labeled `Provider-reported` (never `Exact`) naming the host.
  - **Google Gemini**: derives `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:countTokens` ([tokens API](https://ai.google.dev/api/tokens), [tokens guide](https://ai.google.dev/gemini-api/docs/tokens)) only from an enabled API-key provider whose base URL origin is `https://generativelanguage.googleapis.com`, sending `x-goog-api-key` and returning `totalTokens` including request-framing overhead.
  - Results are cached in a bounded LRU (`256` entries) keyed by `(vendor, provider_id, model, sha256(text))` and invalidated automatically whenever a provider, connection, or model changes (epoch-checked so results from calls started before a provider change are never cached). When no matching API provider is configured, the API and UI report `Unavailable` rather than fabricating a number.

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
- **When the modifier pipeline runs (three paths).** On a Combo with a Modifier Profile, each request takes one of three paths:
  1. **No recognized session ID (`no_session`)**: skip the entire modifier pipeline (inline and recallable skill injection, MCP detection and `strictMcpCheck`, Headroom compression, session binding/pinning, and Prefix Ledger or CCR writes). Forward untouched like a Combo without a profile (account, credential, issuer-bound history checks, and cross-protocol translation remain unchanged). Record `modifierPipeline: "no_session"` (`modifierSkipReason: "no_session"`, `modifier.binding: "skipped"`) and emit a `request.modifier_skipped` console warning with the client protocol and a bounded, sanitized User-Agent.
  2. **Recognized session ID, no declared tools (`no_tools`)**: handled identically to `no_session`. This covers tool-less auxiliary requests such as title generation. Tool declarations are checked per protocol: non-empty `tools[]` on all three protocols (including custom, built-in/server, `defer_loading`, `mcp_toolset`, `namespace`, `mcp`, `web_search`, `local_shell`, `shell`, `apply_patch`, etc.); legacy `functions[]` or object `web_search_options` on Chat Completions; non-empty `mcp_servers[]` on Messages; and `input[]` items of type `additional_tools` (non-empty `tools`) or `configuration_update` (non-empty `tools.add` or `tools.replace`) on Responses. `tool_choice: "none"` with declared tools still counts as declaring tools; tool-call/result history without declared tools does **not**.
  3. **Recognized session ID and at least one declared tool (`applied`)**: pin/resolve the session binding and run the full pipeline (`strictMcpCheck`, inline and recallable skill injection, Headroom, Prefix Ledger, and CCR). Record `modifierPipeline: "applied"` and emit a `request.modifier_applied` info log entry.
  All three outcomes appear in the usage list and request detail (with the skip reason for `no_session` and `no_tools`). ting-router never guesses a session from content, addresses, user names, request IDs, `previous_response_id`, or `prompt_cache_key`.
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

These limits and those of Combos, profiles, revisions, rules, and prompt packs are also checked when a database is opened, backed up, or restored. So are the digest of every version of a pack and every reference to one. A database that fails a check is refused.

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
