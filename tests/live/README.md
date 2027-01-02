# Live smoke tests

Two manual tests that send real, paid requests to a provider through ting-router, from the real command line clients:

| Client | Protocol |
| --- | --- |
| Claude Code | Anthropic Messages |
| OpenCode | OpenAI Chat Completions |
| OpenCode | OpenAI Responses over HTTP |
| OpenCode | Anthropic Messages |

Each case starts a ting-router of its own on `127.0.0.1` with empty databases and an empty profile and workspace for the client. Native cases use one direct model; cross cases use a one-candidate Combo, and failover cases use two separate provider entries in one Combo. Afterwards all of it is deleted. Your `.env`, databases and client profiles are neither read nor changed. Under the checkout's `data/`, the only file written is this run's private JSONL result in `data/log/`; no existing data or log contents are read.

## Before the first run

- Linux, Node.js 24.12 or newer, and installed dependencies in this checkout. No build is needed. Rehearsed with Node.js 24.24.0 and 26.15.1.
- Tested with Claude Code 2.1.358 and OpenCode 2.7.0. The launcher still accepts OpenCode 2.6.7 and later 2.x releases, and Claude Code 2.1.358 and later 2.x releases. The results record the version and whether it is the tested version. If the programs are not in `PATH`, set `TING_CLAUDE` and `TING_OPENCODE` to their absolute paths.
- A key made for this test, with a limit: a credit limit on an OpenRouter key, a small balance on a DeepSeek account.
- Direct access to the provider. A proxy of the environment is not used.

## Run

See the plan first. It needs no key and sends nothing:

```sh
tests/live/deepseek-live-smoke.sh --plan
```

Then run a launcher with no arguments for its full matrix:

```sh
tests/live/deepseek-live-smoke.sh
tests/live/openrouter-live-smoke.sh
```

The launcher checks that the clients needed by the selected cases are available on `PATH`. `TING_CLAUDE` and `TING_OPENCODE` can override their paths; neither is required for a client on `PATH`. Missing clients are listed together with installation hints; the launcher never installs anything.

The launcher prints the plan once, before asking for a key. Without a provider key in the environment, read the plan and enter the key at `input deepseek key: ` or `input openrouter key: ` to start the paid run. The terminal echoes the key: it stays visible on screen and in the terminal's scrollback (and in any terminal recording). An empty line or Ctrl+C cancels at the key prompt without sending anything.

If `DEEPSEEK_API_KEY` or `OPENROUTER_API_KEY` is already set for the selected provider, the launcher names the variable and starts right after the plan, without a question. Use `--plan` to preview without starting. A live run without a terminal requires both `--execute` and the environment key. Live runs are refused in CI even with `--execute`. Help, plans and rehearsals never prompt for a key.

DeepSeek uses `deepseek-flash` for every case. The original 12 DeepSeek and 24 OpenRouter native cases each have one short reply, one Read and one long-prefix cache case per model, client and format. OpenRouter's original native-format matrix is:

| OpenRouter model | Native format and clients | Reasoning | Output cap | Requests |
| --- | --- | --- | ---: | ---: |
| `anthropic/claude-haiku-5.5` | Messages: Claude Code and OpenCode | off | 512 | 12 |
| `anthropic/claude-sonnet-5.6` | Messages: Claude Code and OpenCode | low | 2048 | 12 |
| `openai/gpt-6-luna` | Chat Completions and Responses: OpenCode | off | 512 | 12 |
| `openai/gpt-6.2-sol` | Chat Completions and Responses: OpenCode | low | 2048 | 12 |

In the native matrix, Anthropic models use Messages and OpenAI models use Chat Completions and Responses. The extra tiers below are also included in `full`.

