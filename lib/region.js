/**
 * Main-process patch text injected into Electron's `lib/main.js`.
 *
 * Self-contained ES module snippet: uses unique `__ws*` import aliases so it
 * never collides with top-level identifiers in the host main bundle.
 */
export const MARKER = "//#region lib/types/window-state.js"

export const REGION = `//#region lib/types/window-state.js
import { appendFileSync as __wsAppendFileSync, mkdirSync as __wsMkdirSync, readFileSync as __wsReadFileSync, renameSync as __wsRenameSync, rmSync as __wsRmSync, statSync as __wsStatSync, writeFileSync as __wsWriteFileSync } from "node:fs";
import { dirname as __wsDirname, join as __wsJoin } from "node:path";
/**
* Device-local geometry of the primary shell window, restored on the next launch.
*
* The file lives beside desktop/settings.json in Electron's userData directory
* (independent of DSH_HOME) and is rewritten atomically, so a crash mid-save
* leaves the previous geometry intact instead of a truncated JSON document.
*/
const WINDOW_STATE_FILE = "window-state.json";
const WINDOW_STATE_DEFAULT_WIDTH = 1280;
const WINDOW_STATE_DEFAULT_HEIGHT = 820;
const WINDOW_STATE_MIN_WIDTH = 520;
const WINDOW_STATE_MIN_HEIGHT = 600;
const WINDOW_STATE_SAVE_DELAY_MS = 400;
const WINDOW_STATE_LOG_MAX_BYTES = 64 * 1024;
/** Minimum overlap with a display work area that keeps a restored window reachable. */
const WINDOW_STATE_REACHABLE_WIDTH = 96;
const WINDOW_STATE_REACHABLE_HEIGHT = 64;
/** Serialized documents already on disk, so repeated identical captures stay free. */
const windowStateCache = /* @__PURE__ */ new Map();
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
* Accept a stored rectangle only when it is large enough and still lands on a
* connected display (clamping the top edge when menu bar height changed);
* otherwise keep the size and let the platform center it.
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
	const x = windowStateDimension(bounds.x);
	const y = windowStateDimension(bounds.y);
	if (x === void 0 || y === void 0) return size;
	const candidate = {
		x,
		y,
		...size
	};
	for (const display of screen.getAllDisplays()) {
		const workArea = display.workArea;
		const displayTop = display.bounds?.y ?? workArea.y;
		const overlapX = Math.min(candidate.x + candidate.width, workArea.x + workArea.width) - Math.max(candidate.x, workArea.x);
		const overlapY = Math.min(candidate.y + candidate.height, workArea.y + workArea.height) - Math.max(candidate.y, workArea.y);
		if (overlapX < WINDOW_STATE_REACHABLE_WIDTH || overlapY < WINDOW_STATE_REACHABLE_HEIGHT) continue;
		const clampedY = candidate.y < workArea.y && candidate.y >= displayTop - 8 ? workArea.y : candidate.y;
		if (clampedY >= workArea.y && clampedY <= workArea.y + workArea.height - WINDOW_STATE_REACHABLE_HEIGHT) {
			return clampedY === candidate.y ? candidate : { ...candidate, y: clampedY };
		}
	}
	return size;
}
/**
* Read the last saved primary-window geometry.
* @param path - Window state document in Electron's userData directory.
* @returns Saved bounds plus the maximized flag, or undefined when nothing usable exists.
*/
function readWindowState(path) {
	try {
		const value = JSON.parse(__wsReadFileSync(path, "utf8"));
		if (!isWindowStateRecord(value)) {
			logWindowState(path, "restore: skipped, document is not an object");
			return void 0;
		}
		const bounds = restoreWindowBounds(value.bounds);
		if (bounds === void 0) {
			logWindowState(path, \`restore: skipped, unusable bounds \${JSON.stringify(value.bounds)}\`);
			return void 0;
		}
		const restored = {
			...bounds,
			maximized: value.maximized === true
		};
		logWindowState(path, \`restore: \${JSON.stringify(restored)}\`);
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
* Persist geometry atomically: write a sibling temporary file, then rename.
* @param path - Window state document in Electron's userData directory.
* @param state - Bounds and window flags captured from the live window.
*/
function writeWindowState(path, state) {
	const document = \`\${JSON.stringify(state, void 0, 2)}\\n\`;
	if (windowStateCache.get(path) === document) return;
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
		windowStateCache.set(path, document);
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
		if (typeof window.isFullScreen === "function" && window.isFullScreen()) return;
		const bounds = typeof window.getNormalBounds === "function" ? window.getNormalBounds() : window.getBounds();
		const width = windowStateDimension(bounds?.width);
		const height = windowStateDimension(bounds?.height);
		if (width === void 0 || height === void 0 || width < WINDOW_STATE_MIN_WIDTH || height < WINDOW_STATE_MIN_HEIGHT) return;
		writeWindowState(path, {
			version: 1,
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
