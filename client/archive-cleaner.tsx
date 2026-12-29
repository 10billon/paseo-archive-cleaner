import {
  type PluginHostProps,
  type PluginPopoverProps,
  type PluginScreenProps,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Modal,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  type ArchivedAgentItem,
  type ArchivedWorkspaceItem,
  type CompatibilityIssueCode,
  type OperationErrorCode,
  archiveCleanerSettings,
  listArchivedRpc,
  purgeArchivedRpc,
  restoreBackupRpc,
} from "../shared/contracts";
import { messages } from "./messages";

export const ARCHIVE_LIST_QUERY_KEY = ["archive-cleaner", "list"] as const;

type FilterTab = "all" | "agents" | "workspaces";

interface PendingAction {
  backup: boolean;
}

interface ArchiveCleanerPanelProps extends PluginHostProps {
  mode: "popover" | "screen";
  onOpenFullScreen?: () => void;
  onClosePopover?: () => void;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(value)} ${units[idx]}` : `${value.toFixed(1)} ${units[idx]}`;
}

function shortenPath(rawPath: string): string {
  if (rawPath.length <= 44) return rawPath;
  return `...${rawPath.slice(-41)}`;
}

export function ArchiveCleanerPanel({
  theme,
  layout,
  mode,
  onOpenFullScreen,
  onClosePopover,
}: ArchiveCleanerPanelProps) {
  const isPopover = mode === "popover";
  const isCompact = layout.compact || isPopover;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const listArchived = useRpc(listArchivedRpc);
  const purgeArchived = useRpc(purgeArchivedRpc);
  const restoreBackup = useRpc(restoreBackupRpc);
  const settings = useSettings(archiveCleanerSettings);

  const [tab, setTab] = useState<FilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedAgentIds, setSelectedAgentIds] = useState<Set<string>>(() => new Set());
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<Set<string>>(() => new Set());
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [deleteOwnedDirChecked, setDeleteOwnedDirChecked] = useState<boolean | null>(null);
  const [lastBackupPath, setLastBackupPath] = useState<string | null>(null);
  const [lastRestartNote, setLastRestartNote] = useState(false);

  const archiveQuery = useQuery({
    queryKey: ARCHIVE_LIST_QUERY_KEY,
    queryFn: () => listArchived({}),
    staleTime: 15_000,
  });

  const data = archiveQuery.data;
  const agents = data?.agents ?? [];
  const workspaces = data?.workspaces ?? [];
  const backups = data?.backups ?? [];

  const effectiveDeleteOwnedDir =
    deleteOwnedDirChecked ??
    (settings.status === "ready" ? settings.values.deleteOwnedWorkspaceDir : false);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredAgents = useMemo(() => {
    if (tab === "workspaces") return [];
    if (!normalizedQuery) return agents;
    return agents.filter((item) => {
      const hay = `${item.title} ${item.workspaceTitle ?? ""} ${item.provider ?? ""} ${item.cwd ?? ""}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [agents, normalizedQuery, tab]);

  const filteredWorkspaces = useMemo(() => {
    if (tab === "agents") return [];
    if (!normalizedQuery) return workspaces;
    return workspaces.filter((item) => {
      const hay = `${item.title} ${item.displayName ?? ""} ${item.cwd} ${item.branch ?? ""}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [workspaces, normalizedQuery, tab]);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const validSelectedAgentIds = useMemo(
    () => Array.from(selectedAgentIds).filter((id) => agentMap.has(id)),
    [agentMap, selectedAgentIds],
  );

  const validSelectedWorkspaceIds = useMemo(() => {
    const existing = new Set(workspaces.map((w) => w.workspaceId));
    return Array.from(selectedWorkspaceIds).filter((id) => existing.has(id));
  }, [workspaces, selectedWorkspaceIds]);

  const linkedAgentIdsFromSelectedWorkspaces = useMemo(() => {
    const selectedSet = new Set(validSelectedWorkspaceIds);
    const explicitAgents = new Set(validSelectedAgentIds);
    const extras: string[] = [];
    for (const ws of workspaces) {
      if (!selectedSet.has(ws.workspaceId)) continue;
      for (const id of ws.archivedAgentIds) {
        if (!explicitAgents.has(id)) extras.push(id);
      }
    }
    return extras;
  }, [validSelectedWorkspaceIds, validSelectedAgentIds, workspaces]);

  const selectedOwnedDirsInfo = useMemo(() => {
    const selectedSet = new Set(validSelectedWorkspaceIds);
    let count = 0;
    let totalBytes = 0;
    for (const ws of workspaces) {
      if (selectedSet.has(ws.workspaceId) && ws.isPaseoOwnedDirectory && ws.directoryExists) {
        count += 1;
        totalBytes += ws.directorySizeBytes;
      }
    }
    return { count, totalBytes };
  }, [validSelectedWorkspaceIds, workspaces]);

  const estimatedSelectedBytes = useMemo(() => {
    let bytes = 0;
    const allAgentIds = new Set([...validSelectedAgentIds, ...linkedAgentIdsFromSelectedWorkspaces]);
    for (const id of allAgentIds) {
      bytes += agentMap.get(id)?.sizeBytes ?? 0;
    }
    if (effectiveDeleteOwnedDir) {
      bytes += selectedOwnedDirsInfo.totalBytes;
    }
    return bytes;
  }, [
    validSelectedAgentIds,
    linkedAgentIdsFromSelectedWorkspaces,
    agentMap,
    effectiveDeleteOwnedDir,
    selectedOwnedDirsInfo.totalBytes,
  ]);

  const totalSelectedCount = validSelectedAgentIds.length + validSelectedWorkspaceIds.length;
  const visibleTotalCount = filteredAgents.length + filteredWorkspaces.length;

  const allVisibleSelected = useMemo(() => {
    if (visibleTotalCount === 0) return false;
    const allAgentsChecked = filteredAgents.every((a) => selectedAgentIds.has(a.id));
    const allWorkspacesChecked = filteredWorkspaces.every((w) =>
      selectedWorkspaceIds.has(w.workspaceId),
    );
    return allAgentsChecked && allWorkspacesChecked;
  }, [
    visibleTotalCount,
    filteredAgents,
    filteredWorkspaces,
    selectedAgentIds,
    selectedWorkspaceIds,
  ]);

  function translateError(code: OperationErrorCode, detail?: string): string {
    const safeDetail = detail ?? "";
    switch (code) {
      case "NOT_ARCHIVED_WORKSPACE":
        return t("errorNotArchivedWorkspace");
      case "NOT_ARCHIVED_AGENT":
        return t("errorNotArchivedAgent");
      case "BACKUP_FAILED":
        return t("errorBackupFailed", { detail: safeDetail });
      case "AGENT_DELETE_FAILED":
        return t("errorAgentDeleteFailed", { detail: safeDetail });
      case "WORKSPACE_DELETE_FAILED":
        return t("errorWorkspaceDeleteFailed", { detail: safeDetail });
      case "WORKSPACE_DIR_DELETE_FAILED":
        return t("errorWorkspaceDirDeleteFailed", { detail: safeDetail });
      case "WORKSPACE_SCHEMA_UNSUPPORTED":
        return t("errorWorkspaceSchemaUnsupported", { detail: safeDetail });
      case "BACKUP_NOT_FOUND":
        return t("errorBackupNotFound");
      case "RESTORE_FAILED":
        return t("errorRestoreFailed", { detail: safeDetail });
    }
  }

  function translateCompatIssue(code: CompatibilityIssueCode, detail?: string): string {
    const safeDetail = detail ?? "";
    switch (code) {
      case "PASEO_CLI_UNAVAILABLE":
        return t("compatIssueCliUnavailable", { detail: safeDetail });
      case "SQLITE_UNAVAILABLE":
        return t("compatIssueSqliteUnavailable", { detail: safeDetail });
      case "NEWER_WORKSPACE_SCHEMA_FILE":
        return t("compatIssueNewerSchema", { detail: safeDetail });
      case "WORKSPACE_FILE_INVALID":
        return t("compatIssueWorkspaceInvalid", { detail: safeDetail });
      case "WORKSPACE_SCHEMA_CHANGED":
        return t("compatIssueWorkspaceSchemaChanged", { detail: safeDetail });
    }
  }

  const purgeMutation = useMutation({
    mutationFn: (payload: {
      agentIds: string[];
      workspaceIds: string[];
      backup: boolean;
      deleteOwnedWorkspaceDir: boolean;
    }) => purgeArchived(payload),
    onSuccess: async (result) => {
      setPendingAction(null);
      setSelectedAgentIds(new Set());
      setSelectedWorkspaceIds(new Set());
      setLastBackupPath(result.backupPath);
      setLastRestartNote(result.requiresDaemonRestartNote);

      await queryClient.invalidateQueries({ queryKey: ARCHIVE_LIST_QUERY_KEY });

      const parts: string[] = [];
      if (result.deletedAgentIds.length > 0) {
        parts.push(t("summaryAgents", { count: result.deletedAgentIds.length }));
      }
      if (result.deletedWorkspaceIds.length > 0) {
        parts.push(t("summaryWorkspaces", { count: result.deletedWorkspaceIds.length }));
      }
      const summary = parts.join(", ");

      if (result.errors.length > 0) {
        const first = result.errors[0];
        const firstMsg = first ? translateError(first.code, first.detail) : "";
        toast.error(
          summary
            ? t("deletePartialError", {
                summary,
                errorCount: String(result.errors.length),
                detail: firstMsg,
              })
            : firstMsg,
        );
      } else if (summary) {
        toast.show(
          result.backupPath
            ? t("deleteSuccessBackup", { summary })
            : t("deleteSuccessDirect", { summary }),
          { variant: "success", durationMs: 3200 },
        );
      }
    },
    onError: (err) => {
      setPendingAction(null);
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const restoreMutation = useMutation({
    mutationFn: (backupId: string) => restoreBackup({ backupId }),
    onSuccess: async (result) => {
      if (result.requiresDaemonRestartNote) {
        setLastRestartNote(true);
      }
      await queryClient.invalidateQueries({ queryKey: ARCHIVE_LIST_QUERY_KEY });

      if (result.errors.length > 0) {
        const first = result.errors[0];
        toast.error(first ? translateError(first.code, first.detail) : t("errorRestoreFailed", { detail: "" }));
        return;
      }

      const restoredTotal = result.restoredAgentIds.length + result.restoredWorkspaceIds.length;
      if (restoredTotal === 0) {
        toast.show(t("restoreNothingNew"), { variant: "info" });
      } else {
        toast.show(
          t("restoreSuccess", {
            agents: String(result.restoredAgentIds.length),
            workspaces: String(result.restoredWorkspaceIds.length),
          }),
          { variant: "success", durationMs: 3200 },
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  function toggleAgent(id: string) {
    setSelectedAgentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleWorkspace(id: string) {
    setSelectedWorkspaceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllVisible() {
    if (allVisibleSelected) {
      setSelectedAgentIds((prev) => {
        const next = new Set(prev);
        for (const a of filteredAgents) next.delete(a.id);
        return next;
      });
      setSelectedWorkspaceIds((prev) => {
        const next = new Set(prev);
        for (const w of filteredWorkspaces) next.delete(w.workspaceId);
        return next;
      });
    } else {
      setSelectedAgentIds((prev) => {
        const next = new Set(prev);
        for (const a of filteredAgents) next.add(a.id);
        return next;
      });
      setSelectedWorkspaceIds((prev) => {
        const next = new Set(prev);
        for (const w of filteredWorkspaces) next.add(w.workspaceId);
        return next;
      });
    }
  }

  function clearSelection() {
    setSelectedAgentIds(new Set());
    setSelectedWorkspaceIds(new Set());
  }

  function executePurge(backup: boolean) {
    if (totalSelectedCount === 0 || purgeMutation.isPending) return;
    purgeMutation.mutate({
      agentIds: validSelectedAgentIds,
      workspaceIds: validSelectedWorkspaceIds,
      backup,
      deleteOwnedWorkspaceDir: effectiveDeleteOwnedDir,
    });
  }

  async function handleCopyPath(targetPath: string) {
    try {
      await copyText(targetPath);
      toast.show(t("backupPathCopied"), { variant: "success" });
    } catch {
      toast.error(t("backupPathCopyFailed"));
    }
  }

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 16;

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
        padding: isPopover ? 12 : layout.compact ? 14 : 20,
        gap: isPopover ? 8 : 12,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flex: 1,
        minWidth: 0,
      },
      headerTitle: {
        color: theme.colors.foreground,
        fontSize: isPopover ? fontBase : fontLg,
        fontWeight: "600" as const,
      },
      headerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      iconButton: {
        padding: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      smallActionBtn: {
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      tabsContainer: {
        flexGrow: 0,
      },
      tabsRow: {
        flexDirection: "row" as const,
        gap: 6,
      },
      tabChip: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      tabChipActive: {
        backgroundColor: theme.colors.accent,
        borderColor: theme.colors.accent,
      },
      tabText: {
        color: theme.colors.foregroundMuted,
        fontSize: fontSm,
        fontWeight: "500" as const,
      },
      tabTextActive: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
      },
      searchRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: isCompact ? 6 : 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      searchInput: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: fontSm,
        padding: 0,
      },
      toolbarRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      selectAllBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingVertical: 4,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: fontSm,
      },
      listScroll: {
        flex: 1,
        minHeight: 0,
      },
      listContent: {
        gap: 6,
        paddingBottom: 8,
      },
      sectionLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: fontSm,
        fontWeight: "600" as const,
        marginTop: 4,
        marginBottom: 2,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: isPopover ? 8 : 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      rowSelected: {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.accent,
      },
      rowBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      rowTitleLine: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      rowTitle: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: isPopover ? fontSm : fontBase,
        fontWeight: "500" as const,
      },
      rowMeta: {
        color: theme.colors.foregroundMuted,
        fontSize: Math.max(11, fontSm - 1),
      },
      badge: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
      },
      badgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: Math.max(10, fontSm - 2),
      },
      noticeBox: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        gap: 6,
      },
      noticeText: {
        color: theme.colors.foreground,
        fontSize: fontSm,
      },
      confirmBox: {
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        gap: 8,
      },
      confirmTitle: {
        color: theme.colors.foreground,
        fontSize: fontBase,
        fontWeight: "600" as const,
      },
      confirmBody: {
        color: theme.colors.foregroundMuted,
        fontSize: fontSm,
        lineHeight: 18,
      },
      footerBar: {
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingTop: 10,
        gap: 8,
      },
      actionRow: {
        flexDirection: "row" as const,
        gap: 8,
      },
      primaryBtn: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: isPopover ? 8 : 10,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      dangerBtn: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: isPopover ? 8 : 10,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.statusDanger,
      },
      secondaryBtn: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: isPopover ? 8 : 10,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      disabledBtn: {
        opacity: 0.45,
      },
      btnTextLight: {
        color: theme.colors.accentForeground,
        fontSize: fontSm,
        fontWeight: "600" as const,
      },
      btnTextSecondary: {
        color: theme.colors.foreground,
        fontSize: fontSm,
        fontWeight: "500" as const,
      },
      emptyBox: {
        paddingVertical: 28,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
      },
    }),
    [theme, isPopover, isCompact, layout.compact, fontSm, fontBase, fontLg],
  );

  function renderConfirmContent(action: PendingAction) {
    const isBackup = action.backup;
    const lines = [
      t("confirmSelectedLine", {
        agents: String(validSelectedAgentIds.length),
        workspaces: String(validSelectedWorkspaceIds.length),
      }),
    ];
    if (linkedAgentIdsFromSelectedWorkspaces.length > 0) {
      lines.push(
        t("confirmLinkedAgentsLine", {
          count: linkedAgentIdsFromSelectedWorkspaces.length,
        }),
      );
    }
    lines.push("");
    lines.push(
      isBackup
        ? t("confirmBackupPathLine", { path: data?.effectiveBackupDir ?? "" })
        : t("confirmNoBackupWarning"),
    );
    if (validSelectedWorkspaceIds.length > 0) {
      lines.push("");
      lines.push(t("confirmWorkspaceRestartNote"));
    }

    return (
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon
            name={isBackup ? "Download" : "AlertTriangle"}
            size={18}
            color={isBackup ? theme.colors.accent : theme.colors.statusDanger}
          />
          <Text style={styles.confirmTitle}>
            {isBackup ? t("confirmBackupTitle") : t("confirmPermanentTitle")}
          </Text>
        </View>

        <Text style={styles.confirmBody}>{lines.join("\n")}</Text>

        {selectedOwnedDirsInfo.count > 0 ? (
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: effectiveDeleteOwnedDir }}
            onPress={() => setDeleteOwnedDirChecked(!effectiveDeleteOwnedDir)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              padding: 8,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Icon
              name={effectiveDeleteOwnedDir ? "CheckSquare" : "Square"}
              size={16}
              color={effectiveDeleteOwnedDir ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={[styles.mutedText, { flex: 1, color: theme.colors.foreground }]}>
              {t("confirmDeleteOwnedDir", {
                count: selectedOwnedDirsInfo.count,
                size: formatBytes(selectedOwnedDirsInfo.totalBytes),
              })}
            </Text>
          </Pressable>
        ) : null}

        <View style={styles.actionRow}>
          <Pressable
            accessibilityRole="button"
            disabled={purgeMutation.isPending}
            onPress={() => setPendingAction(null)}
            style={styles.secondaryBtn}
          >
            <Text style={styles.btnTextSecondary}>{t("cancel")}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={purgeMutation.isPending}
            onPress={() => executePurge(isBackup)}
            style={[
              isBackup ? styles.primaryBtn : styles.dangerBtn,
              purgeMutation.isPending ? styles.disabledBtn : null,
            ]}
          >
            {purgeMutation.isPending ? (
              <ActivityIndicator size="small" color={theme.colors.accentForeground} />
            ) : (
              <Icon
                name={isBackup ? "Download" : "Trash2"}
                size={15}
                color={theme.colors.accentForeground}
              />
            )}
            <Text style={styles.btnTextLight}>
              {purgeMutation.isPending
                ? t("processing")
                : isBackup
                  ? t("runBackupDelete")
                  : t("runPermanentDelete")}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  function renderWorkspaceRow(ws: ArchivedWorkspaceItem) {
    const checked = selectedWorkspaceIds.has(ws.workspaceId);
    const metaParts = [formatDate(ws.archivedAt)];
    if (ws.directoryExists && ws.directorySizeBytes > 0) {
      metaParts.push(formatBytes(ws.directorySizeBytes));
    }
    metaParts.push(shortenPath(ws.cwd));

    return (
      <Pressable
        key={`ws:${ws.workspaceId}`}
        accessibilityRole="checkbox"
        accessibilityState={{ checked }}
        accessibilityLabel={t("workspaceLabel", { title: ws.title })}
        onPress={() => toggleWorkspace(ws.workspaceId)}
        style={[styles.row, checked ? styles.rowSelected : null]}
      >
        <View style={{ paddingTop: 2 }}>
          <Icon
            name={checked ? "CheckSquare" : "Square"}
            size={18}
            color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
          />
        </View>
        <View style={styles.rowBody}>
          <View style={styles.rowTitleLine}>
            <Icon name="Folder" size={14} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={styles.rowTitle}>
              {ws.title}
            </Text>
            {ws.archivedAgentCount > 0 ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>
                  {t("workspaceAgentsBadge", { count: ws.archivedAgentCount })}
                </Text>
              </View>
            ) : null}
          </View>
          <Text numberOfLines={1} style={styles.rowMeta}>
            {metaParts.join(" · ")}
          </Text>
        </View>
      </Pressable>
    );
  }

  function renderAgentRow(agent: ArchivedAgentItem) {
    const checked = selectedAgentIds.has(agent.id);
    const metaParts = [
      formatDate(agent.archivedAt),
      formatBytes(agent.sizeBytes),
      agent.provider ?? undefined,
      agent.workspaceTitle ?? undefined,
    ].filter(Boolean);

    return (
      <Pressable
        key={`agent:${agent.id}`}
        accessibilityRole="checkbox"
        accessibilityState={{ checked }}
        accessibilityLabel={t("agentLabel", { title: agent.title })}
        onPress={() => toggleAgent(agent.id)}
        style={[styles.row, checked ? styles.rowSelected : null]}
      >
        <View style={{ paddingTop: 2 }}>
          <Icon
            name={checked ? "CheckSquare" : "Square"}
            size={18}
            color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
          />
        </View>
        <View style={styles.rowBody}>
          <View style={styles.rowTitleLine}>
            <Icon name="Bot" size={14} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={styles.rowTitle}>
              {agent.title}
            </Text>
          </View>
          <Text numberOfLines={1} style={styles.rowMeta}>
            {metaParts.join(" · ")}
          </Text>
        </View>
      </Pressable>
    );
  }

  return (
    <View style={styles.root}>
      {/* Header */}
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Icon name="Archive" size={18} color={theme.colors.accent} />
          <Text numberOfLines={1} style={styles.headerTitle}>
            {t("pluginTitle")}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("refreshLabel")}
            onPress={() => void archiveQuery.refetch()}
            style={styles.iconButton}
          >
            <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
          </Pressable>
          {isPopover && onOpenFullScreen ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("openFullScreenLabel")}
              onPress={onOpenFullScreen}
              style={styles.iconButton}
            >
              <Icon name="Maximize2" size={15} color={theme.colors.foreground} />
            </Pressable>
          ) : null}
          {isPopover && onClosePopover ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("closeLabel")}
              onPress={onClosePopover}
              style={styles.iconButton}
            >
              <Icon name="X" size={15} color={theme.colors.foreground} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Filter tabs */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabsContainer}>
        <View style={styles.tabsRow}>
          {(
            [
              {
                key: "all",
                label: t("tabAll", { count: agents.length + workspaces.length }),
              },
              { key: "agents", label: t("tabAgents", { count: agents.length }) },
              {
                key: "workspaces",
                label: t("tabWorkspaces", { count: workspaces.length }),
              },
            ] as const
          ).map((item) => {
            const active = tab === item.key;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.key)}
                style={[styles.tabChip, active ? styles.tabChipActive : null]}
              >
                <Text style={[styles.tabText, active ? styles.tabTextActive : null]}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>

      {/* Search */}
      <View style={styles.searchRow}>
        <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
        <TextInput
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder={t("searchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.searchInput}
        />
        {searchQuery.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("clearSearchLabel")}
            onPress={() => setSearchQuery("")}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {/* Selection toolbar */}
      <View style={styles.toolbarRow}>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: allVisibleSelected }}
          disabled={visibleTotalCount === 0}
          onPress={toggleSelectAllVisible}
          style={styles.selectAllBtn}
        >
          <Icon
            name={allVisibleSelected ? "CheckSquare" : "Square"}
            size={16}
            color={allVisibleSelected ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text style={[styles.mutedText, { color: theme.colors.foreground }]}>
            {allVisibleSelected ? t("deselectAllVisible") : t("selectAllVisible")}
          </Text>
        </Pressable>

        {totalSelectedCount > 0 ? (
          <Pressable accessibilityRole="button" onPress={clearSelection}>
            <Text style={[styles.mutedText, { color: theme.colors.accent }]}>
              {estimatedSelectedBytes > 0
                ? t("selectedSummaryWithSize", {
                    count: totalSelectedCount,
                    size: formatBytes(estimatedSelectedBytes),
                  })
                : t("selectedSummary", { count: totalSelectedCount })}
            </Text>
          </Pressable>
        ) : (
          <Text style={styles.mutedText}>{t("selectItemsHint")}</Text>
        )}
      </View>

      {/* Compatibility self-check alert banner */}
      {data?.compatibility && data.compatibility.status !== "ok" ? (
        <View
          style={[
            styles.noticeBox,
            {
              borderColor:
                data.compatibility.status === "incompatible"
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning,
            },
          ]}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon
              name="AlertTriangle"
              size={15}
              color={
                data.compatibility.status === "incompatible"
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning
              }
            />
            <Text style={[styles.noticeText, { fontWeight: "600", flex: 1 }]}>
              {data.compatibility.status === "incompatible"
                ? t("compatIncompatibleTitle")
                : t("compatWarningTitle")}
            </Text>
          </View>
          {data.compatibility.issues.map((issue, idx) => (
            <Text key={`${issue.code}-${idx}`} style={styles.mutedText}>
              {`• ${translateCompatIssue(issue.code, issue.detail)}`}
            </Text>
          ))}
        </View>
      ) : null}

      {/* Last backup / restart notice */}
      {lastBackupPath || lastRestartNote ? (
        <View style={styles.noticeBox}>
          {lastBackupPath ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text numberOfLines={2} style={[styles.noticeText, { flex: 1 }]}>
                {t("recentBackupBanner", { path: lastBackupPath })}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("copyBackupPathLabel")}
                onPress={() => void handleCopyPath(lastBackupPath)}
                style={styles.iconButton}
              >
                <Icon name="Copy" size={14} color={theme.colors.foreground} />
              </Pressable>
            </View>
          ) : null}
          {lastRestartNote ? <Text style={styles.mutedText}>{t("restartNoteBanner")}</Text> : null}
        </View>
      ) : null}

      {/* Inline confirmation in popover mode */}
      {isPopover && pendingAction ? (
        <View style={styles.confirmBox}>{renderConfirmContent(pendingAction)}</View>
      ) : null}

      {/* Main list */}
      <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent}>
        {archiveQuery.isLoading ? (
          <View style={styles.emptyBox}>
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={styles.mutedText}>{t("loadingArchive")}</Text>
          </View>
        ) : archiveQuery.isError ? (
          <View style={styles.emptyBox}>
            <Icon name="AlertTriangle" size={20} color={theme.colors.statusDanger} />
            <Text style={[styles.mutedText, { color: theme.colors.statusDanger }]}>
              {archiveQuery.error instanceof Error
                ? archiveQuery.error.message
                : t("loadArchiveError")}
            </Text>
          </View>
        ) : visibleTotalCount === 0 ? (
          <View style={styles.emptyBox}>
            <Icon name="Archive" size={22} color={theme.colors.foregroundMuted} />
            <Text style={styles.mutedText}>
              {normalizedQuery ? t("emptySearch") : t("emptyArchive")}
            </Text>
          </View>
        ) : (
          <>
            {filteredWorkspaces.length > 0 ? (
              <>
                <Text style={styles.sectionLabel}>
                  {t("sectionWorkspaces", { count: filteredWorkspaces.length })}
                </Text>
                {filteredWorkspaces.map(renderWorkspaceRow)}
              </>
            ) : null}

            {filteredAgents.length > 0 ? (
              <>
                <Text style={styles.sectionLabel}>
                  {t("sectionAgents", { count: filteredAgents.length })}
                </Text>
                {filteredAgents.map(renderAgentRow)}
              </>
            ) : null}
          </>
        )}

        {/* Recent backups list with restore & copy in full screen mode */}
        {!isPopover && backups.length > 0 ? (
          <View style={{ marginTop: 12, gap: 6 }}>
            <Text style={styles.sectionLabel}>
              {t("sectionBackups", { count: backups.length })}
            </Text>
            {backups.slice(0, 8).map((item) => (
              <View
                key={item.id}
                style={[styles.row, { alignItems: "center", justifyContent: "space-between" }]}
              >
                <View style={styles.rowBody}>
                  <Text numberOfLines={1} style={styles.rowTitle}>
                    {t("backupEntryTitle", {
                      id: item.id,
                      agents: String(item.agentCount),
                      workspaces: String(item.workspaceCount),
                    })}
                  </Text>
                  <Text numberOfLines={1} style={styles.rowMeta}>
                    {`${formatDate(item.createdAt)} · ${formatBytes(item.sizeBytes)} · ${item.path}`}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={restoreMutation.isPending}
                    onPress={() => restoreMutation.mutate(item.id)}
                    style={[
                      styles.smallActionBtn,
                      restoreMutation.isPending ? styles.disabledBtn : null,
                    ]}
                  >
                    <Text style={styles.btnTextSecondary}>{t("restoreButton")}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("copyBackupPathLabel")}
                    onPress={() => void handleCopyPath(item.path)}
                    style={styles.iconButton}
                  >
                    <Icon name="Copy" size={14} color={theme.colors.foreground} />
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>

      {/* Footer actions */}
      {!(isPopover && pendingAction) ? (
        <View style={styles.footerBar}>
          <View style={styles.actionRow}>
            <Pressable
              accessibilityRole="button"
              disabled={totalSelectedCount === 0 || purgeMutation.isPending}
              onPress={() => setPendingAction({ backup: true })}
              style={[
                styles.primaryBtn,
                totalSelectedCount === 0 || purgeMutation.isPending ? styles.disabledBtn : null,
              ]}
            >
              <Icon name="Download" size={15} color={theme.colors.accentForeground} />
              <Text style={styles.btnTextLight}>
                {totalSelectedCount > 0
                  ? t("backupAndDeleteCount", { count: totalSelectedCount })
                  : t("backupAndDelete")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={totalSelectedCount === 0 || purgeMutation.isPending}
              onPress={() => setPendingAction({ backup: false })}
              style={[
                styles.dangerBtn,
                totalSelectedCount === 0 || purgeMutation.isPending ? styles.disabledBtn : null,
              ]}
            >
              <Icon name="Trash2" size={15} color={theme.colors.accentForeground} />
              <Text style={styles.btnTextLight}>
                {totalSelectedCount > 0
                  ? t("permanentDeleteCount", { count: totalSelectedCount })
                  : t("permanentDelete")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Modal confirmation in full screen mode */}
      {!isPopover ? (
        <Modal
          title={pendingAction?.backup ? t("backupAndDelete") : t("permanentDelete")}
          icon={
            <Icon
              name={pendingAction?.backup ? "Download" : "Trash2"}
              size={18}
              color={pendingAction?.backup ? theme.colors.accent : theme.colors.statusDanger}
            />
          }
          open={pendingAction !== null}
          onOpenChange={(open) => {
            if (!open && !purgeMutation.isPending) {
              setPendingAction(null);
            }
          }}
        >
          <Modal.Content>
            {pendingAction ? renderConfirmContent(pendingAction) : null}
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

export function ArchiveCleanerPopover({
  theme,
  host,
  layout,
  close,
  openScreen,
}: PluginPopoverProps) {
  return (
    <ArchiveCleanerPanel
      theme={theme}
      host={host}
      layout={layout}
      mode="popover"
      onClosePopover={close}
      onOpenFullScreen={() => openScreen({ screenId: "archive-cleaner" })}
    />
  );
}

export function ArchiveCleanerScreen({ theme, host, layout }: PluginScreenProps) {
  return <ArchiveCleanerPanel theme={theme} host={host} layout={layout} mode="screen" />;
}
