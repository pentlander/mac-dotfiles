import assert from "node:assert/strict";
import { createJiti } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs";
const jiti = createJiti(import.meta.url);
const { measureContext, measurePayload } = await jiti.import("./measurement.ts");

// Synthetic local corpus only; never reads other sessions or sends a provider request.
for (const [scenario, count, width] of [["workflow", 200, 2000], ["tool-heavy", 1000, 4000], ["multiphase", 500, 8000]]) {
  const messages = [{ role: "custom", customType: "goal-working-state", content: "Unfinished phase; do not publish. ".repeat(100) },
    { role: "compactionSummary", summary: "Current request and constraints. ".repeat(400) }];
  for (let i = 0; i < count; i++) messages.push({ role: i % 2 ? "user" : "toolResult", content: [{ type: "text", text: "a".repeat(width) }] });
  const payload = { instructions: "synthetic instructions".repeat(500), tools: [{ name: "read", schema: { path: "string" } }], messages };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  const times = [];
  let incomplete = 0;
  for (let i = 0; i < 32; i++) {
    const start = performance.now();
    const context = measureContext(messages);
    const result = measurePayload(payload);
    if (!context.complete || !result.complete) incomplete++;
    if (result.complete) assert.equal(result.bytes, bytes);
    times.push(performance.now() - start);
  }
  const firstMs = times.shift();
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ scenario, bytes, firstMs, p50Ms: times[15], p95Ms: times[29], incomplete, samples: 32 }));
}
