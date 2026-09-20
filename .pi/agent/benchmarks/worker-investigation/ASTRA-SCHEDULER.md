# Harder Astra effort comparison: transactional scheduler

A fresh, user-approved one-shot comparison of Astra low/medium/high on the **same synthetic multi-function scheduler**. This is more involved than spotting one UTF-8 decoding bug: a complete review must track transaction rollback, tenant-scoped retries, dependency outcomes and lease generations across sequences of calls.

Before any provider request, twelve local oracle tests reproduced four distinct defects and checked valid controls. The oracle's labels, traces and tests were **not** sent to the models. Each received only the identical 8,142-byte source/contract bundle and instructions to give all supported findings, traces and corrections within 650 words. No tools, session history or private reasoning were exported. The fixture is not production code.

## Results

| Astra effort | First public text | Finished | Root causes found | Frozen score | False positives | SDK estimate |
|---|---:|---:|---:|---:|---:|---:|
| Low | 7.394 s | 29.236 s | 4/4 | 8/8 | 0 | $0.06383 |
| Medium | 9.105 s | 31.026 s | 4/4 | 8/8 | 0 | $0.06728 |
| High | 19.760 s | 41.212 s | 4/4 | 8/8 | 0 | $0.08368 |

All four defects received two points at every level under the prewritten scoring rule: correct mechanism/consequence, valid concrete trace, and a sound correction consistent with the contract.

| Root cause | Low | Medium | High |
|---|---|---|---|
| F1: shallow draft rows leak mutations from rejected edits | 2 | 2 | 2 |
| F2: request receipts collide across tenants | 2 | 2 | 2 |
| F3: failed/cancelled parents incorrectly release children | 2 | 2 | 2 |
| F4: stale attempt tokens can settle newer leases for the same worker | 2 | 2 | 2 |

All proposed isolated draft copies, tenant-scoped receipt keys, exact successful dependency checks, and exact epoch equality. Their traces match the independent local reproductions. Additional examples were consequences of these same mechanisms, not extra roots or false positives. None relied on excluded input forgery, concurrency or persistence requirements; none claimed to have executed tests. High did not materially improve the review over low; low actually included several useful post-fix assertions as well.

## Usage and timing

- Identical provider/model: `openai-codex/gpt-6-astra`. Outgoing `reasoning.effort` was verified as low/medium/high respectively.
- Input: **1,853 tokens each**; output: **906 / 975 / 1,303** tokens.
- Provider-reported reasoning: **64 / 161 / 516** tokens, included in output counts. Only counts and final public answers were retained, not private reasoning text.
- Cache read/write usage: zero for all three. Shared runtime setup: 464 ms; per-request auth: 2/0/0 ms.
- Three successful model HTTP requests, no retries, no fallbacks. SDK estimated total: **$0.21479**, not a subscription invoice.
- Medium took about 6% longer than low; high took about **41% longer** and cost about **31% more**. High delayed first public text by about 12.4 seconds relative to low.

## Frozen evidence and limitations

- Export bundle SHA-256: `2eaa42b0848b4000792a85e79230270bf6e3b8db8ab83a4112ac742fe6e32896`.
- Oracle: `SCHEDULER-ORACLE.md`, SHA-256 `6a24c477024852d86b6095e7efd332475f3ce1b0498a2553fd5b1bb7995e6202`.
- Oracle tests: `test-scheduler-oracle.mjs`, SHA-256 `e585780fe07fe8a79eff09578ff671b9492b0b22f7462e07e6111f469b5eca5b`.
- Both oracle files remained unchanged after calls. The runner records their hashes locally but sends only code and contract. `test-comparison.mjs` checks the pinned hashes and case boundaries.
- Receipts and final public answers: `~/.cache/pi-worker-investigations/astra-scheduler-comparison-v1/`. The admission is consumed; earlier case admissions remain untouched.
- One sample per level, fixed order low → medium → high, synthetic defects, explicit contracts and different response lengths limit generalization. A more complicated fixture can still be easy for all tested effort levels. Perfect fixture recall is not proof of equally strong real-repository investigation.
- Shared fixture/harness preparation, local testing, manual grading and reporting were not included in model duration. No full parent-only end-to-end control was measured. No production implementation or default was changed.

**Takeaway:** For this harder-but-bounded review, low already produced the complete correct investigation. Higher effort increased latency and cost without a demonstrated quality gain. This does not establish that high is unnecessary for harder, ambiguous or larger tasks.
