import { describe, expect, it } from "vitest";
import { assertSafeUrl, isPrivateIPv4, isPrivateIPv6, SsrfError } from "../src/worker/lib/ssrf.ts";

const pub = async () => ["93.184.216.34"];

describe("ssrf guard", () => {
	it.each(["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.1.1", "100.64.0.1", "0.0.0.0"])("blocks %s", (ip) => {
		expect(isPrivateIPv4(ip)).toBe(true);
	});
	it.each(["::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1"])("blocks %s", (ip) => {
		expect(isPrivateIPv6(ip)).toBe(true);
	});
	it("allows a public https host", async () => {
		await expect(assertSafeUrl("https://agent.example.com/card", { allowlist: ["*"], resolve: pub })).resolves.toBeInstanceOf(URL);
	});
	it("refuses a name that resolves to a private address", async () => {
		await expect(assertSafeUrl("https://evil.example.com/", { allowlist: ["*"], resolve: async () => ["10.1.2.3"] })).rejects.toThrow(SsrfError);
	});
	it("refuses private IP literals, localhost and plain http", async () => {
		await expect(assertSafeUrl("https://10.0.0.5/hook", { allowlist: ["*"], resolve: pub })).rejects.toThrow(/private/);
		await expect(assertSafeUrl("https://localhost/hook", { allowlist: ["*"], resolve: pub })).rejects.toThrow(/local/);
		await expect(assertSafeUrl("http://agent.example.com/", { allowlist: ["*"], resolve: pub })).rejects.toThrow(/https/);
	});
	it("enforces the host allowlist", async () => {
		await expect(assertSafeUrl("https://other.example.org/", { allowlist: ["*.example.com"], resolve: pub })).rejects.toThrow(/allowlist/);
		await expect(assertSafeUrl("https://a.example.com/", { allowlist: ["*.example.com"], resolve: pub })).resolves.toBeInstanceOf(URL);
	});
	it("refuses credentials in the URL", async () => {
		await expect(assertSafeUrl("https://u:p@agent.example.com/", { allowlist: ["*"], resolve: pub })).rejects.toThrow(/credentials/);
	});
});
