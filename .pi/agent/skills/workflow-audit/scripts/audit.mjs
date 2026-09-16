#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;
const DEFAULT_DAYS = 30;

function usage(exitCode = 0) {
  const stream = exitCode === 0 ? process.stdout : process.stderr;
  stream.write(`Usage: audit.mjs [options]\n\n`);
  stream.write(`Options:\n`);
  stream.write(`  --days N             Analyze activity from the last N days (default: ${DEFAULT_DAYS})\n`);
  stream.write(`  --session ID_OR_PATH Include detailed lineage-aware metrics for a session (repeatable)\n`);
  stream.write(`  --sessions-dir PATH  Pi sessions directory\n`);
  stream.write(`  --fish-history PATH  Fish history path\n`);
  stream.write(`  --state-dir PATH     Audit output directory\n`);
  stream.write(`  --no-fish            Skip Fish history analysis\n`);
  stream.write(`  --no-save            Print the report without updating audit history\n`);
  stream.write(`  --json               Print JSON instead of Markdown\n`);
  stream.write(`  --help                Show this help\n`);
  process.exit(exitCode);
}

function expandHome(value) {
  if (!value) return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

function parseArgs(argv) {
  const options = {
    days: DEFAULT_DAYS,
    sessions: [],
    sessionsDir: path.join(os.homedir(), ".pi/agent/sessions"),
    fishHistory: path.join(os.homedir(), ".local/share/fish/fish_history"),
    stateDir: path.join(os.homedir(), ".local/state/pi-workflow-audit"),
    includeFish: true,
    save: true,
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value) usage(2);
      index += 1;
      return value;
    };
    if (arg === "--days") options.days = Number(next());
    else if (arg === "--session") options.sessions.push(next());
    else if (arg === "--sessions-dir") options.sessionsDir = expandHome(next());
    else if (arg === "--fish-history") options.fishHistory = expandHome(next());
    else if (arg === "--state-dir") options.stateDir = expandHome(next());
    else if (arg === "--no-fish") options.includeFish = false;
    else if (arg === "--no-save") options.save = false;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") usage(0);
    else {
      process.stderr.write(`Unknown option: ${arg}\n`);
      usage(2);
    }
  }

  if (!Number.isFinite(options.days) || options.days <= 0 || options.days > 3650) {
    throw new Error("--days must be between 1 and 3650");
  }
  return options;
}

function walkJsonl(root, output = []) {
  if (!fs.existsSync(root)) return output;
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) walkJsonl(target, output);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) output.push(target);
  }
  return output;
}

function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function firstLine(file) {
  const descriptor = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(128 * 1024);
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytes).toString("utf8");
    return parseJson(text.split("\n", 1)[0]);
  } finally {
    fs.closeSync(descriptor);
  }
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (part?.type === "text") return typeof part.text === "string" ? part.text : "";
    return "";
  }).join("\n");
}

