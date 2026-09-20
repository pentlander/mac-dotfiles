# One-shot comparison: Haiku, Luna-low, Astra-low

User requested an informal comparison, not a statistically reliable benchmark. Each model received the same 3,790-byte subprocess-capture source bundle, identical instructions, a 200-word target, no tools and no session history. Order was Haiku, Luna, Astra; no retries or fallback calls.

Source SHA-256: `44bc72df41ee5c779274650a1c6c48248bbfb4b2b6f54ae335a6de1d355f23de`.

| Model | First public text | Finished | Input / output tokens | SDK estimated cost | Verified result |
|---|---:|---:|---:|---:|---|
| Haiku 4.5, off | — | Authentication failed | Unknown | Unknown | No model request or candidate; OAuth refresh failed with expired/unauthorized labels |
| GPT-5.6 Luna, low | 22.118 s | 30.070 s | 1,071 / 740 | $0.0011022 | Correct bug and fix; test recipe needs repair |
| GPT-6 Astra, low | 2.066 s | 11.766 s | 1,071 / 323 | $0.0268600 | Correct bug/fix and stronger deterministic test recipe |

The two successful model requests total approximately **$0.02796** at SDK catalogue rates. These are estimates, not subscription invoices. Cache read/write usage was zero for both. Luna reported 469 reasoning tokens included in output; Astra reported zero despite requesting `low`. The measurement is time to **public text**, not time to an internal reasoning event.

Astra finished about **2.56× faster** on this request, while its SDK estimate was about **24.4× higher**. This is not evidence that Astra is generally faster. Fixed order, server load, provider startup, differing output lengths and actual reasoning usage all confound a one-sample comparison.

## Independent verification

Both identified the real bug: decoding each Buffer independently with `toString('utf-8')` corrupts a multibyte character split between stream chunks. JSON can still parse successfully, silently changing filenames or symbol text.

A local deterministic test exhaustively split a UTF-8 JSON fixture at every byte boundary. Four split positions corrupted its accented character/emoji using the current expression; JSON still parsed. Both proposed fixes—incremental `StringDecoder` and joining raw buffers before decoding—preserved the exact input at every split.

Astra also correctly distinguished raw-byte capture accounting from incremental progress decoding. Its mock-child/PassThrough test recipe controls chunk boundaries directly. Luna proposed separate subprocess writes with `setImmediate`; OS pipe reads can coalesce those writes, so that recipe is not reliably deterministic. Luna's finding is valid, but its regression test requires parent correction. Neither model claimed to have executed tests.

The production wrapper was **not changed** by this comparison. The local reproduction is in `test-comparison.mjs`; this task measures investigation results, not an implemented fix.

## Accounting and limits

- Haiku's authentication failure took 211 ms and produced zero instrumented model fetches. That is not model-response latency.
- Shared runtime setup took 467 ms. Each successful request's duration includes its local auth step (2 ms for Luna, 0 ms for Astra).
- Three attempts, two model HTTP requests, no retries. All admissions are consumed and retained, including the earlier unrelated failed Haiku case.
- Local verification tests passed. Shared harness construction, manual inspection and reporting time are not included in model duration, and no parent-only end-to-end control was collected. Thus no general completed-work speedup is claimed.
- Receipts and final public answers: `~/.cache/pi-worker-investigations/three-model-comparison-v1/`. No private reasoning or provider error bodies are retained.
- `compare.mjs` defaults to dry-run and rejects reuse of this case admission. A repeat needs fresh authorization and a separate bounded case; do not delete admissions to renew spending.

**Practical takeaway:** Astra-low is worth considering when latency matters; Luna is much cheaper and still found the bug. Haiku remains unmeasured until Anthropic authentication is refreshed. Defaults were not changed.
