import {
  type PluginClientContext,
  type PluginSidebarItemProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import {
  ARCHIVE_LIST_QUERY_KEY,
  ArchiveCleanerPopover,
  ArchiveCleanerScreen,
} from "./client/archive-cleaner";
import { messages } from "./client/messages";
import { ArchiveSettingsScreen } from "./client/settings";
import { listArchivedRpc } from "./shared/contracts";

function ArchiveSidebarItem({
  theme,
  currentScreen,
  openPopover,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const listArchived = useRpc(listArchivedRpc);
  const { data } = useQuery({
    queryKey: ARCHIVE_LIST_QUERY_KEY,
    queryFn: () => listArchived({}),
    staleTime: 30_000,
  });

  const totalCount = (data?.agents.length ?? 0) + (data?.workspaces.length ?? 0);

  return (
    <SidebarRow
      icon="Archive"
      label={t("pluginTitle")}
      active={currentScreen?.screenId === "archive-cleaner"}
      onPress={() => openPopover(ArchiveCleanerPopover)}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {totalCount > 0 ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 999,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: Math.max(10, (theme.fontSize?.sm ?? 12) - 1),
                  fontWeight: "600",
                }}
              >
                {String(totalCount)}
              </Text>
            </View>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("openFullScreenLabel")}
            onPress={() => openScreen({ screenId: "archive-cleaner" })}
            style={{ padding: 2 }}
          >
            <Icon name="Maximize2" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      }
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "archive-cleaner",
    title: messages.message("pluginTitle"),
    Component: ArchiveCleanerScreen,
  });

  const stopSidebar = client.addSidebarFooterItem({
    id: "archive-cleaner",
    title: messages.message("pluginTitle"),
    Component: ArchiveSidebarItem,
  });

  const stopSettings = client.addSettingsScreen({
    id: "preferences",
    title: messages.message("pluginTitle"),
    icon: "Archive",
    Component: ArchiveSettingsScreen,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-archive-cleaner",
    title: messages.message("openCommandTitle"),
    icon: "Archive",
    keywords: ["archive", "delete", "clean", "backup", "restore", "보관함", "삭제", "백업", "복원"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "archive-cleaner" });
    },
  });

  return () => {
    stopCommand();
    stopSettings();
    stopSidebar();
    stopScreen();
  };
}
