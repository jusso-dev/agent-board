import { describe, expect, it } from "vitest";
import { columnForState, stateForColumn } from "../src/worker/a2a/types.ts";
import { sendStreamingMessage, fetchAgentCard, sseData } from "../src/worker/a2a/client.ts";
import { handleDemoAgent } from "../src/worker/a2a/demo-agent.ts";
import { parsePlan, mockPlan } from "../src/worker/model.ts";

const transport = (req: Request) => handleDemoAgent(req, { stepDelayMs: 0 });

describe("A2A state mapping", () => {
	it("maps remote states to board columns", () => {
		expect(columnForState("TASK_STATE_SUBMITTED")).toBe("working");
		expect(columnForState("TASK_STATE_WORKING")).toBe("working");
		expect(columnForState("TASK_STATE_INPUT_REQUIRED")).toBe("needs_input");
		expect(columnForState("TASK_STATE_AUTH_REQUIRED")).toBe("needs_input");
		expect(columnForState("TASK_STATE_COMPLETED")).toBe("review");
		expect(columnForState("TASK_STATE_REJECTED")).toBe("failed");
		expect(columnForState("TASK_STATE_CANCELED")).toBe("failed");
	});
	it("only Done is terminal-complete when the board acts as an agent", () => {
		expect(stateForColumn("review")).toBe("TASK_STATE_WORKING");
		expect(stateForColumn("done")).toBe("TASK_STATE_COMPLETED");
		expect(stateForColumn("failed")).toBe("TASK_STATE_FAILED");
	});
});

describe("A2A client against the demo agent", () => {
	const base = "https://demo.test/demo-agent";
	it("fetches and hashes the agent card", async () => {
		const { card, hash } = await fetchAgentCard(`${base}/.well-known/agent-card.json`, transport);
		expect(card.supportedInterfaces[0]).toMatchObject({ protocolBinding: "JSONRPC", protocolVersion: "1.0" });
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
	});
	it("streams a task to completion with an artifact", async () => {
		const events = [];
		for await (const ev of sendStreamingMessage(`${base}/a2a`, { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Summarise this. It is short." }] }, transport)) events.push(ev);
		expect("task" in events[0]!).toBe(true);
		expect(events.some((e) => "artifactUpdate" in e)).toBe(true);
		const last = events[events.length - 1]!;
		expect("statusUpdate" in last && last.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
	});
	it("asks for input when told to", async () => {
		const states = [];
		for await (const ev of sendStreamingMessage(`${base}/a2a`, { messageId: "m2", role: "ROLE_USER", parts: [{ text: "ask me something" }] }, transport))
			if ("statusUpdate" in ev) states.push(ev.statusUpdate.status.state);
		expect(states[states.length - 1]).toBe("TASK_STATE_INPUT_REQUIRED");
	});
	it("rejects old protocol versions", async () => {
		const res = await handleDemoAgent(new Request(`${base}/a2a`, { method: "POST", headers: { "A2A-Version": "0.3" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: {} }) }));
		expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32009);
	});
});

describe("sse parser", () => {
	it("joins multi-line data and handles CRLF", async () => {
		const body = new Response("data: {\"a\":\r\ndata: 1}\r\n\r\ndata: {\"b\":2}\n\n").body!;
		const out = [];
		for await (const d of sseData(body)) out.push(JSON.parse(d));
		expect(out).toEqual([{ a: 1 }, { b: 2 }]);
	});
});

describe("model plan parsing", () => {
	it("extracts JSON from a chatty reply", () => {
		expect(parsePlan('Sure! {"summary":"x","steps":[{"tool":"write_note","args":{"markdown":"hi"}}]} done')?.steps).toHaveLength(1);
	});
	it("mock planner gates risky words", () => {
		expect(mockPlan({ title: "Deploy and email", body: "" }).steps.map((s) => s.tool)).toEqual(["deploy", "send_email", "write_note"]);
	});
});
