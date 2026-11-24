# Agent Board

A Kanban board where people, internal agents and remote [A2A](https://a2a-protocol.org/latest/specification/) agents share work. It runs on Cloudflare Workers and Durable Objects, with approvals, audit and observability built in from the start.

- **Leases, not locks.** Agents claim a task with a lease and renew it while they work. If an agent crashes, a Durable Object alarm puts the task back in Ready.
- **Policy gates, not model judgement.** Any tool tagged `external_write`, `email`, `deploy` or `spend` stops in a Workflow until a person approves it. Deploy and spend are high risk and need two approvers. Whoever started the run can't approve it.
- **Hash-chained audit.** Every change writes an audit row in the same transaction. Each row hashes the previous one, so edits and deletions are detectable. Rows are archived nightly to a locked R2 bucket with a signed checkpoint.
- **Kill switches.** One per board and one per agent. They stop new claims and cancel open runs, including remote A2A tasks.
- **A2A both ways.** The board calls remote agents over JSON-RPC with SSE streaming. It also publishes its own Agent Card and accepts `SendMessage` to create tasks.

This is the MVP phase of the plan: one Worker, one internal agent, one remote A2A agent and one approval policy. See [Roadmap](#roadmap) for what comes next.

## Architecture

```mermaid
flowchart TD
  U[People] --> A[Cloudflare Access]
  X[External A2A clients] --> A
  A --> W[Board Worker: UI, REST, A2A JSON-RPC, Agent Card]
  W --> B[(BoardDO per board: tasks, leases, runs, approvals, audit chain, WebSockets)]
  B -->|start run| IA[InternalAgent: Agents SDK]
  IA --> R[RunWorkflow: steps + waitForApproval]
  R --> G[Workers AI via AI Gateway]
  B -->|remote agent| Q[Queue: outbound A2A]
  Q --> RA[Remote A2A agents]
  B --> D[(D1: board index, agent registry, policies, usage)]
  B --> K[(KV: kill flags, cached Agent Cards)]
  B --> S[(R2: artifacts, locked audit archive)]
  W -.-> O[Workers Logs, traces, Logpush]
```

Every write for a board goes through its `BoardDO`, so leases, approvals and the hash chain are serialised without extra locking. Long-running or waiting work happens in a Workflow instance per run, which reports back to the BoardDO. Calls to remote agents go through a Queue, so retries and slow streams never block the board.

| Path | What it is |
| --- | --- |
| [`src/worker/board-do.ts`](src/worker/board-do.ts) | BoardDO: tasks, leases, runs, approvals, audit chain, WebSockets, alarms |
| [`src/worker/run-workflow.ts`](src/worker/run-workflow.ts) | Durable run: plan, policy check, approval wait, tool calls |
| [`src/worker/internal-agent.ts`](src/worker/internal-agent.ts) | Agents SDK agent that starts runs |
| [`src/worker/outbound.ts`](src/worker/outbound.ts) | Queue consumer for remote A2A agents: card pinning, SSRF guard, streaming |
| [`src/worker/a2a/`](src/worker/a2a) | A2A 1.0 types, client, the board's own A2A endpoint, a bundled demo agent |
| [`src/worker/lib/`](src/worker/lib) | Audit chain, policy engine, RBAC, Access JWT auth, SSRF guard, logging |
| [`src/web/`](src/web) | React UI: board, task drawer, approvals, agents, audit |
| [`migrations/`](migrations) | D1 schema and seed data |

## Columns and A2A states

| Column | Set by | A2A state |
| --- | --- | --- |
| Backlog, Ready | people | none yet |
| Working | a claim or a run | `SUBMITTED`, `WORKING` |
| Needs input | the remote agent | `INPUT_REQUIRED`, `AUTH_REQUIRED` |
| Awaiting approval | policy | `WORKING` (held in a Workflow) |
| Review | the agent finishing | `COMPLETED` |
| Done | a person accepting | `COMPLETED` |
| Failed | errors, rejections, kill switch | `FAILED`, `REJECTED`, `CANCELED` |

People can drag between Backlog, Ready, Review, Done and Failed. The other columns are driven by runs. Replying to a task in Needs input sends the reply to the remote agent and resumes the run.

## Run it locally

Needs Node 22+ and pnpm.

```sh
pnpm install
cp .dev.vars.example .dev.vars
pnpm dev
```

Open the URL Vite prints. Local dev has no Cloudflare login and no Access in front. You pick who you are from the **Signed in as** menu. Each new board gets demo members: `approver@`, `approver2@`, `dev@` (contributor) and `viewer@example.com`. The internal agent uses a deterministic mock model, so runs repeat exactly without credentials. The D1 schema applies itself on first request.

Things to try:

1. Add a task "Summarise the outage" and hand it to **Coder**. It plans, writes a note and lands in Review.
2. Add a task "Email the team" and hand it to Coder. It stops in Awaiting approval. Switch to `approver@example.com` to approve or reject it.
3. Add "Deploy the api". It needs two approvers.
4. Add "Summarise this, ask a question first" and hand it to **Demo remote agent (A2A)**. It moves to Needs input; reply in the drawer and it completes.
5. Press **Stop all agents** while something is running.
6. Open **Audit**, verify the chain, press **Tamper with row 2 (dev)**, and verify again.

## Tests

```sh
pnpm test        # unit tests: audit chain, policy, RBAC, SSRF guard, A2A client and mapping
pnpm dev         # then, in another shell:
BASE=http://localhost:5173 pnpm smoke   # 28 end-to-end checks against the real local runtime
```

`pnpm smoke` walks through every MVP acceptance criterion: claim, renew, update and complete over the agent API; live WebSocket updates; viewer blocked from moving tasks; gated, rejected, approved and two-person approvals; a remote A2A task moving through Needs input to Review; the kill switch cancelling runs within 10 seconds; and audit verify finding an altered row.

## Agent API

Agents authenticate with a Cloudflare Access service token. The board maps the token's client id to a registered agent through the `service_tokens` table. In local dev, send `X-Dev-Agent: <agent id>` instead.

```sh
POST /api/boards/:id/claim                {"lease_s": 300}              # 200 with a task, or 204 if nothing is ready
POST /api/boards/:id/tasks/:tid/renew     {"lease_s": 300}
POST /api/boards/:id/tasks/:tid/update    {"text": "halfway"}
POST /api/boards/:id/tasks/:tid/complete  {"result": "done", "artifacts": [{"name": "out.md", "media_type": "text/markdown", "text": "..."}]}
POST /api/boards/:id/tasks/:tid/fail      {"reason": "..."}
```

The board is an A2A agent too:

```sh
GET  /.well-known/agent-card.json
POST /a2a   {"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"m1","role":"ROLE_USER","parts":[{"text":"Title\nDetails"}],"metadata":{"boardId":"b_..."}}}}
```

Send `A2A-Version: 1.0` with each request. `GetTask` and `CancelTask` take `{id, boardId}`.

## Deploy

1. Create the resources and set the secret (or let `cf deploy` provision bindings without ids):
   ```sh
   cf workers secrets update   # AUDIT_SIGNING_KEY: a long random value for signing audit checkpoints
   ```
2. In [`cloudflare.config.ts`](cloudflare.config.ts), set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_EMAILS` and `A2A_ALLOWED_HOSTS` for production.
3. Put a Cloudflare Access application in front of the Worker's hostname. Leave `/.well-known/agent-card.json` and `/demo-agent/*` public, or drop the demo agent from the seed data.
4. Set a bucket lock rule on the audit bucket for your retention period, for example `cf r2 buckets locks update`.
5. `cf deploy --mode production`.

Production uses Workers AI through AI Gateway (`AI_GATEWAY_ID`) for the internal agent's planning step. Workers Logs and traces are on in the config. Use Logpush or OpenTelemetry export to send them to your SIEM, since Workers Logs keeps 7 days.

### Data residency

Durable Objects, D1 and R2 offer only `eu` and `fedramp` jurisdictions. For Australian customers this build records `oc-hint` on each board; location hints are best effort, not a guarantee. If guaranteed in-country storage is a hard requirement, these products can't meet it today.

## Security notes

- Task text is treated as data. Tools are gated by tags and policy, never by what the model says about them.
- Approvals come only from an authenticated person with the approver or owner role. Each approval is bound to the run and a hash of the exact action, is single-use, and expires.
- Remote Agent Cards are fetched, hashed and pinned. A changed card blocks the agent until an admin re-approves it.
- Outbound calls to remote agents and `http_post` go through an SSRF guard. It blocks private, loopback, link-local and CGNAT ranges, resolves names over DoH and checks every answer, and enforces a host allowlist.
- Tool executors are where credentials are injected. Agents never see them. In this MVP, every tool except `write_note` is a dry run.
- Log lines redact keys that look like secrets. Every line carries `board_id`, `task_id`, `run_id` and `agent_id` where they apply.

## Roadmap

**Hardening:** RBAC mapped from IdP groups (the BoardDO already accepts `group:` principals), policy editing with versioned rules, approval escalation, OpenTelemetry spans per run, Analytics Engine cost metrics, Logpush to the SIEM, Secrets Store, per-board retention.

**A2A ecosystem:** JWS verification of signed Agent Cards, push notification configs, the extended Agent Card, the HTTP+JSON binding, task dependencies with fan-out (`depends_on` is already enforced on claim), and optional Slack or GitHub sync.

## License

MIT
