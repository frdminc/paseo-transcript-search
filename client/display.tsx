import { watchSettings } from "./settings-feed/index";
import type { PluginClientContext, PluginSidebarItemProps, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { historyQueryKey } from "./use-history";
import { searchQueryKey } from "./use-search";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { displayFeed, displayPreferences, displayRpc } from "../shared/display";
import { recentSearches, useRecentSearches } from "./recent";
import { SEARCH_SCREEN } from "./search-screen";
import { sidebarVisibility } from "./sidebar-visibility";

const listeners = new Set<(visible: boolean) => void>();

/** Settings → Plugins → Transcript Search → Display. The host draws the header and scrolling. */
function DisplaySettings({ theme, host }: PluginSurfaceProps) {
  const queryClient = useQueryClient();
  const settings = useSettings(displayPreferences);
  const recent = useRecentSearches();
  const visible = settings.status === "ready" ? settings.values.showSidebar : undefined;
  useEffect(() => {
    if (visible !== undefined) for (const listener of listeners) listener(visible);
  }, [visible]);

  if (settings.status === "loading") return <ActivityIndicator accessibilityLabel="Loading display settings" color={theme.colors.foregroundMuted} />;
  if (settings.status !== "ready") return (
    <View style={{ gap: 12, paddingVertical: 16 }}>
      <Text style={{ color: theme.colors.statusDanger }}>{settings.error}</Text>
      <SettingsCard>
        <SettingsAction label="Try loading the saved settings again" actionLabel="Retry" onPress={() => void settings.reload()} />
        {settings.status === "invalid" && <SettingsAction label="Replace invalid display settings with defaults" actionLabel="Reset" disabled={settings.saving} onPress={() => void settings.reset()} />}
      </SettingsCard>
      {settings.saveError && <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
    </View>
  );

  const saveHelperVisibility = async (hideHelperAgents: boolean) => {
    const saved = await settings.save({ ...settings.values, hideHelperAgents }, settings.revision);
    if (!saved) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: historyQueryKey(host.id) }),
      queryClient.invalidateQueries({ queryKey: searchQueryKey(host.id) }),
    ]);
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 16, gap: 24 }}>
      <SettingsSection title="Where Transcript Search appears" info="⌘K (Ctrl+K) Search all session transcripts and /recall work whatever you hide here.">
        <SettingsCard>
          <SettingsSwitch
            label="Sidebar row"
            hint="Transcript Search in the sidebar. Opens the search screen."
            value={settings.values.showSidebar}
            disabled={settings.saving}
            onValueChange={(showSidebar) => void settings.save({ ...settings.values, showSidebar }, settings.revision)}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Search results">
        <SettingsCard>
          <SettingsSwitch
            label="Hide helper agents"
            hint="Hide sessions marked herald.role=summarizer, such as Herald’s summaries. Other sessions remain visible."
            value={settings.values.hideHelperAgents}
            disabled={settings.saving}
            onValueChange={(hideHelperAgents) => void saveHelperVisibility(hideHelperAgents)}
          />
        </SettingsCard>
      </SettingsSection>
      {settings.saveError && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>}
      <SettingsSection title="Recent searches">
        <SettingsCard>
          <SettingsAction
            label={recent.length === 0 ? "None on this device" : `${recent.length} on this device`}
            hint="Kept in this app only, never sent to a host."
            actionLabel="Clear"
            disabled={recent.length === 0}
            onPress={() => recentSearches.clear()}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

function SearchSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow icon="TextSearch" active={currentScreen?.screenId === SEARCH_SCREEN} onPress={() => openScreen({ screenId: SEARCH_SCREEN })} />;
}

/** Push settings across clients; older hosts fall back to one read a minute. */
export function contributeDisplay(client: PluginClientContext) {
  const sidebar = sidebarVisibility(() => client.addSidebarHeaderItem({ id: "transcript-search", title: "Transcript Search", Component: SearchSidebarItem }));
  // Paseo 0.10.1 memoizes sidebar route resolution when an installation mounts.
  // Register synchronously, then reconcile the saved preference, so that an
  // already-open sidebar route can resolve its screen during that first render.
  sidebar.set(true);
  const removeSettings = client.addSettingsScreen({ id: "display", title: "Display", icon: "PanelLeft", Component: DisplaySettings });
  const removeCommand = client.addCommandCenterItem({
    id: "display-settings",
    title: "Transcript Search: settings",
    icon: "Settings",
    keywords: ["Transcript Search", "sidebar", "show", "hide", "display", "settings", "recent"],
    context: "global",
    onSelect({ openSettings }) { openSettings("display"); },
  });
  let disposed = false;
  let generation = 0;
  const update = (visible: boolean) => { generation += 1; sidebar.set(visible); };
  listeners.add(update);
  const feed = watchSettings({
    client, contract: displayFeed,
    revision: () => generation,
    read: () => client.rpc(displayRpc.read, {}),
    apply: result => {
      if (!disposed && result.status === "ready") {
        const parsed = displayPreferences.schema.safeParse(result.values);
        if (parsed.success) sidebar.set(parsed.data.showSidebar);
      }
    },
  });
  return () => {
    disposed = true;
    feed.stop();
    listeners.delete(update);
    sidebar.dispose();
    removeSettings();
    removeCommand();
  };
}
