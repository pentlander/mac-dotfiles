// Counts only: no payloads, identifiers, hashes, or dynamically named metrics survive a call.
export interface Limits { maxNodes: number; maxBytes: number; maxDepth: number; maxMs: number }
export const DEFAULT_LIMITS: Limits = { maxNodes: 100_000, maxBytes: 16 * 1024 * 1024, maxDepth: 48, maxMs: 25 };
export interface Size { bytes: number; complete: boolean }
const OMIT = new Set(["undefined", "function", "symbol"]);
const PRIVATE_KEYS = new Set(["headers", "authorization", "apikey", "api_key", "api-key"]);

/** Bounded JSON-size walk. Never calls getters/toJSON or constructs a serialized payload. */
export class SizeCounter {
  bytes = 0;
  nodes = 0;
  complete = true;
  private halted = false;
  private ancestors = new Set<object>();
  private started = performance.now();
  constructor(private limits: Limits = DEFAULT_LIMITS) {}

  private check(): boolean {
    if (this.halted) return false;
    if (++this.nodes > this.limits.maxNodes || performance.now() - this.started > this.limits.maxMs) {
      this.complete = false;
      this.halted = true;
      return false;
    }
    return true;
  }
  private add(n: number): void {
    this.bytes += n;
    if (this.bytes > this.limits.maxBytes) {
      this.bytes = this.limits.maxBytes;
      this.complete = false;
      this.halted = true;
    }
  }
  private string(value: string): void {
    this.add(2);
    for (let start = 0; start < value.length && this.check();) {
      let end = Math.min(start + 4096, value.length);
      const last = value.charCodeAt(end - 1);
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
      // Bounded temporary strings, including well-formed JSON handling of lone surrogates.
      this.add(Buffer.byteLength(JSON.stringify(value.slice(start, end)), "utf8") - 2);
      start = end;
    }
  }
  measure(value: unknown): Size {
    const before = this.bytes;
    this.visit(value, 0, false);
    return { bytes: this.bytes - before, complete: this.complete };
  }
  private visit(value: unknown, depth: number, inArray: boolean): void {
    if (!this.check()) return;
    if (OMIT.has(typeof value)) { if (inArray) this.add(4); return; }
    if (value === null) { this.add(4); return; }
    if (typeof value === "string") { this.string(value); return; }
    if (typeof value === "number" || typeof value === "boolean") { this.add(JSON.stringify(value).length); return; }
    if (typeof value !== "object" || depth >= this.limits.maxDepth || this.ancestors.has(value)) {
      this.complete = false;
      return;
    }
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (!array && proto !== Object.prototype && proto !== null) { this.complete = false; return; }
    // Custom serialization cannot be measured exactly without executing arbitrary code.
    if (Object.getOwnPropertyDescriptor(value, "toJSON")) { this.complete = false; return; }
    this.ancestors.add(value);
    this.add(2);
    if (array) {
      for (let i = 0; i < value.length && this.check(); i++) {
        if (i) this.add(1);
        const property = Object.getOwnPropertyDescriptor(value, String(i));
        if (property && !("value" in property)) { this.complete = false; continue; }
        this.visit(property?.value, depth + 1, true);
      }
    } else {
      let count = 0;
      for (const key in value) {
        if (!this.check()) break;
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property?.enumerable) continue;
        if (PRIVATE_KEYS.has(key.toLowerCase()) || !("value" in property)) { this.complete = false; continue; }
        if (OMIT.has(typeof property.value)) continue;
        if (count++) this.add(1);
        this.string(key);
        this.add(1);
        this.visit(property.value, depth + 1, false);
      }
    }
    this.ancestors.delete(value);
  }
}

export function measureJson(value: unknown, limits = DEFAULT_LIMITS): Size {
  const counter = new SizeCounter(limits);
  return counter.measure(value);
}

type Row = Record<string, unknown>;
function row(value: unknown): Row { return value && typeof value === "object" ? value as Row : {}; }
export const CONTEXT_BUCKETS = ["durable", "summary", "user", "assistant", "toolArguments", "toolResults", "opaque", "other"] as const;
export type ContextBucket = typeof CONTEXT_BUCKETS[number];
export interface ContextSize extends Size { messages: number; buckets: Record<ContextBucket, number> }

