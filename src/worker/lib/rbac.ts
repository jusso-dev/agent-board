import type { Role } from "../../shared/types.ts";

export type Permission =
	| "board.read"
	| "board.admin" // members, board kill switch, policy
	| "task.create"
	| "task.move"
	| "task.comment"
	| "run.start"
	| "run.cancel"
	| "approval.decide"
	| "audit.read";

const MATRIX: Record<Role, Permission[]> = {
	owner: ["board.read", "board.admin", "task.create", "task.move", "task.comment", "run.start", "run.cancel", "approval.decide", "audit.read"],
	maintainer: ["board.read", "task.create", "task.move", "task.comment", "run.start", "run.cancel", "audit.read"],
	contributor: ["board.read", "task.create", "task.move", "task.comment", "run.start"],
	approver: ["board.read", "task.comment", "approval.decide", "audit.read"],
	viewer: ["board.read"],
};

export function can(role: Role | null | undefined, perm: Permission): boolean {
	return !!role && MATRIX[role].includes(perm);
}

export class ForbiddenError extends Error {
	status = 403;
}

export class HttpError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}
