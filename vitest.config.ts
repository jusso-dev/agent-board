import { defineConfig } from "vitest/config";

// Unit tests run in Node; the full system is exercised in workerd by `pnpm smoke`.
export default defineConfig({
	test: { include: ["tests/**/*.test.ts"], environment: "node" },
});
