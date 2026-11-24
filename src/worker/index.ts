import { Hono, type Context } from "hono";
import { boardStub } from "./stubs.ts";
import { ensureSchema } from "./schema.ts";
import { authenticate, type Principal } from "./lib/auth.ts";
import { HttpError } from "./lib/rbac.ts";
import { log, newId } from "./lib/log.ts";
import { processOutbound, type OutboundMessage, transportFor } from "./outbound.ts";
import { handleDemoAgent, DEMO_BASE } from "./a2a/demo-agent.ts";
import { boardAgentCard, handleBoardA2A } from "./a2a/server.ts";
import { fetchAgentCard } from "./a2a/client.ts";
import { getAgent, listAgents, setAgentStatus, getUsage } from "./registry.ts";
import { assertSafeUrl, SsrfError } from "./lib/ssrf.ts";
import { verifyChain, type AuditEntry } from "./lib/audit.ts";
import type { AgentRecord, Column, Role } from "../shared/types.ts";

export { BoardDO } from "./board-do.ts";
export { InternalAgent } from "./internal-agent.ts";
export { RunWorkflow } from "./run-workflow.ts";

type Vars = { principal: Principal };
type C = Context<{ Bindings: Env; Variables: Vars }>;

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// ------------------------------------------------------------------ public

app.get("/.well-known/agent-card.json", (c) => c.json(boardAgentCard(new URL(c.req.url).origin), 200, { "cache-control": "max-age=300" }));
app.all(`${DEMO_BASE}/*`, (c) => handleDemoAgent(c.req.raw));
app.get("/api/health", (c) => c.json({ ok: true }));

// ------------------------------------------------------------------ auth

app.use("*", async (c, next) => {
	await ensureSchema(c.env);
	await next();
});
app.use("/api/*", async (c, next) => {
	c.set("principal", await authenticate(c.req.raw, c.env));
	await next();
});
app.use("/a2a", async (c, next) => {
	c.set("principal", await authenticate(c.req.raw, c.env));
	await next();
});

app.onError((err, c) => {
	const m = err.message.match(/^HTTP(\d{3}): ([\s\S]*)$/);
	const status = err instanceof HttpError ? err.status : m ? Number(m[1]) : 500;
	const message = m ? m[2]! : err.message;
	if (status >= 500) log("error", "request.failed", { path: new URL(c.req.url).pathname, error: err.message, stack: err.stack });
	return c.json({ error: message }, status as 400);
});

const board = (c: C) => boardStub(c.env, c.req.param("id")!);
const me = (c: C) => c.get("principal");

function isAdmin(env: Env, p: Principal): boolean {
	return p.kind === "user" && env.ADMIN_EMAILS.split(",").map((s) => s.trim().toLowerCase()).includes(p.email ?? "");
}

async function body<T>(c: C): Promise<T> {
	try {
		return (await c.req.json()) as T;
	} catch {
		throw new HttpError(400, "invalid JSON body");
	}
}

// ------------------------------------------------------------------ me, boards

app.get("/api/me", (c) => c.json({ ...me(c), admin: isAdmin(c.env, me(c)), dev: c.env.DEV_AUTH === "1" }));

app.get("/api/boards", async (c) => {
	const p = me(c);
	const principals = [p.actor, ...p.groups.map((g) => `group:${g}`)];
	const { results } = await c.env.DB.prepare(
		`SELECT DISTINCT b.* FROM boards b JOIN board_members m ON m.board_id = b.id WHERE m.principal IN (${principals.map(() => "?").join(",")}) ORDER BY b.created DESC`,
	)
		.bind(...principals)
		.all();
	return c.json({ boards: results });
});

