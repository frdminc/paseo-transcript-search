import { registerSettingsFeed } from "./server/settings-feed/index";
import { contributeAgentTools } from "./server/native-tools";
import { displayFeed, displayPreferences } from "./shared/display";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildCensus, clearCensusCaches, setHideHelperAgents } from "./server/census";
import { getIndexStatus, markIndexStale, stopIndexer } from "./server/indexer";
import { abortAllSearches, runSearch } from "./server/search";
import { clearTranscriptCaches } from "./server/transcripts";
import { attachItem, attachSearch, hostIdentity, indexStatus, listHistory, readExcerpt, restoreAgent, searchHistory } from "./shared/contracts";
import { attachItemFor, searchAttachments } from "./server/attach";
import { excerptForAgent } from "./server/excerpt";
import { serverId } from "./server/sessions";
import { restoreArchivedAgent } from "./server/restore-agent";

export default function contribute(server: PluginServerContext) {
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
  server.handle(hostIdentity, async () => ({ serverId: await serverId(), protocol: 1 as const }));
  server.handle(restoreAgent, async ({ agentId }, { paseo }) => {
    await restoreArchivedAgent(agentId, paseo);
    return { agentId };
  });
  server.handle(listHistory, async () => {
    const census = await buildCensus();
    // Literal search needs no index. Ranked search requests its own sync on demand.
    return census;
  });
  server.handle(searchHistory, (input) => runSearch(input));
  server.handle(indexStatus, () => getIndexStatus());
  server.handle(readExcerpt, ({ agentId, fileName, ...options }) => excerptForAgent(agentId, fileName, options));
  server.handle(attachSearch, ({ query }) => searchAttachments(query));
  server.handle(attachItem, (input) => attachItemFor(input));
  return async () => {
    disposed = true;
    stopDisplayFeed();
    removeTools();
    removeSettingsListener();
    abortAllSearches();
    await stopIndexer();
    clearCensusCaches();
    clearTranscriptCaches();
  };
}
