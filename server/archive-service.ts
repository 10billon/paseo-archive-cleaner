import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
  archivedAt?: string | null;
  title?: string | null;
  background?: boolean;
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
  raw: RawAgentRecord;
  filePath: string;
  parentDir: string;
  parentDirName: string;
  sizeBytes: number;
}

interface BackupManifest {
  id: string;
  createdAt: string;
  paseoHome: string;
  agentIds: string[];
  workspaceIds: string[];
  agentRelativeDirs?: Record<string, string>;
  timelineNotes?: Record<string, string>;
}

type SettingsHandle = PluginSettings<(typeof archiveCleanerSettings)["schema"]>;

const MAX_DIR_STAT_ENTRIES = 2_000;

export function resolvePaseoHome(): string {
  const envHome = process.env.PASEO_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), ".paseo");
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

function workspaceRecordsPath(paseoHome: string): string {
  return path.join(paseoHome, "projects", "workspaces.v2.json");
}

async function readWorkspaceRecords(paseoHome: string): Promise<RawWorkspaceRecord[]> {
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

async function scanAgentFiles(paseoHome: string): Promise<ScannedAgentEntry[]> {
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

export async function inspectCompatibility(paseoHome: string): Promise<CompatibilityReport> {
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

  // 2. Detect newer workspace registry schema files (e.g. workspaces.v3.json).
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

  // 3. Validate workspaces.v2.json structure when present.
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
  const { backupRoot } = await resolveBackupRoot(paseoHome, settings);
  const [compatibility, workspacesRaw, agentEntries, backups] = await Promise.all([
    inspectCompatibility(paseoHome),
    readWorkspaceRecords(paseoHome).catch(() => []),
    scanAgentFiles(paseoHome),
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
    inspectCompatibility(paseoHome),
    readWorkspaceRecords(paseoHome).catch(() => []),
    scanAgentFiles(paseoHome),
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
        touchedAgentDirs.add(entry.parentDir);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (entry && existsSync(entry.filePath) && /not found/i.test(detail)) {
        try {
          await rm(entry.filePath, { force: true });
          deletedAgentIds.push(agentId);
          reclaimedBytes += entry.sizeBytes;
          touchedAgentDirs.add(entry.parentDir);
          continue;
        } catch {
          // Fall through to report original error.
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

  // Step 3: Atomically remove selected archived workspaces from workspaces.v2.json.
  if (targetWorkspaces.length > 0) {
    try {
      const latestRecords = await readWorkspaceRecords(paseoHome);
      const removedIds = new Set<string>();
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
  const compatibility = await inspectCompatibility(paseoHome);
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
        const existingWorkspaces = await readWorkspaceRecords(paseoHome);
        const existingIds = new Set(existingWorkspaces.map((w) => w.workspaceId));
        const toAdd: RawWorkspaceRecord[] = [];
        const wsFiles = await readdir(workspacesBackupDir, { withFileTypes: true });

        for (const file of wsFiles) {
          if (!file.isFile() || !file.name.endsWith(".json")) continue;
          try {
            const parsed = JSON.parse(
              await readFile(path.join(workspacesBackupDir, file.name), "utf8"),
            ) as RawWorkspaceRecord;
            if (!parsed || typeof parsed.workspaceId !== "string") continue;
            if (existingIds.has(parsed.workspaceId)) {
              skippedWorkspaceIds.push(parsed.workspaceId);
            } else {
              existingIds.add(parsed.workspaceId);
              toAdd.push(parsed);
              restoredWorkspaceIds.push(parsed.workspaceId);
            }
          } catch (err) {
            errors.push({
              kind: "workspace",
              id: file.name,
              code: "RESTORE_FAILED",
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (toAdd.length > 0) {
          await writeWorkspaceRecordsAtomic(paseoHome, [...existingWorkspaces, ...toAdd]);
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

  // Restore agent metadata JSON files without overwriting existing files.
  const agentsBackupDir = path.join(backupDir, "agents");
  if (existsSync(agentsBackupDir)) {
    const agentFiles = await readdir(agentsBackupDir, { withFileTypes: true });
    const agentsRoot = path.join(paseoHome, "agents");

    for (const file of agentFiles) {
      if (!file.isFile() || !file.name.endsWith(".json") || file.name.endsWith(".timeline.json")) {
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
