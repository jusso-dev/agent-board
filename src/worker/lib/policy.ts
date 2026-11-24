import type { Risk } from "../../shared/types.ts";

/** A tool the internal agent can call. Tags drive policy, never the model's own judgement. */
export interface ToolDef {
	name: string;
	description: string;
	tags: string[];
}

export const TOOLS: ToolDef[] = [
	{ name: "write_note", description: "Write a markdown note as a task artifact", tags: ["internal"] },
	{ name: "http_post", description: "POST JSON to an external system", tags: ["external_write"] },
	{ name: "send_email", description: "Send an email", tags: ["email", "external_write"] },
	{ name: "deploy", description: "Deploy a service to an environment", tags: ["deploy"] },
	{ name: "purchase", description: "Spend money with a vendor", tags: ["spend"] },
];

export function toolByName(name: string): ToolDef | undefined {
	return TOOLS.find((t) => t.name === name);
}

export interface PolicyRule {
	id: string;
	/** Match if the tool has any of these tags. */
	match_tags: string[];
	effect: "allow" | "require_approval" | "deny";
	risk?: Risk;
	/** Approvers needed. High risk defaults to 2. */
	approvers?: number;
	/** Approval expiry in seconds. */
	expires_in?: number;
}

export interface Policy {
	id: string;
	version: number;
	rules: PolicyRule[];
}

export const DEFAULT_POLICY: Policy = {
	id: "default",
	version: 1,
	rules: [
		{ id: "high-risk", match_tags: ["deploy", "spend"], effect: "require_approval", risk: "high", approvers: 2, expires_in: 86400 },
		{ id: "gated", match_tags: ["external_write", "email"], effect: "require_approval", risk: "low", approvers: 1, expires_in: 86400 },
	],
};

export type PolicyDecision =
	| { effect: "allow"; rule: string | null }
	| { effect: "deny"; rule: string; reason: string }
	| { effect: "require_approval"; rule: string; risk: Risk; approvers: number; expires_in: number };

/**
 * First matching rule wins, rules are checked in order. Anything unmatched is allowed,
 * but agent scopes are checked first so an agent can only reach tools it was granted.
 */
export function evaluate(policy: Policy, tool: ToolDef, agentToolTags: string[]): PolicyDecision {
	const allowedByScope = agentToolTags.includes("*") || tool.tags.every((t) => agentToolTags.includes(t));
	if (!allowedByScope) return { effect: "deny", rule: "scope", reason: `agent is not scoped for tags ${tool.tags.join(", ")}` };
	for (const rule of policy.rules) {
		if (!rule.match_tags.some((t) => tool.tags.includes(t))) continue;
		if (rule.effect === "allow") return { effect: "allow", rule: rule.id };
		if (rule.effect === "deny") return { effect: "deny", rule: rule.id, reason: `denied by rule ${rule.id}` };
		const risk = rule.risk ?? "low";
		return {
			effect: "require_approval",
			rule: rule.id,
			risk,
			approvers: rule.approvers ?? (risk === "high" ? 2 : 1),
			expires_in: rule.expires_in ?? 86400,
		};
	}
	return { effect: "allow", rule: null };
}
