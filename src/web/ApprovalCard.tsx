import { useState } from "react";
import type { Approval, BoardSnapshot } from "../shared/types.ts";
import { api } from "./api.ts";
import { ago, Who } from "./util.tsx";

export function ApprovalCard({ approval, snap, run }: { approval: Approval; snap: BoardSnapshot; run: (fn: () => Promise<unknown>, ok?: string) => Promise<void> }) {
	const [reason, setReason] = useState("");
	const action = JSON.parse(approval.action) as { tool: string; args: Record<string, unknown>; tags: string[] };
	const pending = approval.decision === "pending";
	const canDecide = snap.me.role === "owner" || snap.me.role === "approver";
	const own = approval.requested_by === snap.me.actor;
	const already = approval.approvers.some((a) => a.actor === snap.me.actor);
	const blocked = !canDecide ? "Only approvers and owners can decide" : own ? "You started this run, so someone else has to approve it" : already ? "You approved; waiting for another approver" : null;

	return (
		<div className={`approval${pending ? "" : " decided"}`}>
			<div className="approval-head">
				<span className="approval-tool">{action.tool}</span>
				<span className={`risk${approval.risk === "high" ? " high" : ""}`}>{approval.risk} risk</span>
				<span className="muted">tags {action.tags.join(", ")}</span>
				<span className="muted" style={{ marginLeft: "auto" }}>
					{ago(approval.created)}
				</span>
			</div>
			<pre className="args">{JSON.stringify(action.args, null, 2)}</pre>
			<div className="row muted">
				Requested for <Who actor={approval.requested_by} />
				<span>
					{approval.approvers.length} of {approval.required} approval{approval.required > 1 ? "s" : ""}
				</span>
				{pending && <span>expires {new Date(approval.expires).toLocaleString()}</span>}
			</div>
			{pending ? (
				blocked ? (
					<div className="muted">{blocked}</div>
				) : (
					<div className="row">
						<input className="input" style={{ flex: 1, minWidth: 140 }} placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
						<button className="btn primary" onClick={() => run(() => api.decide(snap.board.id, approval.id, "approve", reason || undefined), "Approved")}>
							Approve
						</button>
						<button className="btn danger" onClick={() => run(() => api.decide(snap.board.id, approval.id, "reject", reason || undefined), "Rejected")}>
							Reject
						</button>
					</div>
				)
			) : (
				<div className="row muted">
					<strong style={{ color: approval.decision === "approved" ? "var(--ok)" : "var(--bad)" }}>{approval.decision}</strong>
					{approval.decided_by && (
						<>
							by <Who actor={approval.decided_by} />
						</>
					)}
					{approval.reason && <span>“{approval.reason}”</span>}
				</div>
			)}
		</div>
	);
}
