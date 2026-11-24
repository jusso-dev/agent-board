import { canonicalJson, sha256Hex } from "./canonical.ts";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditEntry {
	seq: number;
	ts: number;
	actor: string;
	action: string;
	target: string;
	payload_hash: string;
	prev_hash: string;
	hash: string;
}

export type AuditBody = Omit<AuditEntry, "hash">;

/** hash = SHA-256(prev_hash + canonical JSON of the entry without its hash). */
export function hashEntry(body: AuditBody): string {
	return sha256Hex(body.prev_hash + canonicalJson(body));
}

export function buildEntry(
	prev: { seq: number; hash: string } | null,
	fields: { ts: number; actor: string; action: string; target: string; payload: unknown },
): AuditEntry {
	const body: AuditBody = {
		seq: (prev?.seq ?? 0) + 1,
		ts: fields.ts,
		actor: fields.actor,
		action: fields.action,
		target: fields.target,
		payload_hash: sha256Hex(canonicalJson(fields.payload ?? null)),
		prev_hash: prev?.hash ?? GENESIS_HASH,
	};
	return { ...body, hash: hashEntry(body) };
}

export interface VerifyResult {
	ok: boolean;
	checked: number;
	head: string | null;
	firstBroken?: { seq: number; reason: string };
}

/**
 * Recompute the chain. Entries must be in seq order. `startPrev` lets you verify a
 * slice (an archive batch) that continues from a known hash.
 */
export function verifyChain(entries: AuditEntry[], startPrev: { seq: number; hash: string } | null = null): VerifyResult {
	let prev = startPrev;
	for (const e of entries) {
		const expectedSeq = (prev?.seq ?? 0) + 1;
		if (e.seq !== expectedSeq) return fail(e.seq, `expected seq ${expectedSeq}`);
		const expectedPrev = prev?.hash ?? GENESIS_HASH;
		if (e.prev_hash !== expectedPrev) return fail(e.seq, "prev_hash does not match previous entry");
		const { hash, ...body } = e;
		if (hashEntry(body) !== hash) return fail(e.seq, "hash does not match entry contents");
		prev = { seq: e.seq, hash: e.hash };
	}
	return { ok: true, checked: entries.length, head: prev?.hash ?? null };

	function fail(seq: number, reason: string): VerifyResult {
		return { ok: false, checked: entries.length, head: null, firstBroken: { seq, reason } };
	}
}
