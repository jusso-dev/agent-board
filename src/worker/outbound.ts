// Queue consumer for outbound calls to remote A2A agents, so retries and slow streams never block the board.
import { boardStub } from "./stubs.ts";
import { cancelTask, fetchAgentCard, jsonRpcUrl, sendStreamingMessage, type Transport } from "./a2a/client.ts";
import { handleDemoAgent } from "./a2a/demo-agent.ts";
import type { Message } from "./a2a/types.ts";
import { log } from "./lib/log.ts";
import { assertSafeUrl, SsrfError } from "./lib/ssrf.ts";
import { getAgent, setAgentStatus, recordUsage, checkBudget } from "./registry.ts";
import type { AgentRecord } from "../shared/types.ts";

export type OutboundMessage =
	| { type: "a2a_send"; board_id: string; run_id: string; task_id: string; agent_id: string; reply?: string }
	| { type: "a2a_cancel"; board_id: string; run_id: string; agent_id: string; a2a_task_id: string };

const LOOPBACK_ORIGIN = "https://loopback.agent-board";

/** Loopback agents (the bundled demo) are served in-process; everything else goes through the SSRF guard. */
export function transportFor(env: Env, agent: AgentRecord, opts: { demoDelayMs?: number } = {}): Transport {
	if (agent.transport === "loopback") {
		return (req) => {
			const u = new URL(req.url);
			return handleDemoAgent(new Request(`${LOOPBACK_ORIGIN}${u.pathname}${u.search}`, req), { stepDelayMs: opts.demoDelayMs });
		};
	}
	const allowlist = env.A2A_ALLOWED_HOSTS.split(",").map((s) => s.trim()).filter(Boolean);
	const devPrivate = env.DEV_AUTH === "1" ? ["localhost", "127.0.0.1"] : [];
	return async (req) => {
		await assertSafeUrl(req.url, { allowlist, allowPrivateHosts: devPrivate });
		return fetch(req, { redirect: "manual" });
	};
}

export function cardUrlFor(agent: AgentRecord): string {
	if (!agent.card_url) throw new Error("agent has no card URL");
	return agent.card_url.startsWith("loopback:") ? `${LOOPBACK_ORIGIN}${agent.card_url.slice("loopback:".length)}` : agent.card_url;
}

export async function processOutbound(env: Env, msg: OutboundMessage, opts: { demoDelayMs?: number } = {}): Promise<void> {
	const board = boardStub(env, msg.board_id);
	const agent = await getAgent(env, msg.agent_id);
	const ctx = { board_id: msg.board_id, run_id: msg.run_id, agent_id: msg.agent_id };
	if (!agent) {
		if (msg.type === "a2a_send") await board.failRun(msg.run_id, "remote agent is not registered");
		return;
	}
	const transport = transportFor(env, agent, opts);

	if (msg.type === "a2a_cancel") {
		try {
			const { card } = await fetchAgentCard(cardUrlFor(agent), transport);
			await cancelTask(jsonRpcUrl(card), msg.a2a_task_id, transport);
			log("info", "a2a.cancel_sent", ctx);
		} catch (err) {
			log("warn", "a2a.cancel_failed", { ...ctx, error: (err as Error).message });
		}
		return;
	}

	const state = await board.runActive(msg.run_id);
	if (!state.active || !state.task) return;
	if (agent.status !== "active") {
		await board.failRun(msg.run_id, `remote agent is ${agent.status}`);
		return;
	}
	const budget = await checkBudget(env, agent);
	if (!budget.ok) {
		await board.failRun(msg.run_id, budget.reason);
		return;
	}

	try {
		const { card, hash } = await fetchAgentCard(cardUrlFor(agent), transport);
		// Card pinning: a changed card needs an admin to re-approve the agent.
		if (agent.card_hash && agent.card_hash !== hash) {
			await setAgentStatus(env, agent.id, "needs_review");
			log("warn", "alert.agent_card_changed", { ...ctx, pinned: agent.card_hash, got: hash });
			await board.failRun(msg.run_id, "remote agent card changed since it was approved; it needs re-approval");
			return;
		}
		if (!agent.card_hash) await env.DB.prepare("UPDATE agents SET card_hash = ? WHERE id = ?").bind(hash, agent.id).run();
		await env.CACHE.put(`card:${agent.id}`, JSON.stringify(card), { expirationTtl: 300 });

		const t = state.task;
		const message: Message = msg.reply
			? { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: msg.reply }], taskId: t.a2a_task_id ?? undefined, contextId: t.context_id ?? undefined }
			: {
					messageId: crypto.randomUUID(),
					role: "ROLE_USER",
					// Task content goes out as data, with board ids as metadata. No secrets are ever included.
					parts: [{ text: `${t.title}\n\n${t.body}`.trim() }],
					metadata: { board_task_id: t.id, labels: t.labels },
				};
		await board.runUpdate(msg.run_id, "update", { text: msg.reply ? "Sent reply to remote agent" : `Sent task to ${card.name}` });
		await recordUsage(env, agent.id, { tokens: 0, cost_usd: 0, requests: 1 });

		for await (const ev of sendStreamingMessage(jsonRpcUrl(card), message, transport)) {
			const { terminal } = await board.applyA2AEvent(msg.run_id, ev);
			if (terminal) return;
			const still = await board.runActive(msg.run_id);
			if (!still.active) return;
		}
	} catch (err) {
		const reason = err instanceof SsrfError ? `outbound call blocked: ${err.message}` : `remote agent error: ${(err as Error).message}`;
		log("warn", "a2a.send_failed", { ...ctx, error: reason });
		await board.failRun(msg.run_id, reason);
	}
}
