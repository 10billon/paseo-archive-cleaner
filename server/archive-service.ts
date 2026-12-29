import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext, type PluginSettings } from "@getpaseo/plugin/server";
import type {
  ArchivedAgentItem,
  ArchivedWorkspaceItem,
  BackupSummary,
  CompatibilityIssueCode,
  CompatibilityReport,
  OperationErrorCode,
  archiveCleanerSettings,
  listArchivedRpc,
  purgeArchivedRpc,
  restoreBackupRpc,
} from "../shared/contracts";

interface RawWorkspaceRecord {
  workspaceId: string;
  projectId?: string | null;
  cwd?: string;
  kind?: string | null;
  displayName?: string | null;
  title?: string | null;
  branch?: string | null;
  isPaseoOwnedWorktree?: boolean;
  isPaseoOwnedDirectory?: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
  archivedAt?: string | null;
  background?: boolean;
  [key: string]: unknown;
}

interface RawAgentRecord {
  id: string;
  provider?: string | null;
  cwd?: string | null;
  workspaceId?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  title?: string | null;
  lastStatus?: string | null;
  internal?: boolean;
  background?: boolean;
  ownerDaemonId?: string | null;
  ownerExecutionId?: string | null;
  config?: {
    model?: string | null;
    [key: string]: unknown;
  };
  runtimeInfo?: {
    model?: string | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ScannedAgentEntry {
  source: "sqlite" | "file";
  raw: RawAgentRecord;
  filePath: string | null;
  parentDir: string | null;
  parentDirName: string;
  sizeBytes: number;
}

interface BackupManifest {
  id: string;
  createdAt: string;
  paseoHome: string;
  storageMode?: "sqlite" | "json";
  agentIds: string[];
  workspaceIds: string[];
  agentRelativeDirs?: Record<string, string>;
  timelineNotes?: Record<string, string>;
}

interface SqliteStatementLike {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; open?: boolean; enableForeignKeyConstraints?: boolean },
  ) => SqliteDatabaseLike;
}

interface StorageInspection {
  dbPath: string;
  hasDbFile: boolean;
  sqliteAvailable: boolean;
  sqliteError: string | null;
  hasAgentsTable: boolean;
  hasWorkspacesTable: boolean;
  hasTimelineTables: boolean;
  hasSchemaVersionsTable: boolean;
}

type SettingsHandle = PluginSettings<(typeof archiveCleanerSettings)["schema"]>;

const MAX_DIR_STAT_ENTRIES = 2_000;
const SUPPORTED_SQLITE_WORKSPACES_MIN_READER = 1;
const SUPPORTED_SQLITE_AGENTS_MIN_READER = 1;

export function resolvePaseoHome(): string {
  const envHome = process.env.PASEO_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), ".paseo");
}

function paseoDbPath(paseoHome: string): string {
  return path.join(paseoHome, "paseo.db");
}

function defaultBackupRoot(paseoHome: string): string {
  return path.join(paseoHome, "plugin-data", "archive-cleaner", "backups");
}

async function resolveBackupRoot(
  paseoHome: string,
  settings: SettingsHandle,
): Promise<{ backupRoot: string; deleteOwnedWorkspaceDirDefault: boolean }> {
  try {
    const state = await settings.read();
    if (state.status === "ready") {
      const customDir = state.values.backupDir.trim();
      return {
        backupRoot: customDir ? path.resolve(customDir) : defaultBackupRoot(paseoHome),
        deleteOwnedWorkspaceDirDefault: state.values.deleteOwnedWorkspaceDir,
      };
    }
  } catch {
    // Fall back to default paths if settings cannot be read.
  }
  return {
    backupRoot: defaultBackupRoot(paseoHome),
    deleteOwnedWorkspaceDirDefault: false,
  };
}