app.post("/api/boards", async (c) => {
	const p = me(c);
	if (p.kind !== "user") throw new HttpError(403, "only people create boards");
	const input = await body<{ name?: string; org?: string; retention_days?: number }>(c);
	const name = (input.name ?? "").trim();
	if (!name) throw new HttpError(400, "name is required");
	const id = newId("b");
	const org = input.org ?? "default";
	const retention = input.retention_days ?? 2555; // 7 years
	// Demo members so RBAC can be tried locally with the user switcher.
	const extra: { principal: string; role: Role }[] =
		c.env.DEV_AUTH === "1"
			? [
					{ principal: "user:approver@example.com", role: "approver" },
					{ principal: "user:approver2@example.com", role: "approver" },
					{ principal: "user:dev@example.com", role: "contributor" },
					{ principal: "user:viewer@example.com", role: "viewer" },
				].filter((m) => m.principal !== p.actor) as { principal: string; role: Role }[]
			: [];
	const info = await boardStub(c.env, id).init({ id, org, name, jurisdiction: "oc-hint", retention_days: retention, owner: p.actor, extraMembers: extra });
	await c.env.DB.batch([
		c.env.DB.prepare("INSERT INTO boards (id, org, name, jurisdiction, retention_days, created_by, created) VALUES (?,?,?,?,?,?,?)").bind(id, org, name, "oc-hint", retention, p.actor, Date.now()),
		c.env.DB.prepare("INSERT INTO board_members (board_id, principal, role) VALUES (?,?,?)").bind(id, p.actor, "owner"),
		...extra.map((m) => c.env.DB.prepare("INSERT INTO board_members (board_id, principal, role) VALUES (?,?,?)").bind(id, m.principal, m.role)),
	]);
	return c.json({ board: info }, 201);
});

app.get("/api/boards/:id", async (c) => c.json(await board(c).snapshot(me(c))));

app.get("/api/boards/:id/ws", async (c) => {
	if (c.req.header("upgrade") !== "websocket") throw new HttpError(426, "websocket upgrade required");
	await board(c).snapshot(me(c)); // permission check
	const headers = new Headers(c.req.raw.headers);
	headers.set("x-actor", me(c).actor);
	return board(c).fetch(new Request(c.req.raw.url, { headers }));
});

app.put("/api/boards/:id/members", async (c) => {
	const { principal, role } = await body<{ principal: string; role: Role | null }>(c);
	await board(c).setMember(me(c), principal, role);
	const id = c.req.param("id");
	if (role) await c.env.DB.prepare("INSERT OR REPLACE INTO board_members (board_id, principal, role) VALUES (?,?,?)").bind(id, principal, role).run();
	else await c.env.DB.prepare("DELETE FROM board_members WHERE board_id = ? AND principal = ?").bind(id, principal).run();
	return c.json({ ok: true });
});

app.post("/api/boards/:id/kill", async (c) => {
	const { on } = await body<{ on: boolean }>(c);
	return c.json({ board: await board(c).setKillSwitch(me(c), !!on) });
});

// ------------------------------------------------------------------ tasks (people)

app.post("/api/boards/:id/tasks", async (c) => c.json({ task: await board(c).createTask(me(c), await body(c)) }, 201));
app.patch("/api/boards/:id/tasks/:tid", async (c) => c.json({ task: await board(c).editTask(me(c), c.req.param("tid"), await body(c)) }));
app.post("/api/boards/:id/tasks/:tid/move", async (c) => {
	const { column, reason } = await body<{ column: Column; reason?: string }>(c);
	return c.json({ task: await board(c).moveTask(me(c), c.req.param("tid"), column, reason) });
});
app.post("/api/boards/:id/tasks/:tid/comment", async (c) => {
	const { text } = await body<{ text: string }>(c);
	await board(c).comment(me(c), c.req.param("tid"), text ?? "");
	return c.json({ ok: true });
});
app.get("/api/boards/:id/tasks/:tid/events", async (c) => c.json(await board(c).taskEvents(me(c), c.req.param("tid"))));
app.post("/api/boards/:id/tasks/:tid/run", async (c) => {
	const { agent_id } = await body<{ agent_id: string }>(c);
	return c.json({ run: await board(c).startRun(me(c), c.req.param("tid"), agent_id) }, 201);
});
app.post("/api/boards/:id/tasks/:tid/cancel", async (c) => {
	await board(c).cancelRun(me(c), c.req.param("tid"));
	return c.json({ ok: true });
});
app.post("/api/boards/:id/approvals/:aid", async (c) => {
	const { decision, reason } = await body<{ decision: "approve" | "reject"; reason?: string }>(c);
	if (decision !== "approve" && decision !== "reject") throw new HttpError(400, "decision must be approve or reject");
	return c.json({ approval: await board(c).decideApproval(me(c), c.req.param("aid"), decision, reason) });
});

