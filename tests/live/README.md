# Live smoke tests

Two manual tests that send real, paid requests to a provider through ting-router, from the real command line clients:

| Client | Protocol |
| --- | --- |
| Claude Code | Anthropic Messages |
| OpenCode | OpenAI Chat Completions |
| OpenCode | OpenAI Responses over HTTP |
| OpenCode | Anthropic Messages |

Each case starts a ting-router of its own on `127.0.0.1` with empty databases, one provider and one model, and an empty profile and workspace for the client. Afterwards all of it is deleted. Your `.env`, databases and client profiles are neither read nor changed. Under the checkout's `data/`, the only file written is this run's private JSONL result in `data/log/`; no existing data or log contents are read.

## Before the first run

- Linux, Node.js 24.12 or newer, and installed dependencies in this checkout. No build is needed. Rehearsed with Node.js 24.24.0 and 26.15.1.
- Claude Code 2.1.358 and OpenCode 2.6.7, or a later version with the same first number. The results say which one ran, and whether it is the version that this test was written for. If the programs are not in `PATH`, set `TING_CLAUDE` and `TING_OPENCODE` to their absolute paths.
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

Without a provider key in the environment, enter it at `input deepseek key: ` or `input openrouter key: `. The terminal does not echo it; an empty line or Ctrl+C cancels without sending anything. If `DEEPSEEK_API_KEY` or `OPENROUTER_API_KEY` is already set for the selected provider, the launcher says it is using that variable. Help, plans and rehearsals never prompt for a key. Live runs are refused in CI, and key entry requires a terminal.

Read the plan and then type `yes` to send the paid requests. DeepSeek uses `deepseek-flash` for all eight cases. OpenRouter uses this native-format matrix (one short and one Read case per client and format):

| OpenRouter model | Native format and clients | Reasoning | Output cap | Requests |
| --- | --- | --- | ---: | ---: |
| `anthropic/claude-haiku-5.5` | Messages: Claude Code and OpenCode | off | 512 | 6 |
| `anthropic/claude-sonnet-5.6` | Messages: Claude Code and OpenCode | low | 2048 | 6 |
| `openai/gpt-6-luna` | Chat Completions and Responses: OpenCode | off | 512 | 6 |
| `openai/gpt-6.2-sol` | Chat Completions and Responses: OpenCode | low | 2048 | 6 |

Anthropic models use the Anthropic format and OpenAI models use both OpenAI formats, to test each format natively. No OpenRouter case changes protocols.

| Option | Meaning |
| --- | --- |
| `--tier basic` | Short replies only: at most 4 DeepSeek or 8 OpenRouter requests. |
| `--tier full` | The default. Also Read round trips: at most 12 DeepSeek or 24 OpenRouter requests. |
| `--model NAME` | Narrow to one model in the provider's matrix; all other names are refused. |
| `--log FILE` | A new results file outside the repository, or a `live-smoke-*` file directly in `data/log/`. Otherwise, a new `0600` `data/log/live-smoke-<provider>-<UTC time>-<random>.jsonl` file is used. The path is printed at the start and end of the run. |
| `--case ID` | One case only. `--help` lists them. |
| `--execute` | Agrees to the plan without the question. |
| `--rehearse` | Uses a local fixture with a synthetic key. This shows that the test works, and nothing about the provider. |

Exit status: 0 if every case has passed, 1 if not, 2 if the run was refused before anything was sent, 130 or 143 after a signal.

## What is limited

- **Requests.** A short case may send one request and a Read case two. A full run may send 12 to DeepSeek or 24 to OpenRouter. The count is checked and raised before a request leaves the server, so an unanswered or canceled one counts too. A client that wants more is stopped, and its case fails. Nothing is repeated by this test.
- **Output.** The gate checks the exact cap for each model: 512 with reasoning off; 2048 with reasoning at the lowest supported effort, `low`. Reasoning counts against the output cap. On OpenRouter Messages, `low` uses adaptive `thinking` with `output_config.effort`; Chat Completions and Responses use `reasoning.effort`.
- **Not the cost.** There is no spending limit in CNY or USD. Use a limited key or account.
- **Target.** The key goes only into its own header, and only to the documented address of its provider over verified TLS. No model list is read, and there is no other model to fall back to. A run in CI is refused.

## Results

The JSONL file has a run header, one row per case, per-model totals and a run summary. It contains versions, protocols, models, counts, times, usage, fixed check names and fixed categories. It has no prompt, no answer, no reasoning text or signature, no header and no error text. `mode` is `live` or `fixture`.

