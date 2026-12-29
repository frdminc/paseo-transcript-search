export interface HistoryHostTarget {
  serverId: string;
  label: string;
}

export interface HistoryQueryState {
  data?: unknown;
  isError: boolean;
}

/** Hosts whose first history response has not returned yet. */
export function pendingHistoryHosts<T extends HistoryHostTarget>(
  hosts: readonly T[],
  queries: readonly HistoryQueryState[],
): T[] {
  return hosts.filter((_, index) => {
    const query = queries[index];
    return query !== undefined && query.data === undefined && !query.isError;
  });
}

/** Keep pending-host notices inside the same host filter as the session list. */
export function selectedHistoryHosts<T extends HistoryHostTarget>(
  hosts: readonly T[],
  selectedHostIds: ReadonlySet<string>,
): T[] {
  return selectedHostIds.size === 0
    ? [...hosts]
    : hosts.filter((host) => selectedHostIds.has(host.serverId));
}