function increment(target, key, amount = 1) {
  if (!key) return;
  target[key] = (target[key] || 0) + amount;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function callSignature(name, args) {
  let encoded;
  try {
    encoded = JSON.stringify(stableValue(args));
  } catch {
    encoded = "[unserializable]";
  }
  return `${name}:${crypto.createHash("sha256").update(encoded).digest("hex")}`;
}

function emptyStats() {
  return {
    entries: 0,
    types: {},
    roles: {},
    userMessages: 0,
    assistantMessages: 0,
    toolResults: 0,
    toolCalls: 0,
    tools: {},
    toolErrors: {},
    toolOutputChars: {},
    errorClasses: {},
    compactions: 0,
    compactionSummaryChars: 0,
    largestCompactionSummaryChars: 0,
    branchSummaries: 0,
    customMessages: {},
    namedSessions: 0,
    usageCost: 0,
    maxContextTokens: 0,
    mcpModes: {},
    backgroundPollingCalls: 0,
    completionMessages: 0,
    repeatedCallExtras: 0,
    friction: {
      shortPrompts: 0,
      continuationPrompts: 0,
      correctionOrRecoveryPrompts: 0,
      promptsWithTools: 0,
      totalToolsAfterPrompt: 0,
      maxToolsAfterPrompt: 0,
    },
  };
}

function classifyError(text) {
  if (/timed out|timeout/i.test(text)) return "timeout";
  if (/aborted|cancelled|canceled/i.test(text)) return "cancelled";
  if (/No such file|ENOENT|does not exist|command not found|Unknown command/i.test(text)) return "missing-path-or-tool";
  if (/oldText|match.*unique|not found in file|did not match/i.test(text)) return "edit-mismatch";
  if (/tool input validation|invalid.*argument|validation error/i.test(text)) return "validation";
  if (/exited with code|exit code|non-zero|status [1-9]/i.test(text)) return "nonzero-command";
  return "other";
}

const continuationPattern = /^(do it|fix(?: it)?|address|continue|resume|triage|debug|check(?: now| the| it)?|try again|done|okay(?: do it| continue| resume| finish| get started)?|next steps\??|where (?:are|were) we|what'?s (?:next|up next)|so what'?s next)/i;
const correctionPattern = /(don'?t|why do you|why did you|you keep|i thought|not @|wrong|shouldn'?t|you don'?t have to ask|i don'?t see|where (?:are|were) we|why.*stop)/i;
const backgroundPollingTools = new Set(["bg_status", "bg_logs", "bg_watch"]);

function SessionAccumulator() {
  return {
    stats: emptyStats(),
    pendingCalls: new Map(),
    signatureCounts: new Map(),
    currentPromptTools: null,
  };
}

function finalizePrompt(accumulator) {
  const count = accumulator.currentPromptTools;
  if (count === null) return;
  if (count > 0) accumulator.stats.friction.promptsWithTools += 1;
  accumulator.stats.friction.totalToolsAfterPrompt += count;
  accumulator.stats.friction.maxToolsAfterPrompt = Math.max(
    accumulator.stats.friction.maxToolsAfterPrompt,
    count,
  );
  accumulator.currentPromptTools = null;
}

function addEntry(accumulator, entry) {
  const stats = accumulator.stats;
  stats.entries += 1;
  increment(stats.types, entry.type || "unknown");

  if (entry.type === "compaction") {
    const length = typeof entry.summary === "string" ? entry.summary.length : 0;
    stats.compactions += 1;
    stats.compactionSummaryChars += length;
    stats.largestCompactionSummaryChars = Math.max(stats.largestCompactionSummaryChars, length);
    return;
  }
  if (entry.type === "branch_summary") {
    stats.branchSummaries += 1;
    return;
  }
  if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
    stats.namedSessions += 1;
    return;
  }
  if (entry.type === "custom_message") {
    increment(stats.customMessages, entry.customType || "unknown");
    if (/completion/i.test(entry.customType || "")) stats.completionMessages += 1;
    return;
  }
  if (entry.type !== "message") return;

  const message = entry.message || {};
  increment(stats.roles, message.role || "unknown");
  if (message.role === "user") {
    finalizePrompt(accumulator);
    stats.userMessages += 1;
    const text = textOf(message.content).replace(/\s+/g, " ").trim();
    if (text.length < 80) stats.friction.shortPrompts += 1;
    if (continuationPattern.test(text)) stats.friction.continuationPrompts += 1;
    if (correctionPattern.test(text)) stats.friction.correctionOrRecoveryPrompts += 1;
    accumulator.currentPromptTools = 0;
    return;
  }

  if (message.role === "assistant") {
    stats.assistantMessages += 1;
    const usage = message.usage || {};
    stats.usageCost += usage.cost?.total || 0;
    stats.maxContextTokens = Math.max(
      stats.maxContextTokens,
      (usage.input || 0) + (usage.cacheRead || 0),
    );
    for (const content of message.content || []) {
      if (content?.type !== "toolCall") continue;
      const name = content.name || "unknown";
      stats.toolCalls += 1;
      increment(stats.tools, name);
      if (backgroundPollingTools.has(name)) stats.backgroundPollingCalls += 1;
      if (accumulator.currentPromptTools !== null) accumulator.currentPromptTools += 1;
      accumulator.pendingCalls.set(content.id, { name });
      const signature = callSignature(name, content.arguments);
      const previous = accumulator.signatureCounts.get(signature) || 0;
      accumulator.signatureCounts.set(signature, previous + 1);
      if (previous >= 1) stats.repeatedCallExtras += 1;
      if (name === "mcp") {
        const args = content.arguments || {};
        const mode = args.tool ? "call"
          : args.describe ? "describe"
            : args.search ? "search"
              : args.server ? "list"
                : args.connect ? "connect"
                  : args.action || "status";
        increment(stats.mcpModes, mode);
      }
    }
    return;
  }

  if (message.role === "toolResult") {
    stats.toolResults += 1;
    const pending = accumulator.pendingCalls.get(message.toolCallId);
    const name = message.toolName || pending?.name || "unknown";
    accumulator.pendingCalls.delete(message.toolCallId);
    const text = textOf(message.content);
    increment(stats.toolOutputChars, name, text.length);
    if (message.isError) {
      increment(stats.toolErrors, name);
      increment(stats.errorClasses, classifyError(text));
    }
  }
}

function finishAccumulator(accumulator) {
  finalizePrompt(accumulator);
  accumulator.stats.usageCost = Number(accumulator.stats.usageCost.toFixed(2));
  return accumulator.stats;
}