app.get("/api/boards/:id/artifacts/*", async (c) => {
	const prefix = `/api/boards/${c.req.param("id")}/artifacts/`;
	const key = decodeURIComponent(new URL(c.req.url).pathname.slice(prefix.length));
	if (!(await board(c).artifactAllowed(me(c), key))) throw new HttpError(404, "artifact not found");
	const obj = await c.env.ARTIFACTS.get(key);
	if (!obj) throw new HttpError(404, "artifact not found");
	return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream", "x-content-type-options": "nosniff" } });
});

// ------------------------------------------------------------------ agent-facing claim API (Access service tokens)

app.post("/api/boards/:id/claim", async (c) => {
	const input = await body<{ lease_s?: number; task_id?: string }>(c).catch(() => ({}) as { lease_s?: number; task_id?: string });
	const task = await board(c).claimNext(me(c), input.lease_s, input.task_id);
	return task ? c.json({ task }) : c.body(null, 204);
});
app.post("/api/boards/:id/tasks/:tid/renew", async (c) => {
	const { lease_s } = await body<{ lease_s?: number }>(c);
	return c.json({ task: await board(c).renewLease(me(c), c.req.param("tid"), lease_s) });
});
app.post("/api/boards/:id/tasks/:tid/update", async (c) => {
	const { text } = await body<{ text: string }>(c);
	await board(c).agentUpdate(me(c), c.req.param("tid"), text ?? "");
	return c.json({ ok: true });
});
app.post("/api/boards/:id/tasks/:tid/complete", async (c) => {
	const { result, artifacts } = await body<{ result: string; artifacts?: { name: string; media_type: string; text: string }[] }>(c);
	return c.json({ task: await board(c).agentComplete(me(c), c.req.param("tid"), result ?? "", artifacts) });
});
app.post("/api/boards/:id/tasks/:tid/fail", async (c) => {
	const { reason } = await body<{ reason: string }>(c);
	return c.json({ task: await board(c).agentFail(me(c), c.req.param("tid"), reason ?? "failed") });
});

// ------------------------------------------------------------------ audit

app.get("/api/boards/:id/audit", async (c) => c.json({ entries: await board(c).auditPage(me(c), Number(c.req.query("after") ?? 0), Number(c.req.query("limit") ?? 200)) }));
app.post("/api/boards/:id/audit/verify", async (c) => c.json(await board(c).verifyAudit(me(c))));
app.post("/api/boards/:id/audit/archive", async (c) => {
	if (!isAdmin(c.env, me(c))) throw new HttpError(403, "admin only");
	return c.json(await board(c).archiveAudit());
});
/** Verify an archived NDJSON batch from R2 on its own. */
app.post("/api/audit/verify-archive", async (c) => {
	if (!isAdmin(c.env, me(c))) throw new HttpError(403, "admin only");
	const { key } = await body<{ key: string }>(c);
	const obj = await c.env.AUDIT_ARCHIVE.get(key);
	if (!obj) throw new HttpError(404, "archive not found");
	const entries = (await obj.text()).trim().split("\n").map((l) => JSON.parse(l) as AuditEntry);
	const first = entries[0];
	const start = first && first.seq > 1 ? { seq: first.seq - 1, hash: first.prev_hash } : null;
	return c.json(verifyChain(entries, start));
});
app.post("/api/boards/:id/dev/tamper", async (c) => {
	if (c.env.DEV_AUTH !== "1") throw new HttpError(404, "not found");
	const { seq } = await body<{ seq: number }>(c);
	await board(c).devTamperAudit(seq);
	return c.json({ ok: true });
});

// ------------------------------------------------------------------ agent registry

app.get("/api/agents", async (c) => {
	const agents = await listAgents(c.env);
	const usage = await Promise.all(agents.map((a) => getUsage(c.env, a.id)));
	return c.json({ agents: agents.map((a, i) => ({ ...a, signing_key: undefined, usage: usage[i] })) });
});

