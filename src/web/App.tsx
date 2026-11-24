import { useCallback, useEffect, useMemo, useState } from "react";
import type { Approval, BoardInfo, BoardSnapshot, Run, Task, WsMessage } from "../shared/types.ts";
import { api, connectBoard, devUser, setDevUser, type AgentWithUsage, type Me } from "./api.ts";
import { BoardView } from "./Board.tsx";
import { TaskDrawer } from "./TaskDrawer.tsx";
import { ApprovalsView } from "./Approvals.tsx";
import { AgentsView } from "./Agents.tsx";
import { AuditView } from "./Audit.tsx";

type Tab = "board" | "approvals" | "agents" | "audit";

const DEV_USERS = ["owner@example.com", "approver@example.com", "approver2@example.com", "dev@example.com", "viewer@example.com"];

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
	const i = list.findIndex((x) => x.id === item.id);
	if (i === -1) return [item, ...list];
	const next = list.slice();
	next[i] = item;
	return next;
}

export function App() {
	const [me, setMe] = useState<Me | null>(null);
	const [boards, setBoards] = useState<BoardInfo[] | null>(null);
	const [boardId, setBoardId] = useState<string | null>(() => new URLSearchParams(location.search).get("board"));
	const [snap, setSnap] = useState<BoardSnapshot | null>(null);
	const [agents, setAgents] = useState<AgentWithUsage[]>([]);
	const [tab, setTab] = useState<Tab>("board");
	const [selected, setSelected] = useState<string | null>(null);
	const [live, setLive] = useState<"live" | "reconnecting">("reconnecting");
	const [toast, setToast] = useState<string | null>(null);
	const [eventTick, setEventTick] = useState(0);

	const notify = useCallback((msg: string) => {
		setToast(msg);
		setTimeout(() => setToast((t) => (t === msg ? null : t)), 3200);
	}, []);

	const run = useCallback(
		async (fn: () => Promise<unknown>, ok?: string) => {
			try {
				await fn();
				if (ok) notify(ok);
			} catch (err) {
				notify((err as Error).message);
			}
		},
		[notify],
	);

	useEffect(() => {
		api.me().then(setMe).catch((e) => notify(e.message));
		api.boards().then((r) => setBoards(r.boards)).catch(() => setBoards([]));
		api.agents().then((r) => setAgents(r.agents)).catch(() => {});
	}, [notify]);

	useEffect(() => {
		if (!boardId && boards && boards.length > 0) setBoardId(boards[0]!.id);
	}, [boards, boardId]);

	useEffect(() => {
		if (!boardId) return;
		history.replaceState(null, "", `?board=${boardId}`);
		setSnap(null);
		api.snapshot(boardId).then(setSnap).catch((e) => notify(e.message));
		const onMsg = (m: WsMessage) => {
			setSnap((s) => {
				if (!s) return s;
				switch (m.type) {
					case "task":
						return { ...s, tasks: upsert<Task>(s.tasks, m.task) };
					case "run":
						return { ...s, runs: upsert<Run>(s.runs, m.run) };
					case "approval":
						return { ...s, approvals: upsert<Approval>(s.approvals, m.approval) };
					case "board":
						return { ...s, board: m.board };
					default:
						return s;
				}
			});
			if (m.type === "event") setEventTick((n) => n + 1);
		};
		return connectBoard(boardId, onMsg, setLive);
	}, [boardId, notify]);

	// Refresh usage numbers when runs change.
	useEffect(() => {
		const t = setTimeout(() => api.agents().then((r) => setAgents(r.agents)).catch(() => {}), 400);
		return () => clearTimeout(t);
	}, [snap?.runs]);

	const pending = useMemo(() => (snap?.approvals ?? []).filter((a) => a.decision === "pending"), [snap?.approvals]);
	const selectedTask = snap?.tasks.find((t) => t.id === selected) ?? null;

	const createBoard = async () => {
		const name = prompt("Board name", "Platform team");
		if (!name) return;
		const { board } = await api.createBoard(name);
		setBoards((b) => [board, ...(b ?? [])]);
		setBoardId(board.id);
	};

	const switchUser = (email: string) => {
		setDevUser(email);
		location.reload();
	};

	if (boards && boards.length === 0 && !boardId) {
		return (
			<div className="app">
				<TopBar me={me} live={null} onSwitch={switchUser} boards={[]} boardId={null} onBoard={setBoardId} onNew={createBoard} />
				<div />
				<div className="empty-state">
					<div>
						<h1>Work for people and agents, on one board</h1>
						<p>
							Create a board, add a task, then hand it to the internal Coder agent or the remote demo agent. Risky tool calls stop for approval;
							every change lands in a hash-chained audit log.
						</p>
						<div>
							<button className="btn primary" onClick={() => run(createBoard)}>
								Create a board
							</button>
						</div>
					</div>
				</div>
				{toast && <div className="toast">{toast}</div>}
			</div>
		);
	}

	const killed = snap?.board.kill_switch ?? false;
	const isOwner = snap?.me.role === "owner";

	return (
		<div className="app">
			<TopBar me={me} live={live} onSwitch={switchUser} boards={boards ?? []} boardId={boardId} onBoard={(id) => (setBoardId(id), setSelected(null))} onNew={() => run(createBoard)}>
				{snap && (
					<span className="muted">
						{snap.me.role ?? "no role"} on this board
					</span>
				)}
				{isOwner && (
					<button
						className={`btn danger${killed ? " on" : ""}`}
						onClick={() =>
							run(
								() => api.kill(snap!.board.id, !killed),
								killed ? "Board resumed" : "Kill switch on: open runs canceled",
							)
						}
						title="Stops new claims and cancels every open run on this board"
					>
						{killed ? "Resume board" : "Stop all agents"}
					</button>
				)}
			</TopBar>
			<div>
				{killed && <div className="banner">Kill switch is on. Agents can't claim tasks and open runs were canceled.</div>}
				<nav className="tabs" role="tablist">
					<TabButton tab="board" current={tab} onClick={setTab}>
						Board
					</TabButton>
					<TabButton tab="approvals" current={tab} onClick={setTab}>
						Approvals <span className={`count${pending.length ? " wait" : ""}`}>{pending.length}</span>
					</TabButton>
					<TabButton tab="agents" current={tab} onClick={setTab}>
						Agents
					</TabButton>
					<TabButton tab="audit" current={tab} onClick={setTab}>
						Audit
					</TabButton>
				</nav>
			</div>
			<div className="main">
				{!snap ? (
					<div className="board-scroll">
						{[0, 1, 2, 3].map((i) => (
							<div key={i} className="col">
								<div className="skeleton" />
							</div>
						))}
					</div>
				) : tab === "board" ? (
					<>
						<BoardView snap={snap} selected={selected} onSelect={setSelected} run={run} />
						{selectedTask && (
							<TaskDrawer
								key={selectedTask.id}
								snap={snap}
								task={selectedTask}
								agents={agents}
								eventTick={eventTick}
								onClose={() => setSelected(null)}
								run={run}
							/>
						)}
					</>
				) : tab === "approvals" ? (
					<ApprovalsView snap={snap} run={run} onOpenTask={(id) => (setTab("board"), setSelected(id))} />
				) : tab === "agents" ? (
					<AgentsView agents={agents} admin={!!me?.admin} run={run} reload={() => api.agents().then((r) => setAgents(r.agents))} />
				) : (
					<AuditView boardId={snap.board.id} dev={!!me?.dev} eventTick={eventTick} run={run} />
				)}
			</div>
			{toast && (
				<div className="toast" role="status">
					{toast}
				</div>
			)}
		</div>
	);

}

function TopBar(props: {
	me: Me | null;
	live: "live" | "reconnecting" | null;
	onSwitch: (e: string) => void;
	boards: BoardInfo[];
	boardId: string | null;
	onBoard: (id: string) => void;
	onNew: () => void;
	children?: React.ReactNode;
}) {
	return (
		<header className="top">
			<span className="brand">
				<span className="brand-mark" aria-hidden>
					<i />
					<i />
					<i />
				</span>
				Agent Board
			</span>
			{props.boards.length > 0 && (
				<select className="input" style={{ width: "auto" }} value={props.boardId ?? ""} onChange={(e) => props.onBoard(e.target.value)} aria-label="Board">
					{props.boards.map((b) => (
						<option key={b.id} value={b.id}>
							{b.name}
						</option>
					))}
				</select>
			)}
			{props.boards.length > 0 && (
				<button className="btn small" onClick={props.onNew}>
					New board
				</button>
			)}
			{props.live && <span className={`live${props.live === "live" ? "" : " off"}`}>{props.live === "live" ? "Live" : "Reconnecting"}</span>}
			<span className="spacer" />
			{props.children}
			{props.me?.dev ? (
				<label className="row muted" title="Local dev only. In production, identity comes from Cloudflare Access.">
					Signed in as
					<select className="input" style={{ width: "auto" }} value={devUser()} onChange={(e) => props.onSwitch(e.target.value)}>
						{DEV_USERS.map((u) => (
							<option key={u}>{u}</option>
						))}
					</select>
				</label>
			) : (
				props.me && <span className="muted">{props.me.email}</span>
			)}
		</header>
	);
}

function TabButton({ tab, current, onClick, children }: { tab: Tab; current: Tab; onClick: (t: Tab) => void; children: React.ReactNode }) {
	return (
		<button className="tab" role="tab" aria-selected={tab === current} onClick={() => onClick(tab)}>
			{children}
		</button>
	);
}