| Option | Meaning |
| --- | --- |
| `--tier basic` | Short replies only: at most 4 DeepSeek or 8 OpenRouter requests. |
| `--tier cache` | Long-prefix cache cases only: at most 12 DeepSeek or 24 OpenRouter requests. |
| `--tier reasoning` | Four two-request cases per provider: solve the route before the first Read, then check replay. At most 8 requests. |
| `--tier cross` | Six two-request cross-protocol Combo Read cases per provider, at most 12 requests. |
| `--tier failover` | Two DeepSeek or three OpenRouter cases, at most 6 or 9 requests plus 2 or 3 unsent local failures. |
| `--tier headroom` | Eight cases (four tracks × compression + passthrough) against managed Headroom 0.47.0: at most 24 requests per provider, reasoning off, cap 512. |
| `--tier headroom-ext` | Eight cases (Claude Code Messages + OpenCode Responses × `lossless`, `lossy_inline`, sidecar restart `ccr`, fail-open `ccr`) against managed Headroom 0.47.0: at most 28 requests per provider, reasoning off, cap 512. |
| `--tier full` | The default. All tiers and the original Read cases: 40 DeepSeek or 53 OpenRouter cases, at most 102 or 129 requests plus 2 or 3 unsent local failures. |
| `--model NAME` | Select by sole or primary model, not by failover backup. A selected failover still uses its listed backup. A cross case is selected by upstream model and can require the other client. |
| `--log FILE` | A new results file outside the repository, or a `live-smoke-*` file directly in `data/log/`. Otherwise, a new `0600` `data/log/live-smoke-<provider>-<UTC time>-<random>.jsonl` file is used. The path is printed at the start and end of the run. |
| `--case ID` | One case only. `--help` lists them. |
| `--execute` | Allows a live run without a terminal; supply the key in the environment. Not needed in a terminal. |
| `--rehearse` | Uses a local fixture with a synthetic key. This shows that the test works, and nothing about the provider. |

Exit status: 0 if every case passed or has one of the two non-blocking outcomes below; 1 for any other non-pass; 2 if the run was refused before anything was sent; 130 or 143 after a signal.

## What is limited

- **Requests.** Short: one send; Read, reasoning and cross: two; cache: three; failover: three sends and one unsent admission; Headroom compression and restart: at most five sends; Headroom lossless, lossy_inline and fail-open: at most three sends; Headroom passthrough: one send. The full provider limits are 102 DeepSeek and 129 OpenRouter; including the planned local failures, the admission limits are 104 and 132. The gate counts before dispatch, so an unanswered or canceled send counts too. A client that wants more is stopped, and its case fails. There is no runner retry.
- **Output.** The gate checks the exact cap of the selected case: 512 with reasoning off, 2048 for the original native low-effort cases, or 4096 for reasoning and failover. Reasoning counts against the cap. OpenRouter native Messages uses adaptive `thinking` with `output_config.effort`; native Chat Completions and Responses use `reasoning.effort`. Cross-protocol Chat uses the gateway's documented-compatible `max_tokens` and `reasoning_effort` wire fields.
- **Not the cost.** The plan estimates the extra tiers at dated list prices for both typical outputs and full requested caps, with stated input assumptions; it prices the fallback model separately. DeepSeek documents that Messages compatibility can raise the effective output cap for certain thinking requests from Claude Code or OpenCode. There is no spending limit in CNY or USD. Use a limited key or account.
- **Target.** The key goes only into its own header, and only to the documented address of its provider over verified TLS. No model list is read; only failover cases can try their explicitly listed second upstream. A run in CI is refused.

## Results

The JSONL file has a run header, one row per case, per-model totals and a run summary. It contains versions, protocols, models, counts, times, usage, fixed check names and fixed categories. It has no prompt, no answer, no reasoning text or signature, no header and no error text. `mode` is `live` or `fixture`.

The terminal and JSONL show requests, input (including cache reads and writes), cache-read, cache-write, output (including reasoning), reasoning, and estimated cost. Unknown counts are not zero. If only part of a total is known, the result says it is a lower bound and identifies how many requests have unknown values. An unreported cache breakdown or write TTL may leave the estimate partial. The list-price estimate is not a bill; it uses CNY for DeepSeek or USD for OpenRouter. The test leaves the clients' native prompt caching enabled.

OpenRouter Chat reports writes in `usage.prompt_tokens_details.cache_write_tokens`; Responses uses `response.usage.input_tokens_details.cache_write_tokens` on terminal events, an optional nullable field. OpenRouter's `cache_write_tokens_details` is an optional TTL breakdown on supported backends, not a separate total. Messages uses `cache_creation_input_tokens` and can report an Anthropic TTL split. Missing OpenRouter totals stay unknown; there is no documented alternate total to substitute. DeepSeek Chat documents hit and miss counts, not writes; DeepSeek Responses documents `input_tokens_details.cached_tokens` for hits only. A miss is not a write. DeepSeek Messages documents `cache_creation_input_tokens` as currently zero; only an actually reported zero counts as zero in the results.