function mergeStats(target, source) {
  const sums = [
    "entries", "userMessages", "assistantMessages", "toolResults", "toolCalls",
    "compactions", "compactionSummaryChars", "branchSummaries", "namedSessions",
    "usageCost", "backgroundPollingCalls", "completionMessages", "repeatedCallExtras",
  ];
  for (const key of sums) target[key] += source[key] || 0;
  target.largestCompactionSummaryChars = Math.max(
    target.largestCompactionSummaryChars,
    source.largestCompactionSummaryChars || 0,
  );
  target.maxContextTokens = Math.max(target.maxContextTokens, source.maxContextTokens || 0);
  for (const key of ["types", "roles", "tools", "toolErrors", "toolOutputChars", "errorClasses", "customMessages", "mcpModes"]) {
    for (const [name, value] of Object.entries(source[key] || {})) increment(target[key], name, value);
  }
  for (const key of ["shortPrompts", "continuationPrompts", "correctionOrRecoveryPrompts", "promptsWithTools", "totalToolsAfterPrompt"]) {
    target.friction[key] += source.friction?.[key] || 0;
  }
  target.friction.maxToolsAfterPrompt = Math.max(
    target.friction.maxToolsAfterPrompt,
    source.friction?.maxToolsAfterPrompt || 0,
  );
  target.usageCost = Number(target.usageCost.toFixed(2));
  return target;
}

function topEntries(object, limit = 15) {
  return Object.entries(object || {})
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([name, value]) => ({ name, value }));
}

function normalizePath(value) {
  if (!value) return null;
  const home = os.homedir();
  return value === home ? "~" : value.startsWith(`${home}/`) ? `~/${value.slice(home.length + 1)}` : value;
}

async function inspectSessionFiles(options, cutoff) {
  const files = walkJsonl(options.sessionsDir);
  const headers = files.map((file) => {
    const header = firstLine(file) || {};
    return {
      file,
      id: header.id || path.basename(file, ".jsonl"),
      cwd: header.cwd || null,
      startedAt: header.timestamp || null,
      parentSession: header.parentSession || null,
      bytes: fs.statSync(file).size,
    };
  });
  const headerByFile = new Map(headers.map((header) => [header.file, header]));
  const depths = new Map();
  function lineageDepth(header, visiting = new Set()) {
    if (depths.has(header.file)) return depths.get(header.file);
    if (!header.parentSession || !headerByFile.has(header.parentSession) || visiting.has(header.file)) return 0;
    visiting.add(header.file);
    const depth = 1 + lineageDepth(headerByFile.get(header.parentSession), visiting);
    visiting.delete(header.file);
    depths.set(header.file, depth);
    return depth;
  }
  headers.sort((left, right) => {
    const depthDifference = lineageDepth(left) - lineageDepth(right);
    return depthDifference || String(left.startedAt).localeCompare(String(right.startedAt));
  });

  const selectedTokens = new Set(options.sessions);
  const selectedFiles = new Set();
  for (const header of headers) {
    if (selectedTokens.has(header.id) || selectedTokens.has(header.file)) selectedFiles.add(header.file);
    for (const token of selectedTokens) {
      if (header.id.startsWith(token)) selectedFiles.add(header.file);
    }
  }
  for (const token of selectedTokens) {
    const expanded = expandHome(token);
    if (fs.existsSync(expanded)) selectedFiles.add(expanded);
  }

  const globalSeen = new Set();
  const idsByFile = new Map();
  const globalRecent = SessionAccumulator();
  const lineageRecent = emptyStats();
  const perFile = [];
  let rawEntries = 0;
  let malformedLines = 0;

  for (const header of headers) {
    const parentIds = header.parentSession ? idsByFile.get(header.parentSession) : undefined;
    const ids = new Set();
    const deltaRecent = SessionAccumulator();
    const fullRecent = SessionAccumulator();
    let lineNumber = 0;
    let deltaEntries = 0;
    let fullEntries = 0;
    let lastTimestamp = header.startedAt;
    let currentName = null;

    const input = fs.createReadStream(header.file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      lineNumber += 1;
      if (lineNumber === 1 || !line.trim()) continue;
      const entry = parseJson(line);
      if (!entry) {
        malformedLines += 1;
        continue;
      }
      rawEntries += 1;
      fullEntries += 1;
      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
        currentName = entry.name.trim();
      }
      if (entry.id) ids.add(entry.id);
      if (entry.timestamp) lastTimestamp = entry.timestamp;
      const inWindow = !entry.timestamp || new Date(entry.timestamp) >= cutoff;
      if (inWindow) addEntry(fullRecent, entry);

      const inherited = Boolean(entry.id && parentIds?.has(entry.id));
      if (!inherited) {
        deltaEntries += 1;
        if (inWindow) addEntry(deltaRecent, entry);
      }
      if (entry.id && !globalSeen.has(entry.id)) {
        globalSeen.add(entry.id);
        if (inWindow) addEntry(globalRecent, entry);
      }
    }
    idsByFile.set(header.file, ids);

    const deltaStats = finishAccumulator(deltaRecent);
    const fullStats = finishAccumulator(fullRecent);
    mergeStats(lineageRecent, deltaStats);
    perFile.push({
      id: header.id,
      file: header.file,
      cwd: normalizePath(header.cwd),
      startedAt: header.startedAt,
      endedAt: lastTimestamp,
      parentSession: normalizePath(header.parentSession),
      sizeBytes: header.bytes,
      fullEntries,
      deltaEntries,
      recent: deltaStats,
      recentFull: fullStats,
      named: Boolean(currentName),
      selected: selectedFiles.has(header.file),
    });
  }

  const globalStats = finishAccumulator(globalRecent);
  const selected = perFile.filter((item) => item.selected).map((item) => ({
    id: item.id,
    cwd: item.cwd,
    startedAt: item.startedAt,
    endedAt: item.endedAt,
    parentSession: item.parentSession,
    sizeBytes: item.sizeBytes,
    fullEntries: item.fullEntries,
    uniqueFromParentEntries: item.deltaEntries,
    recentUniqueFromParent: item.recent,
  }));

  const rankSource = perFile.filter((item) => item.recent.entries > 0);
  const compactRank = (item) => ({
    id: item.id,
    cwd: item.cwd,
    startedAt: item.startedAt,
    uniqueEntries: item.recent.entries,
    userMessages: item.recent.userMessages,
    toolCalls: item.recent.toolCalls,
    toolErrors: Object.values(item.recent.toolErrors).reduce((sum, value) => sum + value, 0),
    compactions: item.recent.compactions,
    largestSummaryChars: item.recent.largestCompactionSummaryChars,
    maxContextTokens: item.recent.maxContextTokens,
    maxToolsAfterPrompt: item.recent.friction.maxToolsAfterPrompt,
  });

  return {
    files: headers.length,
    namedFiles: perFile.filter((item) => item.named).length,
    rawBytes: headers.reduce((sum, header) => sum + header.bytes, 0),
    rawEntries,
    exactUniqueEntries: globalSeen.size,
    duplicateEntryCopies: Math.max(0, rawEntries - globalSeen.size),
    malformedLines,
    recent: globalStats,
    recentLineageAggregate: lineageRecent,
    selected,
    rankings: {
      toolCalls: rankSource.toSorted((a, b) => b.recent.toolCalls - a.recent.toolCalls).slice(0, 10).map(compactRank),
      context: rankSource.toSorted((a, b) => b.recent.maxContextTokens - a.recent.maxContextTokens).slice(0, 10).map(compactRank),
      compactionSummary: rankSource.toSorted((a, b) => b.recent.largestCompactionSummaryChars - a.recent.largestCompactionSummaryChars).slice(0, 10).map(compactRank),
    },
  };
}

