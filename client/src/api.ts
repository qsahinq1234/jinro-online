// Standalone RPC client: POSTs { action, args } to /actions on the same
// origin and returns the typed response. Same call shape as the Muse
// Space version, so App.tsx / voice.ts are unchanged.
import type { Actions } from "../../server/src/actions";

type ActionName = keyof Actions;
type ArgsOf<K extends ActionName> = Parameters<Actions[K]["handler"]>[1];
type ResultOf<K extends ActionName> = Awaited<ReturnType<Actions[K]["handler"]>>;

export type ApiResponse<T, K extends keyof T> = T extends Record<K, { handler: (...a: never[]) => Promise<infer R> }>
  ? R
  : never;

async function call<K extends ActionName>(action: K, args: ArgsOf<K>): Promise<ResultOf<K>> {
  const res = await fetch("/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args }),
  });
  if (!res.ok) throw new Error(`通信に失敗しました (${res.status})`);
  return (await res.json()) as ResultOf<K>;
}

export const api = new Proxy(
  {},
  { get: (_t, prop: string) => (args: unknown) => call(prop as ActionName, args as never) },
) as { [K in ActionName]: (args: ArgsOf<K>) => Promise<ResultOf<K>> };
