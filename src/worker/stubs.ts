// Typed stubs. The config binds by worker name, so generated binding types are untyped.
import type { BoardDO } from "./board-do.ts";

export function boardStub(env: Env, boardId: string): DurableObjectStub<BoardDO> {
	return (env.BOARD as unknown as DurableObjectNamespace<BoardDO>).getByName(boardId);
}
