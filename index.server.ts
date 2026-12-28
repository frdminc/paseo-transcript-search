import { registerSettingsFeed } from "./server/settings-feed/index";
import { contributeAgentTools } from "./server/native-tools";
import { displayFeed, displayPreferences } from "./shared/display";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildCensus, clearCensusCaches, loadAgentRecords, setHideHelperAgents } from "./server/census";
import { type PaseoApi, connectDaemon, connectDaemonFromCall, disconnectDaemon } from "./server/daemon";
import { getIndexStatus, markIndexStale, stopIndexer, syncIfDue } from "./server/indexer";
import { abortAllSearches, runSearch } from "./server/search";
import { clearTranscriptCaches } from "./server/transcripts";
import { attachItem, attachSearch, hostIdentity, indexStatus, listHistory, readExcerpt, restoreAgent, searchHistory } from "./shared/contracts";
import { attachItemFor, searchAttachments } from "./server/attach";
import { excerptForAgent } from "./server/excerpt";
import { serverId } from "./server/sessions";
import { restoreArchivedAgent } from "./server/restore-agent";

export default function contribute(server: PluginServerContext) {
  // Paseo 0.23 and newer; the SDK types this plugin builds with are older.
  connectDaemon((server as PluginServerContext & { paseo?: PaseoApi }).paseo);
  const handle: PluginServerContext["handle"] = (contract, handler) => server.handle(contract, (input, context) => {
    connectDaemonFromCall(context.paseo);
    return handler(input, context);
  });
  const removeTools = contributeAgentTools(server);
  const settings = server.registerSettings(displayPreferences);
  const stopDisplayFeed = registerSettingsFeed(server, displayFeed, settings);
  let disposed = false;
  const applySettings = (state: Awaited<ReturnType<typeof settings.read>>) => {
    // A read that resolves after unload must not apply.
    if (disposed || state.status !== "ready") return;
    const hide = state.values.hideHelperAgents ?? true;
    if (typeof hide === "boolean" && setHideHelperAgents(hide)) markIndexStale();
  };
  // A change pushed while the first read is in flight is newer than what that read returns.
  let pushed = false;
  const removeSettingsListener = settings.subscribe((state) => {
    pushed = true;
    applySettings(state);
  });
  void settings.read().then((state) => { if (!pushed) applySettings(state); }, () => undefined);
  handle(hostIdentity, async () => ({ serverId: await serverId(), protocol: 1 as const }));
  handle(restoreAgent, async ({ agentId }, { paseo }) => {
    await restoreArchivedAgent(agentId, paseo, async (id) => (await loadAgentRecords({ fresh: true })).find((record) => record.id === id));
    return { agentId };
  });
  handle(listHistory, async () => {
    const census = await buildCensus({ fresh: true });
    // Literal search needs no index; only refresh one that ranked search already opened.
    syncIfDue("list", { open: false });
    return census;
  });
  handle(searchHistory, (input) => runSearch(input));
  handle(indexStatus, () => getIndexStatus());
  handle(readExcerpt, ({ agentId, fileName, ...options }) => excerptForAgent(agentId, fileName, options));
  handle(attachSearch, ({ query }) => searchAttachments(query));
  handle(attachItem, (input) => attachItemFor(input));
  return async () => {
    disposed = true;
    stopDisplayFeed();
    removeTools();
    removeSettingsListener();
    abortAllSearches();
    await stopIndexer();
    clearCensusCaches();
    clearTranscriptCaches();
    disconnectDaemon();
  };
}
