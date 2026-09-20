# Isolated agent-loop benchmark

Reusable correctness, runtime and usage measurement extracted from the retired context-management
experiments. It launches an ordinary `pi --mode json` child, not an SDK-controlled agent. It is
outside the extensions directory and is never loaded into normal Pi sessions.

**No performance improvement is established.** Historical runs and failures remain under the
`archive/context-experiments-2026-09-20` jj bookmark. Relocation and changed defaults produce a
new benchmark fingerprint; do not compare a new run directly with those old calibrations.

## Local checks (no provider requests)

From this directory:

```sh
node --test test-*.mjs
# Supply a locally configured provider/model and thinking level for CLI initialization:
node run.mjs raw native self-test
```

The runner requires explicit `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL`; there is no model
fallback. `self-test` invokes a registered command instead of an agent prompt. Verify the result
has zero requests/responses. For a network-enforced wiring check on macOS, prefix it with:

```sh
sandbox-exec -p '(version 1)(allow default)(deny network*)' node run.mjs raw native self-test
```

Tests require macOS `sandbox-exec`, Node, the installed Pi package under `/opt/homebrew`, and the
repository's supervised-Bash process owner. Only disposable fixture directories are removed by
tests. The CLI self-test retains its private artifact directory for inspection.

## Real trials require a fresh task and budget decision

The following commands **send model requests**. Previous experimental allowances are closed;
retaining this harness does not renew them.

```sh
node run.mjs raw native       # unchanged public-test TAP; default arm/profile
node run.mjs receipts native  # compact fully successful test output, recoverable original TAP
```

The frozen workload, `mini-db-v1`, has three phases: CSV/query support, a transactional database,
and snapshot/CLI compatibility. Public suites have 85/95 checks; independent grading has 8/21/25
checks. Grader source stays outside the writable fixture. Correctness is necessary before a
runtime or cost comparison; the fixture is not adversarial proof against a grader-aware agent.

Both arms have the same prompts, model, thinking, tools, tests and native Pi compaction. Only
successful `bench_test` output differs. Receipts include every passing test identity, exit status,
source digest and a `bench_log` recovery handle. Failures, source changes, truncation, unexpected
output and uncertain accounting retain raw output. Recovery reads the original log, never reruns
the execution. Receipt formatting remains benchmark-only, not a global test-output interceptor.

The default `native` profile leaves the model's context window unchanged and uses explicit fixture
compaction defaults of 16,384 reserved / 20,000 recent tokens. Optional `stress32k` and `stress64k`
profiles remain for controlled stress measurements: only the child's client context budget and
fixture settings change, never the actual provider limit or main session. They are not production
headroom measurements. There is **no custom summarizer or summary-effort override**.

## Measurement and interpretation

Record wall time, tested task score, tool/request counts, input/output/cache usage, SDK-estimated
cost, recovery work, protected-file integrity, and native compaction starts/ends and pauses.
Incomplete events, interrupted requests and missing usage remain explicit failures or unknowns;
no compaction is right-censored, not infinite headroom. Raw event contents are discarded.

`compare.mjs` retains the original conservative matched raw/receipt comparison: identical frozen
configuration, ordered A/B/B/A/A/B trials, all correctness checks passing, at least 10% median
runtime or estimated-cost improvement, improvement in every pair, and no greater than 10%
regression in the other measure. It rejects duplicate trials and configuration mismatches. It
is not yet a general comparator for different models, workers or retrieval strategies.

The runner has local ceilings of twenty minutes, 45 observed requests and $6 SDK-reported cost per
real run. These are cancellation limits, not prepaid allowances or guaranteed remote billing caps.
One in-flight request can overrun or have unknown usage. Agree on an aggregate allocation before
running a series; this CLI does not implement a cross-run spending ledger.

## Isolation

Each run uses a private disposable fixture, no shared mutable jj workspace, no inherited goal/
cmux bindings, no discovered global extensions/skills/context files, and no saved Pi transcript.
Normal configured authentication is used only by the CLI; test subprocesses get a minimal
credential-free environment. Test processes use the existing lifeline/process-group supervisor.

Tools may read only the fixture and write only `src/` or `cli.mjs`. There is no arbitrary Bash or
publishing tool. Public tests run exclusively, cannot write source/protected files, and are denied
network and other user/temp contents by a macOS sandbox. Canary tests check those restrictions;
this is not a whole-machine VM. Denials retain fixed reason counters, not paths or arguments.

Metrics retain numeric/enum observations and tested source digests, not prompts, reasoning or raw
Pi events. Generated source and original test logs remain private artifacts. No main-session
settings, compaction behavior or stored conversation history are changed.
