import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import { boardStub } from "./stubs.ts";
import { NonRetryableError } from "cloudflare:workflows";
import type { InternalAgent, RunParams } from "./internal-agent.ts";
import { evaluate, toolByName, type PolicyDecision } from "./lib/policy.ts";
import { log } from "./lib/log.ts";
import { agentKilled, checkBudget, getAgent, getPolicy, recordUsage } from "./registry.ts";
import { planTask, type Plan } from "./model.ts";
import { actionHash, type ToolAction } from "./board-do.ts";
import { assertSafeUrl, SsrfError } from "./lib/ssrf.ts";

/**
 * One instance per run. Steps are durable; a waiting approval costs nothing while parked.
 * Every step re-checks the board (kill switch, run still active, lease renew) and the agent (kill switch, budget).
 */
export class RunWorkflow extends AgentWorkflow<InternalAgent, RunParams> {
	async run(event: AgentWorkflowEvent<RunParams>, step: AgentWorkflowStep): Promise<unknown> {
		const p = event.payload;
		const board = boardStub(this.env, p.board_id);
		const ctx = { board_id: p.board_id, task_id: p.task_id, run_id: p.run_id, agent_id: p.agent_id };
		const span = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
			const t0 = Date.now();
			try {
				return await fn();
			} finally {
				log("info", "span", { ...ctx, span: name, duration_ms: Date.now() - t0 });
			}
		};

		const guard = async (stepName: string): Promise<void> => {
			const ok = await step.do(`guard:${stepName}`, async () => {
				const state = await board.runActive(p.run_id);
				if (!state.active) return { stop: state.reason ?? "run stopped" };
				if (await agentKilled(this.env, p.agent_id)) return { stop: `agent ${p.agent_id} is disabled` };
				return { stop: null };
			});
			if (ok.stop) throw new NonRetryableError(ok.stop, "RunStopped");
		};

		try {
			await guard("start");
			const task = await step.do("load-task", async () => {
				const s = await board.runActive(p.run_id);
				return { title: s.task!.title, body: s.task!.body };
			});

			const plan = (await step.do("plan", { retries: { limit: 2, delay: "2 seconds", backoff: "exponential" } }, async () =>
				span("model.plan", async () => {
					const agent = await getAgent(this.env, p.agent_id);
					if (!agent) throw new NonRetryableError("agent not registered");
					const budget = await checkBudget(this.env, agent);
					if (!budget.ok) throw new NonRetryableError(budget.reason, "BudgetExceeded");
					const result = await planTask(this.env, task);
					await recordUsage(this.env, p.agent_id, { tokens: result.tokens, cost_usd: result.cost_usd, requests: 1 });
					await board.runUpdate(p.run_id, "update", { text: result.summary }, { tokens: result.tokens, cost: result.cost_usd });
					return JSON.parse(JSON.stringify(result)) as Record<string, never>;
				}),
			)) as unknown as Plan;

			const policy = await step.do("load-policy", async () => getPolicy(this.env));
			const notes: { name: string; media_type: string; text: string }[] = [];

			for (const [i, planned] of plan.steps.entries()) {
				await guard(`tool-${i}`);
				const tool = toolByName(planned.tool);
				if (!tool) {
					await step.do(`unknown-tool-${i}`, async () => board.runUpdate(p.run_id, "update", { text: `Skipped unknown tool ${planned.tool}` }));
					continue;
				}
				const action: ToolAction = { tool: tool.name, args: planned.args, tags: tool.tags };
				const decision: PolicyDecision = await step.do(`policy-${i}`, async () => {
					const agent = await getAgent(this.env, p.agent_id);
					return evaluate(policy, tool, agent?.scopes.tool_tags ?? []);
				});

				if (decision.effect === "deny") {
					throw new NonRetryableError(`policy denied ${tool.name}: ${decision.reason}`, "PolicyDenied");
				}
				if (decision.effect === "require_approval") {
					const approval = await step.do(`request-approval-${i}`, async () =>
						board.requestApproval(p.run_id, action, decision.risk, decision.approvers, decision.expires_in),
					);
					const granted = await span("approval.wait", () =>
						this.waitForApproval<{ approval_id: string; action_hash: string }>(step, {
							stepName: `wait-approval-${i}`,
							timeout: `${decision.expires_in} seconds`,
						}),
					);
					// The approval is bound to this run and this exact action.
					if (granted?.approval_id !== approval.id || granted.action_hash !== actionHash(p.run_id, action))
						throw new NonRetryableError("approval does not match the requested action", "ApprovalMismatch");
					await step.do(`approval-resolved-${i}`, async () => board.approvalResolved(p.run_id));
				}

				const output = await step.do(`tool-${i}:${tool.name}`, async () =>
					span(`tool.${tool.name}`, async () => {
						const agent = await getAgent(this.env, p.agent_id);
						if (!agent) throw new NonRetryableError("agent not registered");
						const budget = await checkBudget(this.env, agent);
						if (!budget.ok) throw new NonRetryableError(budget.reason, "BudgetExceeded");
						const out = await executeTool(this.env, action);
						await recordUsage(this.env, p.agent_id, { tokens: 0, cost_usd: 0, requests: 1 });
						await board.runUpdate(p.run_id, "tool_call", { tool: tool.name, tags: tool.tags, args: action.args, result: out.summary });
						return out;
					}),
				);
				if (output.note) notes.push(output.note);
			}

			await step.do("complete", async () => board.completeRun(p.run_id, plan.summary, notes));
			await step.reportComplete({ steps: plan.steps.length });
			return { ok: true };
		} catch (err) {
			const reason = (err as Error).message || String(err);
			log("warn", "run.failed", { ...ctx, error: reason });
			await step.do("fail", async () => board.failRun(p.run_id, reason));
			return { ok: false, reason };
		}
	}
}

/**
 * The tool boundary. Credentials would be injected here from Worker secrets, never handed to the model.
 * This MVP ships safe stand-ins: write_note stores an artifact, the others record what they would do.
 */
async function executeTool(env: Env, action: ToolAction): Promise<{ summary: string; note?: { name: string; media_type: string; text: string } }> {
	switch (action.tool) {
		case "write_note": {
			const name = typeof action.args.name === "string" ? action.args.name : "note.md";
			const text = typeof action.args.markdown === "string" ? action.args.markdown : JSON.stringify(action.args);
			return { summary: `wrote ${name} (${text.length} chars)`, note: { name, media_type: "text/markdown", text } };
		}
		case "http_post": {
			const url = String(action.args.url ?? "");
			try {
				await assertSafeUrl(url, { allowlist: ["*"] });
			} catch (err) {
				if (err instanceof SsrfError) throw new NonRetryableError(`http_post blocked: ${err.message}`, "SsrfBlocked");
				throw err;
			}
			return { summary: `would POST to ${url} (dry run)` };
		}
		case "send_email":
			return { summary: `would email ${String(action.args.to ?? "")} (dry run)` };
		case "deploy":
			return { summary: `would deploy ${String(action.args.service ?? "")} to ${String(action.args.environment ?? "")} (dry run)` };
		case "purchase":
			return { summary: `would spend $${String(action.args.amount_usd ?? "?")} with ${String(action.args.vendor ?? "")} (dry run)` };
		default:
			throw new NonRetryableError(`no executor for ${action.tool}`);
	}
}
