import type { ExecFn, O11yCapability } from "./types.js";

const O11Y_SKILL_PATTERNS = [
	"datadog",
	"grafana",
	"sentry",
	"pagerduty",
	"honeycomb",
	"newrelic",
	"new-relic",
	"prometheus",
	"splunk",
	"elastic",
	"cloudwatch",
];

const O11Y_ENV_KEYS: Record<string, string> = {
	DD_API_KEY: "datadog",
	DATADOG_API_KEY: "datadog",
	DATADOG_APP_KEY: "datadog",
	DD_APP_KEY: "datadog",
	SENTRY_AUTH_TOKEN: "sentry",
	SENTRY_DSN: "sentry",
	GRAFANA_API_KEY: "grafana",
	GRAFANA_SERVICE_ACCOUNT_TOKEN: "grafana",
	HONEYCOMB_API_KEY: "honeycomb",
	NEW_RELIC_API_KEY: "newrelic",
	PAGERDUTY_TOKEN: "pagerduty",
};

const O11Y_CLI_TOOLS: Record<string, string> = {
	"datadog-ci": "datadog",
	"sentry-cli": "sentry",
	"grafana-cli": "grafana",
	kubectl: "kubernetes",
};

export async function discoverO11yCapabilities(
	commands: Array<{ name: string; source?: string }>,
	env: NodeJS.ProcessEnv,
	exec: ExecFn,
): Promise<O11yCapability[]> {
	const capabilities: O11yCapability[] = [];

	// 1. Pi skills
	for (const cmd of commands) {
		for (const pattern of O11Y_SKILL_PATTERNS) {
			if (cmd.name.includes(pattern) && cmd.name.startsWith("skill:")) {
				capabilities.push({
					type: "skill",
					platform: pattern,
					skillCommand: `/${cmd.name}`,
				});
			}
		}
	}

	// 2. Environment variables
	for (const [envKey, platform] of Object.entries(O11Y_ENV_KEYS)) {
		if (env[envKey]) {
			capabilities.push({
				type: "env",
				platform,
				envKey,
			});
		}
	}

	// 3. CLI tools
	for (const [tool, platform] of Object.entries(O11Y_CLI_TOOLS)) {
		try {
			const { code } = await exec("which", [tool], { timeout: 3000 });
			if (code === 0) {
				capabilities.push({
					type: "cli",
					platform,
					cliTool: tool,
				});
			}
		} catch {
			// not installed
		}
	}

	return capabilities;
}
