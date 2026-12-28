# Paseo Archive Cleaner

**English** | [한국어](./README.ko.md)

> Select, back up, restore, and permanently delete archived Paseo agents and workspaces directly from the sidebar — 100% local, zero external network calls, and English/Korean UI support.

![Archive Cleaner screenshot](./assets/screenshot-en.png)

## Features

- **Quick sidebar access**: View the archived item count in the sidebar footer (`Archive Cleaner`) and click to open a checkbox popover, or expand into the full-screen view (also available via `Ctrl+K` Command Center).
- **Filtering and size estimates**: Filter by All / Agents / Workspaces, search by title or path, and see estimated disk sizes per item and for the current selection.
- **Active session protection**: The server re-validates `archivedAt` before listing and again immediately before deleting, ensuring active agents and workspaces are never touched.
- **Two-step safety (confirmation + local backup + restore)**:
  - Explicit confirmation required before any deletion (inline confirmation in popover, modal in full screen).
  - **Backup & delete** exports metadata and recent timelines into a timestamped backup folder first; if backup fails, deletion is aborted.
  - Restore previous backups from the full-screen view without overwriting existing entries.
- **Bilingual UI**: English (`en`) default with automatic Korean (`ko`) translation following Paseo's language setting.
- **100% local operation**: No external network requests, no telemetry, and no LLM token usage.

## Local files accessed

Paths are resolved dynamically via `PASEO_HOME` or `path.join(os.homedir(), ".paseo")` across Windows, macOS, and Linux.

- **Read**:
  - `<PASEO_HOME>/agents/*/*.json` (archived agent metadata)
  - `<PASEO_HOME>/projects/workspaces.v2.json` (archived workspace records)
  - Recent agent timeline pages via the host daemon when creating backups
- **Modified / deleted (archived items confirmed by the user only)**:
  - Archived agents: permanently deleted through the official `paseo agent delete <id>` CLI command
  - Archived workspaces: removed atomically from `<PASEO_HOME>/projects/workspaces.v2.json`
  - *(Optional)* If explicitly checked in the confirmation dialog, Paseo-owned directories under `<PASEO_HOME>/workspaces/<workspaceId>` are deleted. User project repositories are never deleted.
- **Backup location**:
  - Default: `<PASEO_HOME>/plugin-data/archive-cleaner/backups/backup-YYYYMMDD-HHmmss/`
  - Configurable under **Settings → Plugins → Archive Cleaner**

## Requirements

- Paseo `>= 0.22.4`
- Supported OS: Windows / macOS / Linux
- `paseo` CLI available on the daemon host

## Installation

Install from **Settings → Plugins** in Paseo once listed, or install directly from GitHub:

```bash
# Install directly from GitHub (pinned to release tag)
paseo plugin add git:10billon/paseo-archive-cleaner --ref v1.0.0

# Install from a local development folder
paseo plugin install /absolute/path/to/archive-cleaner
```

## Development

```bash
npm install
npm run typecheck
paseo plugin reload archive-cleaner
```

## Security & permissions

- As a Paseo plugin, server code runs on the daemon host with the host user's permissions to manage local Paseo files and run `paseo agent delete`.
- All plugin RPCs use Paseo's default owner-only permission (`daemon.manage`).
- No data is ever transmitted to external servers.
- **Paseo 0.22.4 note**: Because Paseo 0.22.4 has no workspace hard-delete RPC, workspace records are updated directly in `workspaces.v2.json`. Restart Paseo once to reflect removed or restored workspaces in the built-in Archived Workspaces view.

## License

MIT — [LICENSE](./LICENSE)
