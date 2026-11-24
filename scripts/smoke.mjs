#!/usr/bin/env node
// End-to-end check of the MVP acceptance criteria against a running dev server.
//   pnpm dev            (in one shell)
//   pnpm smoke          (in another; BASE defaults to http://localhost:5173)
const BASE = process.env.BASE ?? "http://localhost:5173";

let failures = 0;
function check(name, ok, detail = "") {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
	if (!ok) failures++;
}

async function api(path, { method = "GET", body, user = "owner@example.com", agent } = {}) {
	const headers = { "content-type": "application/json" };
	if (agent) headers["x-dev-agent"] = agent;
	else headers["x-dev-user"] = user;
	const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
	const text = await res.text();
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 20000, every = 300 } = {}) {
	const end = Date.now() + timeout;
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > end) return null;
		await sleep(every);
	}
}

async function taskOf(boardId, taskId) {
	const snap = await api(`/api/boards/${boardId}`);
	return snap.json.tasks.find((t) => t.id === taskId);
}

async function main() {
	const health = await api("/api/health");
	check("server is up", health.status === 200);

	const { json: created } = await api("/api/boards", { method: "POST", body: { name: `Smoke ${new Date().toISOString()}` } });
	const B = created.board.id;
	check("board created", !!B, B);

	// Live updates over WebSocket
	const wsUrl = `${BASE.replace(/^http/, "ws")}/api/boards/${B}/ws?dev_user=owner@example.com`;
	const wsMessages = [];
	const ws = new WebSocket(wsUrl);
	await new Promise((res, rej) => {
		ws.onopen = res;
		ws.onerror = rej;
	});
	ws.onmessage = (e) => wsMessages.push(JSON.parse(e.data));

	// 1. Human creates a task, an agent claims it, posts updates, and a human moves it to Done.
	const t1 = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Write release notes", body: "Cover the new board.", column: "ready" } })).json.task;
	const claim = await api(`/api/boards/${B}/claim`, { method: "POST", agent: "coder", body: { lease_s: 120 } });
	check("external-style agent claims a Ready task", claim.status === 200 && claim.json.task.id === t1.id && claim.json.task.column === "working");
	const upd = await api(`/api/boards/${B}/tasks/${t1.id}/update`, { method: "POST", agent: "coder", body: { text: "Drafting now" } });
	check("agent posts an update", upd.status === 200);
	const renew = await api(`/api/boards/${B}/tasks/${t1.id}/renew`, { method: "POST", agent: "coder", body: { lease_s: 300 } });
	check("agent renews its lease", renew.status === 200 && renew.json.task.lease_until > Date.now() + 200000);
	const done = await api(`/api/boards/${B}/tasks/${t1.id}/complete`, { method: "POST", agent: "coder", body: { result: "Notes written", artifacts: [{ name: "notes.md", media_type: "text/markdown", text: "# Notes" }] } });
	check("agent completes into Review", done.json.task?.column === "review", done.json.task?.column);
	const viewerMove = await api(`/api/boards/${B}/tasks/${t1.id}/move`, { method: "POST", user: "viewer@example.com", body: { column: "done" } });
	check("viewer can't move a task", viewerMove.status === 403);
	const moved = await api(`/api/boards/${B}/tasks/${t1.id}/move`, { method: "POST", body: { column: "done" } });
	check("person moves it to Done", moved.json.task?.column === "done");
	await sleep(300);
	check("changes arrived over WebSocket", wsMessages.some((m) => m.type === "task" && m.task.id === t1.id && m.task.column === "done"), `${wsMessages.length} messages`);

	// 2. Internal agent run with an ungated tool goes straight to Review.
	const t2 = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Summarise the outage", body: "API was down for 5 minutes.", column: "ready" } })).json.task;
	const run2 = await api(`/api/boards/${B}/tasks/${t2.id}/run`, { method: "POST", body: { agent_id: "coder" } });
	check("internal agent run starts", run2.status === 201, JSON.stringify(run2.json).slice(0, 120));
	const r2 = await waitFor(async () => {
		const t = await taskOf(B, t2.id);
		return t.column === "review" || t.column === "failed" ? t : null;
	});
	check("internal run finishes in Review", r2?.column === "review", r2?.failure_reason ?? r2?.column);

	// 3. Gated tool call waits for approval; requester can't approve; rejection fails cleanly.
	const t3 = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Email the team", body: "Notify everyone about the release.", column: "ready" } })).json.task;
	await api(`/api/boards/${B}/tasks/${t3.id}/run`, { method: "POST", body: { agent_id: "coder" } });
	const waiting = await waitFor(async () => {
		const snap = (await api(`/api/boards/${B}`)).json;
		const a = snap.approvals.find((x) => x.task_id === t3.id && x.decision === "pending");
		const t = snap.tasks.find((x) => x.id === t3.id);
		return a && t.column === "awaiting_approval" ? a : null;
	});
	check("gated tool call stops in Awaiting approval", !!waiting);
	const self = await api(`/api/boards/${B}/approvals/${waiting?.id}`, { method: "POST", body: { decision: "approve" } });
	check("owner who requested the run can't approve it", self.status === 403, self.json?.error);
	const rej = await api(`/api/boards/${B}/approvals/${waiting?.id}`, { method: "POST", user: "approver@example.com", body: { decision: "reject", reason: "not today" } });
	check("approver rejects", rej.status === 200 && rej.json.approval.decision === "rejected");
	const f3 = await waitFor(async () => ((await taskOf(B, t3.id)).column === "failed" ? await taskOf(B, t3.id) : null));
	check("rejection fails the run cleanly", f3?.column === "failed", f3?.failure_reason);

	// 3b. Approval path: approve, run continues to Review.
	const t3b = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Email the team again", body: "Notify everyone.", column: "ready" } })).json.task;
	await api(`/api/boards/${B}/tasks/${t3b.id}/run`, { method: "POST", body: { agent_id: "coder" } });
	const w3b = await waitFor(async () => (await api(`/api/boards/${B}`)).json.approvals.find((x) => x.task_id === t3b.id && x.decision === "pending"));
	await api(`/api/boards/${B}/approvals/${w3b?.id}`, { method: "POST", user: "approver@example.com", body: { decision: "approve" } });
	const ok3b = await waitFor(async () => ((await taskOf(B, t3b.id)).column === "review" ? true : null));
	check("approved run continues to Review", !!ok3b);

	// 3c. High-risk action needs two approvers.
	const t3c = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Deploy the api", body: "Ship it.", column: "ready" } })).json.task;
	await api(`/api/boards/${B}/tasks/${t3c.id}/run`, { method: "POST", body: { agent_id: "coder" } });
	const w3c = await waitFor(async () => (await api(`/api/boards/${B}`)).json.approvals.find((x) => x.task_id === t3c.id && x.decision === "pending"));
	check("deploy is high risk with 2 approvers", w3c?.risk === "high" && w3c?.required === 2);
	const one = await api(`/api/boards/${B}/approvals/${w3c?.id}`, { method: "POST", user: "approver@example.com", body: { decision: "approve" } });
	check("one approval is not enough", one.json.approval?.decision === "pending");
	const two = await api(`/api/boards/${B}/approvals/${w3c?.id}`, { method: "POST", user: "approver2@example.com", body: { decision: "approve" } });
	check("second approval releases it", two.json.approval?.decision === "approved");
	const ok3c = await waitFor(async () => ((await taskOf(B, t3c.id)).column === "review" ? true : null));
	check("high-risk run finishes", !!ok3c);

	// 4. Remote A2A agent: columns follow streamed status, input-required round trip.
	const t4 = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Summarise the notes", body: "Please ask a question first. The board shipped.", column: "ready" } })).json.task;
	const run4 = await api(`/api/boards/${B}/tasks/${t4.id}/run`, { method: "POST", body: { agent_id: "demo-remote" } });
	check("remote A2A run starts", run4.status === 201, JSON.stringify(run4.json).slice(0, 120));
	const ni = await waitFor(async () => ((await taskOf(B, t4.id)).column === "needs_input" ? true : null), { timeout: 30000 });
	check("remote INPUT_REQUIRED maps to Needs input", !!ni);
	await api(`/api/boards/${B}/tasks/${t4.id}/comment`, { method: "POST", body: { text: "For the leadership team." } });
	const rv = await waitFor(async () => {
		const t = await taskOf(B, t4.id);
		return t.column === "review" || t.column === "failed" ? t : null;
	}, { timeout: 30000 });
	check("reply resumes it and COMPLETED maps to Review", rv?.column === "review", rv?.failure_reason ?? rv?.column);
	const ev4 = (await api(`/api/boards/${B}/tasks/${t4.id}/events`)).json;
	check("remote status events recorded on the task", ev4.events.filter((e) => e.type === "status").length >= 2 && ev4.artifacts.length >= 1);

	// 5. Kill switch stops new claims and cancels open runs within 10 seconds.
	const t5 = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Deploy again", body: "Needs approval so it stays open.", column: "ready" } })).json.task;
	await api(`/api/boards/${B}/tasks/${t5.id}/run`, { method: "POST", body: { agent_id: "coder" } });
	await waitFor(async () => ((await taskOf(B, t5.id)).column === "awaiting_approval" ? true : null));
	const t5b = (await api(`/api/boards/${B}/tasks`, { method: "POST", body: { title: "Waiting task", column: "ready" } })).json.task;
	const t0 = Date.now();
	await api(`/api/boards/${B}/kill`, { method: "POST", body: { on: true } });
	const killed = await waitFor(async () => ((await taskOf(B, t5.id)).column === "failed" ? true : null), { timeout: 10000 });
	check("kill switch cancels open runs within 10 s", !!killed, `${Date.now() - t0} ms`);
	const blocked = await api(`/api/boards/${B}/claim`, { method: "POST", agent: "coder", body: { task_id: t5b.id } });
	check("kill switch stops new claims", blocked.status === 423);
	await api(`/api/boards/${B}/kill`, { method: "POST", body: { on: false } });

	// 6. Audit verify finds the first broken link.
	const v1 = (await api(`/api/boards/${B}/audit/verify`, { method: "POST" })).json;
	check("audit chain verifies", v1.ok === true, `${v1.checked} entries`);
	await api(`/api/boards/${B}/dev/tamper`, { method: "POST", body: { seq: 3 } });
	const v2 = (await api(`/api/boards/${B}/audit/verify`, { method: "POST" })).json;
	check("altered row is reported as first broken link", v2.ok === false && v2.firstBroken?.seq === 3, JSON.stringify(v2.firstBroken));

	ws.close();
	console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
	process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