OpenRouter results also show the charge **reported by OpenRouter** in USD, separately from the estimate. JSONL has a `usage.reportedCost.perRequest` entry for each admitted request in send order, plus subtotals and unknown-request counts by case, model, and run. A missing charge is unknown, not free. OpenRouter documents `usage.cost` on the Chat usage chunk and `response.usage.cost` on terminal Responses events. The Messages streaming schema does not guarantee a charge; an explicit `message_delta.usage.cost` is used if present. No extra billing request is made. Both reported and estimated rehearsal amounts are synthetic, not real.

| Outcome | Meaning |
| --- | --- |
| `passed` | The client, the server and the request that left the server all agree: the right protocol, a regular end, the expected token, and for Read the call and its result in the second request. At low effort, the client must also return the two file values in the requested order and replay any reasoning it received on the tool turn. A provider can skip reasoning for that turn, so a passing Read does not always verify replay. |
| `model_wrong_answer` | Routed reasoning or failover cases where every other check holds: the right file was read, the request and tool result are intact, replay or opaque continuity is verified, and LEFT and RIGHT match the tool result. Only the order, balance or answer format computed from the prompt is wrong. This is a non-passing outcome, neither passed nor failed; it is totalled separately and does not by itself make exit status 1. A wrong LEFT or RIGHT, or any other failed check, stays `failed`. |
| `known_client_limitation` | The scoped DeepSeek + OpenCode + Responses plaintext reasoning case when every other check holds and the bodies prove the client's inbound request already lacks the native reasoning item. It is neither passed nor failed, totalled separately, and does not by itself make exit status 1. If inbound has it and outbound lacks or alters it, the result is a `reasoning_gateway_changed` failure. A later client that replays it normally passes. |
| `headroom_unverified` | A Headroom compression case where compression, injection, prefix preservation, and turn completion hold, but the model answered without calling `ting_router_retrieve_context` with an observed CCR hash. Neither passed nor failed; totalled separately and makes exit status 1. |
| `failed` | See `category`. `budget_exhausted` means that the client wanted more requests than planned. A gateway-side reasoning change, wrong tool result value, or other failed check remains a failure. |
| `unsupported` | The provider answered with status 404: it does not have this model or endpoint. |
| `not_run` | The run was interrupted, or the provider had refused the key before. |

Non-blocking outcomes (`model_wrong_answer` and `known_client_limitation`) are counted separately in the run summary, case line, and JSONL `nonBlocking` field. They are never reported as passed. A run exits 0 only when every case passed or has one of these two outcomes. A cache non-pass or an unverified replay still makes it exit 1.

The case line, JSONL `reasoningReplay` field, and run totals distinguish `verified`, `not_produced`, and `not_applicable`. `not_produced` means the tool turn was observed with no reasoning and replay was **not verified**. A completed empty block (no text, signature or data) counts toward shape, not as evidence of reasoning. A block containing only a signature or opaque data must still be compared when the protocol supports that trace. Missing or altered history is `not_replayed` and fails the case.

The terminal and JSONL `reasoningObservation` show tool-turn counts of blocks, blocks with text, and blocks with signatures or opaque data. Responses does not count a repeated terminal copy twice; Chat counts the plaintext field, when nonempty, separately from streamed detail blocks. An unknown shape is `null`. An observation issue is reported by a fixed name: `invalid_stream` (parse or size failure), `client_call_missing`, `call_not_observed`, `incomplete_block`, `block_without_trace` (a required trace is missing or only partial), or `unsupported_trace`. These are not evidence of absent reasoning. The observation counts can be partial on a failed stream. No field holds any reasoning, signature or encrypted content.

## Long-prefix prompt cache cases

