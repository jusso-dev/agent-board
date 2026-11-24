import { useState } from "react";
import { COLUMN_LABELS, COLUMNS, type BoardSnapshot, type Column, type Task } from "../shared/types.ts";
import { api } from "./api.ts";
import { clock, useNow, Who } from "./util.tsx";

/** Columns a person can drop into. The rest are driven by runs. */
const DROPPABLE: Column[] = ["backlog", "ready", "review", "done", "failed"];

const HINTS: Partial<Record<Column, string>> = {
	working: "agents",
	needs_input: "reply in task",
	awaiting_approval: "approve to continue",
};

export function BoardView({
	snap,
	selected,
	onSelect,
	run,
}: {
	snap: BoardSnapshot;
	selected: string | null;
	onSelect: (id: string) => void;
	run: (fn: () => Promise<unknown>, ok?: string) => Promise<void>;
}) {
	const [dragging, setDragging] = useState<Task | null>(null);
	const [over, setOver] = useState<Column | null>(null);
	const [adding, setAdding] = useState<Column | null>(null);
	const now = useNow();
	const canMove = snap.me.role === "owner" || snap.me.role === "maintainer" || snap.me.role === "contributor";

	const drop = (col: Column) => {
		const t = dragging;
		setDragging(null);
		setOver(null);
		if (!t || t.column === col || !DROPPABLE.includes(col)) return;
		void run(() => api.move(snap.board.id, t.id, col), `Moved to ${COLUMN_LABELS[col]}`);
	};

	return (
		<div className="board-scroll">
			{COLUMNS.map((col) => {
				const tasks = snap.tasks.filter((t) => t.column === col);
				const droppable = dragging && DROPPABLE.includes(col) && dragging.column !== col;
				return (
					<section
						key={col}
						className={`col${over === col && droppable ? " drop" : ""}${dragging && !DROPPABLE.includes(col) ? " nodrop" : ""}`}
						onDragOver={(e) => {
							if (droppable) {
								e.preventDefault();
								setOver(col);
							}
						}}
						onDragLeave={() => setOver((o) => (o === col ? null : o))}
						onDrop={() => drop(col)}
						aria-label={COLUMN_LABELS[col]}
					>
						<header className="col-head">
							{COLUMN_LABELS[col]}
							<span className={`count${col === "awaiting_approval" && tasks.length ? " wait" : ""}`}>{tasks.length}</span>
							{HINTS[col] && <span className="hint">{HINTS[col]}</span>}
						</header>
						<div className="col-body">
							{tasks.map((t) => (
								<TaskCard
									key={t.id}
									task={t}
									now={now}
									selected={selected === t.id}
									draggable={canMove && !["working", "awaiting_approval", "needs_input"].includes(t.column)}
									onDragStart={() => setDragging(t)}
									onDragEnd={() => (setDragging(null), setOver(null))}
									onClick={() => onSelect(t.id)}
								/>
							))}
							{tasks.length === 0 && !(adding === col) && col !== "backlog" && col !== "ready" && <div className="col-empty">Empty</div>}
							{(col === "backlog" || col === "ready") && canMove &&
								(adding === col ? (
									<AddTask
										onCancel={() => setAdding(null)}
										onSubmit={async (title, body) => {
											await run(() => api.createTask(snap.board.id, { title, body, column: col }));
											setAdding(null);
										}}
									/>
								) : (
									<button className="ghost" onClick={() => setAdding(col)}>
										Add task
									</button>
								))}
						</div>
					</section>
				);
			})}
		</div>
	);
}

function TaskCard({
	task,
	now,
	selected,
	draggable,
	onDragStart,
	onDragEnd,
	onClick,
}: {
	task: Task;
	now: number;
	selected: boolean;
	draggable: boolean;
	onDragStart: () => void;
	onDragEnd: () => void;
	onClick: () => void;
}) {
	const waiting = task.column === "awaiting_approval" || task.column === "needs_input";
	const remaining = task.lease_until ? task.lease_until - now : null;
	return (
		<button
			className={`task${selected ? " selected" : ""}${waiting ? " waiting" : ""}${task.column === "failed" ? " failed" : ""}`}
			draggable={draggable}
			onDragStart={onDragStart}
			onDragEnd={onDragEnd}
			onClick={onClick}
		>
			<span className="task-title">{task.title}</span>
			{(task.labels.length > 0 || task.claimed_by || task.failure_reason) && (
				<span className="task-meta">
					{task.labels.map((l) => (
						<span key={l} className="label">
							{l}
						</span>
					))}
					{task.claimed_by && (
						<>
							{task.column === "working" && <span className="pulse" aria-label="running" />}
							<Who actor={task.claimed_by} />
						</>
					)}
					{remaining !== null && (
						<span className="lease" title="Lease time left. If it runs out the task returns to Ready.">
							{clock(remaining)}
						</span>
					)}
					{task.column === "failed" && task.failure_reason && <span style={{ color: "var(--bad)" }}>{task.failure_reason.slice(0, 70)}</span>}
				</span>
			)}
		</button>
	);
}

function AddTask({ onSubmit, onCancel }: { onSubmit: (title: string, body: string) => Promise<void>; onCancel: () => void }) {
	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [busy, setBusy] = useState(false);
	return (
		<form
			className="add-task"
			onSubmit={async (e) => {
				e.preventDefault();
				if (!title.trim()) return;
				setBusy(true);
				await onSubmit(title.trim(), body.trim());
				setBusy(false);
			}}
		>
			<input className="input" autoFocus placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Escape" && onCancel()} />
			<textarea className="input" placeholder="Details (optional)" value={body} onChange={(e) => setBody(e.target.value)} rows={3} />
			<div className="row">
				<button className="btn primary small" disabled={busy || !title.trim()}>
					Add
				</button>
				<button type="button" className="btn small" onClick={onCancel}>
					Cancel
				</button>
			</div>
		</form>
	);
}
