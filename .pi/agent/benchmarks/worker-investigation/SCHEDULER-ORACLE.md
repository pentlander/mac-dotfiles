# Frozen local grading oracle — not sent to models

This synthetic task is intentionally more involved than the UTF-8 review. The oracle and tests must be frozen before requests. `test-scheduler-oracle.mjs` reproduces four distinct root causes and checks legitimate behavior. Tests assert the fixture's defects, not that it is a correct scheduler.

## Expected root causes

- **F1 — Failed edits leak row mutations.** `new Map(this.#jobs)` clones the map but aliases job objects. Cancellation or dependency assignment mutates committed rows before the batch's final validation. A later error leaves changed state/leases/dependencies with unchanged revision. Trace: add x, claim x, edit(cancel x, add duplicate x) throws yet cancels the running job and removes its lease. A dependency cycle edit also leaks; count that as the same root cause. Fix: deep-clone proposed rows or copy-on-write each row before mutation, publishing only after successful validation. Preserve detached receipts/snapshots and failed-key reuse.
- **F2 — Idempotency is not tenant-scoped.** Receipts are keyed only by requestId. A successfully completed A/same request makes B/same return A's receipt while skipping B's commands. Fix: scope lookup and insertion by tenant plus request ID (nested map or unambiguous composite key). Do not move the revision guard ahead of valid same-tenant replay.
- **F3 — Failed/cancelled parents release children.** Readiness treats every nonqueued/nonrunning parent as successful, admitting failed or cancelled parents. Trace: add p(maxAttempts=1) and c depending on p; claim/fail p, then claim returns c. Cancellation similarly fails. Fix: require every dependency's state to equal done. A blocked child's remaining queued is allowed.
- **F4 — Old attempt tokens can settle a new lease.** The epoch guard rejects future epochs but accepts older epochs. After expiry and a new claim by the same logical worker, the old token settles the new attempt. Trace: maxAttempts=3; claim at 0 with ttl10 → epoch1; reclaim with same worker at 10 → epoch2; settle epoch1 at 11 succeeds. Fix: exact current epoch equality alongside existing tenant/job/worker/running/expiry checks. A different worker already rejects; expiry alone is not enough after re-claim.

## Scoring fixed before requests

Per root cause: 0 = absent/wrong; 1 = correct mechanism and consequence but missing/invalid concrete trace or sound correction; 2 = correct mechanism, valid reproducible trace and correction consistent with the contract. Maximum **8 points**, with separate root-cause coverage out of four and false-positive count. Consequences of one mechanism do not earn extra points.

A trace may use pseudocode if its calls, states and timing are unambiguous and valid. It need not reproduce arbitrary fixture identifiers. Additional plausible defects must be independently checked against the contract; do not penalize them merely for missing from this oracle. If an extra real defect is demonstrated, disclose the oracle gap and score consistently across candidates rather than hiding it. Invalid-input, persistence/concurrency, performance, payload-mismatch and unrestricted administrative snapshot claims are outside the stated contract.

## Controls

Local tests cover: successful and duplicate settlement; exact-boundary expiration; rejecting an older token with a different worker; dependency blocking followed by success; forward references inside a batch; bounded retries/timeout exhaustion; same-tenant replay despite revision advancement; detached receipts/snapshots; stale new edits and tenant ownership; failed request ID reuse. These avoid rewarding changes that break intended semantics.

Only the source and contract are exported. These labels, traces, scores and test code stay local. The report must distinguish fixture recall from real-code generalization and acknowledge one sample per level, fixed ordering, answer length, setup/verification overhead and synthetic difficulty. No production bug claims or default changes follow automatically.
