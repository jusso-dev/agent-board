import type { AgentRecord, Approval, BoardEvent, BoardInfo, BoardSnapshot, Column, Run, Task, WsMessage } from "../shared/types.ts";

const USER_KEY = "agent-board.dev-user";

export interface Me {
	actor: string;
	kind: "user" | "agent";
	email?: string;
	admin: boolean;
	dev: boolean;
}

export function devUser(): string {
	return localStorage.getItem(USER_KEY) ?? "owner@example.com";
}

export function setDevUser(email: string): void {
	localStorage.setItem(USER_KEY, email);
}

export class ApiError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
	const res = await fetch(path, {
		method: init.method ?? "GET",
		headers: { "content-type": "application/json", "x-dev-user": devUser() },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		credentials: "same-origin",
	});
	if (res.status === 204) return null as T;
	const json = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new ApiError(res.status, json.error ?? `HTTP ${res.status}`);
	return json;
}

export type AgentWithUsage = AgentRecord & { usage: { tokens: number; cost_usd: number; requests: number } };

export const api = {
	me: () => call<Me>("/api/me"),
	boards: () => call<{ boards: BoardInfo[] }>("/api/boards"),
	createBoard: (name: string) => call<{ board: BoardInfo }>("/api/boards", { method: "POST", body: { name } }),
	snapshot: (id: string) => call<BoardSnapshot>(`/api/boards/${id}`),
	createTask: (id: string, body: { title: string; body?: string; column?: Column; labels?: string[] }) =>
		call<{ task: Task }>(`/api/boards/${id}/tasks`, { method: "POST", body }),
	move: (id: string, tid: string, column: Column, reason?: string) => call<{ task: Task }>(`/api/boards/${id}/tasks/${tid}/move`, { method: "POST", body: { column, reason } }),
	run: (id: string, tid: string, agent_id: string) => call<{ run: Run }>(`/api/boards/${id}/tasks/${tid}/run`, { method: "POST", body: { agent_id } }),
	cancel: (id: string, tid: string) => call(`/api/boards/${id}/tasks/${tid}/cancel`, { method: "POST", body: {} }),
	comment: (id: string, tid: string, text: string) => call(`/api/boards/${id}/tasks/${tid}/comment`, { method: "POST", body: { text } }),
	events: (id: string, tid: string) =>
		call<{ events: BoardEvent[]; artifacts: { key: string; name: string; size: number; media_type: string }[] }>(`/api/boards/${id}/tasks/${tid}/events`),
	decide: (id: string, aid: string, decision: "approve" | "reject", reason?: string) =>
		call<{ approval: Approval }>(`/api/boards/${id}/approvals/${aid}`, { method: "POST", body: { decision, reason } }),
	kill: (id: string, on: boolean) => call<{ board: BoardInfo }>(`/api/boards/${id}/kill`, { method: "POST", body: { on } }),
	agents: () => call<{ agents: AgentWithUsage[] }>("/api/agents"),
	agentStatus: (aid: string, status: string, repin?: boolean) =>
		call<{ canceled_runs: number }>(`/api/agents/${aid}/status`, { method: "POST", body: { status, repin } }),
	registerAgent: (id: string, card_url: string) => call(`/api/agents`, { method: "POST", body: { id, card_url } }),
	audit: (id: string) =>
		call<{ entries: { seq: number; ts: number; actor: string; action: string; target: string; hash: string; prev_hash: string }[] }>(
			`/api/boards/${id}/audit?limit=1000`,
		),
	verify: (id: string) => call<{ ok: boolean; checked: number; head: string | null; firstBroken?: { seq: number; reason: string } }>(`/api/boards/${id}/audit/verify`, { method: "POST" }),
	tamper: (id: string, seq: number) => call(`/api/boards/${id}/dev/tamper`, { method: "POST", body: { seq } }),
	setMember: (id: string, principal: string, role: string | null) => call(`/api/boards/${id}/members`, { method: "PUT", body: { principal, role } }),
};

/** Live board connection with reconnect. */
export function connectBoard(id: string, onMessage: (m: WsMessage) => void, onState: (s: "live" | "reconnecting") => void): () => void {
	let ws: WebSocket | null = null;
	let closed = false;
	let retry = 0;
	let ping: ReturnType<typeof setInterval> | undefined;
	const open = () => {
		const proto = location.protocol === "https:" ? "wss" : "ws";
		ws = new WebSocket(`${proto}://${location.host}/api/boards/${id}/ws?dev_user=${encodeURIComponent(devUser())}`);
		ws.onopen = () => {
			retry = 0;
			onState("live");
			ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 25000);
		};
		ws.onmessage = (e) => {
			if (e.data === "pong") return;
			onMessage(JSON.parse(e.data) as WsMessage);
		};
		ws.onclose = () => {
			clearInterval(ping);
			if (closed) return;
			onState("reconnecting");
			setTimeout(open, Math.min(10000, 500 * 2 ** retry++));
		};
	};
	open();
	return () => {
		closed = true;
		clearInterval(ping);
		ws?.close();
	};
}
