import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, evaluate, toolByName } from "../src/worker/lib/policy.ts";
import { can } from "../src/worker/lib/rbac.ts";

const all = ["internal", "external_write", "email", "deploy", "spend"];

describe("policy", () => {
	it("allows internal tools", () => {
		expect(evaluate(DEFAULT_POLICY, toolByName("write_note")!, all).effect).toBe("allow");
	});
	it.each(["http_post", "send_email"])("gates %s with one approver", (name) => {
		expect(evaluate(DEFAULT_POLICY, toolByName(name)!, all)).toMatchObject({ effect: "require_approval", risk: "low", approvers: 1 });
	});
	it.each(["deploy", "purchase"])("treats %s as high risk with two approvers", (name) => {
		expect(evaluate(DEFAULT_POLICY, toolByName(name)!, all)).toMatchObject({ effect: "require_approval", risk: "high", approvers: 2 });
	});
	it("denies tools outside the agent's scope", () => {
		expect(evaluate(DEFAULT_POLICY, toolByName("deploy")!, ["internal"])).toMatchObject({ effect: "deny", rule: "scope" });
	});
});

describe("rbac", () => {
	it("viewer can read but not move", () => {
		expect(can("viewer", "board.read")).toBe(true);
		expect(can("viewer", "task.move")).toBe(false);
	});
	it("only owners and approvers decide approvals", () => {
		expect(can("approver", "approval.decide")).toBe(true);
		expect(can("owner", "approval.decide")).toBe(true);
		expect(can("maintainer", "approval.decide")).toBe(false);
		expect(can("contributor", "approval.decide")).toBe(false);
	});
	it("no role means no access", () => {
		expect(can(null, "board.read")).toBe(false);
	});
});
