import { DurableObject } from "cloudflare:workers";
import type {
	Approval,
	BoardEvent,
	BoardInfo,
	BoardSnapshot,
	Column,
	Risk,
	Role,
	Run,
	RunState,
	Task,
	WsMessage,
} from "../shared/types.ts";
import { COLUMNS, ROLES } from "../shared/types.ts";
import { buildEntry, verifyChain, type AuditEntry, type VerifyResult } from "./lib/audit.ts";
import { canonicalJson, sha256Hex } from "./lib/canonical.ts";
import { log, newId, newTraceId } from "./lib/log.ts";
import { can, type Permission } from "./lib/rbac.ts";
import type { Principal } from "./lib/auth.ts";
import { agentCanUseBoard, getAgent } from "./registry.ts";
import { columnForState, TERMINAL_STATES, textOf, type StreamResponse } from "./a2a/types.ts";
import type { OutboundMessage } from "./outbound.ts";
import { getAgentByName } from "agents";
import type { InternalAgent } from "./internal-agent.ts";

const DEFAULT_LEASE_S = 300;
const MAX_LEASE_S = 3600;
const ACTIVE_RUN_STATES: RunState[] = ["pending", "running", "awaiting_approval", "needs_input"];
/** Columns a person may move a task into. Working, Needs input and Awaiting approval are driven by runs. */
const HUMAN_COLUMNS: Column[] = ["backlog", "ready", "review", "done", "failed"];

/** Errors cross the RPC boundary as "HTTP<status>: message"; the Worker turns them back into responses. */
function httpError(status: number, message: string): Error {
	return new Error(`HTTP${status}: ${message}`);
}

type Row = Record<string, SqlStorageValue>;

export interface ToolAction {
	tool: string;
	args: Record<string, unknown>;
	tags: string[];
}