function resolvePaseoBinary(): string {
  const home = os.homedir();
  const candidates =
    process.platform === "win32"
      ? [path.join(home, ".local", "bin", "paseo.cmd")]
      : [
          path.join(home, ".local", "bin", "paseo"),
          "/usr/local/bin/paseo",
          "/opt/homebrew/bin/paseo",
        ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "paseo";
}

function loadNodeSqlite(): { mod: NodeSqliteModuleLike | null; error: string | null } {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
      .getBuiltinModule;
    if (typeof getBuiltin === "function") {
      const builtin = getBuiltin("node:sqlite") as NodeSqliteModuleLike | undefined;
      if (builtin && typeof builtin.DatabaseSync === "function") {
        return { mod: builtin, error: null };
      }
    }
  } catch {
    // Fall through to createRequire fallback.
  }

  try {
    const req = createRequire(path.resolve("package.json"));
    const mod = req("node:sqlite") as NodeSqliteModuleLike | undefined;
    if (mod && typeof mod.DatabaseSync === "function") {
      return { mod, error: null };
    }
    return { mod: null, error: "node:sqlite DatabaseSync export not found" };
  } catch (err) {
    return {
      mod: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function openPaseoDb(dbPath: string, readOnly: boolean): SqliteDatabaseLike {
  const { mod, error } = loadNodeSqlite();
  if (!mod) {
    throw new Error(error ?? "node:sqlite is not available in this Node.js runtime");
  }
  const db = new mod.DatabaseSync(dbPath, { readOnly });
  db.exec("PRAGMA busy_timeout = 5000;");
  if (!readOnly) {
    db.exec("PRAGMA foreign_keys = ON;");
  }
  return db;
}

function inspectStorage(paseoHome: string): StorageInspection {
  const dbPath = paseoDbPath(paseoHome);
  const hasDbFile = existsSync(dbPath);
  if (!hasDbFile) {
    return {
      dbPath,
      hasDbFile: false,
      sqliteAvailable: false,
      sqliteError: null,
      hasAgentsTable: false,
      hasWorkspacesTable: false,
      hasTimelineTables: false,
      hasSchemaVersionsTable: false,
    };
  }

  const { mod, error } = loadNodeSqlite();
  if (!mod) {
    return {
      dbPath,
      hasDbFile: true,
      sqliteAvailable: false,
      sqliteError: error ?? "node:sqlite unavailable",
      hasAgentsTable: false,
      hasWorkspacesTable: false,
      hasTimelineTables: false,
      hasSchemaVersionsTable: false,
    };
  }

  let db: SqliteDatabaseLike | null = null;
  try {
    db = openPaseoDb(dbPath, true);
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tables = new Set(
      rows
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter((name) => name.length > 0),
    );
    return {
      dbPath,
      hasDbFile: true,
      sqliteAvailable: true,
      sqliteError: null,
      hasAgentsTable: tables.has("agents"),
      hasWorkspacesTable: tables.has("workspaces"),
      hasTimelineTables:
        tables.has("timeline_scopes") &&
        tables.has("timeline_rows") &&
        tables.has("timeline_text"),
      hasSchemaVersionsTable: tables.has("schema_versions"),
    };
  } catch (err) {
    return {
      dbPath,
      hasDbFile: true,
      sqliteAvailable: true,
      sqliteError: err instanceof Error ? err.message : String(err),
      hasAgentsTable: false,
      hasWorkspacesTable: false,
      hasTimelineTables: false,
      hasSchemaVersionsTable: false,
    };
  } finally {
    db?.close();
  }
}

function workspaceRecordsPath(paseoHome: string): string {
  return path.join(paseoHome, "projects", "workspaces.v2.json");
}

async function readLegacyWorkspaceRecords(paseoHome: string): Promise<RawWorkspaceRecord[]> {
  const filePath = workspaceRecordsPath(paseoHome);
  if (!existsSync(filePath)) return [];
  const rawText = await readFile(filePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  if (Array.isArray(parsed)) {
    return parsed as RawWorkspaceRecord[];
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    "workspaces" in parsed &&
    Array.isArray((parsed as { workspaces: unknown }).workspaces)
  ) {
    return (parsed as { workspaces: RawWorkspaceRecord[] }).workspaces;
  }
  return [];
}

function readSqliteWorkspaceRecords(dbPath: string): RawWorkspaceRecord[] {
  const db = openPaseoDb(dbPath, true);
  try {
    const rows = db
      .prepare(
        "SELECT workspace_id, project_id, background, created_at, updated_at, archived_at, record_json FROM workspaces",
      )
      .all();
    const records: RawWorkspaceRecord[] = [];
    for (const row of rows) {
      const workspaceId = typeof row.workspace_id === "string" ? row.workspace_id : "";
      if (!workspaceId) continue;
      let parsed: Record<string, unknown> = {};
      if (typeof row.record_json === "string" && row.record_json) {
        try {
          const obj: unknown = JSON.parse(row.record_json);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // Fall back to column values if record_json cannot be parsed.
        }
      }
      records.push({
        ...parsed,
        workspaceId,
        projectId:
          typeof row.project_id === "string"
            ? row.project_id
            : typeof parsed.projectId === "string"
              ? parsed.projectId
              : null,
        background:
          typeof row.background === "number"
            ? row.background !== 0
            : Boolean(parsed.background),
        createdAt:
          typeof row.created_at === "string"
            ? row.created_at
            : typeof parsed.createdAt === "string"
              ? parsed.createdAt
              : null,
        updatedAt:
          typeof row.updated_at === "string"
            ? row.updated_at
            : typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : null,
        archivedAt:
          typeof row.archived_at === "string" && row.archived_at
            ? row.archived_at
            : typeof parsed.archivedAt === "string" && parsed.archivedAt
              ? parsed.archivedAt
              : null,
      });
    }
    return records;
  } finally {
    db.close();
  }
}

async function readWorkspaceRecords(
  paseoHome: string,
  storage: StorageInspection,
): Promise<RawWorkspaceRecord[]> {
  if (storage.hasWorkspacesTable) {
    return readSqliteWorkspaceRecords(storage.dbPath);
  }
  return readLegacyWorkspaceRecords(paseoHome);
}

async function writeWorkspaceRecordsAtomic(
  paseoHome: string,
  records: RawWorkspaceRecord[],
): Promise<void> {
  const filePath = workspaceRecordsPath(paseoHome);
  await mkdir(path.dirname(filePath), { recursive: true });
  const rawText = existsSync(filePath) ? await readFile(filePath, "utf8") : "";
  let nextContent: string;
  try {
    const parsed: unknown = rawText ? JSON.parse(rawText) : [];
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "workspaces" in parsed
    ) {
      nextContent = JSON.stringify(
        { ...(parsed as Record<string, unknown>), workspaces: records },
        null,
        2,
      );
    } else {
      nextContent = JSON.stringify(records, null, 2);
    }
  } catch {
    nextContent = JSON.stringify(records, null, 2);
  }

  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, `${nextContent}\n`, "utf8");
  await rename(tmpPath, filePath);
}

function deleteSqliteArchivedWorkspaces(dbPath: string, workspaceIds: string[]): Set<string> {
  const removedIds = new Set<string>();
  if (workspaceIds.length === 0) return removedIds;

  const db = openPaseoDb(dbPath, false);
  try {
    db.exec("BEGIN IMMEDIATE;");
    const stmt = db.prepare(
      "DELETE FROM workspaces WHERE workspace_id = ? AND archived_at IS NOT NULL AND archived_at != ''",
    );
    for (const wsId of workspaceIds) {
      const result = stmt.run(wsId);
      if (Number(result.changes) > 0) {
        removedIds.add(wsId);
      }
    }
    db.exec("COMMIT;");
    return removedIds;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw err;
  } finally {
    db.close();
  }
}

function deleteSqliteArchivedAgent(dbPath: string, agentId: string): boolean {
  const db = openPaseoDb(dbPath, false);
  try {
    db.exec("BEGIN IMMEDIATE;");
    const stmt = db.prepare(
      "DELETE FROM agents WHERE id = ? AND archived_at IS NOT NULL AND archived_at != ''",
    );
    const result = stmt.run(agentId);
    db.exec("COMMIT;");
    return Number(result.changes) > 0;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw err;
  } finally {
    db.close();
  }
}

function restoreSqliteWorkspaces(
  dbPath: string,
  records: RawWorkspaceRecord[],
): { restored: string[]; skipped: string[] } {
  const restored: string[] = [];
  const skipped: string[] = [];
  if (records.length === 0) return { restored, skipped };

  const db = openPaseoDb(dbPath, false);
  try {
    db.exec("BEGIN IMMEDIATE;");
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO workspaces
        (workspace_id, project_id, background, created_at, updated_at, archived_at, record_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const nowIso = new Date().toISOString();
    for (const ws of records) {
      const createdAt = typeof ws.createdAt === "string" && ws.createdAt ? ws.createdAt : nowIso;
      const updatedAt = typeof ws.updatedAt === "string" && ws.updatedAt ? ws.updatedAt : createdAt;
      const archivedAt =
        typeof ws.archivedAt === "string" && ws.archivedAt ? ws.archivedAt : nowIso;
      const normalizedRecord: RawWorkspaceRecord = {
        ...ws,
        createdAt,
        updatedAt,
        archivedAt,
      };
      const result = stmt.run(
        ws.workspaceId,
        typeof ws.projectId === "string" ? ws.projectId : null,
        ws.background ? 1 : 0,
        createdAt,
        updatedAt,
        archivedAt,
        JSON.stringify(normalizedRecord),
      );
      if (Number(result.changes) > 0) {
        restored.push(ws.workspaceId);
      } else {
        skipped.push(ws.workspaceId);
      }
    }
    db.exec("COMMIT;");
    return { restored, skipped };
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw err;
  } finally {
    db.close();
  }
}

function restoreSqliteAgents(
  dbPath: string,
  records: RawAgentRecord[],
): { restored: string[]; skipped: string[] } {
  const restored: string[] = [];
  const skipped: string[] = [];
  if (records.length === 0) return { restored, skipped };

  const db = openPaseoDb(dbPath, false);
  try {
    db.exec("BEGIN IMMEDIATE;");
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO agents
        (id, provider, cwd, workspace_id, title, last_status, internal, background,
         owner_daemon_id, owner_execution_id, created_at, updated_at, last_activity_at,
         last_user_message_at, archived_at, record_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const nowIso = new Date().toISOString();
    for (const agent of records) {
      const createdAt =
        typeof agent.createdAt === "string" && agent.createdAt ? agent.createdAt : nowIso;
      const updatedAt =
        typeof agent.updatedAt === "string" && agent.updatedAt ? agent.updatedAt : createdAt;
      const archivedAt =
        typeof agent.archivedAt === "string" && agent.archivedAt ? agent.archivedAt : nowIso;
      const provider =
        typeof agent.provider === "string" && agent.provider ? agent.provider : "unknown";
      const cwd = typeof agent.cwd === "string" ? agent.cwd : "";
      const lastStatus =
        typeof agent.lastStatus === "string" && agent.lastStatus ? agent.lastStatus : "closed";
      const normalizedRecord: RawAgentRecord = {
        ...agent,
        provider,
        cwd,
        createdAt,
        updatedAt,
        archivedAt,
        lastStatus,
      };
      const result = stmt.run(
        agent.id,
        provider,
        cwd,
        typeof agent.workspaceId === "string" ? agent.workspaceId : null,
        typeof agent.title === "string" ? agent.title : null,
        lastStatus,
        agent.internal ? 1 : 0,
        agent.background ? 1 : 0,
        typeof agent.ownerDaemonId === "string" ? agent.ownerDaemonId : null,
        typeof agent.ownerExecutionId === "string" ? agent.ownerExecutionId : null,
        createdAt,
        updatedAt,
        typeof agent.lastActivityAt === "string" ? agent.lastActivityAt : null,
        typeof agent.lastUserMessageAt === "string" ? agent.lastUserMessageAt : null,
        archivedAt,
        JSON.stringify(normalizedRecord),
      );
      if (Number(result.changes) > 0) {
        restored.push(agent.id);
      } else {
        skipped.push(agent.id);
      }
    }
    db.exec("COMMIT;");
    return { restored, skipped };
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw err;
  } finally {
    db.close();
  }
}

async function calculateDirSizeBounded(rootDir: string): Promise<number> {
  if (!existsSync(rootDir)) return 0;
  let total = 0;
  let seen = 0;
  const stack = [rootDir];

  while (stack.length > 0 && seen < MAX_DIR_STAT_ENTRIES) {
    const current = stack.pop();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= MAX_DIR_STAT_ENTRIES) break;
      seen += 1;
      const fullPath = path.join(current, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile()) {
          const info = await lstat(fullPath);
          total += info.size;
        }
      } catch {
        // Ignore unreadable entries.
      }
    }
  }
  return total;
}

async function scanLegacyAgentFiles(paseoHome: string): Promise<ScannedAgentEntry[]> {
  const agentsRoot = path.join(paseoHome, "agents");
  if (!existsSync(agentsRoot)) return [];

  const entries: ScannedAgentEntry[] = [];
  const subdirs = await readdir(agentsRoot, { withFileTypes: true });
  for (const subdir of subdirs) {
    if (!subdir.isDirectory()) continue;
    const dirPath = path.join(agentsRoot, subdir.name);
    const files = await readdir(dirPath, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const filePath = path.join(dirPath, file.name);
      try {
        const [text, fileStat] = await Promise.all([readFile(filePath, "utf8"), stat(filePath)]);
        const parsed = JSON.parse(text) as RawAgentRecord;
        if (parsed && typeof parsed.id === "string") {
          entries.push({
            source: "file",
            raw: parsed,
            filePath,
            parentDir: dirPath,
            parentDirName: subdir.name,
            sizeBytes: fileStat.size,
          });
        }
      } catch {
        // Skip unreadable or non-agent JSON files.
      }
    }
  }
  return entries;
}

function scanSqliteAgents(storage: StorageInspection): ScannedAgentEntry[] {
  const db = openPaseoDb(storage.dbPath, true);
  try {
    const timelineBytesByAgent = new Map<string, number>();
    if (storage.hasTimelineTables) {
      try {
        const rowSizes = db
          .prepare(
            `SELECT ts.agent_id AS agent_id,
                    COALESCE(SUM(LENGTH(CAST(tr.row AS BLOB))), 0) AS bytes
             FROM timeline_scopes ts
             JOIN timeline_rows tr ON tr.scope_id = ts.id
             GROUP BY ts.agent_id`,
          )
          .all();
        for (const r of rowSizes) {
          if (typeof r.agent_id === "string") {
            timelineBytesByAgent.set(
              r.agent_id,
              (timelineBytesByAgent.get(r.agent_id) ?? 0) + Number(r.bytes ?? 0),
            );
          }
        }
        const textSizes = db
          .prepare(
            `SELECT ts.agent_id AS agent_id,
                    COALESCE(SUM(LENGTH(CAST(tt.text_json AS BLOB))), 0) AS bytes
             FROM timeline_scopes ts
             JOIN timeline_text tt ON tt.scope_id = ts.id
             GROUP BY ts.agent_id`,
          )
          .all();
        for (const r of textSizes) {
          if (typeof r.agent_id === "string") {
            timelineBytesByAgent.set(
              r.agent_id,
              (timelineBytesByAgent.get(r.agent_id) ?? 0) + Number(r.bytes ?? 0),
            );
          }
        }
      } catch {
        // Timeline size estimation is optional; fall back to record_json size only.
      }
    }

    const rows = db
      .prepare(
        `SELECT id, provider, cwd, workspace_id, title, last_status, internal, background,
                owner_daemon_id, owner_execution_id, created_at, updated_at, last_activity_at,
                last_user_message_at, archived_at, record_json,
                LENGTH(CAST(record_json AS BLOB)) AS record_bytes
         FROM agents
         WHERE archived_at IS NOT NULL AND archived_at != ''
         ORDER BY archived_at DESC`,
      )
      .all();

    const entries: ScannedAgentEntry[] = [];
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      if (!id) continue;

      let parsed: Record<string, unknown> = {};
      if (typeof row.record_json === "string" && row.record_json) {
        try {
          const obj: unknown = JSON.parse(row.record_json);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // Fall back to columns if record_json cannot be parsed.
        }
      }

      const cwd =
        typeof row.cwd === "string"
          ? row.cwd
          : typeof parsed.cwd === "string"
            ? parsed.cwd
            : null;
      const raw: RawAgentRecord = {
        ...parsed,
        id,
        provider:
          typeof row.provider === "string"
            ? row.provider
            : typeof parsed.provider === "string"
              ? parsed.provider
              : null,
        cwd,
        workspaceId:
          typeof row.workspace_id === "string"
            ? row.workspace_id
            : typeof parsed.workspaceId === "string"
              ? parsed.workspaceId
              : null,
        title:
          typeof row.title === "string"
            ? row.title
            : typeof parsed.title === "string"
              ? parsed.title
              : null,
        lastStatus:
          typeof row.last_status === "string"
            ? row.last_status
            : typeof parsed.lastStatus === "string"
              ? parsed.lastStatus
              : null,
        internal: typeof row.internal === "number" ? row.internal !== 0 : Boolean(parsed.internal),
        background:
          typeof row.background === "number" ? row.background !== 0 : Boolean(parsed.background),
        ownerDaemonId:
          typeof row.owner_daemon_id === "string" ? row.owner_daemon_id : null,
        ownerExecutionId:
          typeof row.owner_execution_id === "string" ? row.owner_execution_id : null,
        createdAt:
          typeof row.created_at === "string"
            ? row.created_at
            : typeof parsed.createdAt === "string"
              ? parsed.createdAt
              : null,
        updatedAt:
          typeof row.updated_at === "string"
            ? row.updated_at
            : typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : null,
        lastActivityAt:
          typeof row.last_activity_at === "string"
            ? row.last_activity_at
            : typeof parsed.lastActivityAt === "string"
              ? parsed.lastActivityAt
              : null,
        lastUserMessageAt:
          typeof row.last_user_message_at === "string"
            ? row.last_user_message_at
            : typeof parsed.lastUserMessageAt === "string"
              ? parsed.lastUserMessageAt
              : null,
        archivedAt:
          typeof row.archived_at === "string" && row.archived_at
            ? row.archived_at
            : typeof parsed.archivedAt === "string" && parsed.archivedAt
              ? parsed.archivedAt
              : null,
      };

      const recordBytes = Number(row.record_bytes ?? 0);
      const timelineBytes = timelineBytesByAgent.get(id) ?? 0;

      entries.push({
        source: "sqlite",
        raw,
        filePath: null,
        parentDir: null,
        parentDirName: cwd ? encodeCwdDirectoryName(cwd) : "restored",
        sizeBytes: recordBytes + timelineBytes,
      });
    }
    return entries;
  } finally {
    db.close();
  }
}