Each row in the matrix also has a cache case. It starts one conversation with about 8,000 tokens of deterministic synthetic words and a fresh random nonce. The client reads the first synthetic file, which reveals the previously unknown path of the second allow-listed file. It reads that file and replies with the two values in the requested order. The path and final values cannot be obtained by calling both tools in parallel on the first turn. Exactly three complete requests are required. In live runs the gate counts each continuation and then waits three seconds before sending it, without changing its bytes. The plan shows both a full plan estimate and the extra cache-only estimate, at the dated list rates, with and without hits. These estimates assume 2,500 other input tokens per request and full output caps, not a spending limit.

Requests 2 and 3 each get two independent observations:

- **Prefix preservation:** same-request inbound and outbound tools, system or instructions, and history must match. Across requests those parts must be an unchanged prefix, except that a client can move its `cache_control` markers. Anthropic's equivalent text-string shorthand and a single text block compare as the same text across turns. The harness does not insert markers or otherwise change the prompt. `gateway_changed_prefix` fails the case; `client_changed_prefix` is a separate non-pass, not a gateway failure.
- **Upstream cache hit:** a continuation must report cache reads of at least 80% of the *previous* request's reported input; request 1 must report at least 8,000 input tokens. A smaller reported read is `upstream_cache_miss`; missing evidence is `cache_unverified`. For OpenRouter's Anthropic models, `client_cache_markers_missing` separately identifies when required client markers are absent. None of these outcomes passes, and they are counted apart from failures.

The terminal and JSONL show input, cache read and write, output, estimated cost and (for OpenRouter) reported cost per request and case. The cache read/input ratio is relative to the input of that request (or to the sum across the case); the continuation also shows read/previous input, which is the actual hit test. An unknown numerator or denominator leaves the ratio unknown. The end-of-run table totals cache outcomes by model. The fixture simulates a cache from the prompt it receives, including breakpoint coverage, and can report a small hit or omit cache usage. It does not predict a production provider's tokenizer, cache, backend, or price.

## Reasoning replay

The first prompt presents a fresh six-row ordering and arithmetic puzzle. The model must compute a visit order and a running balance, then use the remainder of that balance modulo four to select one of four allow-listed synthetic files **before** its first Read. The final answer combines the order and balance with two random values that appear only in the selected file. The harness checks the selected path, the actual tool data, the exact answer, completion of both requests, and any reasoning replayed in the second outbound request. A wrong synthetic file is a `model_wrong_file` failure. A wrong computed answer is the separate non-blocking `model_wrong_answer` outcome only when the right file was read, the request and tool result are intact, replay is verified, and LEFT and RIGHT match the tool result; a wrong LEFT or RIGHT or any unverified replay stays a failure.

Reasoning and failover cases log `routedAnswer` and show the same facts in the terminal: `format` (`exact`, `wrapped`, or `other`), `exactWithExtras`, and separate matches for order, balance, LEFT and RIGHT. A recognizable four-part answer is checked by position; if none is recognizable, the flags show exact standalone parts found in the reply. These flags are diagnostic, not a pass criterion. The complete final reply, including every text block after the last Read, must be exact or surrounded only by whitespace, backticks, asterisks or straight/curly quotes. Explanations, other punctuation, and internal changes still fail even if all four parts match. Neither the reply nor any part of the expected answer is logged.

Solving the puzzle does not guarantee that the provider emits reasoning. A completed puzzle with no observed tool-turn reasoning is `reasoning_unverified`, not a replay pass. Ordinary `reasoning_not_replayed`, `reasoning_gateway_changed` and `reasoning_observation_failed` are failures. The scoped DeepSeek + OpenCode + Responses client omission is `known_client_limitation` only when the bodies prove the client's inbound request lacked the native reasoning trace and every other check holds; this round's fixture also verifies that a gateway-side drop or alteration is still a failure. The plan still assumes 2,500 uncached input tokens per send for these cases; a long replay can exceed that estimate. Request limits, effort and output caps are unchanged.

DeepSeek runs `deepseek-flash` across all four client/format rows: thinking enabled in Chat and Messages, `high` in Responses (also the Chat default with thinking enabled). DeepSeek documents sending prior `reasoning_content` unchanged when Chat tools are present. Messages replays its native `thinking` blocks; Responses replays plaintext `reasoning.content`, not encrypted items or summaries. OpenRouter runs Sonnet 5.6 in both Messages clients and GPT-6.2 Sol in OpenCode Chat and Responses. Both use `medium`, a documented effort above `low` that leaves more of the 4096-token cap for the answer than `high`.

