import { useState } from "react";
import { api, type AgentWithUsage } from "./api.ts";

export function AgentsView({
	agents,
	admin,
	run,
	reload,
}: {
	agents: AgentWithUsage[];
	admin: boolean;
	run: (fn: () => Promise<unknown>, ok?: string) => Promise<void>;
	reload: () => Promise<unknown>;
}) {
	const [id, setId] = useState("");
	const [url, setUrl] = useState("");
	return (
		<div className="page">
			<div className="page-inner">
				<h2>Agents</h2>
				<p className="lede">
					Only registered agents can claim work or be called. Scopes limit which tool tags each one may use, and daily budgets pause an agent when it runs out.
					Disabling an agent cancels its open runs on every board.
				</p>
				<table className="grid">
					<thead>
						<tr>
							<th>Agent</th>
							<th>Kind</th>
							<th>Tool tags</th>
							<th>Today</th>
							<th>Status</th>
							{admin && <th />}
						</tr>
					</thead>
					<tbody>
						{agents.map((a) => {
							const pct = Math.max(a.usage.tokens / a.budgets.daily_tokens, a.usage.cost_usd / a.budgets.daily_cost_usd, a.usage.requests / a.budgets.daily_requests);
							return (
								<tr key={a.id}>
									<td>
										<strong>{a.name}</strong>
										<div className="muted">
											<span className="code">{a.id}</span>
										</div>
									</td>
									<td>{a.kind === "a2a" ? "remote A2A" : a.kind}</td>
									<td>{a.scopes.tool_tags.length ? a.scopes.tool_tags.join(", ") : <span className="muted">none</span>}</td>
									<td>
										<div className="muted">
											{a.usage.tokens.toLocaleString()} tok · ${a.usage.cost_usd.toFixed(3)} · {a.usage.requests} req
										</div>
										<div className={`meter${pct >= 0.8 ? " hot" : ""}`} title={`${Math.round(pct * 100)}% of daily budget`}>
											<i style={{ width: `${Math.min(100, pct * 100)}%` }} />
										</div>
									</td>
									<td>
										<span className={`status-chip ${a.status === "active" ? "working" : a.status === "disabled" ? "failed" : "needs_input"}`}>{a.status.replace("_", " ")}</span>
									</td>
									{admin && (
										<td>
											<div className="row">
												{a.status === "active" ? (
													<button
														className="btn danger small"
														onClick={() =>
															run(async () => {
																const r = await api.agentStatus(a.id, "disabled");
																await reload();
																return r;
															}, `Disabled ${a.id}; open runs canceled`)
														}
													>
														Disable
													</button>
												) : (
													<button
														className="btn small"
														onClick={() =>
															run(async () => {
																await api.agentStatus(a.id, "active", a.status === "needs_review");
																await reload();
															}, `Activated ${a.id}`)
														}
													>
														{a.status === "needs_review" ? "Re-approve card" : "Activate"}
													</button>
												)}
											</div>
										</td>
									)}
								</tr>
							);
						})}
					</tbody>
				</table>

				{admin && (
					<form
						style={{ display: "grid", gap: 10, maxWidth: 560 }}
						onSubmit={(e) => {
							e.preventDefault();
							void run(async () => {
								await api.registerAgent(id, url);
								setId("");
								setUrl("");
								await reload();
							}, "Registered. Activate it once you've reviewed its card.");
						}}
					>
						<h2 style={{ marginTop: 12 }}>Register a remote agent</h2>
						<p className="lede">The card is fetched, hashed and pinned. If it changes later the agent is blocked until you re-approve it.</p>
						<label className="field">
							Id
							<input className="input" placeholder="security-reviewer" value={id} onChange={(e) => setId(e.target.value)} />
						</label>
						<label className="field">
							Agent Card URL
							<input className="input" placeholder="https://agent.example.com/.well-known/agent-card.json" value={url} onChange={(e) => setUrl(e.target.value)} />
						</label>
						<div>
							<button className="btn primary" disabled={!id || !url}>
								Fetch card and register
							</button>
						</div>
					</form>
				)}
			</div>
		</div>
	);
}
