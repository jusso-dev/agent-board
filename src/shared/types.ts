// Types shared by the Worker and the UI.

export const COLUMNS = [
	"backlog",
	"ready",
	"working",
	"needs_input",
	"awaiting_approval",
	"review",
	"done",
	"failed",
] as const;
export type Column = (typeof COLUMNS)[number];

export const COLUMN_LABELS: Record<Column, string> = {
	backlog: "Backlog",
	ready: "Ready",
	working: "Working",
	needs_input: "Needs input",
	awaiting_approval: "Awaiting approval",
	review: "Review",
	done: "Done",
	failed: "Failed",
};

export const ROLES = ["owner", "maintainer", "contributor", "approver", "viewer"] as const;
export type Role = (typeof ROLES)[number];

/** "user:alice@example.com" or "agent:coder". */
export type Actor = string;

export interface Task {
	id: string;
	board_id: string;
	title: string;
	body: string;
	column: Column;
	labels: string[];
	priority: number;
	depends_on: string[];
	claimed_by: string | null;
	lease_until: number | null;
	a2a_task_id: string | null;
	context_id: string | null;
	failure_reason: string | null;
	created_by: Actor;
	created: number;
	updated: number;
}

export type RunState = "pending" | "running" | "awaiting_approval" | "needs_input" | "completed" | "failed" | "canceled";

export interface Run {
	id: string;
	task_id: string;
	agent_id: string;
	agent_kind: "internal" | "a2a" | "external";
	workflow_id: string | null;
	state: RunState;
	started: number;
	ended: number | null;
	tokens: number;
	cost: number;
	trace_id: string;
	requested_by: Actor;
}

export interface BoardEvent {
	id: number;
	task_id: string | null;
	run_id: string | null;
	type: string;
	actor: Actor;
	payload: Record<string, unknown>;
	created: number;
}

export type Risk = "low" | "high";

export interface Approval {
	id: string;
	run_id: string;
	task_id: string;
	action: string;
	action_hash: string;
	risk: Risk;
	required: number;
	requested_by: Actor;
	approvers: { actor: Actor; at: number }[];
	decision: "pending" | "approved" | "rejected" | "expired";
	decided_by: Actor | null;
	reason: string | null;
	expires: number;
	created: number;
}

export interface AgentRecord {
	id: string;
	name: string;
	kind: "internal" | "a2a" | "external";
	card_url: string | null;
	card_hash: string | null;
	signing_key: string | null;
	transport: "http" | "loopback";
	scopes: AgentScopes;
	budgets: AgentBudgets;
	status: "active" | "pending" | "disabled" | "needs_review" | "paused";
	created: number;
}

export interface AgentScopes {
	/** Board ids, or ["*"]. */
	boards: string[];
	/** Tool tags the agent may use. */
	tool_tags: string[];
}

export interface AgentBudgets {
	daily_tokens: number;
	daily_cost_usd: number;
	daily_requests: number;
}

export interface BoardInfo {
	id: string;
	org: string;
	name: string;
	jurisdiction: string;
	retention_days: number;
	kill_switch: boolean;
	policy_version: number;
}

export interface BoardSnapshot {
	board: BoardInfo;
	tasks: Task[];
	runs: Run[];
	approvals: Approval[];
	members: { principal: string; role: Role }[];
	me: { actor: Actor; role: Role | null };
}

/** Messages pushed over the board WebSocket. */
export type WsMessage =
	| { type: "event"; event: BoardEvent }
	| { type: "task"; task: Task }
	| { type: "run"; run: Run }
	| { type: "approval"; approval: Approval }
	| { type: "board"; board: BoardInfo };
