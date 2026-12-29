import type { PluginHandlerContext } from "@getpaseo/plugin/server";

const pending = new Map<string, Promise<void>>();
type PaseoApi = PluginHandlerContext["paseo"];

/** `findListed` finds a chat the caller's client can't: Paseo hides chats without a project from it. */
type FindListed = (agentId: string) => Promise<{ archivedAt?: string | null } | undefined>;

export function restoreArchivedAgent(agentId: string, paseo: PaseoApi, findListed?: FindListed): Promise<void> {
  const existing = pending.get(agentId);
  if (existing) return existing;
  const operation = restore(agentId, paseo, findListed).finally(() => pending.delete(agentId));
  pending.set(agentId, operation);
  return operation;
}

async function restore(agentId: string, paseo: PaseoApi, findListed?: FindListed): Promise<void> {
  const agent = paseo.agents.ref(agentId);
  const current = (await agent.refresh())?.agent ?? (await findListed?.(agentId));
  if (!current) throw new Error("Agent no longer exists.");
  // A stale history row must not reload an agent that is already active.
  if (!current.archivedAt) return;

  await agent.reload();
}