/** Selected AgentMessage content at this hook, not serialized provider bytes or token counts. */
export function measureContext(messages: readonly unknown[], limits = DEFAULT_LIMITS): ContextSize {
  const counter = new SizeCounter(limits);
  const buckets = Object.fromEntries(CONTEXT_BUCKETS.map((key) => [key, 0])) as Record<ContextBucket, number>;
  let seen = 0;
  function count(key: ContextBucket, value: unknown) { buckets[key] += counter.measure(value).bytes; }
  for (const value of messages) {
    if (seen >= 2000 || !counter.complete) { counter.complete = false; break; }
    seen++;
    const message = row(value);
    const role = message.role;
    const base: ContextBucket = role === "custom" && message.customType === "goal-working-state" ? "durable"
      : role === "compactionSummary" || role === "branchSummary" ? "summary"
      : role === "toolResult" ? "toolResults" : role === "user" ? "user" : role === "assistant" ? "assistant" : "other";
    if (base === "summary") { count(base, message.summary); continue; }
    if (role === "bashExecution") {
      if (message.excludeFromContext !== true) { count("toolArguments", message.command); count("toolResults", message.output); }
      continue;
    }
    if (typeof message.content === "string") { count(base, message.content); continue; }
    if (!Array.isArray(message.content)) continue;
    // The same total budget covers every block, including empty/unknown ones.
    for (const value of message.content) {
      if (!counter.complete) break;
      const block = row(value);
      if (block.type === "text") count(base, block.text);
      else if (block.type === "toolCall") count("toolArguments", block.arguments);
      else count("opaque", block);
    }
  }
  return { bytes: counter.bytes, complete: counter.complete, messages: seen, buckets };
}

export interface PayloadSize extends Size { system: number; tools: number }
/** Full built JSON payload plus known top-level schema/instruction components. */
export function measurePayload(payload: unknown, limits = DEFAULT_LIMITS): PayloadSize {
  const total = measureJson(payload, limits);
  // Share a second small budget; these are diagnostic subsets, not additive to total.
  const subsets = new SizeCounter({ ...limits, maxMs: Math.min(limits.maxMs, 5) });
  let system = 0, tools = 0;
  const object = row(payload);
  for (const key of ["system", "instructions", "systemInstruction", "tools"] as const) {
    const property = Object.getOwnPropertyDescriptor(object, key);
    if (!property || !("value" in property)) continue;
    const size = subsets.measure(property.value);
    if (key === "tools") tools += size.bytes;
    else system += size.bytes;
  }
  // Complete means both the total and the diagnostic subsets were measured fully.
  return { ...total, complete: total.complete && subsets.complete, system, tools };
}

export interface Metric { count: number; sum: number; max: number; last: number }
export function metric(): Metric { return { count: 0, sum: 0, max: 0, last: 0 }; }
export function sample(target: Metric, value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
  target.count++;
  target.sum += value;
  target.max = Math.max(target.max, value);
  target.last = value;
}
export function newMetrics() {
  return {
    contextBytes: metric(), payloadBytes: metric(), systemBytes: metric(), schemaBytes: metric(),
    hostEstimatedTokens: metric(), contextWindow: metric(), measurementMs: metric(),
    buckets: Object.fromEntries(CONTEXT_BUCKETS.map((key) => [key, metric()])) as Record<ContextBucket, Metric>,
    contextIncomplete: 0, payloadIncomplete: 0, measurementErrors: 0,
    assistantResponses: 0, assistantErrors: 0, assistantAborts: 0,
    inputTokens: metric(), outputTokens: metric(), cacheReadTokens: metric(), cacheWriteTokens: metric(), cost: metric(),
    compactions: 0, compactionFailures: 0, compactionAborts: 0,
    compactionInputTokens: metric(), compactionOutputTokens: metric(), compactionCacheReadTokens: metric(),
    compactionCacheWriteTokens: metric(), compactionCost: metric(),
    recoveryCalls: 0, modelChanges: 0,
  };
}
export type Metrics = ReturnType<typeof newMetrics>;
export function usage(metrics: Metrics, value: unknown, compaction = false): void {
  const u = row(value);
  sample(compaction ? metrics.compactionInputTokens : metrics.inputTokens, u.input);
  sample(compaction ? metrics.compactionOutputTokens : metrics.outputTokens, u.output);
  sample(compaction ? metrics.compactionCacheReadTokens : metrics.cacheReadTokens, u.cacheRead);
  sample(compaction ? metrics.compactionCacheWriteTokens : metrics.cacheWriteTokens, u.cacheWrite);
  sample(compaction ? metrics.compactionCost : metrics.cost, row(u.cost).total);
}
