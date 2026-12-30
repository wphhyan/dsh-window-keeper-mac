/**
 * Main-process patch text injected into Electron's `lib/main.js`.
 *
 * Self-contained ES module snippet: uses unique `__ws*` import aliases so it
 * never collides with top-level identifiers in the host main bundle.
 */
export const MARKER = "//#region lib/types/window-state.js"
export const PATCH_VERSION = 5
export const RESET_MARKER_SUFFIX = '.reset'

export const REGION = `//#region lib/types/window-state.js
import { appendFileSync as __wsAppendFileSync, existsSync as __wsExistsSync, mkdirSync as __wsMkdirSync, readFileSync as __wsReadFileSync, renameSync as __wsRenameSync, rmSync as __wsRmSync, statSync as __wsStatSync, writeFileSync as __wsWriteFileSync } from "node:fs";
import { dirname as __wsDirname, join as __wsJoin } from "node:path";
/**
* Device-local geometry of the primary shell window, restored on the next launch.
*
* The file lives beside desktop/settings.json in Electron's userData directory
* (independent of DSH_HOME) and is rewritten atomically, so a crash mid-save
* leaves the previous geometry intact instead of a truncated JSON document.
*/
const WINDOW_STATE_PATCH_VERSION = ${PATCH_VERSION};
const WINDOW_STATE_FILE = "window-state.json";
const WINDOW_STATE_RESET_SUFFIX = ".reset";
const WINDOW_STATE_DEFAULT_WIDTH = 1280;
const WINDOW_STATE_DEFAULT_HEIGHT = 820;
const WINDOW_STATE_MIN_WIDTH = 520;
const WINDOW_STATE_MIN_HEIGHT = 600;
const WINDOW_STATE_SAVE_DELAY_MS = 400;
const WINDOW_STATE_LOG_MAX_BYTES = 64 * 1024;
const WINDOW_STATE_MAX_PROFILES = 8;
/** Minimum overlap with a display work area that keeps a restored window reachable. */
const WINDOW_STATE_REACHABLE_WIDTH = 96;
const WINDOW_STATE_REACHABLE_HEIGHT = 64;
/** Serialized documents already on disk, so repeated identical captures stay free. */
const windowStateCache = /* @__PURE__ */ new Map();
/** Cached per-display profile maps in memory, avoiding sync disk reads during resize/move. */
const windowStateProfilesCache = /* @__PURE__ */ new Map();
/**
* Narrow an untrusted value to a plain object.
* @param value - Value read from disk.
* @returns True for non-null, non-array objects.
*/
function isWindowStateRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Coerce an untrusted dimension to a rounded finite integer.
* @param value - Value read from disk or from Electron.
* @returns Rounded integer, or undefined when it is not a finite number.
*/
function windowStateDimension(value) {
	return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : void 0;
}
/**
* Resolve the geometry file for a userData directory.
* @param userData - Electron-resolved userData directory.
* @returns Absolute path of the window state document.
*/
function windowStateFile(userData) {
	return __wsJoin(userData, "desktop", WINDOW_STATE_FILE);
}
function windowStateResetFile(path) {
	return \`\${path}\${WINDOW_STATE_RESET_SUFFIX}\`;
}
function hasWindowStateReset(path) {
	try {
		return __wsExistsSync(windowStateResetFile(path));
	} catch {
		return false;
	}
}
/**
* Build a stable topology key for the currently connected displays so laptop
* standalone and docked external monitor layouts keep independent geometry.
* @returns Sorted display layout key, or empty string when unavailable.
*/
function windowStateDisplayKey() {
	try {
		const displays = screen.getAllDisplays();
		if (!Array.isArray(displays) || displays.length === 0) return "";
		return displays.map((display) => {
			const rect = isWindowStateRecord(display?.bounds) ? display.bounds : display?.workArea;
			const w = windowStateDimension(rect?.width) ?? 0;
			const h = windowStateDimension(rect?.height) ?? 0;
			const x = windowStateDimension(rect?.x) ?? 0;
			const y = windowStateDimension(rect?.y) ?? 0;
			return \`\${w}x\${h}@\${x},\${y}\`;
		}).sort().join("+");
	} catch {
		return "";
	}
}
/**
* Append one line to the sibling diagnostic log (bounded at 64 KB) so a
* restore (or a fallback to the defaults) can be confirmed after the fact.
* @param path - Window state document in Electron's userData directory.
* @param message - Already-formatted line, without a trailing newline.
*/
function logWindowState(path, message) {
	try {
		const logPath = __wsJoin(__wsDirname(path), "window-state.log");
		try {
			if (__wsStatSync(logPath).size > WINDOW_STATE_LOG_MAX_BYTES) {
				try {
					__wsRenameSync(logPath, \`\${logPath}.1\`);
				} catch {
					__wsRmSync(logPath, { force: true });
				}
			}
		} catch {}
		__wsAppendFileSync(logPath, \`\${(new Date()).toISOString()} \${message}\\n\`, {
			mode: 384
		});
	} catch {}
}
/**
* Clamp a window size down to fit inside a display work area when switching
* from a larger monitor to a smaller screen.
* @param size - Candidate width/height object.
* @param workArea - Display work area rectangle.
* @returns Size clamped to workArea when valid.
*/
function clampSizeToWorkArea(size, workArea) {
	if (!isWindowStateRecord(workArea)) return size;
	const maxW = windowStateDimension(workArea.width);
	const maxH = windowStateDimension(workArea.height);
	return {
		width: maxW !== void 0 && maxW >= WINDOW_STATE_MIN_WIDTH ? Math.min(size.width, maxW) : size.width,
		height: maxH !== void 0 && maxH >= WINDOW_STATE_MIN_HEIGHT ? Math.min(size.height, maxH) : size.height
	};
}
/**
* Accept a stored rectangle only when it is large enough and still lands on a
* connected display (clamping the top edge when menu bar height changed, and
* clamping width/height to the target work area); otherwise keep the size
* clamped to the primary display and let the platform center it.
* @param bounds - Untrusted rectangle from the state file.
* @returns Validated bounds, size-only bounds, or undefined when unusable.
*/
function restoreWindowBounds(bounds) {
	if (!isWindowStateRecord(bounds)) return void 0;
	const width = windowStateDimension(bounds.width);
	const height = windowStateDimension(bounds.height);
	if (width === void 0 || height === void 0 || width < WINDOW_STATE_MIN_WIDTH || height < WINDOW_STATE_MIN_HEIGHT) return void 0;
	const size = {
		width,
		height
	};
	const displays = screen.getAllDisplays();
	const primaryDisplay = (typeof screen.getPrimaryDisplay === "function" ? screen.getPrimaryDisplay() : void 0) ?? displays[0];
	const clampedFallbackSize = clampSizeToWorkArea(size, primaryDisplay?.workArea);
	const x = windowStateDimension(bounds.x);
	const y = windowStateDimension(bounds.y);
	if (x === void 0 || y === void 0) return clampedFallbackSize;
	const candidate = {
		x,
		y,
		...size
	};
	for (const display of displays) {
		const workArea = display.workArea;
		const displayTop = display.bounds?.y ?? workArea.y;
		const overlapX = Math.min(candidate.x + candidate.width, workArea.x + workArea.width) - Math.max(candidate.x, workArea.x);
		const overlapY = Math.min(candidate.y + candidate.height, workArea.y + workArea.height) - Math.max(candidate.y, workArea.y);
		if (overlapX < WINDOW_STATE_REACHABLE_WIDTH || overlapY < WINDOW_STATE_REACHABLE_HEIGHT) continue;
		const clampedY = candidate.y < workArea.y && candidate.y >= displayTop - 8 ? workArea.y : candidate.y;
		if (clampedY >= workArea.y && clampedY <= workArea.y + workArea.height - WINDOW_STATE_REACHABLE_HEIGHT) {
			const fitted = clampSizeToWorkArea(size, workArea);
			if (fitted.width !== candidate.width || fitted.height !== candidate.height) {
				const maxX = Math.max(workArea.x, workArea.x + workArea.width - fitted.width);
				const maxY = Math.max(workArea.y, workArea.y + workArea.height - fitted.height);
				const fittedX = Math.min(Math.max(candidate.x, workArea.x), maxX);
				const fittedY = Math.min(Math.max(clampedY, workArea.y), maxY);
				return {
					x: fittedX,
					y: fittedY,
					width: fitted.width,
					height: fitted.height
				};
			}
			return clampedY === candidate.y ? candidate : { ...candidate, y: clampedY };
		}
	}
	return clampedFallbackSize;
}
/**
* Read the last saved primary-window geometry, preferring the profile matching
* the current display topology and falling back to top-level bounds.
* @param path - Window state document in Electron's userData directory.
* @returns Saved bounds plus the maximized flag, or undefined when nothing usable exists.
*/
function readWindowState(path) {
	if (hasWindowStateReset(path)) {
		windowStateCache.delete(path);
		windowStateProfilesCache.delete(path);
		try { __wsRmSync(windowStateResetFile(path), { force: true }); } catch {}
		try { __wsRmSync(path, { force: true }); } catch {}
		logWindowState(path, "restore: skipped, cleared by user reset");
		return void 0;
	}
	try {
		const value = JSON.parse(__wsReadFileSync(path, "utf8"));
		if (!isWindowStateRecord(value)) {
			logWindowState(path, "restore: skipped, document is not an object");
			return void 0;
		}
		const displayKey = windowStateDisplayKey();
		const profile = displayKey !== "" && isWindowStateRecord(value.profiles) && isWindowStateRecord(value.profiles[displayKey])
			? value.profiles[displayKey]
			: void 0;
		const profileBounds = profile !== void 0 ? restoreWindowBounds(profile.bounds) : void 0;
		const usedProfile = profileBounds !== void 0;
		const source = usedProfile ? profile : value;
		const bounds = usedProfile ? profileBounds : restoreWindowBounds(value.bounds);
		if (bounds === void 0) {
			logWindowState(path, \`restore: skipped, unusable bounds \${JSON.stringify(source.bounds)}\`);
			return void 0;
		}
		const restored = {
			...bounds,
			maximized: source.maximized === true
		};
		logWindowState(path, \`restore: \${JSON.stringify(restored)}\${usedProfile ? \` (profile \${displayKey})\` : ""}\`);
		return restored;
	} catch (error) {
		if (error instanceof SyntaxError) logWindowState(path, "restore: skipped, document is not valid JSON");
		else if (error?.code === "ENOENT") logWindowState(path, "restore: skipped, no saved geometry yet");
		else {
			logWindowState(path, \`restore: skipped, \${error?.message ?? String(error)}\`);
			console.warn(\`desktop window state: \${path}: using defaults because the saved geometry could not be read\`, error);
		}
		return void 0;
	}
}
/**
* Load existing display profiles from disk so saving one layout preserves others.
* @param path - Window state document path.
* @returns Plain map of valid profile records.
*/
function readExistingProfiles(path) {
	try {
		const raw = JSON.parse(__wsReadFileSync(path, "utf8"));
		if (!isWindowStateRecord(raw) || !isWindowStateRecord(raw.profiles)) return {};
		const profiles = {};
		for (const [key, entry] of Object.entries(raw.profiles)) {
			if (key !== "" && isWindowStateRecord(entry) && isWindowStateRecord(entry.bounds)) {
				profiles[key] = entry;
			}
		}
		return profiles;
	} catch {
		return {};
	}
}
/**
* Persist geometry atomically: write a sibling temporary file, then rename.
* Keeps per-display-topology profiles alongside top-level fallback bounds.
* @param path - Window state document in Electron's userData directory.
* @param state - Bounds and window flags captured from the live window.
*/
function writeWindowState(path, state) {
	const displayKey = windowStateDisplayKey();
	const cacheKey = \`\${displayKey}|\${JSON.stringify(state.bounds)}|\${state.maximized === true}\`;
	if (windowStateCache.get(path) === cacheKey) return;
	const cachedProfiles = windowStateProfilesCache.get(path);
	const profiles = cachedProfiles !== void 0 ? cachedProfiles : readExistingProfiles(path);
	if (displayKey !== "") {
		profiles[displayKey] = {
			bounds: state.bounds,
			maximized: state.maximized === true,
			updatedAt: Date.now()
		};
		const keys = Object.keys(profiles);
		if (keys.length > WINDOW_STATE_MAX_PROFILES) {
			keys.sort((a, b) => (Number(profiles[b]?.updatedAt) || 0) - (Number(profiles[a]?.updatedAt) || 0));
			for (const stale of keys.slice(WINDOW_STATE_MAX_PROFILES)) delete profiles[stale];
		}
	}
	const payload = {
		version: WINDOW_STATE_PATCH_VERSION,
		bounds: state.bounds,
		maximized: state.maximized === true,
		profiles
	};
	const document = \`\${JSON.stringify(payload, void 0, 2)}\\n\`;
	const temporary = \`\${path}.\${process.pid}.tmp\`;
	try {
		__wsMkdirSync(__wsDirname(path), {
			recursive: true,
			mode: 448
		});
		__wsWriteFileSync(temporary, document, {
			mode: 384
		});
		__wsRenameSync(temporary, path);
		windowStateCache.set(path, cacheKey);
		windowStateProfilesCache.set(path, profiles);
	} catch (error) {
		try {
			__wsRmSync(temporary, { force: true });
		} catch {}
		console.warn(\`desktop window state: \${path}: geometry could not be saved\`, error);
	}
}
/**
* Keep the state file in step with a primary window: debounced saves for moves
* and resizes, an immediate save when the window is hidden or the application
* quits, and the replayed maximized flag.
* @param window - Existing primary shell window.
* @param path - Window state document in Electron's userData directory.
* @param restored - Geometry applied at construction time.
*/
function observeWindowState(window, path, restored) {
	let pending;
	const capture = () => {
		if (pending !== void 0) {
			clearTimeout(pending);
			pending = void 0;
		}
		if (window.isDestroyed()) return;
		if (hasWindowStateReset(path)) return;
		if (typeof window.isFullScreen === "function" && window.isFullScreen()) return;
		const bounds = typeof window.getNormalBounds === "function" ? window.getNormalBounds() : window.getBounds();
		const width = windowStateDimension(bounds?.width);
		const height = windowStateDimension(bounds?.height);
		if (width === void 0 || height === void 0 || width < WINDOW_STATE_MIN_WIDTH || height < WINDOW_STATE_MIN_HEIGHT) return;
		writeWindowState(path, {
			bounds: {
				x: windowStateDimension(bounds.x) ?? 0,
				y: windowStateDimension(bounds.y) ?? 0,
				width,
				height
			},
			maximized: window.isMaximized()
		});
	};
	const schedule = () => {
		if (pending !== void 0) clearTimeout(pending);
		pending = setTimeout(capture, WINDOW_STATE_SAVE_DELAY_MS);
		pending.unref?.();
	};
	window.on("resize", schedule);
	window.on("move", schedule);
	window.on("maximize", schedule);
	window.on("unmaximize", schedule);
	window.on("leave-full-screen", schedule);
	window.on("close", capture);
	app.on("before-quit", capture);
	window.once("closed", () => {
		app.off("before-quit", capture);
		if (pending !== void 0) clearTimeout(pending);
		pending = void 0;
	});
	if (restored?.maximized === true) {
		const maximize = () => {
			if (!window.isDestroyed() && !window.isMaximized()) window.maximize();
		};
		if (typeof window.isVisible === "function" && window.isVisible()) maximize();
		window.once("show", maximize);
	}
}
//#endregion
`

export const PROLOGUE = "\tconst windowStatePath = primary ? windowStateFile(app.getPath(\"userData\")) : void 0;\n\tconst restoredWindowState = windowStatePath === void 0 ? void 0 : readWindowState(windowStatePath);\n"

export const EPILOGUE = "\tif (windowStatePath !== void 0) observeWindowState(window, windowStatePath, restoredWindowState);\n"
