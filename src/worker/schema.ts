// Applies migrations/*.sql once per isolate. Every statement is idempotent (IF NOT EXISTS / OR IGNORE),
// so local dev and tests need no setup step. Production can also run them with `cf d1 migrations apply <db-id>`.
import init from "../../migrations/0001_init.sql?raw";

const MIGRATIONS = [init];
let ready: Promise<void> | null = null;

export function splitSql(sql: string): string[] {
	return sql
		.split("\n")
		.filter((l) => !l.trim().startsWith("--"))
		.join("\n")
		.split(/;\s*(?:\n|$)/)
		.map((s) => s.trim())
		.filter(Boolean);
}

export function ensureSchema(env: Env): Promise<void> {
	ready ??= env.DB.batch(MIGRATIONS.flatMap(splitSql).map((s) => env.DB.prepare(s)))
		.then(() => undefined)
		.catch((err) => {
			ready = null;
			throw err;
		});
	return ready;
}