## Cross-protocol Combos

One Read with the following directions; the same two requests must complete through the sole Combo candidate, and the call and result must survive in both formats:

| Client | Downstream → upstream |
| --- | --- |
| Claude Code | Messages → Chat; Messages → Responses |
| OpenCode | Chat → Messages; Responses → Messages; Chat → Responses; Responses → Chat |

OpenRouter uses Haiku 5.5 for Messages and GPT-6 Luna for Chat and Responses. DeepSeek uses `deepseek-flash`. `cross.dropped` lists fixed field names observed absent after translation (for example `metadata`, `include`, `prompt_cache_key`, or `cache_control` when no markers remain), not field values or a claim of semantic equivalence.

## Combo failover

A single conversation does two dependent Reads. It solves the same kind of route puzzle before it calls the first Read; the selected file reveals the otherwise unknown path of the second Read. The exact answer combines the route result with hidden values from the second file. The gate admits A on turn 1, synthesizes a temporary `injected_failure` **before transmission** for A on turn 2, admits B on that same turn, and admits A again on turn 3. Only the three sends use the provider quota and usage counters. Each send is priced for its actual model. The harness checks a recognized client session, one binding under the same temporary key and Combo, the actual attempt order, regular completion, the tool results, and issuer-bound parts in the observed request bodies. B must receive no opaque history from A; the return to A must contain A's original parts in their original slots and no parts from B. If A produced no opaque part, the result is `opaque_unverified`; both issuers' observed presence and tool-turn block counts (`failover.thinking.a` and `.b`) are recorded separately. A wrong route stays a `model_wrong_file` failure. A wrong computed answer is `model_wrong_answer` only when opaque continuity is verified, LEFT and RIGHT match the tool result, and every other check holds; otherwise it stays a failure.

| Provider | Format and client | A → B → A |
| --- | --- | --- |
| OpenRouter | Messages, Claude Code and OpenCode | Sonnet 5.6 → Haiku 5.5 → Sonnet 5.6 |
| OpenRouter | HTTP Responses, OpenCode | GPT-6.2 Sol → GPT-6 Luna → GPT-6.2 Sol |
| DeepSeek | Messages, Claude Code and OpenCode | Two separate provider entries using `deepseek-flash` |

Chat has no issuer-bound field recognized by the server's Combo continuity rules; DeepSeek Responses documents no encrypted reasoning. Those are not failover cases. The two DeepSeek Messages cases run the routing and record `opaque_unverified` against the unsigned fixture; opaque content is not guaranteed by the live API. Messages rehearsals with signed responses reach client retention, not restoration from disk. OpenCode HTTP Responses uses `store: false`; digest-only continuity deliberately cannot restore from `context.db`. No request is altered to induce restoration.

The OpenRouter Responses fixture verifies that A gets its encrypted reasoning back from the OpenCode client without the optional `status: "completed"`, and that B gets none of A's encrypted reasoning. This verifies client retention, not disk restoration or provider acceptance. The DeepSeek Responses plaintext reasoning replay with OpenCode is reported as `known_client_limitation` after the bodies prove the client's inbound request already lacks the native reasoning trace; the scoped test also checks that a gateway-side drop still fails as `reasoning_gateway_changed`. The rehearsal suite exits nonzero for unexpected failures, while non-blocking outcomes do not by themselves set exit status 1.

## Headroom compression and passthrough (`--tier headroom`)

Included in `full` and selectable with `--tier headroom`, with at most 24 requests per provider (reasoning off, output cap 512, no retries). Four tracks run against a temporary loopback `ting-router` with its real `/mcp` endpoint and real managed Headroom `0.47.0`, using a Combo bound to a profile with `headroom-compress` (`mode: "ccr"`, fail-closed), `strictMcpCheck: true`, and one inline prompt pack:

| Client | Protocol | DeepSeek model | OpenRouter model |
| --- | --- | --- | --- |
| Claude Code | Anthropic Messages | `deepseek-flash` | `anthropic/claude-haiku-5.5` |
| OpenCode | OpenAI Chat Completions | `deepseek-flash` | `openai/gpt-6-luna` |
| OpenCode | OpenAI Responses (HTTP) | `deepseek-flash` | `openai/gpt-6-luna` |
| OpenCode | Anthropic Messages | `deepseek-flash` | `anthropic/claude-haiku-5.5` |