export class BoardDO extends DurableObject<Env> {
	private sql: SqlStorage;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		ctx.blockConcurrencyWhile(async () => this.migrate());
	}

	private migrate(): void {
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS board (
				id TEXT PRIMARY KEY, org TEXT NOT NULL, name TEXT NOT NULL, jurisdiction TEXT NOT NULL,
				retention_days INTEGER NOT NULL, kill_switch INTEGER NOT NULL DEFAULT 0,
				policy_version INTEGER NOT NULL DEFAULT 1, archived_seq INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS members (principal TEXT PRIMARY KEY, role TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS tasks (
				id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, col TEXT NOT NULL,
				labels TEXT NOT NULL DEFAULT '[]', priority INTEGER NOT NULL DEFAULT 0, depends_on TEXT NOT NULL DEFAULT '[]',
				claimed_by TEXT, lease_until INTEGER, a2a_task_id TEXT, context_id TEXT, failure_reason TEXT,
				created_by TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS runs (
				id TEXT PRIMARY KEY, task_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_kind TEXT NOT NULL,
				workflow_id TEXT, state TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER,
				tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, trace_id TEXT NOT NULL, requested_by TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS runs_task ON runs (task_id);
			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, run_id TEXT, type TEXT NOT NULL,
				actor TEXT NOT NULL, payload TEXT NOT NULL, created INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS events_task ON events (task_id, id);
			CREATE TABLE IF NOT EXISTS approvals (
				id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, action TEXT NOT NULL, action_hash TEXT NOT NULL,
				risk TEXT NOT NULL, required INTEGER NOT NULL, requested_by TEXT NOT NULL, approvers TEXT NOT NULL DEFAULT '[]',
				decision TEXT NOT NULL DEFAULT 'pending', decided_by TEXT, reason TEXT, expires INTEGER NOT NULL, created INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS audit (
				seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
				payload_hash TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS artifacts (
				key TEXT PRIMARY KEY, task_id TEXT NOT NULL, run_id TEXT, name TEXT NOT NULL, media_type TEXT NOT NULL,
				size INTEGER NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL
			);
		`);
	}

	// ---------------------------------------------------------------- helpers

	private one<T = Row>(query: string, ...binds: SqlStorageValue[]): T | null {
		const rows = this.sql.exec(query, ...binds).toArray();
		return (rows[0] as T | undefined) ?? null;
	}

	private all<T = Row>(query: string, ...binds: SqlStorageValue[]): T[] {
		return this.sql.exec(query, ...binds).toArray() as T[];
	}

	private info(): BoardInfo {
		const r = this.one<Row>("SELECT * FROM board LIMIT 1");
		if (!r) throw httpError(404, "board not found");
		return {
			id: r.id as string,
			org: r.org as string,
			name: r.name as string,
			jurisdiction: r.jurisdiction as string,
			retention_days: r.retention_days as number,
			kill_switch: r.kill_switch === 1,
			policy_version: r.policy_version as number,
		};
	}

	private task(id: string): Task {
		const r = this.one<Row>("SELECT * FROM tasks WHERE id = ?", id);
		if (!r) throw httpError(404, `task ${id} not found`);
		return this.taskFromRow(r);
	}

	private taskFromRow(r: Row): Task {
		return {
			id: r.id as string,
			board_id: this.info().id,
			title: r.title as string,
			body: r.body as string,
			column: r.col as Column,
			labels: JSON.parse(r.labels as string),
			priority: r.priority as number,
			depends_on: JSON.parse(r.depends_on as string),
			claimed_by: (r.claimed_by as string) ?? null,
			lease_until: (r.lease_until as number) ?? null,
			a2a_task_id: (r.a2a_task_id as string) ?? null,
			context_id: (r.context_id as string) ?? null,
			failure_reason: (r.failure_reason as string) ?? null,
			created_by: r.created_by as string,
			created: r.created as number,
			updated: r.updated as number,
		};
	}

	private run(id: string): Run {
		const r = this.one<Run>("SELECT * FROM runs WHERE id = ?", id);
		if (!r) throw httpError(404, `run ${id} not found`);
		return r;
	}

	private activeRunForTask(taskId: string): Run | null {
		return this.one<Run>(
			`SELECT * FROM runs WHERE task_id = ? AND state IN (${ACTIVE_RUN_STATES.map(() => "?").join(",")}) ORDER BY started DESC LIMIT 1`,
			taskId,
			...ACTIVE_RUN_STATES,
		);
	}

	private approval(id: string): Approval {
		const r = this.one<Row>("SELECT * FROM approvals WHERE id = ?", id);
		if (!r) throw httpError(404, `approval ${id} not found`);
		return this.approvalFromRow(r);
	}

	private approvalFromRow(r: Row): Approval {
		return {
			...(r as unknown as Approval),
			action: r.action as string,
			approvers: JSON.parse(r.approvers as string),
		};
	}

	private roleOf(p: Principal): Role | null {
		const principals = [p.actor, ...p.groups.map((g) => `group:${g}`)];
		const rows = this.all<{ role: Role }>(
			`SELECT role FROM members WHERE principal IN (${principals.map(() => "?").join(",")})`,
			...principals,
		);
		// Highest role wins, in ROLES order.
		for (const role of ROLES) if (rows.some((r) => r.role === role)) return role;
		return null;
	}

	private require(p: Principal, perm: Permission): void {
		if (p.kind !== "user") throw httpError(403, `agents cannot ${perm}`);
		if (!can(this.roleOf(p), perm)) throw httpError(403, `${p.actor} lacks ${perm} on this board`);
	}

	private async requireAgent(p: Principal): Promise<string> {
		if (p.kind !== "agent" || !p.agentId) throw httpError(403, "agent identity required");
		const agent = await getAgent(this.env, p.agentId);
		if (!agent || !agentCanUseBoard(agent, this.info().id)) throw httpError(403, `agent ${p.agentId} is not allowed on this board`);
		return agent.id;
	}

	/**
	 * Apply a state change and its audit entry in one transaction, then broadcast.
	 * Every write to the board goes through here.
	 */
	private mutate<T>(
		actor: string,
		action: string,
		target: string,
		payload: Record<string, unknown>,
		change: () => T,
		event?: { task_id?: string | null; run_id?: string | null; type?: string; payload?: Record<string, unknown> },
	): T {
		const now = Date.now();
		let result!: T;
		let ev: BoardEvent | null = null;
		let entry!: AuditEntry;
		this.ctx.storage.transactionSync(() => {
			result = change();
			const prev = this.one<{ seq: number; hash: string }>("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1");
			entry = buildEntry(prev, { ts: now, actor, action, target, payload });
			this.sql.exec(
				"INSERT INTO audit (seq, ts, actor, action, target, payload_hash, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?)",
				entry.seq,
				entry.ts,
				entry.actor,
				entry.action,
				entry.target,
				entry.payload_hash,
				entry.prev_hash,
				entry.hash,
			);
			if (event) {
				const evPayload = event.payload ?? payload;
				const row = this.one<{ id: number }>(
					"INSERT INTO events (task_id, run_id, type, actor, payload, created) VALUES (?,?,?,?,?,?) RETURNING id",
					event.task_id ?? null,
					event.run_id ?? null,
					event.type ?? action,
					actor,
					JSON.stringify(evPayload),
					now,
				);
				ev = { id: row!.id, task_id: event.task_id ?? null, run_id: event.run_id ?? null, type: event.type ?? action, actor, payload: evPayload, created: now };
			}
		});
		// Audit events also go to logs, so Logpush / OTel export carry them to the SIEM.
		log("info", "audit", {
			board_id: this.info().id,
			task_id: event?.task_id ?? null,
			run_id: event?.run_id ?? null,
			actor,
			action,
			target,
			seq: entry.seq,
			hash: entry.hash,
		});
		if (ev) this.broadcast({ type: "event", event: ev });
		return result;
	}

	private broadcastTask(id: string): void {
		this.broadcast({ type: "task", task: this.task(id) });
	}

	private broadcastRun(id: string): void {
		this.broadcast({ type: "run", run: this.run(id) });
	}

	private broadcast(msg: WsMessage): void {
		const data = JSON.stringify(msg);
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(data);
			} catch {
				// closed socket; hibernation API cleans up
			}
		}
	}

	private async scheduleAlarm(): Promise<void> {
		const lease = this.one<{ t: number | null }>("SELECT MIN(lease_until) AS t FROM tasks WHERE lease_until IS NOT NULL")?.t ?? null;
		const appr = this.one<{ t: number | null }>("SELECT MIN(expires) AS t FROM approvals WHERE decision = 'pending'")?.t ?? null;
		const next = [lease, appr].filter((x): x is number => typeof x === "number").sort((a, b) => a - b)[0];
		if (next === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 50));
	}

	// ---------------------------------------------------------------- lifecycle

	async init(input: { id: string; org: string; name: string; jurisdiction: string; retention_days: number; owner: string; extraMembers?: { principal: string; role: Role }[] }): Promise<BoardInfo> {
		if (this.one("SELECT id FROM board")) throw httpError(409, "board already exists");
		this.mutate(input.owner, "board.create", `board:${input.id}`, { name: input.name, org: input.org }, () => {
			this.sql.exec(
				"INSERT INTO board (id, org, name, jurisdiction, retention_days) VALUES (?,?,?,?,?)",
				input.id,
				input.org,
				input.name,
				input.jurisdiction,
				input.retention_days,
			);
			this.sql.exec("INSERT INTO members (principal, role) VALUES (?, 'owner')", input.owner);
			for (const m of input.extraMembers ?? []) this.sql.exec("INSERT OR REPLACE INTO members (principal, role) VALUES (?, ?)", m.principal, m.role);
		});
		return this.info();
	}

	async snapshot(p: Principal): Promise<BoardSnapshot> {
		if (p.kind === "agent") await this.requireAgent(p);
		else this.require(p, "board.read");
		const tasks = this.all<Row>("SELECT * FROM tasks ORDER BY priority DESC, created ASC").map((r) => this.taskFromRow(r));
		const runs = this.all<Run>("SELECT * FROM runs ORDER BY started DESC LIMIT 200");
		const approvals = this.all<Row>("SELECT * FROM approvals ORDER BY created DESC LIMIT 100").map((r) => this.approvalFromRow(r));
		const members = this.all<{ principal: string; role: Role }>("SELECT principal, role FROM members ORDER BY principal");
		return { board: this.info(), tasks, runs, approvals, members, me: { actor: p.actor, role: p.kind === "user" ? this.roleOf(p) : null } };
	}

	async taskEvents(p: Principal, taskId: string): Promise<{ events: BoardEvent[]; artifacts: Row[] }> {
		if (p.kind === "agent") await this.requireAgent(p);
		else this.require(p, "board.read");
		const events = this.all<Row>("SELECT * FROM events WHERE task_id = ? ORDER BY id ASC LIMIT 500", taskId).map(
			(r) => ({ ...r, payload: JSON.parse(r.payload as string) }) as unknown as BoardEvent,
		);
		const artifacts = this.all<Row>("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created ASC", taskId);
		return { events, artifacts };
	}

	// ---------------------------------------------------------------- members

	async setMember(p: Principal, principal: string, role: Role | null): Promise<void> {
		this.require(p, "board.admin");
		if (!/^(user|group):.+/.test(principal)) throw httpError(400, "principal must be user:<email> or group:<name>");
		if (role && !ROLES.includes(role)) throw httpError(400, "unknown role");
		if (principal === p.actor && role !== "owner") {
			const owners = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE role = 'owner'")!.n;
			if (owners <= 1) throw httpError(400, "a board needs at least one owner");
		}
		this.mutate(p.actor, role ? "member.set" : "member.remove", principal, { role }, () => {
			if (role) this.sql.exec("INSERT OR REPLACE INTO members (principal, role) VALUES (?, ?)", principal, role);
			else this.sql.exec("DELETE FROM members WHERE principal = ?", principal);
		});
	}

	async memberList(): Promise<{ principal: string; role: Role }[]> {
		return this.all("SELECT principal, role FROM members");
	}

	// ---------------------------------------------------------------- tasks (people)

	async createTask(p: Principal, input: { title: string; body?: string; column?: Column; labels?: string[]; priority?: number; depends_on?: string[] }): Promise<Task> {
		this.require(p, "task.create");
		const title = (input.title ?? "").trim();
		if (!title || title.length > 200) throw httpError(400, "title is required (max 200 chars)");
		const column = input.column ?? "backlog";
		if (column !== "backlog" && column !== "ready") throw httpError(400, "new tasks start in backlog or ready");
		for (const d of input.depends_on ?? []) this.task(d);
		const id = newId("t");
		const now = Date.now();
		this.mutate(p.actor, "task.create", `task:${id}`, { title, column }, () => {
			this.sql.exec(
				"INSERT INTO tasks (id, title, body, col, labels, priority, depends_on, created_by, created, updated) VALUES (?,?,?,?,?,?,?,?,?,?)",
				id,
				title,
				(input.body ?? "").slice(0, 20000),
				column,
				JSON.stringify(input.labels ?? []),
				input.priority ?? 0,
				JSON.stringify(input.depends_on ?? []),
				p.actor,
				now,
				now,
			);
		}, { task_id: id });
		this.broadcastTask(id);
		return this.task(id);
	}

	async moveTask(p: Principal, taskId: string, column: Column, reason?: string): Promise<Task> {
		this.require(p, "task.move");
		if (!COLUMNS.includes(column)) throw httpError(400, "unknown column");
		if (!HUMAN_COLUMNS.includes(column)) throw httpError(400, `${column} is set by runs, not by hand`);
		const t = this.task(taskId);
		if (t.column === column) return t;
		const active = this.activeRunForTask(taskId);
		if (active) await this.cancelRunInternal(active, p.actor, `task moved to ${column}`);
		this.mutate(p.actor, "task.move", `task:${taskId}`, { from: t.column, to: column, reason: reason ?? null }, () => {
			this.sql.exec(
				"UPDATE tasks SET col = ?, claimed_by = NULL, lease_until = NULL, failure_reason = ?, updated = ? WHERE id = ?",
				column,
				column === "failed" ? (reason ?? "moved to failed") : null,
				Date.now(),
				taskId,
			);
		}, { task_id: taskId });
		this.broadcastTask(taskId);
		await this.scheduleAlarm();
		return this.task(taskId);
	}

	async editTask(p: Principal, taskId: string, input: { title?: string; body?: string; labels?: string[]; priority?: number }): Promise<Task> {
		this.require(p, "task.move");
		this.task(taskId);
		this.mutate(p.actor, "task.edit", `task:${taskId}`, { fields: Object.keys(input) }, () => {
			if (input.title !== undefined) this.sql.exec("UPDATE tasks SET title = ? WHERE id = ?", input.title.slice(0, 200), taskId);
			if (input.body !== undefined) this.sql.exec("UPDATE tasks SET body = ? WHERE id = ?", input.body.slice(0, 20000), taskId);
			if (input.labels !== undefined) this.sql.exec("UPDATE tasks SET labels = ? WHERE id = ?", JSON.stringify(input.labels), taskId);
			if (input.priority !== undefined) this.sql.exec("UPDATE tasks SET priority = ? WHERE id = ?", input.priority, taskId);
			this.sql.exec("UPDATE tasks SET updated = ? WHERE id = ?", Date.now(), taskId);
		}, { task_id: taskId });
		this.broadcastTask(taskId);
		return this.task(taskId);
	}

	/** A person comments. On a task waiting for input from a remote agent, the comment is sent back as the reply. */
	async comment(p: Principal, taskId: string, text: string): Promise<void> {
		this.require(p, "task.comment");
		const t = this.task(taskId);
		const body = text.trim().slice(0, 10000);
		if (!body) throw httpError(400, "empty comment");
		this.mutate(p.actor, "task.comment", `task:${taskId}`, { length: body.length }, () => {}, { task_id: taskId, type: "comment", payload: { text: body } });
		const run = this.activeRunForTask(taskId);
		if (t.column === "needs_input" && run && run.agent_kind === "a2a") {
			this.mutate(p.actor, "run.resume", `run:${run.id}`, {}, () => {
				this.sql.exec("UPDATE runs SET state = 'running' WHERE id = ?", run.id);
				this.sql.exec("UPDATE tasks SET col = 'working', lease_until = ?, updated = ? WHERE id = ?", Date.now() + DEFAULT_LEASE_S * 1000, Date.now(), taskId);
			}, { task_id: taskId, run_id: run.id });
			await this.env.OUTBOUND.send({ type: "a2a_send", board_id: this.info().id, run_id: run.id, task_id: taskId, agent_id: run.agent_id, reply: body } satisfies OutboundMessage);
			this.broadcastTask(taskId);
			this.broadcastRun(run.id);
			await this.scheduleAlarm();
		}
	}

	// ---------------------------------------------------------------- runs

	private claimable(t: Task): string | null {
		if (t.column !== "ready" && t.column !== "backlog") return `task is in ${t.column}`;
		if (t.claimed_by) return "task is already claimed";
		for (const d of t.depends_on) {
			const dep = this.one<{ col: string }>("SELECT col FROM tasks WHERE id = ?", d);
			if (dep && dep.col !== "done") return `waiting on dependency ${d}`;
		}
		return null;
	}

	/** A person hands a task to an internal or remote agent. */
	async startRun(p: Principal, taskId: string, agentId: string): Promise<Run> {
		this.require(p, "run.start");
		const board = this.info();
		if (board.kill_switch) throw httpError(423, "board kill switch is on");
		const agent = await getAgent(this.env, agentId);
		if (!agent) throw httpError(404, "unknown agent");
		if (agent.kind === "external") throw httpError(400, "external agents claim tasks themselves");
		if (!agentCanUseBoard(agent, board.id)) throw httpError(403, `agent ${agentId} is ${agent.status} or not scoped to this board`);
		const t = this.task(taskId);
		const why = this.claimable(t);
		if (why) throw httpError(409, why);

		const runId = newId("r");
		const now = Date.now();
		this.mutate(p.actor, "run.start", `run:${runId}`, { task_id: taskId, agent_id: agentId }, () => {
			this.sql.exec(
				"INSERT INTO runs (id, task_id, agent_id, agent_kind, workflow_id, state, started, trace_id, requested_by) VALUES (?,?,?,?,?,?,?,?,?)",
				runId,
				taskId,
				agentId,
				agent.kind,
				agent.kind === "internal" ? runId : null,
				"pending",
				now,
				newTraceId(),
				p.actor,
			);
			this.sql.exec(
				"UPDATE tasks SET col = 'working', claimed_by = ?, lease_until = ?, failure_reason = NULL, updated = ? WHERE id = ?",
				`agent:${agentId}`,
				now + DEFAULT_LEASE_S * 1000,
				now,
				taskId,
			);
		}, { task_id: taskId, run_id: runId, type: "claim", payload: { agent: `agent:${agentId}`, lease_s: DEFAULT_LEASE_S } });

		try {
			if (agent.kind === "internal") {
				const stub = await getAgentByName(this.env.INTERNAL_AGENT as unknown as DurableObjectNamespace<InternalAgent>, agentId);
				await stub.startRun({ board_id: board.id, task_id: taskId, run_id: runId, agent_id: agentId, requested_by: p.actor });
			} else {
				await this.env.OUTBOUND.send({ type: "a2a_send", board_id: board.id, run_id: runId, task_id: taskId, agent_id: agentId } satisfies OutboundMessage);
			}
			this.sql.exec("UPDATE runs SET state = 'running' WHERE id = ? AND state = 'pending'", runId);
		} catch (err) {
			await this.failRun(runId, `could not start run: ${(err as Error).message}`, "system");
			throw httpError(502, `could not start run: ${(err as Error).message}`);
		}
		this.broadcastTask(taskId);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
		return this.run(runId);
	}

	async cancelRun(p: Principal, taskId: string): Promise<void> {
		this.require(p, "run.cancel");
		const run = this.activeRunForTask(taskId);
		if (!run) throw httpError(409, "no active run");
		await this.cancelRunInternal(run, p.actor, "canceled by a person");
		this.mutate(p.actor, "task.move", `task:${taskId}`, { to: "ready" }, () => {
			this.sql.exec("UPDATE tasks SET col = 'ready', claimed_by = NULL, lease_until = NULL, updated = ? WHERE id = ?", Date.now(), taskId);
		}, { task_id: taskId });
		this.broadcastTask(taskId);
	}

	/** Stops the run wherever it is executing. Does not move the task. */
	private async cancelRunInternal(run: Run, actor: string, reason: string): Promise<void> {
		this.mutate(actor, "run.cancel", `run:${run.id}`, { reason }, () => {
			this.sql.exec("UPDATE runs SET state = 'canceled', ended = ? WHERE id = ?", Date.now(), run.id);
			this.sql.exec("UPDATE approvals SET decision = 'rejected', decided_by = ?, reason = ? WHERE run_id = ? AND decision = 'pending'", actor, reason, run.id);
		}, { task_id: run.task_id, run_id: run.id });
		if (run.agent_kind === "internal" && run.workflow_id) {
			try {
				const inst = await this.env.RUN_WORKFLOW.get(run.workflow_id);
				await inst.terminate();
			} catch (err) {
				log("warn", "workflow.terminate_failed", { run_id: run.id, error: (err as Error).message });
			}
		}
		if (run.agent_kind === "a2a") {
			const t = this.one<{ a2a_task_id: string | null }>("SELECT a2a_task_id FROM tasks WHERE id = ?", run.task_id);
			if (t?.a2a_task_id)
				await this.env.OUTBOUND.send({ type: "a2a_cancel", board_id: this.info().id, run_id: run.id, agent_id: run.agent_id, a2a_task_id: t.a2a_task_id } satisfies OutboundMessage);
		}
		this.broadcastRun(run.id);
	}

	// ---------------------------------------------------------------- run callbacks (Workflow and queue consumer)

	/** Returns the run if it may keep going. Checked by the Workflow before each step. */
	async runActive(runId: string): Promise<{ active: boolean; reason?: string; task?: Task; run?: Run }> {
		const run = this.one<Run>("SELECT * FROM runs WHERE id = ?", runId);
		if (!run) return { active: false, reason: "run not found" };
		if (!ACTIVE_RUN_STATES.includes(run.state)) return { active: false, reason: `run is ${run.state}` };
		if (this.info().kill_switch) return { active: false, reason: "board kill switch is on" };
		const t = this.task(run.task_id);
		// Renew the lease on every check-in.
		if (t.column === "working") this.sql.exec("UPDATE tasks SET lease_until = ? WHERE id = ?", Date.now() + DEFAULT_LEASE_S * 1000, t.id);
		await this.scheduleAlarm();
		return { active: true, task: this.task(run.task_id), run };
	}

	async runUpdate(runId: string, type: string, payload: Record<string, unknown>, usage?: { tokens: number; cost: number }): Promise<void> {
		const run = this.run(runId);
		this.mutate(`agent:${run.agent_id}`, `run.${type}`, `run:${runId}`, payload, () => {
			if (usage) this.sql.exec("UPDATE runs SET tokens = tokens + ?, cost = cost + ? WHERE id = ?", usage.tokens, usage.cost, runId);
		}, { task_id: run.task_id, run_id: runId, type });
		if (usage) this.broadcastRun(runId);
	}

	/** Policy said this action needs approval. Pauses the task in Awaiting approval. */
	async requestApproval(runId: string, action: ToolAction, risk: Risk, required: number, expiresInS: number): Promise<Approval> {
		const run = this.run(runId);
		const existing = this.one<Row>("SELECT * FROM approvals WHERE run_id = ? AND action_hash = ?", runId, actionHash(runId, action));
		if (existing) return this.approvalFromRow(existing); // Workflow step retry
		const id = newId("ap");
		const now = Date.now();
		this.mutate(`agent:${run.agent_id}`, "approval.request", `approval:${id}`, { tool: action.tool, risk, required }, () => {
			this.sql.exec(
				"INSERT INTO approvals (id, run_id, task_id, action, action_hash, risk, required, requested_by, expires, created) VALUES (?,?,?,?,?,?,?,?,?,?)",
				id,
				runId,
				run.task_id,
				JSON.stringify(action),
				actionHash(runId, action),
				risk,
				required,
				run.requested_by,
				now + expiresInS * 1000,
				now,
			);
			this.sql.exec("UPDATE runs SET state = 'awaiting_approval' WHERE id = ?", runId);
			// The lease is suspended while a person decides.
			this.sql.exec("UPDATE tasks SET col = 'awaiting_approval', lease_until = NULL, updated = ? WHERE id = ?", now, run.task_id);
		}, { task_id: run.task_id, run_id: runId, type: "approval_requested", payload: { approval_id: id, tool: action.tool, args: action.args, risk, required } });
		const a = this.approval(id);
		this.broadcast({ type: "approval", approval: a });
		this.broadcastTask(run.task_id);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
		log("info", "alert.approval_waiting", { board_id: this.info().id, run_id: runId, task_id: run.task_id, approval_id: id, risk });
		return a;
	}

	/** Back to Working after an approval. Called by the Workflow once the event arrives. */
	async approvalResolved(runId: string): Promise<void> {
		const run = this.run(runId);
		if (run.state !== "awaiting_approval") return;
		this.sql.exec("UPDATE runs SET state = 'running' WHERE id = ?", runId);
		this.sql.exec("UPDATE tasks SET col = 'working', lease_until = ?, updated = ? WHERE id = ?", Date.now() + DEFAULT_LEASE_S * 1000, Date.now(), run.task_id);
		this.broadcastTask(run.task_id);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
	}

	async decideApproval(p: Principal, approvalId: string, decision: "approve" | "reject", reason?: string): Promise<Approval> {
		this.require(p, "approval.decide");
		const a = this.approval(approvalId);
		if (a.decision !== "pending") throw httpError(409, `approval is already ${a.decision}`);
		if (Date.now() > a.expires) throw httpError(409, "approval has expired");
		if (a.requested_by === p.actor) throw httpError(403, "you can't approve your own request");
		if (a.approvers.some((x) => x.actor === p.actor)) throw httpError(409, "you already approved this");
		const run = this.run(a.run_id);
		if (!run.workflow_id) throw httpError(500, "run has no workflow");

		let final: "approved" | "rejected" | null = null;
		if (decision === "reject") final = "rejected";
		const approvers = decision === "approve" ? [...a.approvers, { actor: p.actor, at: Date.now() }] : a.approvers;
		if (decision === "approve" && approvers.length >= a.required) final = "approved";

		this.mutate(p.actor, `approval.${decision}`, `approval:${approvalId}`, { action_hash: a.action_hash, final }, () => {
			this.sql.exec(
				"UPDATE approvals SET approvers = ?, decision = ?, decided_by = ?, reason = ? WHERE id = ?",
				JSON.stringify(approvers),
				final ?? "pending",
				final ? p.actor : null,
				reason ?? null,
				approvalId,
			);
		}, { task_id: a.task_id, run_id: a.run_id, type: decision === "approve" ? "approval_granted" : "approval_rejected", payload: { approval_id: approvalId, reason: reason ?? null, approvers: approvers.length, required: a.required } });

		if (final) {
			// Approvals are single-use and bound to the run and action hash; the Workflow checks the hash before acting.
			const inst = await this.env.RUN_WORKFLOW.get(run.workflow_id);
			await inst.sendEvent({
				type: "approval",
				payload:
					final === "approved"
						? { approved: true, metadata: { approval_id: approvalId, action_hash: a.action_hash, approvers: approvers.map((x) => x.actor) } }
						: { approved: false, reason: reason ?? `rejected by ${p.actor}` },
			});
		}
		const updated = this.approval(approvalId);
		this.broadcast({ type: "approval", approval: updated });
		await this.scheduleAlarm();
		return updated;
	}

	async completeRun(runId: string, summary: string, artifacts: { name: string; media_type: string; text: string }[] = []): Promise<void> {
		const run = this.run(runId);
		if (!ACTIVE_RUN_STATES.includes(run.state)) return;
		const stored = [];
		for (const a of artifacts) stored.push(await this.storeArtifact(run, a.name, a.media_type, a.text));
		this.mutate(`agent:${run.agent_id}`, "run.complete", `run:${runId}`, { summary: summary.slice(0, 2000), artifacts: stored.map((s) => s.key) }, () => {
			this.sql.exec("UPDATE runs SET state = 'completed', ended = ? WHERE id = ?", Date.now(), runId);
			this.sql.exec("UPDATE tasks SET col = 'review', claimed_by = NULL, lease_until = NULL, updated = ? WHERE id = ?", Date.now(), run.task_id);
		}, { task_id: run.task_id, run_id: runId, type: "complete" });
		this.broadcastTask(run.task_id);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
	}

	async failRun(runId: string, reason: string, actor?: string): Promise<void> {
		const run = this.run(runId);
		if (!ACTIVE_RUN_STATES.includes(run.state)) return;
		this.mutate(actor ?? `agent:${run.agent_id}`, "run.fail", `run:${runId}`, { reason }, () => {
			this.sql.exec("UPDATE runs SET state = 'failed', ended = ? WHERE id = ?", Date.now(), runId);
			this.sql.exec("UPDATE approvals SET decision = 'rejected', reason = ? WHERE run_id = ? AND decision = 'pending'", reason, runId);
			this.sql.exec("UPDATE tasks SET col = 'failed', claimed_by = NULL, lease_until = NULL, failure_reason = ?, updated = ? WHERE id = ?", reason, Date.now(), run.task_id);
		}, { task_id: run.task_id, run_id: runId, type: "fail" });
		this.broadcastTask(run.task_id);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
	}

	private async storeArtifact(run: Run, name: string, mediaType: string, text: string): Promise<{ key: string }> {
		const bytes = new TextEncoder().encode(text);
		const key = `boards/${this.info().id}/tasks/${run.task_id}/${run.id}/${crypto.randomUUID().slice(0, 8)}-${name.replace(/[^\w.-]/g, "_").slice(0, 80)}`;
		const digest = sha256Hex(text);
		await this.env.ARTIFACTS.put(key, bytes, { httpMetadata: { contentType: mediaType }, customMetadata: { sha256: digest, run_id: run.id } });
		this.sql.exec(
			"INSERT INTO artifacts (key, task_id, run_id, name, media_type, size, sha256, created) VALUES (?,?,?,?,?,?,?,?)",
			key,
			run.task_id,
			run.id,
			name,
			mediaType,
			bytes.byteLength,
			digest,
			Date.now(),
		);
		return { key };
	}

	async artifactAllowed(p: Principal, key: string): Promise<boolean> {
		if (p.kind === "agent") await this.requireAgent(p);
		else this.require(p, "board.read");
		return !!this.one("SELECT key FROM artifacts WHERE key = ?", key);
	}

	/** Apply one A2A StreamResponse from a remote agent to the board. */
	async applyA2AEvent(runId: string, ev: StreamResponse): Promise<{ terminal: boolean }> {
		const run = this.run(runId);
		if (!ACTIVE_RUN_STATES.includes(run.state)) return { terminal: true };
		const actor = `agent:${run.agent_id}`;
		let state: string | undefined;
		let statusText = "";
		if ("task" in ev) {
			state = ev.task.status.state;
			statusText = textOf(ev.task.status.message?.parts);
			this.sql.exec("UPDATE tasks SET a2a_task_id = ?, context_id = ? WHERE id = ?", ev.task.id, ev.task.contextId ?? null, run.task_id);
		} else if ("statusUpdate" in ev) {
			state = ev.statusUpdate.status.state;
			statusText = textOf(ev.statusUpdate.status.message?.parts);
			this.sql.exec("UPDATE tasks SET a2a_task_id = COALESCE(a2a_task_id, ?), context_id = COALESCE(context_id, ?) WHERE id = ?", ev.statusUpdate.taskId, ev.statusUpdate.contextId ?? null, run.task_id);
		} else if ("artifactUpdate" in ev) {
			const art = ev.artifactUpdate.artifact;
			const text = textOf(art.parts);
			const stored = await this.storeArtifact(run, art.name ?? "artifact.txt", "text/plain", text);
			this.mutate(actor, "run.artifact", `run:${runId}`, { key: stored.key }, () => {}, { task_id: run.task_id, run_id: runId, type: "artifact", payload: { key: stored.key, name: art.name ?? "artifact", preview: text.slice(0, 500) } });
			await this.runActive(runId);
			return { terminal: false };
		} else if ("message" in ev) {
			this.mutate(actor, "run.update", `run:${runId}`, {}, () => {}, { task_id: run.task_id, run_id: runId, type: "update", payload: { text: textOf(ev.message.parts) } });
			return { terminal: false };
		}
		if (!state) return { terminal: false };

		const column = columnForState(state as never);
		const terminal = TERMINAL_STATES.includes(state as never);
		if (state === "TASK_STATE_COMPLETED") {
			await this.completeRun(runId, statusText || "remote agent completed");
			return { terminal: true };
		}
		if (terminal) {
			await this.failRun(runId, `remote agent reported ${state}${statusText ? `: ${statusText}` : ""}`);
			return { terminal: true };
		}
		const now = Date.now();
		const interrupted = column === "needs_input";
		this.mutate(actor, "run.status", `run:${runId}`, { state }, () => {
			this.sql.exec("UPDATE runs SET state = ? WHERE id = ?", interrupted ? "needs_input" : "running", runId);
			this.sql.exec(
				"UPDATE tasks SET col = ?, lease_until = ?, updated = ? WHERE id = ?",
				column,
				interrupted ? null : now + DEFAULT_LEASE_S * 1000,
				now,
				run.task_id,
			);
		}, { task_id: run.task_id, run_id: runId, type: "status", payload: { a2a_state: state, text: statusText } });
		this.broadcastTask(run.task_id);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
		return { terminal: false };
	}

	// ---------------------------------------------------------------- external agents: claim / renew / update / complete

	async claimNext(p: Principal, leaseS = DEFAULT_LEASE_S, taskId?: string): Promise<Task | null> {
		const agentId = await this.requireAgent(p);
		const board = this.info();
		if (board.kill_switch) throw httpError(423, "board kill switch is on");
		const lease = Math.min(Math.max(leaseS, 30), MAX_LEASE_S);
		const candidates = taskId
			? [this.task(taskId)]
			: this.all<Row>("SELECT * FROM tasks WHERE col = 'ready' AND claimed_by IS NULL ORDER BY priority DESC, created ASC").map((r) => this.taskFromRow(r));
		const t = candidates.find((c) => c.column === "ready" && this.claimable(c) === null);
		if (!t) return null;
		const runId = newId("r");
		const now = Date.now();
		this.mutate(p.actor, "task.claim", `task:${t.id}`, { lease_s: lease, run_id: runId }, () => {
			this.sql.exec(
				"INSERT INTO runs (id, task_id, agent_id, agent_kind, state, started, trace_id, requested_by) VALUES (?,?,?,?,?,?,?,?)",
				runId,
				t.id,
				agentId,
				"external",
				"running",
				now,
				newTraceId(),
				p.actor,
			);
			this.sql.exec("UPDATE tasks SET col = 'working', claimed_by = ?, lease_until = ?, updated = ? WHERE id = ?", p.actor, now + lease * 1000, now, t.id);
		}, { task_id: t.id, run_id: runId, type: "claim", payload: { agent: p.actor, lease_s: lease } });
		this.broadcastTask(t.id);
		this.broadcastRun(runId);
		await this.scheduleAlarm();
		return this.task(t.id);
	}

	private claimedRun(p: Principal, taskId: string): Run {
		const t = this.task(taskId);
		if (t.claimed_by !== p.actor) throw httpError(409, "task is not claimed by you");
		const run = this.activeRunForTask(taskId);
		if (!run) throw httpError(409, "no active run");
		return run;
	}

	async renewLease(p: Principal, taskId: string, leaseS = DEFAULT_LEASE_S): Promise<Task> {
		await this.requireAgent(p);
		if (this.info().kill_switch) throw httpError(423, "board kill switch is on");
		const run = this.claimedRun(p, taskId);
		const lease = Math.min(Math.max(leaseS, 30), MAX_LEASE_S);
		this.mutate(p.actor, "task.renew", `task:${taskId}`, { lease_s: lease }, () => {
			this.sql.exec("UPDATE tasks SET lease_until = ? WHERE id = ?", Date.now() + lease * 1000, taskId);
		}, { task_id: taskId, run_id: run.id, type: "renew", payload: { lease_s: lease } });
		this.broadcastTask(taskId);
		await this.scheduleAlarm();
		return this.task(taskId);
	}

	async agentUpdate(p: Principal, taskId: string, text: string): Promise<void> {
		await this.requireAgent(p);
		const run = this.claimedRun(p, taskId);
		this.mutate(p.actor, "run.update", `run:${run.id}`, { length: text.length }, () => {}, { task_id: taskId, run_id: run.id, type: "update", payload: { text: text.slice(0, 10000) } });
	}

	async agentComplete(p: Principal, taskId: string, result: string, artifacts: { name: string; media_type: string; text: string }[] = []): Promise<Task> {
		await this.requireAgent(p);
		const run = this.claimedRun(p, taskId);
		await this.completeRun(run.id, result, artifacts);
		return this.task(taskId);
	}

	async agentFail(p: Principal, taskId: string, reason: string): Promise<Task> {
		await this.requireAgent(p);
		const run = this.claimedRun(p, taskId);
		await this.failRun(run.id, reason);
		return this.task(taskId);
	}

	// ---------------------------------------------------------------- kill switches

	async setKillSwitch(p: Principal, on: boolean): Promise<BoardInfo> {
		this.require(p, "board.admin");
		this.mutate(p.actor, on ? "board.kill_on" : "board.kill_off", `board:${this.info().id}`, {}, () => {
			this.sql.exec("UPDATE board SET kill_switch = ?", on ? 1 : 0);
		}, { type: on ? "kill_switch_on" : "kill_switch_off" });
		if (on) await this.env.CACHE.put(`kill:board:${this.info().id}`, "1");
		else await this.env.CACHE.delete(`kill:board:${this.info().id}`);
		if (on) await this.cancelAll((r) => true, p.actor, "board kill switch");
		this.broadcast({ type: "board", board: this.info() });
		return this.info();
	}

	/** Agent kill switch: cancel this agent's open runs on this board. */
	async killAgent(agentId: string, actor: string): Promise<number> {
		return this.cancelAll((r) => r.agent_id === agentId, actor, `agent ${agentId} kill switch`);
	}

	private async cancelAll(match: (r: Run) => boolean, actor: string, reason: string): Promise<number> {
		const runs = this.all<Run>(`SELECT * FROM runs WHERE state IN (${ACTIVE_RUN_STATES.map(() => "?").join(",")})`, ...ACTIVE_RUN_STATES).filter(match);
		for (const run of runs) {
			await this.cancelRunInternal(run, actor, reason);
			this.mutate(actor, "task.fail", `task:${run.task_id}`, { reason }, () => {
				this.sql.exec("UPDATE tasks SET col = 'failed', claimed_by = NULL, lease_until = NULL, failure_reason = ?, updated = ? WHERE id = ?", reason, Date.now(), run.task_id);
			}, { task_id: run.task_id, run_id: run.id, type: "fail", payload: { reason } });
			this.broadcastTask(run.task_id);
		}
		await this.scheduleAlarm();
		return runs.length;
	}

	// ---------------------------------------------------------------- alarm: lease and approval expiry

	async alarm(): Promise<void> {
		const now = Date.now();
		const expired = this.all<Row>("SELECT * FROM tasks WHERE lease_until IS NOT NULL AND lease_until <= ?", now).map((r) => this.taskFromRow(r));
		for (const t of expired) {
			const run = this.activeRunForTask(t.id);
			if (run) await this.cancelRunInternal(run, "system", "lease expired");
			this.mutate("system", "task.lease_expired", `task:${t.id}`, { claimed_by: t.claimed_by }, () => {
				this.sql.exec("UPDATE tasks SET col = 'ready', claimed_by = NULL, lease_until = NULL, updated = ? WHERE id = ?", now, t.id);
			}, { task_id: t.id, run_id: run?.id ?? null, type: "lease_expired" });
			log("warn", "alert.lease_expired", { board_id: this.info().id, task_id: t.id, run_id: run?.id ?? null });
			this.broadcastTask(t.id);
		}
		const stale = this.all<Row>("SELECT * FROM approvals WHERE decision = 'pending' AND expires <= ?", now).map((r) => this.approvalFromRow(r));
		for (const a of stale) {
			this.mutate("system", "approval.expire", `approval:${a.id}`, {}, () => {
				this.sql.exec("UPDATE approvals SET decision = 'expired', reason = 'approval expired' WHERE id = ?", a.id);
			}, { task_id: a.task_id, run_id: a.run_id, type: "approval_expired" });
			const run = this.run(a.run_id);
			if (run.workflow_id) {
				try {
					const inst = await this.env.RUN_WORKFLOW.get(run.workflow_id);
					await inst.sendEvent({ type: "approval", payload: { approved: false, reason: "approval expired" } });
				} catch (err) {
					log("warn", "approval.expire_signal_failed", { run_id: run.id, error: (err as Error).message });
				}
			}
			this.broadcast({ type: "approval", approval: this.approval(a.id) });
		}
		await this.scheduleAlarm();
	}

	// ---------------------------------------------------------------- WebSockets (hibernation API)

	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname.endsWith("/ws") && req.headers.get("upgrade") === "websocket") {
			const actor = req.headers.get("x-actor");
			if (!actor) return new Response("forbidden", { status: 403 });
			const pair = new WebSocketPair();
			this.ctx.acceptWebSocket(pair[1], [actor]);
			pair[1].send(JSON.stringify({ type: "board", board: this.info() } satisfies WsMessage));
			return new Response(null, { status: 101, webSocket: pair[0] });
		}
		return new Response("not found", { status: 404 });
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (message === "ping") ws.send("pong");
	}

	async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		try {
			ws.close(code, "closing");
		} catch {
			// already closed
		}
	}

	// ---------------------------------------------------------------- audit

	async auditPage(p: Principal, afterSeq = 0, limit = 200): Promise<AuditEntry[]> {
		this.require(p, "audit.read");
		return this.all<AuditEntry>("SELECT * FROM audit WHERE seq > ? ORDER BY seq ASC LIMIT ?", afterSeq, Math.min(limit, 1000));
	}

	async verifyAudit(p: Principal | null): Promise<VerifyResult> {
		if (p) this.require(p, "audit.read");
		const entries = this.all<AuditEntry>("SELECT * FROM audit ORDER BY seq ASC");
		const result = verifyChain(entries);
		if (!result.ok) log("error", "alert.audit_chain_broken", { board_id: this.info().id, ...result.firstBroken });
		return result;
	}

	/** Dev only: alter one audit row to show verify catching it. The Worker refuses this route outside DEV_AUTH. */
	async devTamperAudit(seq: number): Promise<void> {
		this.sql.exec("UPDATE audit SET actor = actor || ' (tampered)' WHERE seq = ?", seq);
	}

	/**
	 * Nightly archive: new audit rows as NDJSON to the locked R2 bucket, plus a signed checkpoint
	 * of the chain head. Returns the range written.
	 */
	async archiveAudit(): Promise<{ from: number; to: number; key: string | null; checkpoint: string | null }> {
		const board = this.info();
		const archived = this.one<{ archived_seq: number }>("SELECT archived_seq FROM board")!.archived_seq;
		const rows = this.all<AuditEntry>("SELECT * FROM audit WHERE seq > ? ORDER BY seq ASC", archived);
		if (rows.length === 0) return { from: archived, to: archived, key: null, checkpoint: null };
		const from = rows[0]!.seq;
		const to = rows[rows.length - 1]!.seq;
		const key = `audit/${board.id}/${String(from).padStart(10, "0")}-${String(to).padStart(10, "0")}.ndjson`;
		await this.env.AUDIT_ARCHIVE.put(key, rows.map((r) => canonicalJson(r)).join("\n") + "\n", {
			httpMetadata: { contentType: "application/x-ndjson" },
			customMetadata: { board_id: board.id, from: String(from), to: String(to), head: rows[rows.length - 1]!.hash },
		});
		const head = rows[rows.length - 1]!;
		const checkpoint = { board_id: board.id, seq: head.seq, hash: head.hash, ts: new Date().toISOString() };
		const signature = await hmacHex(this.env.AUDIT_SIGNING_KEY ?? "", canonicalJson(checkpoint));
		const cpKey = `checkpoints/${board.id}/${checkpoint.ts.slice(0, 10)}-${head.seq}.json`;
		await this.env.AUDIT_ARCHIVE.put(cpKey, JSON.stringify({ ...checkpoint, alg: "HMAC-SHA256", signature }), {
			httpMetadata: { contentType: "application/json" },
		});
		this.sql.exec("UPDATE board SET archived_seq = ?", to);
		log("info", "audit.archived", { board_id: board.id, from, to, key, checkpoint: cpKey });
		return { from, to, key, checkpoint: cpKey };
	}
}

export function actionHash(runId: string, action: ToolAction): string {
	return sha256Hex(canonicalJson({ run_id: runId, tool: action.tool, args: action.args }));
}

async function hmacHex(secret: string, data: string): Promise<string> {
	if (!secret) return "unsigned";
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
	return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
