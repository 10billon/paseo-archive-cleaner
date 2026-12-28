# Archive Cleaner

Archive Cleaner lets you review, back up, restore, and permanently delete archived Paseo agents and workspaces from the sidebar.

## How it works

Archive Cleaner adds a sidebar footer row showing the count of archived agents and workspaces on the selected host. Selecting the row opens a compact checkbox popover (or bottom sheet on narrow screens), and the expand action or Command Center entry opens a full-screen management view.

You can filter by type or search by title and path, review estimated disk sizes, select individual items or all visible items, and run either **Backup & delete** or **Delete permanently** after an explicit confirmation step. In the full-screen view, recent backups can be copied by path or restored back into Paseo storage without overwriting existing entries.

## Setup

- Supported Paseo versions: 0.22.4 or later.
- Supported host operating systems: Windows, macOS, and Linux.
- Requires the `paseo` CLI to be available on the daemon host (used for `paseo agent delete`).
- Optional host settings under **Settings > Plugins > Archive Cleaner**:
  - **Backup directory**: custom folder for timestamped backups. When empty, defaults to `<PASEO_HOME>/plugin-data/archive-cleaner/backups`.
  - **Delete Paseo-owned workspace folders by default**: whether to pre-check deletion of Paseo-created directories under `<PASEO_HOME>/workspaces/<workspaceId>` when removing an archived workspace.

## Data access, permissions, and limitations

- **Local-only operation**: the plugin makes no external network requests and sends no data to third-party services or LLM providers.
- **Files read**: archived agent JSON files under `<PASEO_HOME>/agents/`, workspace records in `<PASEO_HOME>/projects/workspaces.v2.json`, backup manifests under the configured backup directory, and recent agent timeline pages via the host daemon when creating backups.
- **Files modified or deleted**:
  - Archived agents are permanently deleted through the local `paseo agent delete` command.
  - Archived workspace records are removed atomically from `<PASEO_HOME>/projects/workspaces.v2.json`.
  - If explicitly checked during confirmation, Paseo-owned directories matching `<PASEO_HOME>/workspaces/<workspaceId>` are deleted. User-owned project repositories and active (non-archived) agents or workspaces are never modified or deleted.
  - Backups are written as timestamped folders containing `manifest.json`, agent metadata and recent timeline JSON files, and workspace record JSON files. If backup creation fails, deletion is aborted.
- **Permissions**: plugin RPCs use the default owner-only (`daemon.manage`) permission.
- **Limitation on Paseo 0.22.4**: because Paseo 0.22.4 does not expose a workspace hard-delete RPC, removing or restoring workspace records updates `workspaces.v2.json` on disk; restarting Paseo may be required for the built-in Archived Workspaces view to reflect those changes.
