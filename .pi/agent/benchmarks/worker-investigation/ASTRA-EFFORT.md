# Astra effort: one run each at low, medium and high

Fresh user-approved comparison on the identical 3,790-byte capture-function task from [COMPARISON.md](COMPARISON.md). Same model (`openai-codex/gpt-6-astra`), prompt, 200-word target, source hash, no tools/history, sequential low → medium → high, one request each and no retries. Outgoing payload inspection confirmed the requested `reasoning.effort` for each request; no payload bodies or private reasoning were saved.

| Effort | First public text | Finished | Input / output tokens | Reported reasoning tokens* | SDK cost estimate |
|---|---:|---:|---:|---:|---:|
| Low | 1.971 s | 11.505 s | 1,071 / 317 | 0 | $0.02656 |
| Medium | 1.771 s | 11.470 s | 1,071 / 326 | 0 | $0.02701 |
| High | 11.412 s | 18.523 s | 1,071 / 537 | 231 | $0.03756 |

*Reasoning tokens are included in output usage, not extra tokens. Zero is the provider-reported count, not a claim about internal computation. Cache read/write usage was zero for all three. Shared runtime setup: 520 ms; auth: 2/0/0 ms. SDK estimates total **$0.09113**, not a subscription invoice.

## Answer quality

All three correctly identified the same UTF-8 split-chunk corruption, explained the user-visible impact, proposed defensible fixes and specified deterministic mock-stream tests. None claimed to have run tests. The existing independent reproduction confirms silent corruption of valid JSON and validates incremental or final-buffer decoding. An additional local test confirms their related false-overflow claim: replacement characters inflate the decoded string's re-encoded byte count even when actual input bytes are within the limit.

Low and high also explicitly covered incremental stderr progress decoding; medium covered capture and raw-byte accounting. There was **no material investigation-quality improvement** from high on this small task. No suggested production changes were applied by the experiment.

## Interpretation and limits

- Low and medium were effectively tied; their 35-ms completion difference is noise at this sample size.
- High finished about **61% slower** than low and delayed first public text by about **9.4 seconds**, while costing about 41% more at catalogue rates.
- One sample per level, fixed order, one easy task and varying output lengths do not establish general latency or quality rankings. High may still help harder tasks. No parent-only control or full orchestration/verification timing was collected.
- Three successful model requests; no repeats, fallbacks or defaults changed. The case admission is now consumed. Previous experiments and admissions remain unchanged.

Receipts/final public answers: `~/.cache/pi-worker-investigations/astra-effort-comparison-v1/`.
Source SHA-256: `44bc72df41ee5c779274650a1c6c48248bbfb4b2b6f54ae335a6de1d355f23de`.
The runner's `--astra-effort` option defaults to dry-run; it does not renew the consumed admission.

**Practical takeaway:** low or medium gave the same useful result faster here. This does not justify a universal default change.
