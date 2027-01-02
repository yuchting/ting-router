# Usage, prices and logs

## What is recorded

ting-router records each request to `/v1/chat/completions`, `/v1/responses`, and `/v1/messages` when it has ended. A **request** is what a client sent. An **attempt** is one model whose turn came in it. A Combo can need several attempts for one request. The console counts them apart and links them by a trace ID that ting-router generates.

| Level | Recorded |
| --- | --- |
| Request | trace ID, time, duration, client protocol, streamed or not, API key (ID and name), public name, kind of session ID, context modifier revision, outcome, status and [error code](#error-codes) |
| Attempt | position, time, duration, time to the beginning of the answer, provider, configured model, model named in the answer, whether the provider was contacted, outcome, status and error code, token counts, price version, cost |

Names are copied, so later changes of a key or provider do not alter a record. The [outcomes](combos.md#what-is-recorded) say how a request ended in substance.

- A request without a valid key is recorded without a key. A model name that does not exist is not stored.
- At most 60 requests per minute that were refused before a key was accepted are recorded. Others are only counted, so that nobody can fill the history from outside.
- A request that is still running is not shown. If the process is killed, running requests are not recorded. A regular stop ends open answers after 5 seconds, records them as `canceled`, and waits up to 5 seconds for them to be stored. What storage did not take by then is lost.
- Model lists, and tests of models and proxies in the console, are not recorded. A model test can be billed by the provider.

### Error codes

Records and the console log contain only codes from a fixed set. An error of ting-router itself has the code that the client gets. The code or type that a provider chose can be any text, so it is replaced by one of these: `provider_auth_failed`, `provider_error`, `provider_not_found`, `provider_overloaded`, `provider_policy_refusal`, `provider_quota_exhausted`, `provider_rate_limited`, `provider_request_rejected`, `provider_request_too_large`, `provider_server_error`, `provider_timeout`. The answer to the client is not affected and still has the provider's code.

## Token counts

Counts are read from the provider's own answer, before it is translated. Nothing is added to a request to obtain them. An OpenAI-compatible provider often reports usage in a Chat Completions stream only if the client asks with `stream_options.include_usage`; otherwise the usage of this stream is unknown. For translated streams ting-router has always asked.

| Kind | OpenAI formats | Anthropic format |
| --- | --- | --- |
| Input, total | reported | sum of the three below, if all are known |
| Not cached | total minus cache reads and writes | `input_tokens` |
| Cache reads | part of the total | separate count |
| Cache writes | part of the total, if reported | separate count, for 5 minutes and 1 hour if reported |
| Output | reported, including reasoning | the same |

- **What a provider does not report is unknown, never zero.** Sums contain the known counts only and say how many attempts they do not cover.
- Reasoning is a part of output and is not counted twice.
- Counts in streams are cumulative. The last one replaces earlier ones.
- **An output count is only taken from the end of an answer.** In Chat Completions that is a report with or after the finish reason of every choice that has begun; in the Messages format one with or after the stop reason; in Responses the final event. If the end has no valid count, the output is unknown, whatever was reported before.
- When a stream breaks off or the client leaves, the input that was reported stays known. The output is unknown unless the final count had arrived. The provider may bill it.
- A failed attempt keeps the counts that its provider reported, also in an error response of up to 64 KiB. ting-router does not read the body of responses with status 401, 403, 407, or a redirect.
- If cache counts contradict the total, such as more cached tokens than input, only the total is kept. A count above 10^12, or one that is no whole number, is unknown.
- For Anthropic, the writes for 5 minutes and for 1 hour are each kept as reported, also if the other one is missing.
- Lifetimes of OpenAI cache writes are not kept apart. If a provider reports writes for 12 hours, the cost of these writes is unknown.

## Prices

A price belongs to a provider and a model name of that provider. Public names and Combos have no price.

**Which price applies.** First the model named in the provider's answer, then the configured name. If the answer names several, the one next to the final counts is used, since the first events of a stream can repeat the name that was asked for. The provider must be the same, and the name must match exactly, including upper and lower case. There are no patterns and no default price. Without a match the cost is unknown.

**Versions.** Every change adds a version, which applies from then on. Versions cannot be changed. An attempt uses the version in force when it ended, and its record keeps the version and all rates. Later changes, a restore, or the deletion of the provider therefore change no recorded cost. Costs are not calculated for earlier attempts afterwards. Deleting a provider deletes its prices. A provider that uses an [account](accounts.md) can have no price, because its use counts against a plan.

**Rates** are US dollars per million tokens, from 0 to 99,999.999999 with at most six decimal places. No other currency is supported, and nothing is converted.

| Rate | Used for |
| --- | --- |
| Input, not cached | uncached input |
| Cache read | cache reads |
| Cache write, lifetime not reported | the part of the cache writes that is in neither of the two counts below |
| Cache write, 5 minutes and 1 hour | cache writes that the provider reports for these lifetimes |
| Output | output including reasoning |

**A missing rate is unknown, not zero.** Enter `0` for tokens that are free. One rate never stands in for another.

| Cost | Meaning |
| --- | --- |
| complete | Every kind of token that was used has a count and a rate |
| assumed | Complete only because "count all input as not cached" is on for this price, and the provider did not report cache use. Invalid or contradictory cache counts are a report, so they give "partial" |
| partial | The amount covers the known part only |
| unknown | No price, no counts, no part that can be calculated, or an amount above about 9.2 million dollars for one attempt |

In the OpenAI formats, a missing count of cache writes alone does not make a cost partial: such a server counts them as ordinary input.

Amounts are whole numbers of 10^-12 dollars. They are never rounded, and sums are exact. They are calculated from the rates that you entered and can differ from the bill of the provider.

**Not supported yet:** rates by context size, region, service level, or batch, prices of tools, images, and audio, discounts, and prices that begin in the future.

## Filters and sums

A request can have attempts at several providers. **With a filter for a provider or a model, attempts, tokens, and costs cover the matching attempts only,** in the overview, the periods, the groups, and the list of requests. The console says so, and the API marks such answers with `"scope": "matching"`. A request counts if at least one of its attempts matches, and its outcome is always that of the whole request. With the other filters, all attempts of the selected requests count (`"scope": "all"`).

Each sum and each period also says for how many attempts the amount is not known. If that is all of them, "unknown" is shown instead of an amount.

## Detail logs

Off by default. While they are off, no request content is copied or kept for them. Turn them on under Settings, "Detail logs and retention".

For each request whose body was read, a detail holds:

- the request, and what a context modifier made of it
- the context modifier revision, and what each rule did
- for each attempt: format, endpoint, model, and the error text
- the answer, if it was not streamed. **Streams are never recorded.**

**Details can contain private content.** They hold texts of prompts, tool calls, and answers. The following is removed before anything is stored:

| Removed | How |
| --- | --- |
| Fields that ting-router does not know, user and session fields, signatures, encrypted content | left out; only their number is shown |
| The client's API key and session ID | wherever they appear literally, inside JSON, or URL-encoded |
| Well-known forms: bearer tokens, cookies, `Authorization` lines, common key prefixes, private keys, JSON Web Tokens, `password=...` and similar | replaced by `[redacted]` |
| Members of tool arguments, tool results, and schemas whose name suggests a secret | replaced by `[redacted]`, with everything below them |
| Credentials and queries in URLs | left out |
| Images, audio, files, long Base64 texts; members of tool arguments with names such as `data`, `bytes`, or `image_base64` | replaced by a note |

- **Session IDs** are looked for in the headers and fields that known clients use, up to 1,024 characters. One with fewer than 8 characters, such as `a1`, can also be part of ordinary words. Every word that contains it is then left out as a whole. With an ID such as `a`, little of the text remains.
- **Texts that contain JSON** are read as JSON if they consist of nothing else and are not longer than 32,768 characters. In all others, a list or object after a name that suggests a secret has no recognizable end, so the rest of the text is left out.
- Values of `user`, `safety_identifier`, and `metadata` with fewer than 8 characters are treated as ordinary words.

This finds common forms only. A password in an ordinary sentence, a name, or a medical record is not recognized. Some harmless texts are removed too. Request and response headers are not stored.

| Limit | Value |
| --- | --- |
| One text | 8,192 characters |
| One body | about 48,000 characters, 1,500 values, 24 levels |
| One detail | 262,144 characters |
| Characters that are read of one body | 131,072 |
| Memory for details, until they are stored | 32 MiB, apart from the [memory of requests](providers.md#limits). It is reserved before a copy is made |

Shortened parts are marked. Of a long conversation, the first and the newest messages are kept. If there is no memory or room for a detail, the request is served and recorded as usual, and marked as "could not be stored".

### Turning details off

From the moment at which the server handles the admin's request, nothing more is collected, also for running requests. What they had collected is dropped at once, and it does not come back if details are turned on again. Such requests are recorded without a detail.

- A detail that is waiting to be written is not stored either. The writing thread checks this after it has got the write lock. Only one that it is writing at that very moment can still be stored. It is then an ordinary existing detail.
- Existing details stay until their time is over. A detail that was deleted is shown as such.
- Details are on only after the file has confirmed it. If several changes are made at the same time, the last one holds, and the others are answered with `history_changed`.

**If the file cannot store that details are off,** they are off all the same. The answer is an error that says so, the settings page shows it, and the server tries again every 10 seconds. It also creates the empty file `history.db.details-off`, which keeps details off after a restart, until the setting is stored. If that file cannot be created either, or is lost in a power failure, **a restart can turn details on again.** The message says when this is the case. Then repair the storage first, or move `history.db` away as described [below](#recovery).

Details are also not recorded while the state of the storage is not "ok": before the settings were read, after an entry could not be stored, and after the writing thread ended. When storage works again, the stored setting applies. Requests that were running when the thread ended get no detail.

## Console log

The Console log page shows the newest 200 entries and loads older ones when you scroll up or use the button. It lists starts and stops, ended and refused requests, failed attempts, modifier pipeline outcomes on profiled Combos (`request.modifier_applied` at `info` when session and tools are present, `request.modifier_skipped` at `warn` with reason `no_session` or `no_tools`, protocol, and a bounded sanitized User-Agent), sign-ins, OAuth account lifecycle events (sign-in start, completion, failure, and cancellation, token refresh and refresh failures, disconnections, and quota fetch failures, recorded under source `oauth`), changes by admins, and events of the storage. Entries are made from fixed texts with codes, numbers, and trace IDs. They never contain error messages, names, addresses, or content. The output of the process itself is not stored.

On the Usage page, each request on a profiled Combo displays a marker in the request list and in the request detail view: **Modifier applied** (with profile and revision in the detail view), or **Modifier skipped** with the reason (`no_session` or `no_tools`).

## Storage and retention

Everything on this page except prices is in `history.db`, in the data directory or in `TING_HISTORY_DIR`. Prices are in `ting.db`.

| Data | Deleted after | At most |
| --- | --- | --- |
| Usage records | no time limit | 500,000 requests, 10,000 of them refused without a key |
| Details | 7 days; or 30, 180, no time limit | 512 MiB |
| Console log | 7 days; or 30, 180, no time limit | 100,000 entries |
| The file `history.db` | - | 4 GiB, see [Disk space](#disk-space) |

**"No limit in time" still has the limit in the last column.** Beyond it, the oldest entries are deleted.

Cleanup runs at the start, every minute, and after a change of the settings. It deletes at most 500 entries at a time, and new entries are stored in between. A shorter period deletes older entries at once. Deleted content is overwritten, and the file shrinks. Until the next checkpoint of SQLite, copies can remain in `history.db-wal`; file system snapshots and backups made by other tools are not affected at all.

**If only the history fails, requests go on.** Threads of their own write and read the file. Up to 5,000 entries wait for them. Beyond that, or if the file is full, locked for long, or damaged, entries are lost. The settings page shows the current state and, since the start of the server, what was lost, shortened, only counted, or deleted. Once storage works again, the console log mentions the loss. If a power failure interrupts the system, the last entries can be missing.

### Disk space

**A file of its own does not give the history space of its own.** It keeps locks and damage apart from `ting.db`. But if both are on one file system and it is full, `ting.db` cannot be written either: signing in, changes in the console, and new client sessions of Combos then fail.

The 4 GiB are a limit of SQLite for the main file, not for all that the history needs:

| Also needed | Size |
| --- | --- |
| `history.db-wal` | Usually up to 16 MiB. It grows while a long query, or another program, reads an older state. Above 256 MiB no more details are taken in; requests and log entries still are |
| Temporary files of SQLite for reports | Grows with the number of requests in the period; only while a report runs, in the system's temporary directory. Not measured |
| `backup-usage` | The size of the usage records, at the destination |
| `restore-usage` | The size of the backup, next to `history.db`, and what is added to it |

What the server does itself:

- From 90 % of 4 GiB on, the cleanup deletes the oldest details, then the oldest log entries except 1,000, then the oldest requests, until it is below that.
- If an entry does not fit before that, one batch of old details or log entries is deleted, and there is one more attempt. If that fails, the entry is lost and counted.
- With less than 256 MiB of free space on the file system of `history.db`, no new details are stored. The settings page shows this. It is a precaution, not a guarantee: other entries and other programs can still use up the rest.

**To protect `ting.db`, put the history on a file system or quota of its own.** Set `TING_HISTORY_DIR` to a directory there, with at least 5 GiB. Make sure that it is mounted before the server starts. If it is not, the server creates the directory on the parent file system. With systemd, use the tested [drop-in and steps](deployment.md#history-on-its-own-volume); the unit alone does not allow writes there. If both have to share one, keep at least 6 GiB free for the history in addition to what `ting.db` and its backups need, and monitor it. ting-router cannot enforce more than that.

To move an existing history, stop the server, move `history.db` and all files whose name begins with `history.db-` or `history.db.`, set the variable for the server and the CLI, and start it.

### Recovery

A damaged `history.db` is never deleted automatically.

1. Stop the server. While it runs, it would go on writing to the moved file.
2. Move `history.db`, `history.db-wal`, and `history.db-shm` to another place together. Without the -wal file, the newest entries are missing.
3. Start the server. It creates a new file. Its settings are the defaults, so detail logs are off.
4. If the usage records of the old file are still readable, add them with `restore-usage`.

After a temporary problem, such as a lock or a full disk, nothing has to be done: the writing thread tries again. If the thread itself ends, it is started again after 10 seconds.

Reports cover at most 366 days. One over all 500,000 requests took about 8 seconds on the development machine, and one over 17,000 requests 0.3 seconds. Meanwhile requests are served and recorded.

Protect the data directory. Everyone who can read `history.db` can read the details, and it is not encrypted.

### Backup of usage records

```sh
npm run admin -- backup-usage /path/to/usage.db
npm run admin -- restore-usage /path/to/usage.db
```

Both work while the server runs.

- The copy contains usage records only. Details, the console log, and the settings of the history are left out, because they are private. They are not read either: the records go directly into a new file, all from one state of the history.
- Both commands work in a directory `.ting-snapshot-...` next to the file that they write, and remove it at the end. If a command is killed, delete this directory. It contains usage records, but no details and no log.
- Restoring **adds** records. Nothing that exists is changed or deleted. Records that are there already are recognized by their trace ID, so the command can be repeated.
- The structure and the usage records of the file are checked first.
- `restore-usage` keeps to the 4 GiB limit of `history.db`. If it is reached, the command fails and says how many requests were added.
- If more than 500,000 requests result, the next cleanup deletes the oldest.

The ordinary `backup` and `restore` do not touch usage and logs. After a restore of an older configuration, records can name keys and providers that no longer exist.

### Upgrade

The first start upgrades `ting.db` for prices and creates `history.db`. Earlier requests are not recorded. Earlier releases refuse the upgraded `ting.db`, so make a backup first. They ignore `history.db`.