Each track runs two cases:

1. **Compression (`at most 5 requests`):** the client runs `cat service.log` via its shell tool (`Bash` for Claude Code, `shell` for OpenCode) because Headroom `0.47.0` intentionally excludes `Read`/`Glob` outputs. The 132-line synthetic log has two decoy `ERROR` lines and a randomized `audit_code` on an omitted `INFO` line (`req-0066`). The harness verifies that `<ting-router-system>` and `<ting-router-mcp>` were injected, the tool result was compressed before leaving the router with the randomized value removed and a CCR marker present, the model called `ting_router_retrieve_context` with an observed hash, the retrieved payload matched and was not re-compressed, and one continued turn kept the forwarded prefix unchanged (reporting cache read tokens and read/previous-input ratio).
2. **Passthrough (`at most 1 request`):** a tool-less request on the same profiled Combo takes Path (b) (`no_tools`) and is forwarded untouched with zero injection, zero compression markers, and zero `session_bindings` rows.

Verdicts keep the no-content rule (no log lines, secret values, hashes, prompts, or replies):

- `headroom_unverified` (separate non-pass, exit 1): model answered without calling `ting_router_retrieve_context` with an observed CCR hash.
- `model_wrong_answer` (separate non-blocking outcome, never `passed`): model retrieved properly, all gateway checks held, and the answer or continuation token format/value was wrong.
- Failures with fixed categories: `headroom_compression_missing`, `headroom_retrieve_mismatch`, `headroom_prefix_changed`, `headroom_passthrough_modified`, plus standard provider/transport/budget categories.

Headroom is installed through `ting-router`'s own `HeadroomSidecarManager` (PyPI-only HTTPS egress, no provider key in the installer or sidecar environment) into a reusable cache directory outside the repository:

- Default path: `${XDG_CACHE_HOME:-~/.cache}/ting-router-live-smoke/headroom`
- Override: `TING_HEADROOM_CACHE=/absolute/path/outside/repo`
- First live run downloads about 1 GB from PyPI and requires Python 3.11+ with `venv`; later runs reuse the cache.
- Rehearsal (`--rehearse --tier headroom` or `--rehearse`) runs offline against an already prepared cache and refuses cleanly (exit 2) when the cache is missing.

Estimated cost from `pricing.ts` (2026-12-30, assuming 10,000 uncached input tokens/request, 24 requests, reasoning off):

- DeepSeek: `CNY 0.289152 off-peak / 0.578304 peak` at full 512 output cap (`CNY 0.264576 off-peak / 0.529152 peak` at 256 typical output).
- OpenRouter: `USD 0.030144` at full 512 output cap (`USD 0.027072` at 256 typical output).

## Extended Headroom modes, restart, and fail-open (`--tier headroom-ext`)

Included in `full` and selectable with `--tier headroom-ext`, with at most 28 requests per provider (reasoning off, output cap 512, no retries). The existing `--tier headroom` tier stays unchanged. Two tracks run against the same temporary loopback `ting-router`, real `/mcp`, and real managed Headroom `0.47.0` reusable cache:

| Client | Protocol | DeepSeek model | OpenRouter model |
| --- | --- | --- | --- |
| Claude Code | Anthropic Messages | `deepseek-flash` | `anthropic/claude-haiku-5.5` |
| OpenCode | OpenAI Responses (HTTP) | `deepseek-flash` | `openai/gpt-6-luna` |

Each track runs four cases against the 132-line synthetic log (`req-0010` `ERROR` carries a randomized `error_code` that survives `lossy_inline` and `ccr` compression; `req-0066` `INFO` carries a randomized `audit_code` that is dropped):