function tokenizeCommand(command) {
  return command.replaceAll("\\n", " ").trim().split(/\s+/).filter(Boolean);
}

function commandRoot(command) {
  const tokens = tokenizeCommand(command);
  while (tokens[0] && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) || ["sudo", "command", "env", "time"].includes(tokens[0]))) {
    tokens.shift();
  }
  return path.basename(tokens[0] || "");
}

const subcommandRoots = new Set(["jj", "git", "gh", "bk", "snouty", "pi", "cmux", "stacked", "terraform", "tofu", "brew", "make"]);

function commandCategory(command) {
  const tokens = tokenizeCommand(command);
  while (tokens[0] && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) || ["sudo", "command", "env", "time"].includes(tokens[0]))) {
    tokens.shift();
  }
  const root = path.basename(tokens[0] || "");
  if (!subcommandRoots.has(root)) return root;
  const subcommand = (tokens[1] || "(none)").replace(/^-+/, "");
  return `${root} ${subcommand}`;
}

function inspectFish(file, cutoff) {
  if (!fs.existsSync(file)) return { available: false };
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const commands = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith("- cmd: ")) {
      if (current) commands.push(current);
      current = { command: line.slice(7), when: 0 };
    } else if (current && /^\s+when: /.test(line)) {
      current.when = Number(line.trim().slice(6)) || 0;
    }
  }
  if (current) commands.push(current);

  const recent = commands.filter((item) => !item.when || new Date(item.when * 1000) >= cutoff);
  const roots = {};
  const categories = {};
  const multiplexers = {};
  const background = { ampersand: 0, jobs: 0, fg: 0, bg: 0, disown: 0, nohup: 0 };
  const sensitive = { inlineSecretAssignment: 0, authorizationHeader: 0, tokenFlag: 0, privateKeyMaterial: 0 };

  for (const item of recent) {
    const command = item.command;
    increment(roots, commandRoot(command));
    increment(categories, commandCategory(command));
    for (const name of ["tmux", "zellij", "screen", "cmux"]) {
      if (new RegExp(`(^|\\s)${name}(\\s|$)`).test(command)) increment(multiplexers, name);
    }
    if (/(^|\s)jobs(\s|$)/.test(command)) background.jobs += 1;
    if (/(^|\s)fg(\s|$)/.test(command)) background.fg += 1;
    if (/(^|\s)bg(\s|$)/.test(command)) background.bg += 1;
    if (/(^|\s)disown(\s|$)/.test(command)) background.disown += 1;
    if (/(^|\s)nohup(\s|$)/.test(command)) background.nohup += 1;
    if (/&\s*$/.test(command)) background.ampersand += 1;
    if (/(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)\s*=\s*[^\s$][^\s]*/i.test(command)) sensitive.inlineSecretAssignment += 1;
    if (/(?:Authorization:|Bearer\s+)[A-Za-z0-9_.-]{12,}/i.test(command)) sensitive.authorizationHeader += 1;
    if (/--(?:token|password|api-key)(?:=|\s+)['"]?[A-Za-z0-9_.-]{8,}/i.test(command)) sensitive.tokenFlag += 1;
    if (/BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/.test(command)) sensitive.privateKeyMaterial += 1;
  }

  return {
    available: true,
    totalEntries: commands.length,
    recentEntries: recent.length,
    caveat: "Fish history may deduplicate repeated commands and does not reliably preserve duration or exit status.",
    topRoots: topEntries(roots),
    topCategories: topEntries(categories),
    multiplexers,
    background,
    sensitivePatternCounts: sensitive,
  };
}

function commandOutput(executable, args) {
  try {
    return execFileSync(executable, args, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function workflowDatabasePath() {
  const root = process.env.PI_WORKFLOW_STATE_DIR
    ? path.resolve(process.env.PI_WORKFLOW_STATE_DIR)
    : process.env.PI_WORKFLOW_EVENT_STATE_DIR
      ? path.resolve(process.env.PI_WORKFLOW_EVENT_STATE_DIR)
      : path.join(os.homedir(), ".local/state/pi-workflow");
  return path.join(root, "workflow.db");
}

function inspectGoals() {
  const emptyProgress = { goalsWithProgress: 0, blockedGoals: 0, tasks: 0, taskStates: {}, decisions: 0 };
  const database = workflowDatabasePath();
  if (!fs.existsSync(database)) return { available: false, total: 0, statuses: {}, progress: emptyProgress };
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare("SELECT status, COUNT(*) AS count FROM goals GROUP BY status").all();
    const statuses = {};
    let total = 0;
    for (const row of rows) {
      const count = Number(row.count || 0);
      statuses[String(row.status)] = count;
      total += count;
    }
    let progress = emptyProgress;
    const progressTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goal_progress'").get();
    if (progressTable) {
      const summary = db.prepare(`
        SELECT COUNT(*) AS goals_with_progress,
               SUM(CASE WHEN blocker IS NOT NULL AND blocker != '' THEN 1 ELSE 0 END) AS blocked_goals
        FROM goal_progress
      `).get();
      const taskRows = db.prepare("SELECT state, COUNT(*) AS count FROM goal_tasks GROUP BY state").all();
      const taskStates = {};
      let tasks = 0;
      for (const row of taskRows) {
        const count = Number(row.count || 0);
        taskStates[String(row.state)] = count;
        tasks += count;
      }
      progress = {
        goalsWithProgress: Number(summary?.goals_with_progress || 0),
        blockedGoals: Number(summary?.blocked_goals || 0),
        tasks,
        taskStates,
        decisions: Number(db.prepare("SELECT COUNT(*) AS count FROM goal_decisions").get()?.count || 0),
      };
    }
    return { available: true, total, malformed: 0, statuses, progress };
  } catch {
    return { available: false, total: 0, malformed: 1, statuses: {}, progress: emptyProgress };
  } finally {
    db.close();
  }
}

function inspectWorkflowEvents(cutoff) {
  const database = workflowDatabasePath();
  if (!fs.existsSync(database)) return { available: false, workspaceJournals: 0, recentEvents: 0, types: {} };
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT type, COUNT(*) AS count
      FROM workflow_events
      WHERE timestamp >= ?
      GROUP BY type
    `).all(cutoff.toISOString());
    const workspace = db.prepare(`
      SELECT COUNT(DISTINCT workspace_id) AS count, COUNT(*) AS total
      FROM workflow_events
      WHERE timestamp >= ?
    `).get(cutoff.toISOString());
    const types = {};
    for (const row of rows) types[String(row.type)] = Number(row.count || 0);
    return {
      available: true,
      workspaceJournals: Number(workspace?.count || 0),
      recentEvents: Number(workspace?.total || 0),
      malformedLines: 0,
      types,
    };
  } catch {
    return { available: false, workspaceJournals: 0, recentEvents: 0, malformedLines: 1, types: {} };
  } finally {
    db.close();
  }
}

function inspectCmux() {
  const candidates = [
    commandOutput("/usr/bin/which", ["cmux"]),
    "/Applications/cmux.app/Contents/Resources/bin/cmux",
  ].filter(Boolean);
  const executable = candidates.find((candidate) => fs.existsSync(candidate));
  const hookPath = path.join(os.homedir(), ".pi/agent/extensions/cmux-session.ts");
  const storePath = path.join(os.homedir(), ".cmuxterm/pi-hook-sessions.json");
  let trackedSessions = 0;
  let lifecycle = {};
  if (fs.existsSync(storePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const records = Array.isArray(parsed) ? parsed : Object.values(parsed.sessions || parsed);
      trackedSessions = records.length;
      for (const record of records) increment(lifecycle, record?.lifecycle || record?.state || "unknown");
    } catch {
      lifecycle = { unreadable: 1 };
    }
  }
  return {
    installed: Boolean(executable),
    executable: executable ? normalizePath(executable) : null,
    version: executable ? commandOutput(executable, ["--version"]) : null,
    currentProcessInsideCmux: Boolean(process.env.CMUX_WORKSPACE_ID),
    piHookInstalled: fs.existsSync(hookPath),
    configPresent: fs.existsSync(path.join(os.homedir(), ".config/cmux/cmux.json")),
    trackedPiSessions: trackedSessions,
    lifecycle,
  };
}

function scalarMetrics(audit) {
  const stats = audit.sessions.recent;
  const errors = Object.values(stats.toolErrors).reduce((sum, value) => sum + value, 0);
  const outputChars = Object.values(stats.toolOutputChars).reduce((sum, value) => sum + value, 0);
  const users = Math.max(1, stats.userMessages);
  return {
    userMessages: stats.userMessages,
    toolCalls: stats.toolCalls,
    toolsPerUserMessage: Number((stats.toolCalls / users).toFixed(2)),
    toolErrors: errors,
    errorsPer100Tools: Number((100 * errors / Math.max(1, stats.toolCalls)).toFixed(2)),
    toolOutputMb: Number((outputChars / 1048576).toFixed(2)),
    outputMbPerUserMessage: Number((outputChars / 1048576 / users).toFixed(3)),
    compactions: stats.compactions,
    largestCompactionSummaryChars: stats.largestCompactionSummaryChars,
    maxContextTokens: stats.maxContextTokens,
    continuationPromptRate: Number((stats.friction.continuationPrompts / users).toFixed(3)),
    correctionPromptRate: Number((stats.friction.correctionOrRecoveryPrompts / users).toFixed(3)),
    backgroundPollingCalls: stats.backgroundPollingCalls,
    backgroundPollsPerUserMessage: Number((stats.backgroundPollingCalls / users).toFixed(3)),
    completionMessages: stats.completionMessages,
    namedSessionRate: Number((audit.sessions.namedFiles / Math.max(1, audit.sessions.files)).toFixed(3)),
    terminalWorkflowEvents: audit.workflowEvents.recentEvents,
    registeredGoals: audit.goals.total,
    parkedGoals: audit.goals.statuses.parked || 0,
    goalsWithProgress: audit.goals.progress?.goalsWithProgress || 0,
    openGoalTasks: (audit.goals.progress?.taskStates?.pending || 0) + (audit.goals.progress?.taskStates?.in_progress || 0),
    completedGoalTasks: audit.goals.progress?.taskStates?.completed || 0,
    blockedGoals: audit.goals.progress?.blockedGoals || 0,
  };
}

function compareMetrics(current, previous) {
  if (!previous?.metrics) return null;
  const delta = {};
  for (const [key, value] of Object.entries(current)) {
    const oldValue = previous.metrics[key];
    if (typeof value === "number" && typeof oldValue === "number") {
      delta[key] = Number((value - oldValue).toFixed(3));
    }
  }
  return {
    baselineGeneratedAt: previous.generatedAt || null,
    baselineWindowDays: previous.window?.days || null,
    comparableWindow: previous.window?.days === undefined || previous.window.days === null
      ? false
      : previous.window.days === current.windowDays,
    delta,
  };
}

function percent(numerator, denominator) {
  return denominator ? `${(100 * numerator / denominator).toFixed(1)}%` : "0.0%";
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value || 0);
}

function markdownTable(rows, headers) {
  if (!rows.length) return "_None._\n";
  const escape = (value) => String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
  const lines = [
    `| ${headers.map((header) => escape(header.label)).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  for (const row of rows) lines.push(`| ${headers.map((header) => escape(header.value(row))).join(" | ")} |`);
  return `${lines.join("\n")}\n`;
}

function renderReport(audit) {
  const stats = audit.sessions.recent;
  const metrics = audit.metrics;
  const lines = [];
  lines.push(`# Pi workflow audit`);
  lines.push("");
  lines.push(`Generated: ${audit.generatedAt}`);
  lines.push(`Window: ${audit.window.start} through ${audit.window.end} (${audit.window.days} days)`);
  lines.push("");
  lines.push(`## Summary`);
  lines.push("");
  lines.push(`- ${formatNumber(audit.sessions.files)} session files, ${formatNumber(audit.sessions.rawBytes / 1048576)} MiB on disk; ${formatNumber(audit.sessions.namedFiles)} are named (${percent(audit.sessions.namedFiles, audit.sessions.files)}).`);
  lines.push(`- ${formatNumber(audit.sessions.exactUniqueEntries)} unique stored entries; ${formatNumber(audit.sessions.duplicateEntryCopies)} copied entries from session lineage/branching.`);
  lines.push(`- ${formatNumber(stats.userMessages)} user prompts and ${formatNumber(stats.toolCalls)} tool calls (${metrics.toolsPerUserMessage} per prompt).`);
  lines.push(`- ${formatNumber(metrics.toolErrors)} tool errors (${metrics.errorsPer100Tools} per 100 calls).`);
  lines.push(`- ${metrics.toolOutputMb} MiB of tool output entered session context.`);
  lines.push(`- ${formatNumber(stats.compactions)} compactions; largest summary ${formatNumber(stats.largestCompactionSummaryChars)} characters.`);
  lines.push(`- Maximum observed model context: ${formatNumber(stats.maxContextTokens)} tokens.`);
  lines.push(`- Continuation prompts: ${formatNumber(stats.friction.continuationPrompts)} (${percent(stats.friction.continuationPrompts, stats.userMessages)}).`);
  lines.push(`- Correction/recovery prompts: ${formatNumber(stats.friction.correctionOrRecoveryPrompts)} (${percent(stats.friction.correctionOrRecoveryPrompts, stats.userMessages)}).`);
  lines.push(`- Background status/log/watch calls: ${formatNumber(stats.backgroundPollingCalls)}.`);
  lines.push("");

  if (audit.comparison) {
    lines.push(`## Change from previous audit`);
    lines.push("");
    lines.push(`Baseline: ${audit.comparison.baselineGeneratedAt || "unknown"}${audit.comparison.comparableWindow ? " (same window length)" : " (different or unknown window length)"}.`);
    lines.push("");
    lines.push(markdownTable(
      Object.entries(audit.comparison.delta).map(([metric, delta]) => ({ metric, delta })),
      [
        { label: "Metric", value: (row) => row.metric },
        { label: "Delta", value: (row) => `${row.delta > 0 ? "+" : ""}${row.delta}` },
      ],
    ));
  }

  lines.push(`## Highest-volume lineage deltas`);
  lines.push("");
  lines.push(markdownTable(audit.sessions.rankings.toolCalls, [
    { label: "Session", value: (row) => row.id },
    { label: "Working directory", value: (row) => row.cwd || "" },
    { label: "Prompts", value: (row) => row.userMessages },
    { label: "Tools", value: (row) => row.toolCalls },
    { label: "Errors", value: (row) => row.toolErrors },
    { label: "Max tools/prompt", value: (row) => row.maxToolsAfterPrompt },
  ]));

  lines.push(`## Tool usage`);
  lines.push("");
  lines.push(markdownTable(topEntries(stats.tools), [
    { label: "Tool", value: (row) => row.name },
    { label: "Calls", value: (row) => row.value },
  ]));
  lines.push(`### Tool output`);
  lines.push("");
  lines.push(markdownTable(topEntries(stats.toolOutputChars), [
    { label: "Tool", value: (row) => row.name },
    { label: "MiB", value: (row) => (row.value / 1048576).toFixed(2) },
  ]));
  lines.push(`### Errors`);
  lines.push("");
  lines.push(markdownTable(topEntries(stats.errorClasses), [
    { label: "Class", value: (row) => row.name },
    { label: "Count", value: (row) => row.value },
  ]));

  if (audit.sessions.selected.length > 0) {
    lines.push(`## Selected sessions`);
    lines.push("");
    lines.push(markdownTable(audit.sessions.selected, [
      { label: "Session", value: (row) => row.id },
      { label: "Working directory", value: (row) => row.cwd || "" },
      { label: "Unique from parent", value: (row) => row.uniqueFromParentEntries },
      { label: "Recent prompts", value: (row) => row.recentUniqueFromParent.userMessages },
      { label: "Recent tools", value: (row) => row.recentUniqueFromParent.toolCalls },
      { label: "Max tools/prompt", value: (row) => row.recentUniqueFromParent.friction.maxToolsAfterPrompt },
    ]));
  }

  lines.push(`## Shell workflow`);
  lines.push("");
  if (!audit.fish.available) {
    lines.push(`Fish history was unavailable or disabled.`);
  } else {
    lines.push(`- ${formatNumber(audit.fish.recentEntries)} commands in the audit window.`);
    lines.push(`- Credential-like patterns: ${formatNumber(Object.values(audit.fish.sensitivePatternCounts).reduce((sum, value) => sum + value, 0))}. Values were not retained or printed.`);
    lines.push(`- Caveat: ${audit.fish.caveat}`);
    lines.push("");
    lines.push(markdownTable(audit.fish.topCategories, [
      { label: "Sanitized command category", value: (row) => row.name },
      { label: "Count", value: (row) => row.value },
    ]));
  }

  lines.push(`## cmux`);
  lines.push("");
  lines.push(`- Installed: ${audit.cmux.installed ? "yes" : "no"}${audit.cmux.version ? ` (${audit.cmux.version})` : ""}.`);
  lines.push(`- This audit ran inside cmux: ${audit.cmux.currentProcessInsideCmux ? "yes" : "no"}.`);
  lines.push(`- Pi hook installed: ${audit.cmux.piHookInstalled ? "yes" : "no"}.`);
  lines.push(`- Tracked Pi sessions: ${audit.cmux.trackedPiSessions}.`);
  lines.push(`- Registered goals: ${audit.goals.total} (${audit.goals.statuses.active || 0} active, ${audit.goals.statuses.parked || 0} parked, ${audit.goals.statuses.done || 0} done, ${audit.goals.statuses.error || 0} errored).`);
  lines.push(`- Durable progress: ${audit.goals.progress?.goalsWithProgress || 0} goals, ${audit.goals.progress?.tasks || 0} bounded tasks (${audit.goals.progress?.taskStates?.completed || 0} completed, ${(audit.goals.progress?.taskStates?.pending || 0) + (audit.goals.progress?.taskStates?.in_progress || 0)} open), ${audit.goals.progress?.blockedGoals || 0} blocked, and ${audit.goals.progress?.decisions || 0} retained decisions.`);
  lines.push(`- Sanitized sibling-terminal events: ${audit.workflowEvents.recentEvents} across ${audit.workflowEvents.workspaceJournals} cmux workspaces.`);
  if (audit.workflowEvents.recentEvents > 0) {
    lines.push("");
    lines.push(markdownTable(topEntries(audit.workflowEvents.types), [
      { label: "Workflow event", value: (row) => row.name },
      { label: "Count", value: (row) => row.value },
    ]));
  }
  lines.push("");
  lines.push(`## Privacy and interpretation notes`);
  lines.push("");
  lines.push(`- Session entries were deduplicated by entry ID; lineage-delta rankings exclude entries copied from each file's immediate parent.`);
  lines.push(`- Prompt text, command arguments, secrets, tool-call arguments, and tool output are not written to this report or its JSON data.`);
  lines.push(`- Continuation and correction metrics are regex-based indicators, not semantic judgments.`);
  lines.push(`- Tool failures include expected test failures and probes; inspect a selected session before treating the aggregate as defects.`);
  lines.push(`- Fish may remove duplicate commands, so shell repetition is undercounted.`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function loadPrevious(stateDir) {
  const latest = path.join(stateDir, "latest.json");
  if (!fs.existsSync(latest)) return null;
  try {
    return JSON.parse(fs.readFileSync(latest, "utf8"));
  } catch {
    return null;
  }
}

function safeTimestamp(date) {
  return date.toISOString().replaceAll(":", "-").replace(/\.\d{3}Z$/, "Z");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const generated = new Date();
  const cutoff = new Date(generated.getTime() - options.days * 24 * 60 * 60 * 1000);
  const previous = options.save ? loadPrevious(options.stateDir) : null;
  const sessions = await inspectSessionFiles(options, cutoff);
  const fish = options.includeFish ? inspectFish(options.fishHistory, cutoff) : { available: false, disabled: true };
  const cmux = inspectCmux();
  const goals = inspectGoals();
  const workflowEvents = inspectWorkflowEvents(cutoff);

  const audit = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: generated.toISOString(),
    window: { days: options.days, start: cutoff.toISOString(), end: generated.toISOString() },
    inputs: {
      sessionsDir: normalizePath(options.sessionsDir),
      fishHistory: options.includeFish ? normalizePath(options.fishHistory) : null,
      selectedSessionCount: options.sessions.length,
    },
    sessions,
    fish,
    cmux,
    goals,
    workflowEvents,
  };
  audit.metrics = scalarMetrics(audit);
  audit.comparison = compareMetrics({ ...audit.metrics, windowDays: options.days }, previous);
  const report = renderReport(audit);

  if (options.save) {
    fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    const runDirectory = path.join(options.stateDir, safeTimestamp(generated));
    fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runDirectory, "audit.json"), `${JSON.stringify(audit, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(runDirectory, "report.md"), report, { mode: 0o600 });
    fs.writeFileSync(path.join(options.stateDir, "latest.json"), `${JSON.stringify(audit, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(options.stateDir, "latest.md"), report, { mode: 0o600 });
    if (!options.json) process.stderr.write(`Saved audit to ${runDirectory}\n`);
  }

  process.stdout.write(options.json ? `${JSON.stringify(audit, null, 2)}\n` : report);
}

main().catch((error) => {
  process.stderr.write(`workflow audit failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
