import type { CheckAnnotation, RunInfo } from "./types.js";

const FLAKY_PATTERNS: { pattern: RegExp; label: string }[] = [
	{ pattern: /(timeout|timed?\s*out)/i, label: "timeout" },
	{ pattern: /ECONNRE(SET|FUSED)/i, label: "connection error" },
	{ pattern: /race\s*condition/i, label: "race condition" },
	{ pattern: /(flaky|intermittent|non-?deterministic)/i, label: "flaky marker" },
	{ pattern: /deadline\s*exceeded/i, label: "deadline exceeded" },
	{ pattern: /(503|502|504)\s*(Service|Bad|Gateway)/i, label: "HTTP 5xx" },
	{ pattern: /socket\s*hang\s*up/i, label: "socket hang up" },
	{ pattern: /ETIMEDOUT/i, label: "ETIMEDOUT" },
	{ pattern: /connection\s*(reset|refused|closed)/i, label: "connection error" },
	{ pattern: /retry\s*(limit|count|exceeded|failed)/i, label: "retry exhaustion" },
	{ pattern: /resource\s*(temporarily\s*)?unavailable/i, label: "resource unavailable" },
];

function matchPatterns(text: string): string[] {
	const matched: string[] = [];
	for (const { pattern, label } of FLAKY_PATTERNS) {
		if (pattern.test(text)) matched.push(label);
	}
	return matched;
}

export function detectFlakyFromAnnotations(
	annotations: CheckAnnotation[],
): { isFlaky: boolean; confidence: number; matchedPatterns: string[] } {
	const allPatterns = new Set<string>();

	for (const a of annotations) {
		if (a.level === "failure" || a.level === "warning") {
			for (const p of matchPatterns(`${a.title} ${a.message}`)) allPatterns.add(p);
		}
	}

	const matched = Array.from(allPatterns);
	if (matched.length === 0) return { isFlaky: false, confidence: 0, matchedPatterns: [] };

	const confidence = Math.min(0.3 + matched.length * 0.1, 0.6);
	return { isFlaky: true, confidence, matchedPatterns: matched };
}

export function detectFlakyFromHistory(
	recentMainRuns: RunInfo[],
): { isFlaky: boolean; confidence: number; reason: string } {
	if (recentMainRuns.length === 0) {
		return { isFlaky: false, confidence: 0, reason: "no history available" };
	}

	const failedOnMain = recentMainRuns.filter(
		(r) => r.conclusion === "failure" || r.conclusion === "timed_out",
	);

	if (failedOnMain.length === 0) {
		return { isFlaky: false, confidence: 0, reason: "main branch is green" };
	}

	// If ≥ 2 of the last 10 main builds also failed, this pipeline is flaky
	const failRate = failedOnMain.length / recentMainRuns.length;
	if (failedOnMain.length >= 2 || failRate >= 0.2) {
		return {
			isFlaky: true,
			confidence: Math.min(0.5 + failRate, 0.85),
			reason: `${failedOnMain.length}/${recentMainRuns.length} recent main runs also failed`,
		};
	}

	return {
		isFlaky: false,
		confidence: 0,
		reason: `only ${failedOnMain.length}/${recentMainRuns.length} main failures`,
	};
}

export function assessFlakiness(
	annotations: CheckAnnotation[],
	recentMainRuns: RunInfo[],
): { isFlaky: boolean; confidence: number; reasons: string[] } {
	const content = detectFlakyFromAnnotations(annotations);
	const history = detectFlakyFromHistory(recentMainRuns);

	const reasons: string[] = [];
	let confidence = 0;

	if (content.isFlaky) {
		confidence = content.confidence;
		reasons.push(`pattern match: ${content.matchedPatterns.join(", ")}`);
	}

	if (history.isFlaky) {
		confidence = content.isFlaky
			? Math.min(confidence + history.confidence * 0.5, 0.95)
			: history.confidence;
		reasons.push(history.reason);
	}

	return {
		isFlaky: confidence >= 0.5,
		confidence,
		reasons,
	};
}
