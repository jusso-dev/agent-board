// A2A 1.0 JSON-RPC client with SSE streaming.
import { A2A_VERSION, type AgentCard, type Message, type StreamResponse } from "./types.ts";
import { sha256Hex, canonicalJson } from "../lib/canonical.ts";

export type Transport = (req: Request) => Promise<Response>;

const MAX_CARD_BYTES = 64 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;

export class A2AError extends Error {
	constructor(
		message: string,
		public code?: number,
	) {
		super(message);
	}
}

export async function fetchAgentCard(cardUrl: string, transport: Transport): Promise<{ card: AgentCard; hash: string }> {
	const res = await transport(new Request(cardUrl, { headers: { accept: "application/json", "A2A-Version": A2A_VERSION } }));
	if (!res.ok) throw new A2AError(`agent card fetch failed: HTTP ${res.status}`);
	const text = await readLimited(res, MAX_CARD_BYTES);
	const card = JSON.parse(text) as AgentCard;
	if (!card.name || !Array.isArray(card.supportedInterfaces) || !Array.isArray(card.skills)) throw new A2AError("agent card is missing required fields");
	// Hash the card without signatures so re-signing alone doesn't look like a change.
	const { signatures: _sig, ...unsigned } = card;
	return { card, hash: sha256Hex(canonicalJson(unsigned)) };
}

export function jsonRpcUrl(card: AgentCard): string {
	const iface = card.supportedInterfaces.find((i) => i.protocolBinding === "JSONRPC" && i.protocolVersion.startsWith("1."));
	if (!iface) throw new A2AError("agent has no JSON-RPC 1.x interface");
	return iface.url;
}

/** SendStreamingMessage. Yields each StreamResponse until the server closes the stream. */
export async function* sendStreamingMessage(
	url: string,
	message: Message,
	transport: Transport,
	opts: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): AsyncGenerator<StreamResponse> {
	const res = await transport(
		new Request(url, {
			method: "POST",
			signal: opts.signal,
			headers: { "content-type": "application/json", accept: "text/event-stream", "A2A-Version": A2A_VERSION, ...opts.headers },
			body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "SendStreamingMessage", params: { message } }),
		}),
	);
	if (!res.ok || !res.body) throw new A2AError(`SendStreamingMessage failed: HTTP ${res.status}`);
	const type = res.headers.get("content-type") ?? "";
	if (!type.includes("text/event-stream")) {
		// Some servers answer with a single JSON-RPC response.
		const body = JSON.parse(await readLimited(res, MAX_EVENT_BYTES));
		yield unwrap(body);
		return;
	}
	for await (const data of sseData(res.body)) yield unwrap(JSON.parse(data));
}

export async function cancelTask(url: string, taskId: string, transport: Transport): Promise<void> {
	const res = await transport(
		new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json", "A2A-Version": A2A_VERSION },
			body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "CancelTask", params: { id: taskId } }),
		}),
	);
	const body = (await res.json()) as { error?: { code: number; message: string } };
	if (body.error) throw new A2AError(body.error.message, body.error.code);
}

function unwrap(body: unknown): StreamResponse {
	const b = body as { result?: unknown; error?: { code: number; message: string } };
	if (b && typeof b === "object" && "error" in b && b.error) throw new A2AError(b.error.message, b.error.code);
	const r = (b && typeof b === "object" && "result" in b ? b.result : b) as Record<string, unknown>;
	if (!r || typeof r !== "object") throw new A2AError("invalid stream response");
	const keys = ["task", "message", "statusUpdate", "artifactUpdate"].filter((k) => k in r);
	if (keys.length !== 1) throw new A2AError("stream response must have exactly one of task, message, statusUpdate, artifactUpdate");
	return r as unknown as StreamResponse;
}

/** Minimal SSE parser: yields the joined `data:` lines of each event. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const reader = body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
	let buf = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += value;
			if (buf.length > MAX_EVENT_BYTES) throw new A2AError("SSE event too large");
			let idx: number;
			while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
				const raw = buf.slice(0, idx);
				buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "");
				const data = raw
					.split(/\r?\n/)
					.filter((l) => l.startsWith("data:"))
					.map((l) => l.slice(5).replace(/^ /, ""))
					.join("\n");
				if (data) yield data;
			}
		}
		const tail = buf
			.split(/\r?\n/)
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).replace(/^ /, ""))
			.join("\n");
		if (tail) yield tail;
	} finally {
		reader.releaseLock();
	}
}

async function readLimited(res: Response, max: number): Promise<string> {
	const buf = await res.arrayBuffer();
	if (buf.byteLength > max) throw new A2AError(`response larger than ${max} bytes`);
	return new TextDecoder().decode(buf);
}
