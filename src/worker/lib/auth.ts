import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { HttpError } from "./rbac.ts";

export interface Principal {
	/** "user:<email>" or "agent:<id>" */
	actor: string;
	kind: "user" | "agent";
	email?: string;
	agentId?: string;
	groups: string[];
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Every request must carry a valid Cloudflare Access JWT (Cf-Access-Jwt-Assertion).
 * People sign in through the IdP; agents use Access service tokens, which produce a JWT with
 * `common_name` set to the service token client id. Service tokens are mapped to registered agents
 * by that client id.
 *
 * With DEV_AUTH=1 (local only) the X-Dev-User or X-Dev-Agent header stands in for the JWT.
 */
export async function authenticate(req: Request, env: Env): Promise<Principal> {
	if (env.DEV_AUTH === "1") {
		const agent = req.headers.get("x-dev-agent") ?? new URL(req.url).searchParams.get("dev_agent");
		if (agent) return { actor: `agent:${agent}`, kind: "agent", agentId: agent, groups: [] };
		const user = req.headers.get("x-dev-user") ?? new URL(req.url).searchParams.get("dev_user") ?? "owner@example.com";
		return { actor: `user:${user.toLowerCase()}`, kind: "user", email: user.toLowerCase(), groups: [] };
	}
	if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) throw new HttpError(500, "Access is not configured");
	const token = req.headers.get("cf-access-jwt-assertion") ?? cookie(req, "CF_Authorization");
	if (!token) throw new HttpError(401, "missing Access JWT");
	const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
	let jwks = jwksCache.get(issuer);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
		jwksCache.set(issuer, jwks);
	}
	let payload: JWTPayload & { email?: string; common_name?: string; groups?: string[] };
	try {
		({ payload } = await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD }));
	} catch {
		throw new HttpError(401, "invalid Access JWT");
	}
	if (payload.email) {
		const email = payload.email.toLowerCase();
		return { actor: `user:${email}`, kind: "user", email, groups: Array.isArray(payload.groups) ? payload.groups : [] };
	}
	if (payload.common_name) {
		const row = await env.DB.prepare("SELECT agent_id FROM service_tokens WHERE client_id = ?").bind(payload.common_name).first<{ agent_id: string }>();
		if (!row) throw new HttpError(403, "service token is not mapped to an agent");
		return { actor: `agent:${row.agent_id}`, kind: "agent", agentId: row.agent_id, groups: [] };
	}
	throw new HttpError(401, "Access JWT has no identity");
}

function cookie(req: Request, name: string): string | null {
	const header = req.headers.get("cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) return v.join("=");
	}
	return null;
}