async function scanAgentRecords(
  paseoHome: string,
  storage: StorageInspection,
): Promise<ScannedAgentEntry[]> {
  if (storage.hasAgentsTable) {
    return scanSqliteAgents(storage);
  }
  return scanLegacyAgentFiles(paseoHome);
}

function encodeCwdDirectoryName(cwd: string): string {
  return cwd.replace(/[:\\/]+/g, "-").replace(/^-+/, "");
}

function formatWorkspaceTitle(ws: RawWorkspaceRecord): string {
  const title = ws.title?.trim();
  if (title) return title;
  const displayName = ws.displayName?.trim();
  if (displayName) return displayName;
  if (ws.cwd) return path.basename(ws.cwd) || ws.workspaceId;
  return ws.workspaceId;
}

function formatAgentTitle(agent: RawAgentRecord): string {
  const title = agent.title?.trim();
  if (title) return title;
  return `Agent ${agent.id.slice(0, 8)}`;
}

function isSafeSegment(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  return path.basename(name) === name && !name.includes("/") && !name.includes("\\");
}

function isInsideRoot(rootDir: string, targetPath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const normalize = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(normalize(resolvedRoot), normalize(resolvedTarget));
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

async function listRecentBackups(backupRoot: string): Promise<BackupSummary[]> {
  if (!existsSync(backupRoot)) return [];
  const dirs = await readdir(backupRoot, { withFileTypes: true });
  const summaries: BackupSummary[] = [];

  for (const dir of dirs) {
    if (!dir.isDirectory() || !isSafeSegment(dir.name)) continue;
    const fullPath = path.join(backupRoot, dir.name);
    const manifestPath = path.join(fullPath, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<BackupManifest>;
      const sizeBytes = await calculateDirSizeBounded(fullPath);
      summaries.push({
        id: typeof parsed.id === "string" ? parsed.id : dir.name,
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
        path: fullPath,
        agentCount: Array.isArray(parsed.agentIds) ? parsed.agentIds.length : 0,
        workspaceCount: Array.isArray(parsed.workspaceIds) ? parsed.workspaceIds.length : 0,
        sizeBytes,
      });
    } catch {
      // Skip malformed manifests.
    }
  }

  summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return summaries.slice(0, 15);
}

function isSafeOwnedWorkspaceDir(
  paseoHome: string,
  workspace: RawWorkspaceRecord,
): string | null {
  if (!workspace.isPaseoOwnedDirectory) return null;
  if (!workspace.cwd || !workspace.workspaceId || !isSafeSegment(workspace.workspaceId)) {
    return null;
  }
  const expectedDir = path.resolve(paseoHome, "workspaces", workspace.workspaceId);
  const actualDir = path.resolve(workspace.cwd);
  const normalize = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  if (normalize(expectedDir) !== normalize(actualDir)) return null;
  if (!existsSync(actualDir)) return null;
  return actualDir;
}

function makeBackupId(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

export async function inspectCompatibility(
  paseoHome: string,
  precomputedStorage?: StorageInspection,
): Promise<CompatibilityReport> {
  const issues: Array<{ code: CompatibilityIssueCode; detail?: string }> = [];
  let paseoVersion: string | null = null;
  let workspaceWriteLocked = false;

  // 1. Verify Paseo CLI availability and version.
  const paseoBin = resolvePaseoBinary();
  try {
    const { stdout } = await execCommand(paseoBin, ["--version"], { timeout: 8_000 });
    const match = stdout.trim().match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
    paseoVersion = match ? match[0] : stdout.trim() || null;
  } catch (err) {
    issues.push({
      code: "PASEO_CLI_UNAVAILABLE",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const storage = precomputedStorage ?? inspectStorage(paseoHome);

  // 2. Validate SQLite storage when paseo.db exists (Paseo >= 0.23.0).
  if (storage.hasDbFile) {
    if (!storage.sqliteAvailable) {
      workspaceWriteLocked = true;
      issues.push({
        code: "SQLITE_UNAVAILABLE",
        detail: storage.sqliteError ?? "node:sqlite is unavailable",
      });
    } else if (storage.sqliteError) {
      workspaceWriteLocked = true;
      issues.push({
        code: "WORKSPACE_FILE_INVALID",
        detail: `paseo.db: ${storage.sqliteError}`,
      });
    } else if (storage.hasWorkspacesTable) {
      let db: SqliteDatabaseLike | null = null;
      try {
        db = openPaseoDb(storage.dbPath, true);
        const wsCols = new Set(
          db
            .prepare("PRAGMA table_info('workspaces')")
            .all()
            .map((c) => (typeof c.name === "string" ? c.name : "")),
        );
        const requiredWsCols = ["workspace_id", "archived_at", "record_json"];
        const missingWsCols = requiredWsCols.filter((c) => !wsCols.has(c));
        if (missingWsCols.length > 0) {
          workspaceWriteLocked = true;
          issues.push({
            code: "WORKSPACE_SCHEMA_CHANGED",
            detail: `paseo.db workspaces missing columns: ${missingWsCols.join(", ")}`,
          });
        }

        if (storage.hasSchemaVersionsTable) {
          const versions = db
            .prepare("SELECT module, version, min_reader_version FROM schema_versions")
            .all();
          for (const row of versions) {
            const modName = typeof row.module === "string" ? row.module : "";
            const minReader = Number(row.min_reader_version ?? 0);
            if (modName === "workspaces" && minReader > SUPPORTED_SQLITE_WORKSPACES_MIN_READER) {
              workspaceWriteLocked = true;
              issues.push({
                code: "WORKSPACE_SCHEMA_CHANGED",
                detail: `paseo.db workspaces min_reader_version=${minReader} (supported <= ${SUPPORTED_SQLITE_WORKSPACES_MIN_READER})`,
              });
            }
            if (modName === "agents" && minReader > SUPPORTED_SQLITE_AGENTS_MIN_READER) {
              issues.push({
                code: "WORKSPACE_SCHEMA_CHANGED",
                detail: `paseo.db agents min_reader_version=${minReader} (supported <= ${SUPPORTED_SQLITE_AGENTS_MIN_READER})`,
              });
            }
          }
        }
      } catch (err) {
        workspaceWriteLocked = true;
        issues.push({
          code: "WORKSPACE_FILE_INVALID",
          detail: `paseo.db: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        db?.close();
      }
    }
  }

  // 3. Validate legacy workspaces.v2.json when SQLite workspaces table is not in use.
  if (!storage.hasWorkspacesTable) {
    const projectsDir = path.join(paseoHome, "projects");
    if (existsSync(projectsDir)) {
      try {
        const files = await readdir(projectsDir);
        const newerSchemas = files.filter((name) => {
          const m = /^workspaces\.v(\d+)\.json$/i.exec(name);
          return m ? Number(m[1]) > 2 : false;
        });
        if (newerSchemas.length > 0) {
          workspaceWriteLocked = true;
          issues.push({
            code: "NEWER_WORKSPACE_SCHEMA_FILE",
            detail: newerSchemas.sort().join(", "),
          });
        }
      } catch {
        // Ignore directory read errors here; handled below if workspaces.v2.json is invalid.
      }
    }

    const wsPath = workspaceRecordsPath(paseoHome);
    if (existsSync(wsPath)) {
      try {
        const rawText = await readFile(wsPath, "utf8");
        const parsed: unknown = JSON.parse(rawText);
        const list = Array.isArray(parsed)
          ? parsed
          : parsed &&
              typeof parsed === "object" &&
              "workspaces" in parsed &&
              Array.isArray((parsed as { workspaces: unknown }).workspaces)
            ? (parsed as { workspaces: unknown[] }).workspaces
            : null;

        if (!list) {
          workspaceWriteLocked = true;
          issues.push({
            code: "WORKSPACE_SCHEMA_CHANGED",
            detail: "Unexpected top-level structure in workspaces.v2.json",
          });
        } else {
          const invalidEntry = list.find(
            (item) =>
              !item ||
              typeof item !== "object" ||
              typeof (item as Record<string, unknown>).workspaceId !== "string",
          );
          if (invalidEntry !== undefined) {
            workspaceWriteLocked = true;
            issues.push({
              code: "WORKSPACE_SCHEMA_CHANGED",
              detail: "Missing workspaceId field in workspaces.v2.json",
            });
          }
        }
      } catch (err) {
        workspaceWriteLocked = true;
        issues.push({
          code: "WORKSPACE_FILE_INVALID",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const status: CompatibilityReport["status"] = workspaceWriteLocked
    ? "incompatible"
    : issues.length > 0
      ? "warning"
      : "ok";

  return {
    status,
    paseoVersion,
    workspaceWriteLocked,
    checkedAt: new Date().toISOString(),
    issues,
  };
}

export async function listArchivedHandler(
  _input: RpcInput<typeof listArchivedRpc>,
  _context: PluginHandlerContext,
  settings: SettingsHandle,
): Promise<RpcOutput<typeof listArchivedRpc>> {
  const paseoHome = resolvePaseoHome();
  const storage = inspectStorage(paseoHome);
  const { backupRoot } = await resolveBackupRoot(paseoHome, settings);
  const [compatibility, workspacesRaw, agentEntries, backups] = await Promise.all([
    inspectCompatibility(paseoHome, storage),
    readWorkspaceRecords(paseoHome, storage).catch(() => []),
    scanAgentRecords(paseoHome, storage).catch(() => []),
    listRecentBackups(backupRoot),
  ]);

  const workspaceTitleMap = new Map<string, string>();
  for (const ws of workspacesRaw) {
    if (ws.workspaceId) {
      workspaceTitleMap.set(ws.workspaceId, formatWorkspaceTitle(ws));
    }
  }

  const archivedAgents: ArchivedAgentItem[] = [];
  const archivedAgentsByWorkspace = new Map<string, string[]>();

  for (const entry of agentEntries) {
    const archivedAt = entry.raw.archivedAt;
    if (typeof archivedAt !== "string" || !archivedAt) continue;

    const wsId = typeof entry.raw.workspaceId === "string" ? entry.raw.workspaceId : null;
    if (wsId) {
      const list = archivedAgentsByWorkspace.get(wsId) ?? [];
      list.push(entry.raw.id);
      archivedAgentsByWorkspace.set(wsId, list);
    }

    archivedAgents.push({
      id: entry.raw.id,
      title: formatAgentTitle(entry.raw),
      provider: typeof entry.raw.provider === "string" ? entry.raw.provider : null,
      model:
        typeof entry.raw.runtimeInfo?.model === "string"
          ? entry.raw.runtimeInfo.model
          : typeof entry.raw.config?.model === "string"
            ? entry.raw.config.model
            : null,
      workspaceId: wsId,
      workspaceTitle: wsId ? (workspaceTitleMap.get(wsId) ?? wsId) : null,
      cwd: typeof entry.raw.cwd === "string" ? entry.raw.cwd : null,
      archivedAt,
      createdAt: typeof entry.raw.createdAt === "string" ? entry.raw.createdAt : null,
      updatedAt: typeof entry.raw.updatedAt === "string" ? entry.raw.updatedAt : null,
      background: Boolean(entry.raw.background),
      sizeBytes: entry.sizeBytes,
    });
  }

  archivedAgents.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));

  const archivedWorkspaces: ArchivedWorkspaceItem[] = [];
  for (const ws of workspacesRaw) {
    const archivedAt = ws.archivedAt;
    if (typeof archivedAt !== "string" || !archivedAt) continue;
    const agentIds = archivedAgentsByWorkspace.get(ws.workspaceId) ?? [];
    const safeDir = isSafeOwnedWorkspaceDir(paseoHome, ws);
    const directorySizeBytes = safeDir ? await calculateDirSizeBounded(safeDir) : 0;

    archivedWorkspaces.push({
      workspaceId: ws.workspaceId,
      title: formatWorkspaceTitle(ws),
      displayName: typeof ws.displayName === "string" ? ws.displayName : null,
      cwd: typeof ws.cwd === "string" ? ws.cwd : "",
      branch: typeof ws.branch === "string" ? ws.branch : null,
      kind: typeof ws.kind === "string" ? ws.kind : null,
      archivedAt,
      createdAt: typeof ws.createdAt === "string" ? ws.createdAt : null,
      isPaseoOwnedDirectory: Boolean(ws.isPaseoOwnedDirectory),
      isPaseoOwnedWorktree: Boolean(ws.isPaseoOwnedWorktree),
      directoryExists: Boolean(safeDir),
      directorySizeBytes,
      archivedAgentIds: agentIds,
      archivedAgentCount: agentIds.length,
    });
  }

  archivedWorkspaces.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));

  return {
    paseoHome,
    effectiveBackupDir: backupRoot,
    compatibility,
    agents: archivedAgents,
    workspaces: archivedWorkspaces,
    backups,
  };
}

export async function purgeArchivedHandler(
  input: RpcInput<typeof purgeArchivedRpc>,
  context: PluginHandlerContext,
  settings: SettingsHandle,
): Promise<RpcOutput<typeof purgeArchivedRpc>> {
  const paseoHome = resolvePaseoHome();
  const storage = inspectStorage(paseoHome);
  const { backupRoot, deleteOwnedWorkspaceDirDefault } = await resolveBackupRoot(
    paseoHome,
    settings,
  );
  const shouldDeleteOwnedDir =
    input.deleteOwnedWorkspaceDir ?? deleteOwnedWorkspaceDirDefault;

  const errors: Array<{
    kind: "agent" | "workspace" | "backup";
    id: string;
    code: OperationErrorCode;
    detail?: string;
  }> = [];
  const deletedAgentIds: string[] = [];
  const deletedWorkspaceIds: string[] = [];
  const removedWorkspaceDirs: string[] = [];
  let reclaimedBytes = 0;

  const [compatibility, workspacesRaw, agentEntries] = await Promise.all([
    inspectCompatibility(paseoHome, storage),
    readWorkspaceRecords(paseoHome, storage).catch(() => []),
    scanAgentRecords(paseoHome, storage).catch(() => []),
  ]);

  const archivedWorkspaceMap = new Map<string, RawWorkspaceRecord>();
  for (const ws of workspacesRaw) {
    if (typeof ws.archivedAt === "string" && ws.archivedAt && ws.workspaceId) {
      archivedWorkspaceMap.set(ws.workspaceId, ws);
    }
  }

  const archivedAgentMap = new Map<string, ScannedAgentEntry>();
  for (const entry of agentEntries) {
    if (typeof entry.raw.archivedAt === "string" && entry.raw.archivedAt) {
      archivedAgentMap.set(entry.raw.id, entry);
    }
  }

  // Re-validate every requested workspace is archived (active workspaces are protected).
  const targetWorkspaces: RawWorkspaceRecord[] = [];
  const targetWorkspaceIdSet = new Set<string>();
  if (input.workspaceIds.length > 0 && compatibility.workspaceWriteLocked) {
    for (const wsId of input.workspaceIds) {
      errors.push({
        kind: "workspace",
        id: wsId,
        code: "WORKSPACE_SCHEMA_UNSUPPORTED",
        detail: compatibility.issues.map((i) => i.detail ?? i.code).join("; "),
      });
    }
  } else {
    for (const wsId of input.workspaceIds) {
      const ws = archivedWorkspaceMap.get(wsId);
      if (!ws) {
        errors.push({
          kind: "workspace",
          id: wsId,
          code: "NOT_ARCHIVED_WORKSPACE",
        });
        continue;
      }
      if (!targetWorkspaceIdSet.has(wsId)) {
        targetWorkspaceIdSet.add(wsId);
        targetWorkspaces.push(ws);
      }
    }
  }

  // Re-validate every requested agent is archived, and include archived agents of selected workspaces.
  const targetAgentIdSet = new Set<string>();
  for (const agentId of input.agentIds) {
    if (!archivedAgentMap.has(agentId)) {
      errors.push({
        kind: "agent",
        id: agentId,
        code: "NOT_ARCHIVED_AGENT",
      });
      continue;
    }
    targetAgentIdSet.add(agentId);
  }
  for (const [agentId, entry] of archivedAgentMap.entries()) {
    const wsId = typeof entry.raw.workspaceId === "string" ? entry.raw.workspaceId : null;
    if (wsId && targetWorkspaceIdSet.has(wsId)) {
      targetAgentIdSet.add(agentId);
    }
  }

  const targetAgentIds = Array.from(targetAgentIdSet);

  if (targetAgentIds.length === 0 && targetWorkspaces.length === 0) {
    return {
      backupPath: null,
      deletedAgentIds,
      deletedWorkspaceIds,
      removedWorkspaceDirs,
      reclaimedBytes,
      errors,
      requiresDaemonRestartNote: false,
    };
  }

  // Step 1: Backup first if requested. Any backup error aborts deletion completely.
  let backupPath: string | null = null;
  if (input.backup) {
    try {
      const now = new Date();
      let backupId = makeBackupId(now);
      let targetDir = path.join(backupRoot, backupId);
      if (existsSync(targetDir)) {
        backupId = `${backupId}-${now.getMilliseconds()}`;
        targetDir = path.join(backupRoot, backupId);
      }

      const agentsBackupDir = path.join(targetDir, "agents");
      const workspacesBackupDir = path.join(targetDir, "workspaces");

      await mkdir(agentsBackupDir, { recursive: true });
      await mkdir(workspacesBackupDir, { recursive: true });

      const timelineNotes: Record<string, string> = {};
      const agentRelativeDirs: Record<string, string> = {};

      for (const agentId of targetAgentIds) {
        const entry = archivedAgentMap.get(agentId);
        if (!entry) continue;
        agentRelativeDirs[agentId] = entry.parentDirName;

        await writeFile(
          path.join(agentsBackupDir, `${agentId}.json`),
          `${JSON.stringify(entry.raw, null, 2)}\n`,
          "utf8",
        );

        try {
          const timeline = await context.paseo.agents
            .ref(agentId)
            .timeline.refetch({ direction: "tail", limit: 200 });
          await writeFile(
            path.join(agentsBackupDir, `${agentId}.timeline.json`),
            `${JSON.stringify(timeline, null, 2)}\n`,
            "utf8",
          );
        } catch (timelineErr) {
          timelineNotes[agentId] =
            timelineErr instanceof Error ? timelineErr.message : String(timelineErr);
        }
      }

      for (const ws of targetWorkspaces) {
        await writeFile(
          path.join(workspacesBackupDir, `${ws.workspaceId}.json`),
          `${JSON.stringify(ws, null, 2)}\n`,
          "utf8",
        );
      }

      const manifest: BackupManifest = {
        id: backupId,
        createdAt: now.toISOString(),
        paseoHome,
        storageMode: storage.hasAgentsTable || storage.hasWorkspacesTable ? "sqlite" : "json",
        agentIds: targetAgentIds,
        workspaceIds: targetWorkspaces.map((ws) => ws.workspaceId),
        agentRelativeDirs,
        timelineNotes,
      };

      await writeFile(
        path.join(targetDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
      );

      backupPath = targetDir;
    } catch (err) {
      errors.push({
        kind: "backup",
        id: "backup",
        code: "BACKUP_FAILED",
        detail: err instanceof Error ? err.message : String(err),
      });
      return {
        backupPath: null,
        deletedAgentIds,
        deletedWorkspaceIds,
        removedWorkspaceDirs,
        reclaimedBytes,
        errors,
        requiresDaemonRestartNote: false,
      };
    }
  }

  // Step 2: Permanently delete archived agents via official Paseo CLI.
  const paseoBin = resolvePaseoBinary();
  const touchedAgentDirs = new Set<string>();

  for (const agentId of targetAgentIds) {
    const entry = archivedAgentMap.get(agentId);
    try {
      await execCommand(
        paseoBin,
        ["agent", "delete", agentId, "--json", "--home", paseoHome],
        { timeout: 30_000 },
      );
      deletedAgentIds.push(agentId);
      if (entry) {
        reclaimedBytes += entry.sizeBytes;
        if (entry.parentDir) touchedAgentDirs.add(entry.parentDir);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (entry && /not found/i.test(detail)) {
        if (entry.source === "file" && entry.filePath && existsSync(entry.filePath)) {
          try {
            await rm(entry.filePath, { force: true });
            deletedAgentIds.push(agentId);
            reclaimedBytes += entry.sizeBytes;
            if (entry.parentDir) touchedAgentDirs.add(entry.parentDir);
            continue;
          } catch {
            // Fall through to report original error.
          }
        } else if (entry.source === "sqlite" && storage.hasAgentsTable) {
          try {
            if (deleteSqliteArchivedAgent(storage.dbPath, agentId)) {
              deletedAgentIds.push(agentId);
              reclaimedBytes += entry.sizeBytes;
              continue;
            }
          } catch {
            // Fall through to report original error.
          }
        }
      }
      errors.push({
        kind: "agent",
        id: agentId,
        code: "AGENT_DELETE_FAILED",
        detail,
      });
    }
  }

  for (const dirPath of touchedAgentDirs) {
    try {
      if (existsSync(dirPath)) {
        const remaining = await readdir(dirPath);
        if (remaining.length === 0) {
          await rm(dirPath, { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort cleanup of empty agent directories.
    }
  }

  // Step 3: Remove selected archived workspaces from SQLite (Paseo >= 0.23) or workspaces.v2.json.
  if (targetWorkspaces.length > 0) {
    try {
      let removedIds: Set<string>;
      if (storage.hasWorkspacesTable) {
        removedIds = deleteSqliteArchivedWorkspaces(
          storage.dbPath,
          targetWorkspaces.map((ws) => ws.workspaceId),
        );
      } else {
        const latestRecords = await readLegacyWorkspaceRecords(paseoHome);
        removedIds = new Set<string>();
        const remainingRecords = latestRecords.filter((ws) => {
          if (
            targetWorkspaceIdSet.has(ws.workspaceId) &&
            typeof ws.archivedAt === "string" &&
            ws.archivedAt
          ) {
            removedIds.add(ws.workspaceId);
            return false;
          }
          return true;
        });

        if (removedIds.size > 0) {
          await writeWorkspaceRecordsAtomic(paseoHome, remainingRecords);
        }
      }

      for (const ws of targetWorkspaces) {
        if (!removedIds.has(ws.workspaceId)) continue;
        deletedWorkspaceIds.push(ws.workspaceId);
        if (shouldDeleteOwnedDir) {
          const safeDir = isSafeOwnedWorkspaceDir(paseoHome, ws);
          if (safeDir) {
            try {
              const dirBytes = await calculateDirSizeBounded(safeDir);
              await rm(safeDir, { recursive: true, force: true });
              removedWorkspaceDirs.push(safeDir);
              reclaimedBytes += dirBytes;
            } catch (dirErr) {
              errors.push({
                kind: "workspace",
                id: ws.workspaceId,
                code: "WORKSPACE_DIR_DELETE_FAILED",
                detail: dirErr instanceof Error ? dirErr.message : String(dirErr),
              });
            }
          }
        }
      }
    } catch (err) {
      for (const ws of targetWorkspaces) {
        errors.push({
          kind: "workspace",
          id: ws.workspaceId,
          code: "WORKSPACE_DELETE_FAILED",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    backupPath,
    deletedAgentIds,
    deletedWorkspaceIds,
    removedWorkspaceDirs,
    reclaimedBytes,
    errors,
    requiresDaemonRestartNote: deletedWorkspaceIds.length > 0,
  };
}

export async function restoreBackupHandler(
  input: RpcInput<typeof restoreBackupRpc>,
  _context: PluginHandlerContext,
  settings: SettingsHandle,
): Promise<RpcOutput<typeof restoreBackupRpc>> {
  const paseoHome = resolvePaseoHome();
  const storage = inspectStorage(paseoHome);
  const { backupRoot } = await resolveBackupRoot(paseoHome, settings);
  const errors: Array<{
    kind: "agent" | "workspace" | "backup";
    id: string;
    code: OperationErrorCode;
    detail?: string;
  }> = [];
  const restoredAgentIds: string[] = [];
  const skippedAgentIds: string[] = [];
  const restoredWorkspaceIds: string[] = [];
  const skippedWorkspaceIds: string[] = [];

  if (!isSafeSegment(input.backupId)) {
    errors.push({
      kind: "backup",
      id: input.backupId,
      code: "BACKUP_NOT_FOUND",
    });
    return {
      backupId: input.backupId,
      restoredAgentIds,
      skippedAgentIds,
      restoredWorkspaceIds,
      skippedWorkspaceIds,
      errors,
      requiresDaemonRestartNote: false,
    };
  }

  const backupDir = path.join(backupRoot, input.backupId);
  const manifestPath = path.join(backupDir, "manifest.json");
  if (!isInsideRoot(backupRoot, backupDir) || !existsSync(manifestPath)) {
    errors.push({
      kind: "backup",
      id: input.backupId,
      code: "BACKUP_NOT_FOUND",
    });
    return {
      backupId: input.backupId,
      restoredAgentIds,
      skippedAgentIds,
      restoredWorkspaceIds,
      skippedWorkspaceIds,
      errors,
      requiresDaemonRestartNote: false,
    };
  }

  let manifest: Partial<BackupManifest>;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<BackupManifest>;
  } catch (err) {
    errors.push({
      kind: "backup",
      id: input.backupId,
      code: "RESTORE_FAILED",
      detail: err instanceof Error ? err.message : String(err),
    });
    return {
      backupId: input.backupId,
      restoredAgentIds,
      skippedAgentIds,
      restoredWorkspaceIds,
      skippedWorkspaceIds,
      errors,
      requiresDaemonRestartNote: false,
    };
  }

  // Restore workspace records without overwriting existing entries (blocked if schema changed).
  const workspacesBackupDir = path.join(backupDir, "workspaces");
  const compatibility = await inspectCompatibility(paseoHome, storage);
  if (existsSync(workspacesBackupDir)) {
    if (compatibility.workspaceWriteLocked) {
      errors.push({
        kind: "workspace",
        id: input.backupId,
        code: "WORKSPACE_SCHEMA_UNSUPPORTED",
        detail: compatibility.issues.map((i) => i.detail ?? i.code).join("; "),
      });
    } else {
      try {
        const wsFiles = await readdir(workspacesBackupDir, { withFileTypes: true });
        const parsedWorkspaces: RawWorkspaceRecord[] = [];
        for (const file of wsFiles) {
          if (!file.isFile() || !file.name.endsWith(".json")) continue;
          try {
            const parsed = JSON.parse(
              await readFile(path.join(workspacesBackupDir, file.name), "utf8"),
            ) as RawWorkspaceRecord;
            if (!parsed || typeof parsed.workspaceId !== "string") continue;
            parsedWorkspaces.push(parsed);
          } catch (err) {
            errors.push({
              kind: "workspace",
              id: file.name,
              code: "RESTORE_FAILED",
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (storage.hasWorkspacesTable) {
          const result = restoreSqliteWorkspaces(storage.dbPath, parsedWorkspaces);
          restoredWorkspaceIds.push(...result.restored);
          skippedWorkspaceIds.push(...result.skipped);
        } else {
          const existingWorkspaces = await readLegacyWorkspaceRecords(paseoHome);
          const existingIds = new Set(existingWorkspaces.map((w) => w.workspaceId));
          const toAdd: RawWorkspaceRecord[] = [];
          for (const parsed of parsedWorkspaces) {
            if (existingIds.has(parsed.workspaceId)) {
              skippedWorkspaceIds.push(parsed.workspaceId);
            } else {
              existingIds.add(parsed.workspaceId);
              toAdd.push(parsed);
              restoredWorkspaceIds.push(parsed.workspaceId);
            }
          }
          if (toAdd.length > 0) {
            await writeWorkspaceRecordsAtomic(paseoHome, [...existingWorkspaces, ...toAdd]);
          }
        }
      } catch (err) {
        errors.push({
          kind: "workspace",
          id: input.backupId,
          code: "RESTORE_FAILED",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Restore agent metadata without overwriting existing records.
  const agentsBackupDir = path.join(backupDir, "agents");
  if (existsSync(agentsBackupDir)) {
    const agentFiles = await readdir(agentsBackupDir, { withFileTypes: true });
    if (storage.hasAgentsTable) {
      const parsedAgents: RawAgentRecord[] = [];
      for (const file of agentFiles) {
        if (
          !file.isFile() ||
          !file.name.endsWith(".json") ||
          file.name.endsWith(".timeline.json")
        ) {
          continue;
        }
        try {
          const rawText = await readFile(path.join(agentsBackupDir, file.name), "utf8");
          const parsed = JSON.parse(rawText) as RawAgentRecord;
          if (!parsed || typeof parsed.id !== "string" || !isSafeSegment(parsed.id)) continue;
          parsedAgents.push(parsed);
        } catch (err) {
          errors.push({
            kind: "agent",
            id: file.name,
            code: "RESTORE_FAILED",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
      try {
        const result = restoreSqliteAgents(storage.dbPath, parsedAgents);
        restoredAgentIds.push(...result.restored);
        skippedAgentIds.push(...result.skipped);
      } catch (err) {
        errors.push({
          kind: "agent",
          id: input.backupId,
          code: "RESTORE_FAILED",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      const agentsRoot = path.join(paseoHome, "agents");
      for (const file of agentFiles) {
        if (
          !file.isFile() ||
          !file.name.endsWith(".json") ||
          file.name.endsWith(".timeline.json")
        ) {
          continue;
        }
        try {
          const rawText = await readFile(path.join(agentsBackupDir, file.name), "utf8");
          const parsed = JSON.parse(rawText) as RawAgentRecord;
          if (!parsed || typeof parsed.id !== "string" || !isSafeSegment(parsed.id)) continue;

          const savedDirName = manifest.agentRelativeDirs?.[parsed.id];
          const fallbackDirName =
            typeof parsed.cwd === "string" && parsed.cwd
              ? encodeCwdDirectoryName(parsed.cwd)
              : "restored";
          const dirName =
            savedDirName && isSafeSegment(savedDirName)
              ? savedDirName
              : isSafeSegment(fallbackDirName)
                ? fallbackDirName
                : "restored";

          const destDir = path.join(agentsRoot, dirName);
          const destFile = path.join(destDir, `${parsed.id}.json`);
          if (!isInsideRoot(agentsRoot, destFile)) continue;

          if (existsSync(destFile)) {
            skippedAgentIds.push(parsed.id);
            continue;
          }

          await mkdir(destDir, { recursive: true });
          await writeFile(destFile, rawText, "utf8");
          restoredAgentIds.push(parsed.id);
        } catch (err) {
          errors.push({
            kind: "agent",
            id: file.name,
            code: "RESTORE_FAILED",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  return {
    backupId: input.backupId,
    restoredAgentIds,
    skippedAgentIds,
    restoredWorkspaceIds,
    skippedWorkspaceIds,
    errors,
    requiresDaemonRestartNote: restoredAgentIds.length > 0 || restoredWorkspaceIds.length > 0,
  };
}
