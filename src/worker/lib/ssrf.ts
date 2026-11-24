/**
 * Outbound URL checks for remote agents and webhooks. The A2A spec asks agents to block
 * private ranges, localhost and link-local to prevent SSRF.
 *
 * Literal IP hosts are checked here. For DNS names we resolve over DoH and check every answer,
 * since a public name can point at a private address.
 */

export class SsrfError extends Error {}

export function isPrivateIPv4(ip: string): boolean {
	const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!m) return false;
	const [a, b] = [Number(m[1]), Number(m[2])];
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) || // CGNAT
		(a === 169 && b === 254) || // link-local, cloud metadata
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 192 && b === 0) ||
		(a === 198 && (b === 18 || b === 19)) ||
		a >= 224 // multicast and reserved
	);
}

export function isPrivateIPv6(ip: string): boolean {
	const h = ip.toLowerCase().replace(/^\[|\]$/g, "");
	if (h === "::" || h === "::1") return true;
	if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true; // link-local
	if (h.startsWith("fc") || h.startsWith("fd")) return true; // unique local
	if (h.startsWith("ff")) return true; // multicast
	const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped) return isPrivateIPv4(mapped[1]!);
	return false;
}

function isIpLiteral(host: string): boolean {
	return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
}

export function hostAllowed(host: string, allowlist: string[]): boolean {
	if (allowlist.includes("*")) return true;
	return allowlist.some((entry) => entry === host || (entry.startsWith("*.") && host.endsWith(entry.slice(1))));
}

/**
 * Throws SsrfError if the URL may not be fetched. `allowPrivate` lists hosts that are explicitly
 * trusted even though they are private (local dev only).
 */
export async function assertSafeUrl(
	raw: string,
	opts: { allowlist: string[]; allowPrivateHosts?: string[]; resolve?: (host: string) => Promise<string[]> },
): Promise<URL> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new SsrfError("invalid URL");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new SsrfError(`scheme ${url.protocol} not allowed`);
	if (url.username || url.password) throw new SsrfError("credentials in URL not allowed");
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!hostAllowed(host, opts.allowlist)) throw new SsrfError(`host ${host} is not on the outbound allowlist`);
	const trustedPrivate = opts.allowPrivateHosts?.includes(host) ?? false;
	if (trustedPrivate) return url;
	if (url.protocol !== "https:") throw new SsrfError("https required");
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))
		throw new SsrfError("local hostnames are blocked");
	if (isIpLiteral(host)) {
		if (isPrivateIPv4(host) || isPrivateIPv6(host)) throw new SsrfError(`private address ${host} is blocked`);
		return url;
	}
	const resolve = opts.resolve ?? resolveDoh;
	const addrs = await resolve(host);
	if (addrs.length === 0) throw new SsrfError(`could not resolve ${host}`);
	for (const a of addrs) if (isPrivateIPv4(a) || isPrivateIPv6(a)) throw new SsrfError(`${host} resolves to private address ${a}`);
	return url;
}

async function resolveDoh(host: string): Promise<string[]> {
	const out: string[] = [];
	for (const type of ["A", "AAAA"]) {
		const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
			headers: { accept: "application/dns-json" },
		});
		if (!res.ok) continue;
		const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
		for (const a of body.Answer ?? []) if (a.type === 1 || a.type === 28) out.push(a.data);
	}
	return out;
}
