import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export interface ReviewConfig {
  enabled: boolean;
  model: string;
  thinking: ThinkingLevel;
  maxRounds: number;
  timeoutSeconds: number;
}
export const DEFAULTS: ReviewConfig = {
  enabled: true, model: "openai-codex/gpt-6-astra", thinking: "xhigh", maxRounds: 3, timeoutSeconds: 600,
};
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export function validateConfig(value: unknown): ReviewConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid auto-review configuration");
  const config = { ...DEFAULTS, ...value } as ReviewConfig;
  if (Object.keys(value).some(key => !(key in DEFAULTS)) || typeof config.enabled !== "boolean"
    || typeof config.model !== "string" || !/^[\w.-]+\/[^\s]+$/.test(config.model)
    || !LEVELS.includes(config.thinking) || !Number.isInteger(config.maxRounds) || config.maxRounds < 1 || config.maxRounds > 10
    || !Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 1 || config.timeoutSeconds > 1800) {
    throw Error("Invalid auto-review configuration");
  }
  return config;
}
export function loadConfig(): ReviewConfig {
  try { return validateConfig(JSON.parse(readFileSync(join(getAgentDir(), "auto-review.json"), "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULTS };
    throw Error("Cannot load auto-review.json; fix its configuration before reviewing");
  }
}
export function configure(config: ReviewConfig, args: string): ReviewConfig | undefined {
  const [action, value, ...extra] = args.trim().split(/\s+/);
  if (!action || action === "status") return undefined;
  if (extra.length) throw Error("Invalid auto-review command");
  if ((action === "on" || action === "off") && !value) return { ...config, enabled: action === "on" };
  if (action === "model" && value) return validateConfig({ ...config, model: value === "astra" ? DEFAULTS.model : value });
  if (action === "thinking" && value) return validateConfig({ ...config, thinking: value });
  if (action === "rounds" && value) return validateConfig({ ...config, maxRounds: Number(value) });
  throw Error("Usage: /auto-review [status|on|off|model <provider/id>|thinking <level>|rounds <1-10>]");
}
