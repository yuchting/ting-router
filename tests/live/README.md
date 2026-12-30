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

Then run it with no arguments for all eight cases. Read the key without leaving it in the history of the shell, and answer the question with `yes`:

```sh
read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY
tests/live/deepseek-live-smoke.sh
unset DEEPSEEK_API_KEY
```

OpenRouter has no default model. Name one exact model that supports tools and can work without reasoning:

```sh
read -rs OPENROUTER_API_KEY && export OPENROUTER_API_KEY
tests/live/openrouter-live-smoke.sh --model author/model
unset OPENROUTER_API_KEY
```

| Option | Meaning |
| --- | --- |
| `--tier basic` | Four short replies, at most 4 requests. |
| `--tier full` | The default. Also four round trips with the Read tool, at most 12 requests together. |
| `--log FILE` | A new results file outside the repository, or a `live-smoke-*` file directly in `data/log/`. Otherwise, a new `0600` `data/log/live-smoke-<provider>-<UTC time>-<random>.jsonl` file is used. The path is printed at the start and end of the run. |
| `--case ID` | One case only. `--help` lists them. |
| `--execute` | Agrees to the plan without the question. |
| `--rehearse` | Uses a local fixture with a synthetic key. This shows that the test works, and nothing about the provider. |

Exit status: 0 if every case has passed, 1 if not, 2 if the run was refused before anything was sent, 130 or 143 after a signal.

## What is limited

- **Requests.** A short case may send one request, a Read case two, a run 12. The count is checked and raised before a request leaves the server, so an unanswered or canceled one counts too. A client that wants more is stopped, and its case fails. Nothing is repeated by this test.
- **Output.** Each request asks for at most 512 output tokens, with thinking turned off. DeepSeek documents that it can raise this limit for these clients in thinking mode.
- **Not the cost.** There is no limit in USD. Only the limit of your key or account is one.
- **Target.** The key goes only into its own header, and only to the documented address of its provider over verified TLS. No model list is read, and there is no other model to fall back to. A run in CI is refused.

## Results

The file has one line for the run, one for each case and one summary: versions, protocol, model, counts, times, token usage, fixed check names and a fixed category. It has no prompt, no answer, no header and no text of an error. `mode` is `live` or `fixture`.

| Outcome | Meaning |
| --- | --- |
| `passed` | The client, the server and the request that left the server all agree: the right protocol, a regular end, the expected token, and for Read the call and its result in the second request. |
| `failed` | See `category`. `budget_exhausted` means that the client wanted more requests than planned. |
| `unsupported` | The provider answered with status 404: it does not have this model or endpoint. |
| `not_run` | The run was interrupted, or the provider had refused the key before. |

## What this does not show

- Signed or encrypted reasoning, WebSockets, `/compact`, the billing of caches, and Combos that change the protocol.
- Which backend of OpenRouter answered, or how often OpenRouter tried another one by itself. ting-router refuses the `provider` field from clients, so this test cannot pin a backend.
- The launcher passes the selected provider key over a pipe, not in the runner's initial environment, arguments, or a handoff file. The clients are given only temporary gateway credentials. This is not a sandbox against same-user processes: the operator's shell may still hold the key, and the runner uses it in memory. Run only trusted client binaries.
- Proxy variables send other client connections to a wall that refuses and counts them. A client that ignores these variables is not stopped. Policies installed by a Claude Code administrator still apply.

## Where the values come from

Read on 2026-12-30. Check them again before changing `plan.ts`.

- DeepSeek: [first call](https://api-docs.deepseek.com/), [Messages](https://api-docs.deepseek.com/guides/anthropic_api), [Responses](https://api-docs.deepseek.com/guides/responses_api), [thinking](https://api-docs.deepseek.com/guides/thinking_mode), [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion)
- OpenRouter: [authentication](https://openrouter.ai/docs/api/reference/authentication), [Responses](https://openrouter.ai/docs/api/reference/responses/overview), [Messages](https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message), [reasoning](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), [routing](https://openrouter.ai/docs/guides/routing/provider-selection)
- Claude Code: [variables](https://code.claude.com/docs/en/env-vars), [options](https://code.claude.com/docs/en/cli-reference). OpenCode: [configuration](https://opencode.ai/docs/config), [models](https://opencode.ai/docs/models), [permissions](https://opencode.ai/docs/permissions)

## Working on this test

```sh
npm run check:live
TING_CLAUDE=/path/claude TING_OPENCODE=/path/opencode node --test --test-concurrency=1 tests/live/rehearsal.test.ts
```

The first command needs neither client nor network. The second one runs both real clients against the fixture, and is best run where there is no network but loopback. `npm run check` and CI cover nothing in this directory.
