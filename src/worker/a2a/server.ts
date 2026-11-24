// The board as an A2A agent: other systems discover it and hand it work with SendMessage.
import { boardStub } from "../stubs.ts";
import type { Principal } from "../lib/auth.ts";
import { A2A_ERRORS, A2A_VERSION, stateForColumn, textOf, type A2ATask, type AgentCard, type JsonRpcRequest, type SendMessageRequest } from "./types.ts";
import type { Task } from "../../shared/types.ts";

export function boardAgentCard(origin: string): AgentCard {
	return {
		name: "Agent Board",
		description: "A Kanban board shared by people and agents. SendMessage creates a task; set message.metadata.boardId to choose the board.",
		supportedInterfaces: [{ url: `${origin}/a2a`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
		version: "0.1.0",
		capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
		securitySchemes: {
			access: { httpAuthSecurityScheme: { scheme: "bearer", bearerFormat: "JWT", description: "Cloudflare Access JWT or service token" } },
		},
		securityRequirements: [{ schemes: { access: { list: [] } } }],
		defaultInputModes: ["text/plain"],
		defaultOutputModes: ["text/plain"],
		skills: [{ id: "create-task", name: "Create task", description: "Create a task on a board for people or agents to pick up", tags: ["kanban", "tasks"] }],
	};
}

function toA2A(t: Task): A2ATask {
	return {
		id: t.id,
		contextId: t.context_id ?? t.board_id,
		status: {
			state: stateForColumn(t.column),
			timestamp: new Date(t.updated).toISOString(),
			...(t.failure_reason ? { message: { messageId: `${t.id}-status`, role: "ROLE_AGENT", parts: [{ text: t.failure_reason }] } } : {}),
		},
		metadata: { boardId: t.board_id, column: t.column },
	};
}

export async function handleBoardA2A(req: Request, env: Env, principal: Principal): Promise<Response> {
	let rpc: JsonRpcRequest;
	try {
		rpc = (await req.json()) as JsonRpcRequest;
	} catch {
		return rpcError(null, A2A_ERRORS.ParseError, "parse error");
	}
	if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string") return rpcError(rpc?.id ?? null, A2A_ERRORS.InvalidRequest, "invalid request");
	const version = req.headers.get("A2A-Version") ?? new URL(req.url).searchParams.get("A2A-Version") ?? "0.3";
	if (!version.startsWith("1.")) return rpcError(rpc.id, A2A_ERRORS.VersionNotSupported, `A2A version ${version} is not supported; use 1.0`);
	if (principal.kind !== "user") return rpcError(rpc.id, A2A_ERRORS.UnsupportedOperation, "agent callers should use the claim API");

	try {
		switch (rpc.method) {
			case "SendMessage": {
				const p = rpc.params as SendMessageRequest;
				const boardId = p?.message?.metadata?.boardId;
				if (typeof boardId !== "string") return rpcError(rpc.id, A2A_ERRORS.InvalidParams, "message.metadata.boardId is required");
				if (p.message.taskId) return rpcError(rpc.id, A2A_ERRORS.UnsupportedOperation, "follow-up messages are not supported yet; comment on the task instead");
				const text = textOf(p.message.parts);
				const [title, ...rest] = text.split("\n");
				const task = await boardStub(env, boardId).createTask(principal, { title: (title ?? "").slice(0, 200) || "Task from A2A", body: rest.join("\n").trim(), column: "ready" });
				return rpcResult(rpc.id, { task: toA2A(task) });
			}
			case "GetTask": {
				const { id, boardId } = (rpc.params ?? {}) as { id?: string; boardId?: string };
				if (!id || !boardId) return rpcError(rpc.id, A2A_ERRORS.InvalidParams, "id and boardId are required");
				const snap = await boardStub(env, boardId).snapshot(principal);
				const t = snap.tasks.find((x) => x.id === id);
				if (!t) return rpcError(rpc.id, A2A_ERRORS.TaskNotFound, "task not found");
				return rpcResult(rpc.id, toA2A(t));
			}
			case "CancelTask": {
				const { id, boardId } = (rpc.params ?? {}) as { id?: string; boardId?: string };
				if (!id || !boardId) return rpcError(rpc.id, A2A_ERRORS.InvalidParams, "id and boardId are required");
				const t = await boardStub(env, boardId).moveTask(principal, id, "failed", "canceled over A2A");
				return rpcResult(rpc.id, toA2A(t));
			}
			default:
				return rpcError(rpc.id, A2A_ERRORS.MethodNotFound, `method ${rpc.method} not supported`);
		}
	} catch (err) {
		const msg = (err as Error).message;
		if (msg.startsWith("HTTP404")) return rpcError(rpc.id, A2A_ERRORS.TaskNotFound, msg.replace(/^HTTP\d+: /, ""));
		return rpcError(rpc.id, A2A_ERRORS.Internal, msg.replace(/^HTTP\d+: /, ""));
	}
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "content-type": "application/a2a+json" } });
}

function rpcError(id: JsonRpcRequest["id"], code: number, message: string): Response {
	return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { headers: { "content-type": "application/a2a+json" } });
}