1. **`lossless` (`at most 3 requests`):** verifies the provider accepts the request, no CCR retrieval marker is forwarded, the `headroom-compress` rule really ran without degradation, `<ting-router-system>` is injected with `mcpCheck: "passed"`, and the continued turn keeps the forwarded prefix unchanged. `lossless` may save zero bytes on this log; bytes before and after are reported and a byte reduction is never required.
2. **`lossy_inline` (`at most 3 requests`):** verifies the tool output is strictly smaller upstream with no CCR marker, `req-0010`'s randomized `error_code` survives compression, `req-0066`'s `audit_code` is removed, and the continued turn keeps the forwarded prefix unchanged.
3. **Sidecar restart (`ccr`, `at most 5 requests`):** turn 1 compresses and asks only for the surviving `error_code` on `req-0010` (a retrieval already in turn 1 makes the restart claim `headroom_unverified`). Between turns the harness restarts the sidecar through `ting-router`'s admin API and checks the PID changed and `/health` is healthy. Turn 2 asks for `req-0066`'s removed `audit_code`, so the model must call `ting_router_retrieve_context` with the observed hash; the prefix stays unchanged and the exact original comes back without re-compression.
4. **Fail-open (`ccr`, `allowFailOpenOnSidecarError: true`, `at most 3 requests`):** the sidecar is stopped and verified down before turn 1; the tool output is forwarded uncompressed and marked `degraded: true` (`degradedReason: "sidecar_error"`). Before turn 2 the sidecar is started and verified healthy; the continued turn must keep that turn 1 history frozen uncompressed (no retroactive compression or marker) with the prefix unchanged.

Fixed content-free verdict categories for `--tier headroom-ext`:

- `headroom_unverified` (separate non-pass, exit 1): shell tool not run, retrieval happened already in turn 1 of restart, or turn 2 of restart did not retrieve with an observed hash.
- `model_wrong_answer` (separate non-blocking outcome, never `passed`): all gateway and retrieval checks held, and an answer or continuation token value/format was wrong.
- Failures: `headroom_unexpected_marker`, `headroom_rule_not_applied`, `headroom_compression_missing`, `headroom_retrieve_mismatch`, `headroom_prefix_changed`, `headroom_degraded_missing`, `headroom_frozen_history_compressed`, `headroom_failopen_modified`, `headroom_sidecar_lifecycle_failed`, plus standard provider/transport/budget categories.

Estimated cost from `pricing.ts` (2026-12-30, assuming 10,000 uncached input tokens/request, 28 requests, reasoning off):

- DeepSeek: `CNY 0.337344 off-peak / 0.674688 peak` at full 512 output cap (`CNY 0.308672 off-peak / 0.617344 peak` at 256 typical output).
- OpenRouter: `USD 0.035168` at full 512 output cap (`USD 0.031584` at 256 typical output).

## What this does not show

- WebSockets, `/compact`, or actual cache billing. Reasoning replay compares the native fields on the wire; it does not authenticate provider-issued opaque data. Rehearsal does not verify any real provider's cache or acceptance.
- `--tier headroom-ext` covers `lossless`, `lossy_inline`, mid-session sidecar restart, and opt-in fail-open on Claude Code Messages and OpenCode Responses only; it does not cover OpenCode Chat or OpenCode Messages for those extended cases.
- Neither Headroom tier exercises Responses `store: false` volatile eviction across `ting-router` restarts, Codex CLI, or multi-process concurrent `context.db` access.
- Real provider cache hit ratios on the Headroom continuation turn are reported, not guaranteed or asserted.
- Which backend of OpenRouter answered, or how often OpenRouter tried another one by itself. ting-router refuses the `provider` field from clients, so this test cannot pin a backend.
- The key is read from the terminal or, if set in the environment, handed from the launcher to the runner over a pipe. It is not in the runner's initial environment, arguments, or a handoff file. The clients are given only temporary gateway credentials. This is not a sandbox against same-user processes: the operator's shell may still hold the key, and the runner uses it in memory. Run only trusted client binaries.
- Proxy variables send other client connections to a wall that refuses and counts them. A client that ignores these variables is not stopped. Policies installed by a Claude Code administrator still apply.

## Where the values come from

Rechecked for the backlog tiers on 2026-12-31. Check them again before changing `plan.ts`.

