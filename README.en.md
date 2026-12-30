# dsh-window-keeper-mac

[简体中文](README.md) | **English**

Remember the DeepSeek Harness desktop window size on macOS: it restores the geometry you left behind on the next launch, and after a DSH upgrade replaces the app bundle, one switch in settings re-applies the support patch.

[![npm](https://img.shields.io/npm/v/dsh-window-keeper-mac)](https://www.npmjs.com/package/dsh-window-keeper-mac)
![platform](https://img.shields.io/badge/platform-macOS-000000)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.1%20~%200.4.x-4B6BFB)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

## The problem

The DSH desktop shell creates its main window with a hard-coded geometry and never records it, so every launch snaps back to 1280×820. Electron only lets the **main process** create and resize that window, and a DSH plugin runs in the desktop host child process — it cannot reach a `BrowserWindow`. On macOS an external helper cannot resize another application's window without the Accessibility permission, which most users have not granted and which cannot be requested reliably from a plugin.

So this plugin does the only thing that works without system permissions: it keeps a small, version-independent patch in the shell's `lib/main.js` that records the window geometry on close/quit and applies it before the window is created, and it owns everything around that patch — detecting when a DSH upgrade silently removed it, re-applying it, verifying the result, and keeping a pristine backup.

## What it does

- **Restore**: on every launch, the saved normal bounds and maximized flag are applied before the window is created, so there is no "small window first, then jumps" flash. Saves are debounced on move/resize/maximize and captured immediately on close and quit; macOS fullscreen never overwrites normal bounds, and the titlebar is verified to sit within a visible work area.
- **Detect**: after a DSH upgrade replaces `app.asar`, the settings status line says the patch is gone (and from which version it disappeared).
- **Re-apply**: in **Settings → Window memory**, click **Re-enable** (or toggle `reapplyNow`). The patch is rebuilt from the live `lib/main.js` inside a dedicated Worker Thread (keeping the DSH host event loop responsive), verified, installed, and the status says a restart is needed; you can also toggle **Auto re-apply after upgrade** (`autoReapply`) right on the page (also smoothly auto-upgrades older patches when a matching backup exists). Top-level `width` and `height` inside `BrowserWindow` options are matched independently of property order.
- **Multi-display profiles**: remembers independent window geometry per connected display topology (up to 8 layouts kept and shown in the Settings UI, minimum recorded size `520×600`; e.g. laptop-only vs. docked external monitor), clamps oversized restored bounds to the target display `workArea` when switching to an unrecorded smaller display, and falls back cleanly to legacy single-profile files.
- **Smooth patch upgrades**: detects installed patch version (e.g. v1/v2/v3/v4 → v5) and upgrades directly from the pristine backup in one atomic swap via the **Update patch** button.
- **Enhanced Settings UI**: semantic status badge (green/yellow/red), structured detail rows (including **Saved at** and local-time **Last restore**), dedicated DSH 0.3 settings sidebar icon, host-backed **Refresh** (`refreshNow`), one-click **Clear saved size** (`resetGeometryNow`), and **Copy diagnostics** (includes `pluginVersion`, redacts `/Users/<name>` to `~`, and surfaces clipboard errors), with automatic Simplified Chinese / English localization.
- **Verify**: the rebuilt archive is read back with **Electron's own asar reader** (not the plugin's parser), and after the rename its SHA-256 is compared with the staged file, rolling back automatically from backup if the post-rename digest ever mismatches.
- **Revert**: `revertNow` (or **Restore official bundle**), or the `window_keeper` tool with `action: "revert"`, restores the pristine `app.asar` this plugin saved. Restores are refused when the backup no longer matches the running version.

## Install

From the plugin market entry, or:

```sh
# npm package (recommended)
dsh plugin --profile desktop add dsh-window-keeper-mac

# or straight from this repository
dsh plugin --profile desktop add github:wphhyan/dsh-window-keeper-mac
```

The desktop app also accepts a local directory through **Plugins → Add plugin**. After upgrading to `1.3.0` from patch v4 or earlier, open **Settings → Window memory**, click **Update patch** to upgrade smoothly to v5, and restart with `⌘Q`. Verified on DSH `0.4.0-rc.2`.

## Settings

**Settings → Window memory** (from 0.3; it also appears on the bundle's page under **Plugins → Installed → Window memory**, and under **Settings → Plugins → Window memory** on 0.2):

| Field | Meaning |
| --- | --- |
| `reapplyNow` | Re-enable switch. Applies the patch immediately; resets itself afterwards and writes the outcome to `status`. |
| `revertNow` | Restore switch. Restores the saved pristine `app.asar`; resets itself. |
| `resetGeometryNow` | Clear saved geometry switch. Removes `window-state.json` and writes a `.reset` marker even when no state file exists yet (never touches `app.asar`) so normal quit will not re-save the current frame; the next launch uses default dimensions (requires patch v3+). |
| `refreshNow` | Refresh switch. Triggers the host to re-inspect the app bundle and saved geometry from disk, then resets automatically. |
| `autoReapply` | Off by default; can be toggled directly in the UI. When on, a launch that finds the patch missing or outdated (with a matching official backup) re-applies or smoothly upgrades it automatically (a restart is still needed). |
| `status` / `details` / `statusData` | Read-only outcome line and geometry summary (saved bounds, last restore, backup); `statusData` is the structured JSON rendered by the settings UI. |
| `appPath` | Bundle path; empty means autodetect from the running executable. |

The `window_keeper` tool offers the same operations to the agent: `status`, `apply`, `revert`, `reset_geometry`.

## Safety and what it changes

- Inside the app bundle it modifies **only** `Contents/Resources/app.asar` (plus its sibling backup and staging temp files), and only when you turn a switch on or when `autoReapply` is on and the patch is missing. At runtime it also stores `window-state.json`, `window-state.json.reset` (reset marker), and `window-state.log` under user data, plus `state.json` and `debug.log` under plugin data.
- **Only the bundle this app currently runs from can be patched**: an `appPath` pointing at another Electron app is refused, so the plugin cannot modify a different installation.
- Before the first install it checks for free disk space (64 MB on macOS APFS with copy-on-write, or `2 × archive size + 64 MB` on non-APFS / streaming-copy fallback) and atomically writes `app.asar.window-keeper.bak` (`fsync` + rename). Obsolete `.bak.v*` backups are automatically removed once the new backup is safely in place, and a backup from another version is never used to overwrite a newer build.
- The write goes to a sibling staging archive, is verified, and is then renamed into place atomically. On macOS APFS volumes, copy-on-write cloning rewrites only the 6 MB header and 1 MB `lib/main.js` (with automatic streaming-copy fallback on other filesystems). Staging files are cleaned up on failure, and a post-rename verification mismatch automatically attempts rollback from the backup.
- Verified on install: `node --check` syntax, exactly one patch region, every other archive entry byte-identical, Electron's reader opens the staged archive, and the post-rename SHA-256 matches.
- Rollback at any time:

  ```sh
  cp "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.window-keeper.bak" \
     "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"
  ```

## Limitations

- **macOS only.** On other platforms the plugin reports `not-found` and does nothing.
- Modifying `app.asar` invalidates the application's code signature. The app still launches on macOS, but macOS may show a signature warning, and DSH's own updater may refuse or re-sign the bundle on the next update — that update also removes the patch, which is what the re-enable switch is for. This plugin does not call `codesign`.
- Requires write permission on `/Applications/DeepSeek Harness.app`. A per-machine install owned by the user works; a root-owned installation needs an administrative action the plugin does not perform.
- If a future DSH release turns on Electron's embedded asar integrity validation, a patched bundle will not start. Check the status before enabling the switch after an upgrade; the plugin refuses to install an archive Electron cannot read, but it cannot change the shell's own integrity policy.
- Uninstalling the plugin does not remove the patch. Revert first, then uninstall.
- The patch only records the primary window; the welcome window, update dialog, and embedded platform views are not tracked.
- A crash or `kill -9` can lose at most the last 400 ms of window adjustments.

## Why not a helper process?

Windows plugins in this space watch and resize the window from a small helper process. macOS does not allow that without Accessibility permission, so the main-process patch is the only route that needs no special permission. The trade-off: a DSH upgrade replaces the file, hence the re-enable switch instead of a background service.

See [docs/UPSTREAM-IPC.md](docs/UPSTREAM-IPC.md) for the desktop API this plugin would use if the shell ever exposes window geometry to plugins — then the patch would no longer be needed.

## Tests

```sh
npm test
```

Exercises the patch engine, Worker Thread offloading, injected main-process behavior, host controller, localized UI, and status/state checks: deterministic patch output, order-independent `width`/`height` matching, tail-positioned `lib/main.js`, zero-slack archives (with and without `integrity`), backup rotation/pruning, regex and template-literal edge cases, `asar` bounds and symlink guards, Worker non-blocking execution, `.reset` marker suppression on quit, `refreshNow` host re-inspection, diagnostic path redaction and clipboard error handling, plus `state`/`status`/`region`/`controller` and `client` behavior suites (42 checks total). Running `ELECTRON_RUN_AS_NODE=1 <electron> test/patch.test.mjs` additionally exercises Electron's own asar reader.

## Requirements

- DSH Desktop for macOS, `0.2.2-rc.1` through `0.4.x` (`engines.dsh`; from 0.3 the page appears in **Settings → Window memory** as well as the plugin detail page). Node 22+ is only needed for local development and tests.

## Related docs

- [Changelog](CHANGELOG.md)
- [Detailed plugin guide (zh-CN)](docs/DETAIL.md)
- [Contributing (zh-CN)](CONTRIBUTING.md)
- [Upstream window-geometry IPC proposal](docs/UPSTREAM-IPC.md)

## License

[MITNC-1.0](LICENSE) (MIT + No Claude)
