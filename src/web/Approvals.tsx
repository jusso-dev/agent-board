import type { BoardSnapshot } from "../shared/types.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";

export function ApprovalsView({
	snap,
	run,
	onOpenTask,
}: {
	snap: BoardSnapshot;
	run: (fn: () => Promise<unknown>, ok?: string) => Promise<void>;
	onOpenTask: (id: string) => void;
}) {
	const pending = snap.approvals.filter((a) => a.decision === "pending");
	const decided = snap.approvals.filter((a) => a.decision !== "pending").slice(0, 20);
	const title = (id: string) => snap.tasks.find((t) => t.id === id)?.title ?? id;
	return (
		<div className="page">
			<div className="page-inner">
				<h2>Waiting for you</h2>
				<p className="lede">
					Policy holds any tool tagged external_write, email, deploy or spend until a person approves it. Deploy and spend are high risk and need two approvers.
					Whoever started a run can't approve it.
				</p>
				{pending.length === 0 && <p className="muted">Nothing is waiting. Runs that hit a gated tool show up here.</p>}
				{pending.map((a) => (
					<div key={a.id} style={{ display: "grid", gap: 6 }}>
						<button className="btn small" style={{ justifySelf: "start" }} onClick={() => onOpenTask(a.task_id)}>
							{title(a.task_id)}
						</button>
						<ApprovalCard approval={a} snap={snap} run={run} />
					</div>
				))}
				{decided.length > 0 && (
					<>
						<h2 style={{ marginTop: 12 }}>Recently decided</h2>
						<table className="grid">
							<thead>
								<tr>
									<th>Task</th>
									<th>Action</th>
									<th>Risk</th>
									<th>Decision</th>
									<th>By</th>
								</tr>
							</thead>
							<tbody>
								{decided.map((a) => (
									<tr key={a.id}>
										<td>
											<a href="#" onClick={(e) => (e.preventDefault(), onOpenTask(a.task_id))}>
												{title(a.task_id)}
											</a>
										</td>
										<td>
											<span className="code">{(JSON.parse(a.action) as { tool: string }).tool}</span>
										</td>
										<td>{a.risk}</td>
										<td>{a.decision}</td>
										<td>{a.decided_by?.replace(/^user:/, "") ?? "system"}</td>
									</tr>
								))}
							</tbody>
						</table>
					</>
				)}
			</div>
		</div>
	);
}