- DeepSeek: [first call](https://api-docs.deepseek.com/), [Messages](https://api-docs.deepseek.com/guides/anthropic_api), [Responses](https://api-docs.deepseek.com/guides/responses_api), [thinking](https://api-docs.deepseek.com/guides/thinking_mode), [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion)
- OpenRouter: [authentication](https://openrouter.ai/docs/api/reference/authentication), [Responses](https://openrouter.ai/docs/api/reference/responses/overview) and its [request and usage schema](https://openrouter.ai/docs/api/api-reference/responses/create-responses.md), [Chat request fields](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request.md), [Messages](https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message), [reasoning and native replay](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens.md), [provider-specific reasoning](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens-providers.md), [routing](https://openrouter.ai/docs/guides/routing/provider-selection)
- Prompt caching: [DeepSeek KV cache](https://api-docs.deepseek.com/zh-cn/guides/kv_cache) (cache builds in seconds), [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) (client markers and a 512-token minimum for Haiku 5.5 and Sonnet 5.6), and [OpenRouter prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching.md) (Anthropic markers, automatic OpenAI caching from 1,024 tokens, and sticky routing).
- [Anthropic adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking) explains why a tool turn may have no reasoning even with effort configured. [OpenRouter usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting.md) and its linked API references distinguish reported charges and token counters.
- [Pricing table](pricing.ts) (2026-12-30): [DeepSeek list prices](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) and [OpenRouter public model list and reasoning capabilities](https://openrouter.ai/api/v1/models). DeepSeek rates use each request's send time in Beijing: peak Monday–Friday 09:00–12:00 and 14:00–18:00, otherwise off-peak. Chinese public holidays are not computed, and estimates that use a peak rate say so.
- Claude Code: [variables](https://code.claude.com/docs/en/env-vars), [options](https://code.claude.com/docs/en/cli-reference). OpenCode: [configuration](https://opencode.ai/docs/config), [models](https://opencode.ai/docs/models), [permissions](https://opencode.ai/docs/permissions)

## Working on this test

```sh
npm run check:live
TING_CLAUDE=/path/claude TING_OPENCODE=/path/opencode node --test tests/live/rehearsal.test.ts
```

The first command needs neither client nor network; its terminal tests use the Linux `script` utility (util-linux). The second runs both real clients against the fixture, and is best run where there is no network but loopback. It runs independent fixture plans in up to four lanes, keeps each plan serial, and isolates the timeout and process-cleanup checks from those lanes. It runs each launcher's full matrix once. `npm run check` and CI cover nothing in this directory.

## Phase 2 Headroom exit gate (manual, offline)

This is separate from the vendor smoke tests. It accepts no real credential. It needs a production build, local Claude Code 2.1.358 and OpenCode 2.7.0, Python 3.12 with `venv`, Node 24 or newer, and the locally available `docker.io/library/debian:trixie-slim` image on Linux x86-64 with `sudo -n podman`.

```sh
# From a clean-environment production-built checkout; supply a private, existing scratch directory.
stage=$(timeout -k 15s 17m bash tests/live/phase2-headroom-gate.sh prepare "$EVIDENCE_DIR")
timeout -k 20s 13m bash tests/live/phase2-headroom-gate.sh run "$stage"
```

Preparation uses ting-router's own Headroom manager for the pinned `headroom-ai[proxy]==0.47.0` installation and an HTTPS tunnel allowlist for PyPI. It copies executable files, not client configuration. The run admits only loopback networking, checks the namespace again before launching clients, and uses a fresh data directory with a read-only installed sidecar. The test command inside the container has `--test-timeout=600000`. The container runs with `apparmor=unconfined`, because the default Podman profile of the development host refused every TCP bind, including loopback; `--network=none`, dropped capabilities and read-only mounts stay in force.

One case runs first, with a provider that has no key, on a data directory, router and fake upstream of its own without `provider.key`: the first context write has to create that file. All later cases start on an empty data directory too, with providers that have a synthetic key. The gate keeps `strictMcpCheck` enabled, verifies that OpenCode title requests across all three protocols take the `no_tools` passthrough path unmodified, and runs four concurrent real clients against the managed Headroom sidecar to confirm parallel requests succeed without `context_busy` failures.

`gate-check` lines report assertions. `gate-request` lines report each client request that reached the router, including pre-dispatch rejections and MCP requests. They omit session identifiers, content, and credentials. `gate-proxy` lines, if present, are refused attempts to use the deny-only proxy. The synthetic binding test has its own fake upstream and does not count as a client or as evidence of a provider's signature acceptance. A failed or blocked client condition makes the command exit nonzero.
