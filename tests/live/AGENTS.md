# Live smoke test guide

The rules of the root [AGENTS.md](../../AGENTS.md) apply. [README.md](README.md) explains the test to operators.

- **Never start a live run.** Only the operator does, with a key of their own. Develop and verify with `npm run check:live`, `--plan`, `--rehearse` and `rehearsal.test.ts`, on a machine or in a container without a public network. Never ask for a key, and never read one from a file.
- **Keep it out of everything automatic.** `eslint .`, `tsc`, `npm test`, `npm run check` and the workflows must not find this directory. `guards.test.ts` checks that. Do not name a file here `eslint.config.*`, because ESLint finds such a file by itself.
- **The gate is the limit.** `gate.ts` judges and counts each request in one step, before it is sent. Do not move the count behind an `await`, do not give a request back after a failure, and do not raise a limit to make a case pass. If a client needs more requests, its case fails.
- **Real clients only.** A request made by this code is never evidence for a client. It may only test the guards.
- **A key and a local address never meet.** Only `liveTransport()` takes a key, and it has no address. Only `fixtureTransport()` takes an address, and it makes its own key.
- **Results have no content.** Write numbers, versions and fixed words only. Do not add texts of a client, a provider or an error, not even shortened ones.
- **Data is mostly off-limits.** A run may create a private `data/log/` directory if missing, but may only create and write its own new `live-smoke-*` result there. Never read, follow links to, clean, rotate, replace or delete anything else under `data/`. Tests must inject a disposable repository, not write to a checkout's real `data/log/`.
- **Values of a provider come from its documentation**, with a link in README.md, never from memory.
- **Do not weaken a check** so that a rehearsal passes. Show with a fault in `fixture.ts` that a new check can fail.
