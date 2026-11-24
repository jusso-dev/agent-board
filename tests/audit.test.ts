import { describe, expect, it } from "vitest";
import { buildEntry, verifyChain, GENESIS_HASH, type AuditEntry } from "../src/worker/lib/audit.ts";
import { canonicalJson } from "../src/worker/lib/canonical.ts";

function chain(n: number): AuditEntry[] {
	const out: AuditEntry[] = [];
	for (let i = 0; i < n; i++) {
		const prev = out[out.length - 1] ?? null;
		out.push(buildEntry(prev, { ts: 1000 + i, actor: "user:a@example.com", action: "task.move", target: `task:${i}`, payload: { i } }));
	}
	return out;
}

describe("canonicalJson", () => {
	it("sorts keys and drops undefined", () => {
		expect(canonicalJson({ b: 1, a: { d: [1, undefined], c: undefined } })).toBe('{"a":{"d":[1,null]},"b":1}');
	});
});

describe("audit chain", () => {
	it("starts at genesis and links entries", () => {
		const c = chain(3);
		expect(c[0]!.prev_hash).toBe(GENESIS_HASH);
		expect(c[1]!.prev_hash).toBe(c[0]!.hash);
		expect(verifyChain(c)).toMatchObject({ ok: true, checked: 3, head: c[2]!.hash });
	});

	it("reports the first altered row", () => {
		const c = chain(5);
		c[2] = { ...c[2]!, actor: "user:mallory@example.com" };
		expect(verifyChain(c)).toMatchObject({ ok: false, firstBroken: { seq: 3, reason: "hash does not match entry contents" } });
	});

	it("detects a deleted row", () => {
		const c = chain(4);
		c.splice(1, 1);
		expect(verifyChain(c).firstBroken?.seq).toBe(3);
	});

	it("detects a rewritten row whose hash was recomputed", () => {
		const c = chain(4);
		const forged = buildEntry({ seq: 1, hash: c[0]!.hash }, { ts: 1, actor: "x", action: "y", target: "z", payload: {} });
		c[1] = forged;
		expect(verifyChain(c)).toMatchObject({ ok: false, firstBroken: { seq: 3, reason: "prev_hash does not match previous entry" } });
	});

	it("verifies an archived slice from its starting hash", () => {
		const c = chain(6);
		const slice = c.slice(3);
		expect(verifyChain(slice, { seq: 3, hash: c[2]!.hash }).ok).toBe(true);
	});
});
