# Bounded worker investigation

A one-shot, read-only investigation runner—not an automatic delegation extension. It exports only the reviewed semantic-search wrapper, with no conversation history, tools, repository access, Pi resource discovery or private reasoning. Candidate findings require independent reproduction before acceptance.

## Explicit model options

From the repository root, these commands **only print a manifest**; they do not contact a model:

```sh
node .pi/agent/benchmarks/worker-investigation/run.mjs
node .pi/agent/benchmarks/worker-investigation/run.mjs --model luna
node .pi/agent/benchmarks/worker-investigation/run.mjs --model astra-low
```

| Profile | Provider / model | Thinking |
|---|---|---|
| `haiku` (default) | `anthropic/claude-haiku-4-5` | off |
| `luna` (opt-in) | `openai-codex/gpt-5.6-luna` | low |
| `astra-low` (opt-in) | `openai-codex/gpt-6-astra` | low |

IDs were verified against the installed local catalogue. These choices affect only the worker, not the conversation or compaction settings. Model names/size are not speed rankings. A later, separately authorized one-shot comparison is recorded in [COMPARISON.md](COMPARISON.md): Astra-low finished faster on that task; Haiku could not authenticate. This is not a general benchmark. No automatic fallback or model selection occurs.

A live invocation additionally requires `--run HASH` using the exact reviewed source hash, current user authorization and an unused case admission. The present `semantic-wrapper-v1` admission is **already consumed**. Switching profiles does not create another allowance. Do not remove the admission file to repeat a trial; a future authorized experiment needs a separately reviewed case and budget.

## Bounds and accounting

- One model HTTP request; three-minute abort/deadline; no provider retries or recovery calls.
- Source at most 24 KiB; no automatic source discovery.
- Requested output limit 4,000 tokens. Codex does not honor that portable option, so its full catalogue output limit is reserved for budget admission instead. SSE is explicit to prevent an uncounted WebSocket path.
- Worst-case catalogue cost at most $1, using the largest input/cache and output rates across all listed tiers. Unknown prices/output limits or excessive worst-case cost refuse the run. A large model such as Astra may therefore need a separately approved budget before a live run can be admitted.
- Authentication is resolved by Pi's normal runtime. Model HTTP requests are counted by the injected fetch wrapper; authentication refresh traffic is outside that counter and carries no worker source bundle.
- Local admission/receipt files live under `~/.cache/pi-worker-investigations/semantic-wrapper-v1/`, mode 0700/0600. A consumed admission cannot be reused. Receipts contain hashes, limits, public usage and timing, not credentials, prompts or private reasoning. Provider error bodies are intentionally not retained.
- SDK catalogue cost is not an invoice, especially for subscription-backed models. Missing usage is unknown, not zero. Parent setup, verification and rework must be reported separately from model duration.

## First attempt: failed before instrumented model transport

Haiku was selected for the first case. The runner stopped after **738 ms**, with **zero instrumented model fetches**, no candidate and no valid usage receipt. The reserved worst-case SDK cost was $0.27. The precise original setup/authentication error was not retained, so no specific root cause or zero billed cost is asserted. A subsequent local probe blocked all fetches; it confirmed that authentication resolution can fail before the instrumented model transport. It made no live model request.

There was consequently no candidate to reproduce or repair, no completed delegated investigation, no measured quality result and no end-to-end speedup comparison. Local harness construction, catalogue inspection and failure diagnosis added overhead; they are not represented by the 738-ms attempt timer. The consumed admission is retained. This failure did not authorize a retry. The later user-approved three-model case has its own retained admission and report in [COMPARISON.md](COMPARISON.md); that allowance is also consumed.

## Historical fixtures and the production fix

The UTF-8 subprocess-capture bug found by the comparisons is now fixed in `extensions/semantic-search/index.ts`, with deterministic production regression tests. `capture-case.txt` preserves the exact pre-fix bundle (SHA-256 `44bc72df41ee5c779274650a1c6c48248bbfb4b2b6f54ae335a6de1d355f23de`) used by the closed simple comparisons. Historical reproduction tests and comparison dry-runs use that fixture rather than changing evidence when production evolves. The synthetic scheduler and its frozen oracle likewise remain deliberately unchanged. No admission is reopened and no new provider request is made by this separation.

## Local tests

```sh
node --test .pi/agent/benchmarks/worker-investigation/test-run.mjs
```

Tests cover dry-run defaults and explicit profiles, invalid arguments, one-fetch enforcement, conservative tier/output cost bounds, missing usage and exclusion of private thinking. They do not call a provider. Search and plan changes are validated by their separate regression suites.
