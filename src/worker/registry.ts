// Agent registry, usage budgets and policy lookup (D1 + KV).
import type { AgentBudgets, AgentRecord, AgentScopes } from "../shared/types.ts";
import { DEFAULT_POLICY, type Policy, type PolicyRule } from "./lib/policy.ts";
import { log } from "./lib/log.ts";

interface AgentRow {
	id: string;
	name: string;
	kind: AgentRecord["kind"];
	card_url: string | null;
	card_hash: string | null;
	signing_key: string | null;
	transport: AgentRecord["transport"];
	scopes: string;
	budgets: string;
	status: AgentRecord["status"];
	created: number;
}

function fromRow(r: AgentRow): AgentRecord {
	return { ...r, scopes: JSON.parse(r.scopes) as AgentScopes, budgets: JSON.parse(r.budgets) as AgentBudgets };
}

export async function getAgent(env: Env, id: string): Promise<AgentRecord | null> {
	const row = await env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<AgentRow>();
	return row ? fromRow(row) : null;
}

export async function listAgents(env: Env): Promise<AgentRecord[]> {
	const { results } = await env.DB.prepare("SELECT * FROM agents ORDER BY created, id").all<AgentRow>();
	return results.map(fromRow);
}

export async function setAgentStatus(env: Env, id: string, status: AgentRecord["status"]): Promise<void> {
	await env.DB.prepare("UPDATE agents SET status = ? WHERE id = ?").bind(status, id).run();
	// KV mirror so hot paths can check without a D1 read. Eventually consistent; BoardDO and D1 are authoritative.
	if (status === "active") await env.CACHE.delete(`kill:agent:${id}`);
	else await env.CACHE.put(`kill:agent:${id}`, status);
}

export async function agentKilled(env: Env, id: string): Promise<boolean> {
	if (await env.CACHE.get(`kill:agent:${id}`)) return true;
	const a = await getAgent(env, id);
	return !a || a.status !== "active";
}

export function agentCanUseBoard(agent: AgentRecord, boardId: string): boolean {
	return agent.status === "active" && (agent.scopes.boards.includes("*") || agent.scopes.boards.includes(boardId));
}

function today(): string {
	return new Date().toISOString().slice(0, 10);
}

export interface Usage {
	tokens: number;
	cost_usd: number;
	requests: number;
}

export async function getUsage(env: Env, agentId: string): Promise<Usage> {
	const row = await env.DB.prepare("SELECT tokens, cost_usd, requests FROM agent_usage WHERE agent_id = ? AND day = ?")
		.bind(agentId, today())
		.first<Usage>();
	return row ?? { tokens: 0, cost_usd: 0, requests: 0 };
}

export async function recordUsage(env: Env, agentId: string, u: Usage): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO agent_usage (agent_id, day, tokens, cost_usd, requests) VALUES (?1, ?2, ?3, ?4, ?5)
		 ON CONFLICT (agent_id, day) DO UPDATE SET tokens = tokens + ?3, cost_usd = cost_usd + ?4, requests = requests + ?5`,
	)
		.bind(agentId, today(), u.tokens, u.cost_usd, u.requests)
		.run();
}

export type BudgetCheck = { ok: true } | { ok: false; reason: string };

/** Checked before every model and tool call. Over budget pauses the agent. */
export async function checkBudget(env: Env, agent: AgentRecord): Promise<BudgetCheck> {
	const u = await getUsage(env, agent.id);
	const b = agent.budgets;
	let reason: string | null = null;
	if (u.tokens >= b.daily_tokens) reason = `daily token budget ${b.daily_tokens} reached`;
	else if (u.cost_usd >= b.daily_cost_usd) reason = `daily cost budget $${b.daily_cost_usd} reached`;
	else if (u.requests >= b.daily_requests) reason = `daily request budget ${b.daily_requests} reached`;
	if (reason) {
		await setAgentStatus(env, agent.id, "paused");
		log("warn", "alert.budget_exhausted", { agent_id: agent.id, reason });
		return { ok: false, reason };
	}
	const pct = Math.max(u.tokens / b.daily_tokens, u.cost_usd / b.daily_cost_usd);
	if (pct >= 0.8) log("warn", "alert.budget_80_percent", { agent_id: agent.id, pct: Math.round(pct * 100) });
	return { ok: true };
}

export async function getPolicy(env: Env, id = "default"): Promise<Policy> {
	const row = await env.DB.prepare("SELECT id, version, rules FROM policies WHERE id = ? ORDER BY version DESC LIMIT 1")
		.bind(id)
		.first<{ id: string; version: number; rules: string }>();
	if (!row) return DEFAULT_POLICY;
	return { id: row.id, version: row.version, rules: JSON.parse(row.rules) as PolicyRule[] };
}
