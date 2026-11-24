/** Structured JSON logs. Workers Logs indexes these fields. */
export interface LogContext {
	org?: string;
	board_id?: string;
	task_id?: string | null;
	run_id?: string | null;
	agent_id?: string;
	trace_id?: string;
	actor?: string;
}

const SECRET_KEYS = /(authorization|token|secret|password|api[_-]?key|cookie)/i;

export function redact(value: unknown, depth = 0): unknown {
	if (depth > 6 || value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEYS.test(k) ? "[redacted]" : redact(v, depth + 1);
	return out;
}

export function log(level: "info" | "warn" | "error", msg: string, ctx: LogContext & Record<string, unknown> = {}): void {
	const line = JSON.stringify({ level, msg, ts: new Date().toISOString(), ...(redact(ctx) as object) });
	if (level === "error") console.error(line);
	else if (level === "warn") console.warn(line);
	else console.log(line);
}

export function newTraceId(): string {
	const b = new Uint8Array(16);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function newId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}
