import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const archiveCleanerSettings = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    backupDir: z.string().default(""),
    deleteOwnedWorkspaceDir: z.boolean().default(false),
  }),
});

export const archivedAgentSchema = z.object({
  id: z.string(),
  title: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  workspaceId: z.string().nullable(),
  workspaceTitle: z.string().nullable(),
  cwd: z.string().nullable(),
  archivedAt: z.string(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  background: z.boolean(),
  sizeBytes: z.number(),
});

export type ArchivedAgentItem = z.infer<typeof archivedAgentSchema>;

export const archivedWorkspaceSchema = z.object({
  workspaceId: z.string(),
  title: z.string(),
  displayName: z.string().nullable(),
  cwd: z.string(),
  branch: z.string().nullable(),
  kind: z.string().nullable(),
  archivedAt: z.string(),
  createdAt: z.string().nullable(),
  isPaseoOwnedDirectory: z.boolean(),
  isPaseoOwnedWorktree: z.boolean(),
  directoryExists: z.boolean(),
  directorySizeBytes: z.number(),
  archivedAgentIds: z.array(z.string()),
  archivedAgentCount: z.number(),
});

export type ArchivedWorkspaceItem = z.infer<typeof archivedWorkspaceSchema>;

export const backupSummarySchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  path: z.string(),
  agentCount: z.number(),
  workspaceCount: z.number(),
  sizeBytes: z.number(),
});

export type BackupSummary = z.infer<typeof backupSummarySchema>;

export const compatibilityIssueCodeSchema = z.enum([
  "PASEO_CLI_UNAVAILABLE",
  "SQLITE_UNAVAILABLE",
  "NEWER_WORKSPACE_SCHEMA_FILE",
  "WORKSPACE_FILE_INVALID",
  "WORKSPACE_SCHEMA_CHANGED",
]);

export type CompatibilityIssueCode = z.infer<typeof compatibilityIssueCodeSchema>;

export const compatibilitySchema = z.object({
  status: z.enum(["ok", "warning", "incompatible"]),
  paseoVersion: z.string().nullable(),
  workspaceWriteLocked: z.boolean(),
  checkedAt: z.string(),
  issues: z.array(
    z.object({
      code: compatibilityIssueCodeSchema,
      detail: z.string().optional(),
    }),
  ),
});

export type CompatibilityReport = z.infer<typeof compatibilitySchema>;

export const operationErrorCodeSchema = z.enum([
  "NOT_ARCHIVED_WORKSPACE",
  "NOT_ARCHIVED_AGENT",
  "BACKUP_FAILED",
  "AGENT_DELETE_FAILED",
  "WORKSPACE_DELETE_FAILED",
  "WORKSPACE_DIR_DELETE_FAILED",
  "WORKSPACE_SCHEMA_UNSUPPORTED",
  "BACKUP_NOT_FOUND",
  "RESTORE_FAILED",
]);

export type OperationErrorCode = z.infer<typeof operationErrorCodeSchema>;

export const listArchivedRpc = defineRpc({
  name: "archive.list",
  input: z.object({}),
  output: z.object({
    paseoHome: z.string(),
    effectiveBackupDir: z.string(),
    compatibility: compatibilitySchema,
    agents: z.array(archivedAgentSchema),
    workspaces: z.array(archivedWorkspaceSchema),
    backups: z.array(backupSummarySchema),
  }),
});

export const purgeArchivedRpc = defineRpc({
  name: "archive.purge",
  input: z.object({
    agentIds: z.array(z.string()),
    workspaceIds: z.array(z.string()),
    backup: z.boolean(),
    deleteOwnedWorkspaceDir: z.boolean().optional(),
  }),
  output: z.object({
    backupPath: z.string().nullable(),
    deletedAgentIds: z.array(z.string()),
    deletedWorkspaceIds: z.array(z.string()),
    removedWorkspaceDirs: z.array(z.string()),
    reclaimedBytes: z.number(),
    errors: z.array(
      z.object({
        kind: z.enum(["agent", "workspace", "backup"]),
        id: z.string(),
        code: operationErrorCodeSchema,
        detail: z.string().optional(),
      }),
    ),
    requiresDaemonRestartNote: z.boolean(),
  }),
});

export const restoreBackupRpc = defineRpc({
  name: "archive.restore-backup",
  input: z.object({
    backupId: z.string().min(1),
  }),
  output: z.object({
    backupId: z.string(),
    restoredAgentIds: z.array(z.string()),
    skippedAgentIds: z.array(z.string()),
    restoredWorkspaceIds: z.array(z.string()),
    skippedWorkspaceIds: z.array(z.string()),
    errors: z.array(
      z.object({
        kind: z.enum(["agent", "workspace", "backup"]),
        id: z.string(),
        code: operationErrorCodeSchema,
        detail: z.string().optional(),
      }),
    ),
    requiresDaemonRestartNote: z.boolean(),
  }),
});
