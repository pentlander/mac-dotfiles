import * as fs from "node:fs";
import * as path from "node:path";
import type {
	ExecFn,
	LogConfig,
	MonitoringBrief,
	MonitoringConfig,
	PRFile,
	PRInfo,
	ServiceContext,
} from "./types.js";

// ---- Service inference from file paths ----

const SERVICE_PATH_PATTERNS: Array<{ pattern: RegExp; group: number }> = [
	// Monorepo: services/X/, apps/X/, packages/X/
	{ pattern: /^(?:services|apps|packages)\/([^/]+)\//, group: 1 },
	// src/services/X/
	{ pattern: /^src\/services\/([^/]+)\//, group: 1 },
	// X-service/, X-api/, X-worker/, X-gateway/
	{ pattern: /^([^/]+-(?:service|api|worker|gateway))\//, group: 1 },
	// k8s/X/, deploy/X/
	{ pattern: /^(?:k8s|deploy|kubernetes|helm)\/([^/]+)\//, group: 1 },
	// cmd/X/ (Go-style)
	{ pattern: /^cmd\/([^/]+)\//, group: 1 },
];

export function inferServicesFromFiles(files: PRFile[]): ServiceContext[] {
	const serviceHits = new Map<string, { count: number; paths: string[] }>();

	for (const file of files) {
		for (const { pattern, group } of SERVICE_PATH_PATTERNS) {
			const match = file.filename.match(pattern);
			if (match) {
				const name = match[group];
				const existing = serviceHits.get(name) ?? { count: 0, paths: [] };
				existing.count++;
				if (existing.paths.length < 3) existing.paths.push(file.filename);
				serviceHits.set(name, existing);
				break; // first match wins per file
			}
		}
	}

	const services: ServiceContext[] = [];
	for (const [name, { count, paths }] of serviceHits) {
		const confidence: ServiceContext["confidence"] =
			count >= 5 ? "high" : count >= 2 ? "medium" : "low";
		services.push({
			name,
			confidence,
			reason: `${count} file(s) changed in ${paths[0]}${count > 1 ? ` and ${count - 1} more` : ""}`,
		});
	}

	return services.sort((a, b) => {
		const order = { high: 0, medium: 1, low: 2 };
		return order[a.confidence] - order[b.confidence];
	});
}

// ---- .pi/monitoring.yaml parsing ----

interface RawMonitoringYaml {
	services?: Record<string, RawServiceConfig>;
	path_mappings?: Record<string, string | string[]>;
}

interface RawServiceConfig {
	datadog?: {
		service?: string;
		env?: string;
		dashboards?: string[];
		monitors?: string[];
		queries?: string[];
	};
	grafana?: { dashboards?: string[] };
	sentry?: { project?: string; environment?: string };
	kubernetes?: {
		namespace?: string;
		deployment?: string;
		check_pods?: boolean;
		check_events?: boolean;
		check_rollout?: boolean;
	};
	custom_checks?: Array<{ name: string; command: string; expect?: string }>;
	logs?: {
		datadog?: { query?: string; index?: string };
		loki?: { query?: string; datasource_url?: string };
		kubernetes?: { containers?: string[]; since?: string; grep_patterns?: string[] };
		cloudwatch?: { log_group?: string; filter_pattern?: string };
		custom?: Array<{ name: string; command: string }>;
	};
}

function parseSimpleYaml(text: string): any {
	// Minimal YAML-like parser for our config format.
	// For production robustness we'd use a real parser, but keeping deps minimal.
	// This handles the subset we need: scalars, lists, and nested maps.
	try {
		// Use JSON if someone prefers it
		if (text.trim().startsWith("{")) return JSON.parse(text);
	} catch { /* not JSON, try YAML-like */ }

	// Leverage the structure: top-level keys with indented children.
	// For now, return null and let the subagent read the file directly.
	// The file content is passed verbatim to the subagent task.
	return null;
}

export async function scanMonitoringConfig(
	exec: ExecFn,
	cwd: string,
	changedFiles: PRFile[],
): Promise<{ config: MonitoringConfig | null; rawYaml: string | null; pathMappings: Map<string, string[]> }> {
	const configPath = path.join(cwd, ".pi", "monitoring.yaml");
	const altPaths = [
		path.join(cwd, ".pi", "monitoring.yml"),
		path.join(cwd, "monitoring.yaml"),
		path.join(cwd, "monitoring.yml"),
	];

	let rawYaml: string | null = null;
	for (const p of [configPath, ...altPaths]) {
		try {
			rawYaml = fs.readFileSync(p, "utf-8");
			break;
		} catch {
			// try next
		}
	}

	if (!rawYaml) {
		return { config: null, rawYaml: null, pathMappings: new Map() };
	}

	// We pass the raw YAML to the subagent for full interpretation,
	// but also extract what we can for the monitoring brief.
	const pathMappings = new Map<string, string[]>();

	// Extract path_mappings via regex (simple enough to not need a YAML parser)
	const pathSection = rawYaml.match(/path_mappings:\s*\n((?:\s+.+\n)*)/);
	if (pathSection) {
		const lines = pathSection[1].split("\n");
		for (const line of lines) {
			const match = line.match(/^\s+"?([^":\s]+)"?\s*:\s*"?([^"\n]+)"?/);
			if (match) {
				const pattern = match[1];
				const value = match[2].trim();
				// Could be a single service or array — simplify to array
				if (value.startsWith("[") || value.startsWith("-")) {
					// Skip complex arrays for now, subagent handles them
				} else {
					pathMappings.set(pattern, [value.replace(/["']/g, "")]);
				}
			}
		}
	}

	return { config: null, rawYaml, pathMappings };
}

export function buildMonitoringBrief(
	prInfo: PRInfo,
	prFiles: PRFile[],
	scanResult: { config: MonitoringConfig | null; rawYaml: string | null; pathMappings: Map<string, string[]> },
	inferredServices: ServiceContext[],
): MonitoringBrief {
	let services = [...inferredServices];

	// Apply path mappings from config to augment/override inferred services
	if (scanResult.pathMappings.size > 0) {
		const mappedServices = new Map<string, ServiceContext>();

		for (const file of prFiles) {
			for (const [pattern, serviceNames] of scanResult.pathMappings) {
				if (file.filename.startsWith(pattern) || file.filename.match(globToRegex(pattern))) {
					for (const svcName of serviceNames) {
						if (!mappedServices.has(svcName)) {
							mappedServices.set(svcName, {
								name: svcName,
								confidence: "high",
								reason: `matched path mapping: ${pattern}`,
							});
						}
					}
				}
			}
		}

		if (mappedServices.size > 0) {
			// Config mappings take precedence
			const configNames = new Set(mappedServices.keys());
			services = [
				...mappedServices.values(),
				...services.filter((s) => !configNames.has(s.name)),
			];
		}
	}

	return {
		services,
		changedFiles: prFiles.map((f) => f.filename),
		prTitle: prInfo.title,
		prBody: prInfo.body,
		configSource: scanResult.rawYaml ? "explicit" : services.length > 0 ? "inferred" : "none",
	};
}

function globToRegex(glob: string): RegExp {
	const escaped = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "<<GLOBSTAR>>")
		.replace(/\*/g, "[^/]*")
		.replace(/<<GLOBSTAR>>/g, ".*");
	return new RegExp(`^${escaped}`);
}
