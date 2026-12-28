import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  listArchivedHandler,
  purgeArchivedHandler,
  restoreBackupHandler,
} from "./server/archive-service";
import {
  archiveCleanerSettings,
  listArchivedRpc,
  purgeArchivedRpc,
  restoreBackupRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(archiveCleanerSettings);

  server.handle(listArchivedRpc, (input, context) =>
    listArchivedHandler(input, context, settings),
  );

  server.handle(purgeArchivedRpc, (input, context) =>
    purgeArchivedHandler(input, context, settings),
  );

  server.handle(restoreBackupRpc, (input, context) =>
    restoreBackupHandler(input, context, settings),
  );

  return () => {};
}
