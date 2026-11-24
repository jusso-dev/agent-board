import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

const NAME = "agent-board";

export default defineConfig(({ mode }) => {
	const dev = mode !== "production";
	return {
		worker: {
			name: NAME,
			compatibilityDate: "2026-09-25",
			compatibilityFlags: ["nodejs_compat"],
			entrypoint,
			exports: {
				BoardDO: exports.durableObject({ storage: "sqlite" }),
				InternalAgent: exports.durableObject({ storage: "sqlite" }),
				RunWorkflow: exports.workflow({ name: "agent-board-run" }),
			},
			env: {
				BOARD: bindings.durableObject({ worker: NAME, exportName: "BoardDO" }),
				INTERNAL_AGENT: bindings.durableObject({ worker: NAME, exportName: "InternalAgent" }),
				RUN_WORKFLOW: bindings.workflow({ name: "agent-board-run", worker: NAME, exportName: "RunWorkflow" }),
				DB: bindings.d1({ name: "agent-board" }),
				CACHE: bindings.kv(),
				ARTIFACTS: bindings.r2({ name: "agent-board-artifacts" }),
				AUDIT_ARCHIVE: bindings.r2({ name: "agent-board-audit" }),
				OUTBOUND: bindings.queue({ name: "agent-board-outbound" }),
				// Workers AI always runs remotely, so local dev uses the mock model and leaves it unbound.
				...(dev ? {} : { AI: bindings.ai() }),
				// "mock" gives a deterministic model for local dev and tests.
				MODEL_PROVIDER: bindings.text(dev ? "mock" : "workers-ai"),
				MODEL_ID: bindings.text("@cf/meta/llama-3.3-70b-instruct-fp8-fast"),
				AI_GATEWAY_ID: bindings.text("default"),
				// Empty in dev: requests use X-Dev-User / X-Dev-Agent headers instead of an Access JWT.
				ACCESS_TEAM_DOMAIN: bindings.text(dev ? "" : "your-team.cloudflareaccess.com"),
				ACCESS_AUD: bindings.text(dev ? "" : "replace-with-access-application-aud"),
				DEV_AUTH: bindings.text(dev ? "1" : "0"),
				// Hosts remote A2A agents may live on. Comma separated. "*" allows any public host.
				A2A_ALLOWED_HOSTS: bindings.text(dev ? "localhost,127.0.0.1" : ""),
				// Registry admins (register/disable agents, archive audit).
				ADMIN_EMAILS: bindings.text(dev ? "owner@example.com" : ""),
				AUDIT_SIGNING_KEY: bindings.secret(),
			},
			triggers: [
				triggers.queue({ name: "agent-board-outbound", maxBatchSize: 5, maxRetries: 3 }),
				// Nightly audit archive to R2 (14:00 UTC is midnight AEST).
				triggers.scheduled({ schedule: "0 14 * * *" }),
			],
			assets: {
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/api/*", "/ws/*", "/demo-agent/*", "/.well-known/*"],
			},
			observability: {
				enabled: true,
				logs: { enabled: true, invocationLogs: true },
				traces: { enabled: true },
			},
		},
	};
});
