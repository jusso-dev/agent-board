// A2A protocol 1.0 wire types (JSON-RPC binding, ProtoJSON enums, camelCase fields).
import type { Column } from "../../shared/types.ts";

export const A2A_VERSION = "1.0";

export type TaskState =
	| "TASK_STATE_UNSPECIFIED"
	| "TASK_STATE_SUBMITTED"
	| "TASK_STATE_WORKING"
	| "TASK_STATE_COMPLETED"
	| "TASK_STATE_FAILED"
	| "TASK_STATE_CANCELED"
	| "TASK_STATE_REJECTED"
	| "TASK_STATE_INPUT_REQUIRED"
	| "TASK_STATE_AUTH_REQUIRED";

export const TERMINAL_STATES: TaskState[] = ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"];

export type Role = "ROLE_USER" | "ROLE_AGENT";

export type Part =
	| { text: string; metadata?: Record<string, unknown>; mediaType?: string }
	| { data: unknown; metadata?: Record<string, unknown>; mediaType?: string }
	| { url: string; filename?: string; mediaType?: string; metadata?: Record<string, unknown> }
	| { raw: string; filename?: string; mediaType?: string; metadata?: Record<string, unknown> };

export interface Message {
	messageId: string;
	role: Role;
	parts: Part[];
	contextId?: string;
	taskId?: string;
	metadata?: Record<string, unknown>;
}

export interface TaskStatus {
	state: TaskState;
	message?: Message;
	timestamp?: string;
}

export interface Artifact {
	artifactId?: string;
	name?: string;
	description?: string;
	parts: Part[];
	metadata?: Record<string, unknown>;
}

export interface A2ATask {
	id: string;
	contextId?: string;
	status: TaskStatus;
	artifacts?: Artifact[];
	history?: Message[];
	metadata?: Record<string, unknown>;
}

export interface TaskStatusUpdateEvent {
	taskId: string;
	contextId?: string;
	status: TaskStatus;
	metadata?: Record<string, unknown>;
}

export interface TaskArtifactUpdateEvent {
	taskId: string;
	contextId?: string;
	artifact: Artifact;
	append?: boolean;
	lastChunk?: boolean;
}

/** Exactly one field is set. */
export type StreamResponse =
	| { task: A2ATask }
	| { message: Message }
	| { statusUpdate: TaskStatusUpdateEvent }
	| { artifactUpdate: TaskArtifactUpdateEvent };

export interface SendMessageRequest {
	message: Message;
	configuration?: {
		acceptedOutputModes?: string[];
		historyLength?: number;
		returnImmediately?: boolean;
	};
	metadata?: Record<string, unknown>;
}

export interface AgentSkill {
	id: string;
	name: string;
	description: string;
	tags: string[];
	examples?: string[];
	inputModes?: string[];
	outputModes?: string[];
}

export interface AgentCard {
	name: string;
	description: string;
	supportedInterfaces: { url: string; protocolBinding: "JSONRPC" | "HTTP+JSON" | "GRPC"; protocolVersion: string }[];
	provider?: { organization: string; url: string };
	version: string;
	documentationUrl?: string;
	capabilities: { streaming?: boolean; pushNotifications?: boolean; extendedAgentCard?: boolean };
	securitySchemes?: Record<string, unknown>;
	securityRequirements?: unknown[];
	defaultInputModes: string[];
	defaultOutputModes: string[];
	skills: AgentSkill[];
	signatures?: { protected: string; signature: string; header?: Record<string, unknown> }[];
}

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: string | number | null;
	method: string;
	params?: unknown;
}

export const A2A_ERRORS = {
	TaskNotFound: -32001,
	TaskNotCancelable: -32002,
	PushNotificationNotSupported: -32003,
	UnsupportedOperation: -32004,
	ContentTypeNotSupported: -32005,
	InvalidAgentResponse: -32006,
	ExtendedAgentCardNotConfigured: -32007,
	VersionNotSupported: -32009,
	ParseError: -32700,
	InvalidRequest: -32600,
	MethodNotFound: -32601,
	InvalidParams: -32602,
	Internal: -32603,
} as const;

/** Board column for a remote A2A state (plan: "A2A states to board columns"). */
export function columnForState(state: TaskState): Column {
	switch (state) {
		case "TASK_STATE_SUBMITTED":
		case "TASK_STATE_WORKING":
			return "working";
		case "TASK_STATE_INPUT_REQUIRED":
		case "TASK_STATE_AUTH_REQUIRED":
			return "needs_input";
		case "TASK_STATE_COMPLETED":
			return "review";
		case "TASK_STATE_FAILED":
		case "TASK_STATE_REJECTED":
		case "TASK_STATE_CANCELED":
			return "failed";
		default:
			return "working";
	}
}

/** A2A state that represents a board column, used when the board itself acts as an A2A agent. */
export function stateForColumn(column: Column): TaskState {
	switch (column) {
		case "backlog":
		case "ready":
			return "TASK_STATE_SUBMITTED";
		case "working":
		case "awaiting_approval":
		// Review means an agent finished but a person has not accepted it yet, so not terminal.
		case "review":
			return "TASK_STATE_WORKING";
		case "needs_input":
			return "TASK_STATE_INPUT_REQUIRED";
		case "done":
			return "TASK_STATE_COMPLETED";
		case "failed":
			return "TASK_STATE_FAILED";
	}
}

export function textOf(parts: Part[] | undefined): string {
	return (parts ?? [])
		.map((p) => ("text" in p ? p.text : "data" in p ? JSON.stringify(p.data) : "url" in p ? p.url : ""))
		.filter(Boolean)
		.join("\n");
}
