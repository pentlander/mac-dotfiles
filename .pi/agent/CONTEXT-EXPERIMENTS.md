# Context experiments: what we tried and why we stopped

## Decision

The objective is **less time to correct completed agent work**, not smaller context for its own
sake. The custom compactor and pruning experiments did not establish an end-to-end speedup.
They have been removed from the active stack. Native Pi compaction remains unchanged.

This is not a claim that compaction, vector retrieval or small models are generally ineffective.
It is a record of the particular approaches tested here and the evidence they failed to establish.

## What remains useful

The existing foundation changes remain separate:

- `utonrtzr`: bounded saved-history recovery and source-backed findings.
- `wyllpmom` / `kmxrtrqm`: bulk progress updates and recovery-schema reload safety.
- `rxvuslvu`: opt-in, numeric-only context/usage accounting. No rewriting or model calls.
- `ykzpknko`: compact receipts for goal-tool mutations, without losing SQLite authority.

Extracted into separate changes:

- `zulrqpru`: the [isolated agent-loop benchmark](benchmarks/agent-loop/README.md), with independent
  correctness checks, protected fixtures, complete failure/usage accounting, original-log recovery
  and matched-comparison checks. It now lives outside the extensions directory. Its default is the
  native context profile; optional stress profiles remain explicit. The unused custom summary-effort
  helper was dropped. No performance win or renewed provider-call allowance is implied.
- `uqqyzqrt`: [search output formatting](extensions/tree-sitter-nav/README.md): native file headings,
  preserved match/context records, and no rewriting of paths embedded inside source text. No
  semantic filtering or omitted hits.
- This change: the experiment record and documentation of retirement.

The measurement extension is again measurement-only. It does not register the experimental
`context-projection` / `context-compaction` controls or import their implementations. Saved mode
entries and conversation history are not rewritten. Existing Pi sessions need `/reload` to unload
previously loaded code; the cleanup itself does not reload or change session settings.

## Results

### 1. Exact duplicate reads: no opportunity in the inspected conversation

A local replay examined 155 active messages, including 25 eligible read-only bodies, and found
**zero duplicate candidates**. This was not evidence that caching identical executions would be
safe, and no execution was skipped. The duplicate/projection machinery added complexity without
a demonstrated gain on that conversation.

### 2. Recoverable excerpts and rolling pruning: fixtures overstated the opportunity

Eligible synthetic reads showed large reductions, but real-history eligibility was much smaller:

- One summarizer-input replay reduced matched built payload bytes by **3.3%**.
- Rolling visible-only replay reduced summed request bytes by **1.7%** over 16 boundaries.
- Including compatible opaque provider items reduced that estimate to **0.74% of SDK JSON bytes**
  or **0.33% of intercepted compressed request-body bytes**.
- A second real window had **zero eligible reductions**.

These are different denominators, not token or runtime savings. Recovery/reduction p95 was 61 ms
in one rolling run, above its earlier 50 ms target. Host usage estimates did not establish fewer
compactions. Synthetic 85–88% byte reductions did not transfer to the real workload.

### 3. Custom bounded compaction: substantial machinery, no demonstrated continuation win

The implementation preserved cut points and durable state, excluded private reasoning from its
own input, bounded generation/repair and verified recovery handles. Transport work added SSE
framing handling, diagnostics and cancellation. The original 90-second generation limit was
exceeded by a live stream; a bounded increase to 180 seconds did not prove successful completion
or semantic preservation.

Mock tests established plumbing, not real summary quality. There was no qualifying repeated
real-model continuation result or demonstrated net speedup. The custom compactor, transport shim,
probe, read-proof/projector machinery and associated experimental runners are archived rather than
maintained in the active extension. Native Pi's own serialization/compaction behavior was not
replaced or modified by this cleanup.

### 4. Native-task calibrations: useful accounting, no valid A/B result

The first stress-profile coding calibration stopped at eight minutes with **21/25** independent
checks and incomplete final usage. Its original collector incorrectly reported usage completeness;
that was fixed, and the failure was retained rather than silently reclassified.

A later artificial 32k-context calibration completed **25/25** checks in **830.104 seconds**. Two
native compactions took **24.447 and 64.239 seconds**. However, an unclassified blocked action made
that run ineligible under the frozen comparison gate. Subsequent scope/accounting fixes changed
the harness fingerprint; they cannot turn old and new runs into a valid matched pair.

These observations are not production compaction timing or evidence that receipts sped up the
agent. The reusable isolation, grading and measurement infrastructure was retained; the old run
allocations are closed. No fresh real-model calibration was performed during cleanup.

### 5. TypeSafe on fabricated observations: mechanics worked, generalization was unproved

Five complete focused trials retained **50/50 repeated required-fact checks**, labelled **20/20
scope cases** correctly and reduced fixture message JSON by **33–68%**. Another attempt was partial
after a contract rejection and remained a failure. Across the fabricated stage there were 87
provider requests, not zero-overhead selection.

Local ablations showed that the combined policy selected exactly the same content as Noul alone;
Choice did not affect retention. Larger indexed requests were sensitive to ordering. These easy,
familiar fixtures did not establish an incremental three-primitive benefit, real-task correctness,
net savings or fewer compactions.