The terminal and JSONL show requests, input (including cache reads and writes), cache-read, cache-write, output (including reasoning), reasoning, and estimated cost. Unknown counts are not zero. If only part of a total is known, the result says it is a lower bound and identifies how many requests have unknown values. An unreported cache breakdown or write TTL may leave the estimate partial. The list-price estimate is not a bill; it uses CNY for DeepSeek or USD for OpenRouter. The test leaves the clients' native prompt caching enabled.

OpenRouter results also show the charge **reported by OpenRouter** in USD, separately from the estimate. JSONL has a `usage.reportedCost.perRequest` entry for each admitted request in send order, plus subtotals and unknown-request counts by case, model, and run. A missing charge is unknown, not free. OpenRouter documents `usage.cost` on the Chat usage chunk and `response.usage.cost` on terminal Responses events. The Messages streaming schema does not guarantee a charge; an explicit `message_delta.usage.cost` is used if present. No extra billing request is made. Both reported and estimated rehearsal amounts are synthetic, not real.

| Outcome | Meaning |
| --- | --- |
| `passed` | The client, the server and the request that left the server all agree: the right protocol, a regular end, the expected token, and for Read the call and its result in the second request. At low effort, the client must also return the two file values in the requested order and replay any reasoning it received on the tool turn. A provider can skip reasoning for that turn, so a passing Read does not always verify replay. |
| `failed` | See `category`. `budget_exhausted` means that the client wanted more requests than planned. |
| `unsupported` | The provider answered with status 404: it does not have this model or endpoint. |
| `not_run` | The run was interrupted, or the provider had refused the key before. |

The case line, JSONL `reasoningReplay` field, and run totals distinguish `verified`, `not_produced`, and `not_applicable`. `not_produced` means the tool turn was observed with no reasoning and replay was **not verified**. Missing or altered history is `not_replayed` and fails the case. A witness parse error or size limit is `observation_failed`, not evidence of absent reasoning; a tool turn the witness could not observe is `not_observed`.

## What this does not show

- WebSockets, `/compact`, the billing of caches, and Combos that change the protocol. Reasoning replay compares the native fields on the wire; it does not authenticate the provider's opaque data. The fixture sends cache usage for the harness to verify its reckoning, but does not exercise a live provider's cache.
- Which backend of OpenRouter answered, or how often OpenRouter tried another one by itself. ting-router refuses the `provider` field from clients, so this test cannot pin a backend.
- The launcher passes the selected provider key over a pipe, not in the runner's initial environment, arguments, or a handoff file. The clients are given only temporary gateway credentials. This is not a sandbox against same-user processes: the operator's shell may still hold the key, and the runner uses it in memory. Run only trusted client binaries.
- Proxy variables send other client connections to a wall that refuses and counts them. A client that ignores these variables is not stopped. Policies installed by a Claude Code administrator still apply.

## Where the values come from

Read on 2026-12-30. Check them again before changing `plan.ts`.

- DeepSeek: [first call](https://api-docs.deepseek.com/), [Messages](https://api-docs.deepseek.com/guides/anthropic_api), [Responses](https://api-docs.deepseek.com/guides/responses_api), [thinking](https://api-docs.deepseek.com/guides/thinking_mode), [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion)
- OpenRouter: [authentication](https://openrouter.ai/docs/api/reference/authentication), [Responses](https://openrouter.ai/docs/api/reference/responses/overview), [Messages](https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message), [reasoning and native replay](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens.md), [provider-specific reasoning](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens-providers.md), [routing](https://openrouter.ai/docs/guides/routing/provider-selection)
- [Anthropic adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking) explains why a tool turn may have no reasoning even with effort configured. [OpenRouter usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting.md) and its linked API references distinguish reported charges and token counters.
- [Pricing table](pricing.ts) (2026-12-30): [DeepSeek list prices](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) and [OpenRouter public model list and reasoning capabilities](https://openrouter.ai/api/v1/models). DeepSeek rates use each request's send time in Beijing: peak Monday–Friday 09:00–12:00 and 14:00–18:00, otherwise off-peak. Chinese public holidays are not computed, and estimates that use a peak rate say so.
- Claude Code: [variables](https://code.claude.com/docs/en/env-vars), [options](https://code.claude.com/docs/en/cli-reference). OpenCode: [configuration](https://opencode.ai/docs/config), [models](https://opencode.ai/docs/models), [permissions](https://opencode.ai/docs/permissions)

## Working on this test

```sh
npm run check:live
TING_CLAUDE=/path/claude TING_OPENCODE=/path/opencode node --test --test-concurrency=1 tests/live/rehearsal.test.ts
```

The first command needs neither client nor network. The second one runs both real clients against the fixture, and is best run where there is no network but loopback. `npm run check` and CI cover nothing in this directory.
