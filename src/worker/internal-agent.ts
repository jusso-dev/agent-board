import { Agent } from "agents";
import { log } from "./lib/log.ts";

export interface RunParams {
	board_id: string;
	task_id: string;
	run_id: string;
	agent_id: string;
	requested_by: string;
}

/**
 * One Agents SDK instance per internal agent id. It starts a durable Workflow per run;
 * the Workflow does the work and reports back to the BoardDO.
 */
export class InternalAgent extends Agent<Env> {
	async startRun(params: RunParams): Promise<string> {
		// The run id doubles as the Workflow instance id, so the BoardDO can reach it directly.
		return this.runWorkflow("RUN_WORKFLOW", params, { id: params.run_id, agentBinding: "INTERNAL_AGENT", metadata: { board_id: params.board_id, task_id: params.task_id } });
	}

	async onWorkflowError(workflowName: string, workflowId: string, error: string): Promise<void> {
		log("warn", "workflow.error", { agent_id: this.name, run_id: workflowId, workflow: workflowName, error });
	}

	async onWorkflowComplete(workflowName: string, workflowId: string): Promise<void> {
		log("info", "workflow.complete", { agent_id: this.name, run_id: workflowId, workflow: workflowName });
	}
}
