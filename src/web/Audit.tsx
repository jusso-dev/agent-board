import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { shortActor } from "./util.tsx";

type Entry = { seq: number; ts: number; actor: string; action: string; target: string; hash: string; prev_hash: string };
type Verify = { ok: boolean; checked: number; head: string | null; firstBroken?: { seq: number; reason: string } };

export function AuditView({ boardId, dev, eventTick, run }: { boardId: string; dev: boolean; eventTick: number; run: (fn: () => Promise<unknown>, ok?: string) => Promise<void> }) {
	const [entries, setEntries] = useState<Entry[] | null>(null);
	const [verify, setVerify] = useState<Verify | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		api.audit(boardId).then((r) => setEntries(r.entries.slice().reverse()), (e: Error) => setError(e.message));
	}, [boardId, eventTick]);

	const check = () => run(async () => setVerify(await api.verify(boardId)));

	if (error) return <div className="page"><p className="muted">{error}</p></div>;

	return (
		<div className="page">
			<div className="page-inner">
				<h2>Audit log</h2>
				<p className="lede">
					Every change is written in the same transaction as the change itself. Each row's hash is SHA-256 of the previous hash plus the row, so altering or
					deleting a row breaks every hash after it. A nightly job archives new rows to a locked R2 bucket with a signed checkpoint.
				</p>
				<div className="row">
					<button className="btn primary" onClick={check}>
						Verify chain
					</button>
					{dev && entries && entries.length > 2 && (
						<button
							className="btn danger small"
							title="Local dev only: edit one row directly in storage"
							onClick={() => run(async () => {
								await api.tamper(boardId, 2);
								setVerify(null);
							}, "Row 2 altered. Verify again.")}
						>
							Tamper with row 2 (dev)
						</button>
					)}
				</div>
				{verify && (
					<div className={`verify ${verify.ok ? "ok" : "bad"}`}>
						{verify.ok ? (
							<span>
								Chain intact. {verify.checked} entries, head <span className="code">{verify.head?.slice(0, 16)}</span>
							</span>
						) : (
							<span>
								Broken at row {verify.firstBroken?.seq}: {verify.firstBroken?.reason}
							</span>
						)}
					</div>
				)}
				<table className="grid">
					<thead>
						<tr>
							<th className="num">Seq</th>
							<th>When</th>
							<th>Actor</th>
							<th>Action</th>
							<th>Target</th>
							<th>Hash</th>
						</tr>
					</thead>
					<tbody>
						{(entries ?? []).map((e) => (
							<tr key={e.seq} className={verify && !verify.ok && verify.firstBroken?.seq === e.seq ? "broken" : ""}>
								<td className="num">{e.seq}</td>
								<td className="muted">{new Date(e.ts).toLocaleTimeString()}</td>
								<td>{shortActor(e.actor)}</td>
								<td>
									<span className="code">{e.action}</span>
								</td>
								<td className="muted">{e.target}</td>
								<td>
									<span className="code" title={e.hash}>
										{e.hash.slice(0, 10)}
									</span>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</div>
	);
}
