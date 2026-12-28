import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  inspectCompatibility,
  listArchivedHandler,
  purgeArchivedHandler,
  restoreBackupHandler,
  resolvePaseoHome,
} from "./server/archive-service";
import {
  archiveCleanerSettings,
  listArchivedRpc,
  purgeArchivedRpc,
  restoreBackupRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(archiveCleanerSettings);
  let notifiedSignature: string | null = null;

  async function notifyIfIncompatible(report: Awaited<ReturnType<typeof inspectCompatibility>>) {
    if (report.status === "ok" || report.issues.length === 0) return;
    const signature = `${report.status}:${report.issues.map((i) => i.code).join(",")}`;
    if (signature === notifiedSignature) return;
    notifiedSignature = signature;

    const summary = report.issues.map((i) => (i.detail ? `${i.code} (${i.detail})` : i.code)).join(", ");
    try {
      await server.notifications.send({
        title: "Archive Cleaner compatibility alert",
        body: report.workspaceWriteLocked
          ? `Paseo storage format changed (${summary}). Workspace edits were automatically locked for safety.`
          : `Compatibility warning detected (${summary}).`,
        key: `archive-cleaner-compat:${signature}`,
      });
    } catch {
      // Notifications are best-effort; never block plugin startup or RPCs.
    }
  }

  // Run one startup compatibility self-check in the background.
  void inspectCompatibility(resolvePaseoHome())
    .then((report) => notifyIfIncompatible(report))
    .catch(() => {});

  server.handle(listArchivedRpc, async (input, context) => {
    const result = await listArchivedHandler(input, context, settings);
    void notifyIfIncompatible(result.compatibility);
    return result;
  });

  server.handle(purgeArchivedRpc, (input, context) =>
    purgeArchivedHandler(input, context, settings),
  );

  server.handle(restoreBackupRpc, (input, context) =>
    restoreBackupHandler(input, context, settings),
  );

  return () => {};
}
