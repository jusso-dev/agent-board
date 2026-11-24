// A small remote A2A agent bundled for demos and tests. It speaks A2A 1.0 JSON-RPC with SSE.
// Behaviour, keyed on the message text:
//   "ask" or "question" -> asks for input first (INPUT_REQUIRED), completes after the reply
//   "fail"              -> fails
//   otherwise           -> works for a few seconds, streams an artifact, completes
import { A2A_ERRORS, A2A_VERSION, textOf, type AgentCard, type JsonRpcRequest, type SendMessageRequest, type StreamResponse, type TaskState } from "./types.ts";

export const DEMO_BASE = "/demo-agent";

export function demoAgentCard(origin: string): AgentCard {
	return {
		name: "Demo summariser",
		description: "Bundled A2A demo agent. Summarises a task, asks a question when told to, streams progress.",
		supportedInterfaces: [{ url: `${origin}${DEMO_BASE}/a2a`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
		version: "1.0.0",
		capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
		defaultInputModes: ["text/plain"],
		defaultOutputModes: ["text/plain", "text/markdown"],
		skills: [{ id: "summarise", name: "Summarise", description: "Summarise a piece of work", tags: ["summary"], examples: ["Summarise the incident notes"] }],
	};
}

export async function handleDemoAgent(req: Request, opts: { stepDelayMs?: number } = {}): Promise<Response> {
	const url = new URL(req.url);
	if (url.pathname === `${DEMO_BASE}/.well-known/agent-card.json`) {
		return Response.json(demoAgentCard(url.origin), { headers: { "cache-control": "max-age=300" } });
	}
	if (url.pathname !== `${DEMO_BASE}/a2a` || req.method !== "POST") return new Response("not found", { status: 404 });

	let rpc: JsonRpcRequest;
	try {
		rpc = (await req.json()) as JsonRpcRequest;
	} catch {
		return Response.json({ jsonrpc: "2.0", id: null, error: { code: A2A_ERRORS.ParseError, message: "parse error" } });
	}
	const version = req.headers.get("A2A-Version") ?? url.searchParams.get("A2A-Version") ?? "0.3";
	if (!version.startsWith("1.")) return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: A2A_ERRORS.VersionNotSupported, message: `version ${version} not supported` } });

	if (rpc.method === "CancelTask") {
		const id = (rpc.params as { id?: string })?.id ?? "";
		return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { id, status: { state: "TASK_STATE_CANCELED", timestamp: new Date().toISOString() } } });
	}
	if (rpc.method !== "SendStreamingMessage" && rpc.method !== "SendMessage")
		return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: A2A_ERRORS.MethodNotFound, message: `method ${rpc.method} not found` } });

	const params = rpc.params as SendMessageRequest;
	if (!params?.message?.parts) return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: A2A_ERRORS.InvalidParams, message: "message is required" } });
	const text = textOf(params.message.parts);
	const isReply = !!params.message.taskId;
	const taskId = params.message.taskId ?? `demo-${crypto.randomUUID()}`;
	const contextId = params.message.contextId ?? `ctx-${crypto.randomUUID()}`;
	const delay = opts.stepDelayMs ?? 1200;

	const status = (state: TaskState, msg?: string): StreamResponse => ({
		statusUpdate: {
			taskId,
			contextId,
			status: {
				state,
				timestamp: new Date().toISOString(),
				...(msg ? { message: { messageId: crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ text: msg }] } } : {}),
			},
		},
	});

	const script: StreamResponse[] = [{ task: { id: taskId, contextId, status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() } } }];
	if (/\bfail\b/i.test(text)) {
		script.push(status("TASK_STATE_WORKING", "Looking at the task"), status("TASK_STATE_FAILED", "I can't do this one."));
	} else if (!isReply && /\b(ask|question)\b/i.test(text)) {
		script.push(status("TASK_STATE_WORKING", "Reading the task"), status("TASK_STATE_INPUT_REQUIRED", "Which audience is this summary for?"));
	} else {
		script.push(
			status("TASK_STATE_WORKING", isReply ? `Thanks, writing it for: ${text.slice(0, 80)}` : "Reading the task"),
			status("TASK_STATE_WORKING", "Drafting the summary"),
			{
				artifactUpdate: {
					taskId,
					contextId,
					artifact: { artifactId: crypto.randomUUID(), name: "summary.md", parts: [{ text: `# Summary\n\n${summarise(text)}\n` }] },
					lastChunk: true,
				},
			},
			status("TASK_STATE_COMPLETED", "Summary ready"),
		);
	}

	if (rpc.method === "SendMessage") {
		const last = script[script.length - 1]!;
		const state = "statusUpdate" in last ? last.statusUpdate.status : { state: "TASK_STATE_WORKING" as TaskState };
		return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { task: { id: taskId, contextId, status: state } } });
	}

	const enc = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (const [i, ev] of script.entries()) {
				if (i > 0 && delay > 0) await new Promise((r) => setTimeout(r, delay));
				controller.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: ev })}\n\n`));
			}
			controller.close();
		},
	});
	return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

function summarise(text: string): string {
	const sentences = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/).filter(Boolean);
	if (sentences.length === 0) return "Nothing to summarise.";
	return sentences.slice(0, 3).map((s) => `- ${s}`).join("\n");
}