/** Register a remote A2A agent by its Agent Card URL. It starts as pending until an admin activates it. */
app.post("/api/agents", async (c) => {
	if (!isAdmin(c.env, me(c))) throw new HttpError(403, "admin only");
	const input = await body<{ id: string; card_url: string; tool_tags?: string[] }>(c);
	if (!/^[a-z0-9-]{2,40}$/.test(input.id ?? "")) throw new HttpError(400, "id must be 2-40 chars of a-z, 0-9, -");
	if (await getAgent(c.env, input.id)) throw new HttpError(409, "agent id taken");
	const record = { transport: "http", card_url: input.card_url } as AgentRecord;
	let card;
	try {
		await assertSafeUrl(input.card_url, { allowlist: c.env.A2A_ALLOWED_HOSTS.split(",").map((s) => s.trim()).filter(Boolean), allowPrivateHosts: c.env.DEV_AUTH === "1" ? ["localhost", "127.0.0.1"] : [] });
		card = await fetchAgentCard(input.card_url, transportFor(c.env, record));
	} catch (err) {
		if (err instanceof SsrfError) {
			log("warn", "audit.ssrf_blocked", { actor: me(c).actor, url: input.card_url, reason: err.message });
			throw new HttpError(400, `card URL blocked: ${err.message}`);
		}
		throw new HttpError(400, `could not fetch agent card: ${(err as Error).message}`);
	}
	await c.env.DB.prepare("INSERT INTO agents (id, name, kind, card_url, card_hash, transport, scopes, status, created) VALUES (?,?,?,?,?,?,?,?,?)")
		.bind(input.id, card.card.name, "a2a", input.card_url, card.hash, "http", JSON.stringify({ boards: ["*"], tool_tags: input.tool_tags ?? [] }), "pending", Date.now())
		.run();
	log("info", "audit.agent_registered", { actor: me(c).actor, agent_id: input.id, card_hash: card.hash, skills: card.card.skills.map((s) => s.id) });
	return c.json({ agent: await getAgent(c.env, input.id), card: card.card }, 201);
});

/** Activate, pause or disable an agent. Disabling is the agent kill switch: open runs on every board are canceled. */
app.post("/api/agents/:aid/status", async (c) => {
	if (!isAdmin(c.env, me(c))) throw new HttpError(403, "admin only");
	const { status, repin } = await body<{ status: AgentRecord["status"]; repin?: boolean }>(c);
	if (!["active", "paused", "disabled"].includes(status)) throw new HttpError(400, "status must be active, paused or disabled");
	const id = c.req.param("aid");
	const agent = await getAgent(c.env, id);
	if (!agent) throw new HttpError(404, "unknown agent");
	if (status === "active" && agent.status === "needs_review" && !repin) throw new HttpError(409, "card changed; pass repin: true after reviewing it");
	if (repin) await c.env.DB.prepare("UPDATE agents SET card_hash = NULL WHERE id = ?").bind(id).run();
	await setAgentStatus(c.env, id, status);
	let canceled = 0;
	if (status !== "active") {
		const { results } = await c.env.DB.prepare("SELECT id FROM boards").all<{ id: string }>();
		const counts = await Promise.all(results.map((b) => boardStub(c.env, b.id).killAgent(id, me(c).actor)));
		canceled = counts.reduce((a, b) => a + b, 0);
	}
	log("info", "audit.agent_status", { actor: me(c).actor, agent_id: id, status, canceled });
	return c.json({ agent: await getAgent(c.env, id), canceled_runs: canceled });
});

// ------------------------------------------------------------------ the board's own A2A endpoint

app.post("/a2a", (c) => handleBoardA2A(c.req.raw, c.env, me(c)));

// ------------------------------------------------------------------ entrypoint

export default {
	fetch: app.fetch,

	async queue(batch: MessageBatch<OutboundMessage>, env: Env): Promise<void> {
		await ensureSchema(env);
		for (const msg of batch.messages) {
			try {
				await processOutbound(env, msg.body);
				msg.ack();
			} catch (err) {
				log("error", "queue.message_failed", { error: (err as Error).message, attempts: msg.attempts });
				msg.retry({ delaySeconds: Math.min(60, 2 ** msg.attempts) });
			}
		}
	},

	async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		await ensureSchema(env);
		const { results } = await env.DB.prepare("SELECT id FROM boards").all<{ id: string }>();
		ctx.waitUntil(
			Promise.all(
				results.map(async (b) => {
					const stub = boardStub(env, b.id);
					const v = await stub.verifyAudit(null);
					if (!v.ok) log("error", "alert.audit_chain_broken", { board_id: b.id, ...v.firstBroken });
					await stub.archiveAudit();
				}),
			),
		);
	},
} satisfies ExportedHandler<Env, OutboundMessage>;
