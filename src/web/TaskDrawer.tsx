import { useEffect, useState } from "react";
import { COLUMN_LABELS, type BoardEvent, type BoardSnapshot, type Task } from "../shared/types.ts";
import { api, type AgentWithUsage } from "./api.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ago, Who } from "./util.tsx";

type Artifact = { key: string; name: string; size: number; media_type: string };

export function TaskDrawer({
	snap,
	task,
	agents,
	eventTick,
	onClose,
	run,
}: {
	snap: BoardSnapshot;
	task: Task;
	agents: AgentWithUsage[];
	eventTick: number;
	onClose: () => void;
	run: (fn: () => Promise<unknown>, ok?: string) => Promise<void>;
}) {
	const [events, setEvents] = useState<BoardEvent[]>([]);
	const [artifacts, setArtifacts] = useState<Artifact[]>([]);
	const [comment, setComment] = useState("");
	const runnable = agents.filter((a) => a.kind !== "external" && a.status === "active");
	const [agentId, setAgentId] = useState(runnable[0]?.id ?? "coder");
	const role = snap.me.role;
	const canRun = role === "owner" || role === "maintainer" || role === "contributor";
	const canCancel = role === "owner" || role === "maintainer";
	const canComment = role !== "viewer" && role !== null;
	const activeRun = snap.runs.find((r) => r.task_id === task.id && ["pending", "running", "awaiting_approval", "needs_input"].includes(r.state));
	const runs = snap.runs.filter((r) => r.task_id === task.id);
	const approvals = snap.approvals.filter((a) => a.task_id === task.id);

	useEffect(() => {
		let live = true;
		api.events(snap.board.id, task.id).then((r) => {
			if (!live) return;
			setEvents(r.events);
			setArtifacts(r.artifacts);
		});
		return () => {
			live = false;
		};
	}, [snap.board.id, task.id, eventTick, task.updated]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const needsReply = task.column === "needs_input";
	const lastQuestion = [...events].reverse().find((e) => e.type === "status" && (e.payload as { a2a_state?: string }).a2a_state?.includes("INPUT_REQUIRED"));

	return (
		<aside className="drawer" aria-label="Task details">
			<div className="drawer-head">
				<div className="row">
					<span className={`status-chip ${task.column}`}>{COLUMN_LABELS[task.column]}</span>
					<span className="muted">
						by <Who actor={task.created_by} /> · {ago(task.created)}
					</span>
					<button className="btn small" style={{ marginLeft: "auto" }} onClick={onClose} aria-label="Close">
						Close
					</button>
				</div>
				<h2>{task.title}</h2>
				{(task.column === "backlog" || task.column === "ready") && canRun && (
					<div className="row">
						<select className="input" style={{ width: "auto", flex: 1 }} value={agentId} onChange={(e) => setAgentId(e.target.value)} aria-label="Agent">
							{runnable.map((a) => (
								<option key={a.id} value={a.id}>
									{a.name}
								</option>
							))}
						</select>
						<button className="btn primary" disabled={snap.board.kill_switch} onClick={() => run(() => api.run(snap.board.id, task.id, agentId), "Run started")}>
							Hand to agent
						</button>
					</div>
				)}
				{task.column === "review" && canRun && (
					<div className="row">
						<button className="btn primary" onClick={() => run(() => api.move(snap.board.id, task.id, "done"), "Accepted")}>
							Accept, move to Done
						</button>
						<button className="btn" onClick={() => run(() => api.move(snap.board.id, task.id, "ready"), "Sent back to Ready")}>
							Send back
						</button>
					</div>
				)}
				{activeRun && canCancel && (
					<div className="row">
						<button className="btn danger" onClick={() => run(() => api.cancel(snap.board.id, task.id), "Run canceled")}>
							Cancel run
						</button>
					</div>
				)}
			</div>

			<div className="drawer-body">
				{task.failure_reason && task.column === "failed" && (
					<div className="verify bad">
						<span>{task.failure_reason}</span>
					</div>
				)}

				{needsReply && canComment && (
					<form
						className="approval"
						onSubmit={(e) => {
							e.preventDefault();
							if (!comment.trim()) return;
							void run(() => api.comment(snap.board.id, task.id, comment), "Reply sent").then(() => setComment(""));
						}}
					>
						<div className="approval-head">
							<strong>The agent needs input</strong>
						</div>
						{lastQuestion && <div className="prose">{String((lastQuestion.payload as { text?: string }).text ?? "")}</div>}
						<textarea className="input" placeholder="Your reply goes back to the agent" value={comment} onChange={(e) => setComment(e.target.value)} />
						<div>
							<button className="btn primary">Send reply</button>
						</div>
					</form>
				)}

				{approvals.filter((a) => a.decision === "pending").map((a) => (
					<ApprovalCard key={a.id} approval={a} snap={snap} run={run} />
				))}

				{task.body && (
					<div>
						<h3 className="section-title">Details</h3>
						<div className="prose">{task.body}</div>
					</div>
				)}

				{artifacts.length > 0 && (
					<div>
						<h3 className="section-title">Artifacts</h3>
						<ul className="timeline">
							{artifacts.map((a) => (
								<li key={a.key}>
									<span className="dot good" />
									<a href={`/api/boards/${snap.board.id}/artifacts/${encodeURIComponent(a.key)}`} target="_blank" rel="noreferrer">
										{a.name}
									</a>
								</li>
							))}
						</ul>
					</div>
				)}

				{runs.length > 0 && (
					<div>
						<h3 className="section-title">Runs</h3>
						<table className="grid">
							<tbody>
								{runs.map((r) => (
									<tr key={r.id}>
										<td>
											<Who actor={`agent:${r.agent_id}`} />
										</td>
										<td>{r.state.replace("_", " ")}</td>
										<td className="num">{r.tokens.toLocaleString()} tok</td>
										<td className="num">${r.cost.toFixed(4)}</td>
										<td>
											<span className="code" title="Trace id: search logs and traces for this">
												{r.trace_id.slice(0, 8)}
											</span>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}

				<div>
					<h3 className="section-title">Activity</h3>
					<ul className="timeline">
						{events.map((e) => (
							<EventRow key={e.id} e={e} />
						))}
					</ul>
					{canComment && !needsReply && (
						<form
							className="row"
							style={{ marginTop: 8 }}
							onSubmit={(e) => {
								e.preventDefault();
								if (!comment.trim()) return;
								void run(() => api.comment(snap.board.id, task.id, comment)).then(() => setComment(""));
							}}
						>
							<input className="input" style={{ flex: 1 }} placeholder="Comment" value={comment} onChange={(e) => setComment(e.target.value)} />
							<button className="btn" disabled={!comment.trim()}>
								Post
							</button>
						</form>
					)}
				</div>
			</div>
		</aside>
	);
}

function describe(e: BoardEvent): { text: string; detail?: string; tone?: "agent" | "wait" | "bad" | "good" } {
	const p = e.payload as Record<string, unknown>;
	switch (e.type) {
		case "task.create":
			return { text: "created the task" };
		case "task.move":
			return { text: `moved it ${p.from ? `from ${p.from} ` : ""}to ${p.to}` };
		case "task.edit":
			return { text: "edited the task" };
		case "claim":
			return { text: `claimed it with a ${p.lease_s}s lease`, tone: "agent" };
		case "renew":
			return { text: `renewed the lease for ${p.lease_s}s`, tone: "agent" };
		case "lease_expired":
			return { text: "lease expired, returned to Ready", tone: "wait" };
		case "update":
			return { text: "posted an update", detail: String(p.text ?? ""), tone: "agent" };
		case "status":
			return { text: `reported ${String(p.a2a_state ?? "").replace("TASK_STATE_", "").toLowerCase().replace("_", " ")}`, detail: String(p.text ?? ""), tone: "agent" };
		case "tool_call":
			return { text: `called ${p.tool}`, detail: String(p.result ?? ""), tone: "agent" };
		case "artifact":
			return { text: `attached ${p.name}`, detail: String(p.preview ?? ""), tone: "good" };
		case "approval_requested":
			return { text: `asked to run ${p.tool} (${p.risk} risk, ${p.required} approver${Number(p.required) > 1 ? "s" : ""})`, tone: "wait" };
		case "approval_granted":
			return { text: `approved (${p.approvers} of ${p.required})`, detail: p.reason ? String(p.reason) : undefined, tone: "good" };
		case "approval_rejected":
			return { text: "rejected the action", detail: p.reason ? String(p.reason) : undefined, tone: "bad" };
		case "approval_expired":
			return { text: "approval expired", tone: "bad" };
		case "complete":
			return { text: "completed the run", detail: String(p.summary ?? ""), tone: "good" };
		case "fail":
			return { text: "run failed", detail: String(p.reason ?? ""), tone: "bad" };
		case "run.cancel":
			return { text: "canceled the run", detail: String(p.reason ?? ""), tone: "bad" };
		case "run.resume":
			return { text: "replied, run resumed" };
		case "comment":
			return { text: "commented", detail: String(p.text ?? "") };
		default:
			return { text: e.type };
	}
}

function EventRow({ e }: { e: BoardEvent }) {
	const d = describe(e);
	return (
		<li>
			<span className={`dot${d.tone ? ` ${d.tone}` : ""}`} />
			<div>
				<div className="ev-line">
					<Who actor={e.actor} /> {d.text} <span className="ev-when">{ago(e.created)}</span>
				</div>
				{d.detail && <div className="ev-text">{d.detail}</div>}
			</div>
		</li>
	);
}