### 6. TypeSafe per-hit classification on saved searches: zero savings

Two reviewed saved searches contained 32 hits and 11 designated necessary hits. Across six batching/
ordering trials, **43 calls** produced 136 judgments. Only 80 categories matched the frozen labels,
and 119 judgments were uncertain under the frozen policy. **Every hit stayed visible: zero savings.**
All required-hit checks passed trivially because nothing was hidden.

The stage used **64,239 input / 6,771 output tokens**, about five seconds after preflight. Batching
was cheaper than individual questions, but the complete selector still added work without reducing
context. Thresholds were not relaxed after seeing the result. A later confidence-one replay was
explicitly post-hoc, not independent validation.

A separate lossless formatting diagnostic reduced one code-search body from 16,792 to 8,008 bytes
(**52.3%**) by factoring repeated paths. This was ordinary formatting, not TypeSafe selection and
not a whole-conversation or measured-token saving. The native formatter was subsequently extracted
and tested independently; its actual continuation/latency benefit was not benchmarked.

### 7. Choice ranking followed by Noul omission checks: real repair, modest savings

A six-call follow-up used actual hit IDs as Choice options, a Noul existence check, and three
omission-risk checks per omitted context group. It reused the same two familiar searches rather
than pretending they were a fresh evaluation set.

| Case | Ranking-only reduction beyond formatting | Final reduction after verification | Required hits retained |
| --- | ---: | ---: | ---: |
| Code | 50.4% | **2.4%** | 8/8 |
| README | 56.8% | **11.7%** | 3/3 |

Ranking omitted one necessary code hit: the actual global-budget admission condition. Verification
restored it and repaired both deliberately bad controls. But the conservative verifier restored
most proposed omissions, and both final views exceeded their half-size targets. The remaining
omissions had maximum risk 0.14, just below the frozen 0.15 restoration threshold; stability was
not tested.

The follow-up used **25,524 input / 1,985 output tokens** and **1.83 seconds** after preflight,
including controls. Its estimated TypeSafe charge was about $0.0011. That is neither an invoice nor
net end-to-end savings. The two real-search allocations used **49 calls combined** and are closed.
No paid task continuations or live pruning were admitted from these results.

## Lessons for the next speed experiment

- Measure time to a correct completed task, including setup, verification, recovery and retries.
- Eliminate avoidable main-model turns before adding a classifier to every tool result.
- Prefer deterministic bundles of symbol lookup, bounded source reads and failure diagnostics.
- Use the existing vector index for conceptual discovery; distinguish cold indexing from warm
  retrieval. Retrieving useful evidence is a different problem from deciding history is disposable.
- A faster worker should complete a bounded useful subtask, not create another tiny handoff.
- Smaller bodies, successful API transport and fixture correctness do not prove a faster agent.
- Preserve negative evidence. Future policies need separate development/evaluation cases and
  independent correctness checks, not repeated tuning on these two searches.

These are directions to evaluate, not implemented or authorized new provider experiments.

## Archive and cleanup boundary

The full original experimental stack was copied to an independent jj chain and pinned at:

**`archive/context-experiments-2026-09-20`**, tip **`4794f2ac`**.

Its tree was verified identical to the original tip `40576bab` before cleanup. Archived reports
live under `.pi/agent/extensions/context-management/`: `README.md`, `SELECTION-EXPERIMENT.md`,
`SEARCH-EXPERIMENT.md`, `SEARCH-CASCADE-EXPERIMENT.md` and `NEXT-SELECTION-EXPERIMENT.md`.
They preserve detailed rules, caveats, measurements and prior source references. For example:

```sh
jj file show -r archive/context-experiments-2026-09-20 \
  .pi/agent/extensions/context-management/SEARCH-CASCADE-EXPERIMENT.md
```

The active stack was rebuilt from `ykzpknko`. Ten unshared original changes after `qlmvntsm` were
superseded by the extracted changes and abandoned. Older experimental ancestors are still shared
with the existing `goal-pi-compaction-time-1f17fd5c` workspace at `690850bb`; that workspace and its
history were deliberately left unchanged rather than rewritten as collateral cleanup. Thus the
experiments are absent from the active stack, not erased from every historical branch.

Original saved sessions, SQLite goal state, benchmark artifacts and admission/measurement receipts
remain outside this code cleanup and were not deleted. No credentials, copied transcripts or raw
provider responses are included here. No changes were published.

## Cleanup validation

- **99 retained tests passed** across history/goals, measurement, the extracted benchmark and search
  formatting. Retired experimental tests remain available in the archive, not in this test count.
- The standalone benchmark's network-blocked CLI self-test exited successfully with **zero model
  requests and responses**, unchanged fixture protections and an unchanged native context window.
- A direct wiring check confirmed that measurement ignores old experimental mode entries, leaves
  context unchanged and registers no custom compaction hook or experimental control command.
- Durable infrastructure and agent settings matched the retained base. The formatter matched the
  archived implementation. Documentation links passed, and all four other workspace revisions and
  the archive bookmark were unchanged after abandonment.
