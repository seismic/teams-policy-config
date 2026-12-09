import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, IpcMainInvokeEvent, nativeImage, session, shell } from 'electron';
import { pathToFileURL } from 'node:url';
import { resolveDevServerUrl } from './util/app-config';
import { createNavigationGuard, isTrustedSender, NavigationGuard } from './util/navigation-guard';
import { DEV_CSP } from './util/security-constants';
import { buildSecureWebPreferences, resolveNewWindowAction } from './util/window-security';

const APP_DISPLAY_NAME = 'Teams Policy Config';

// Exact-path navigation allowlist, created together with the window (MTGINGEST-6028).
let navigationGuard: NavigationGuard | undefined;

/**
 * True only when an IPC invoke comes from the top-level frame of a window that is
 * showing the app's own entry page (or, in dev, the dev server origin).
 * Every ipcMain handler is wrapped with this in main.ts.
 */
export function isTrustedIpcSender(event: IpcMainInvokeEvent): boolean {
	if (!navigationGuard) {
		return false;
	}
	const frame = event.senderFrame;
	return isTrustedSender(
		{ frameUrl: frame?.url, isMainFrame: !!frame && frame === event.sender.mainFrame },
		navigationGuard
	);
}


function applyMacDockIconSafely(): void {
	const dockIconPath = resolveMacDockIconPath();
	if (!dockIconPath) {
		return;
	}

	try {
		const dockImage = nativeImage.createFromPath(dockIconPath);
		if (dockImage.isEmpty()) {
			console.warn(`Dock icon could not be loaded from path: ${dockIconPath}`);
			return;
		}
		app.dock?.setIcon(dockImage);
	} catch (error) {
		console.warn('Failed to set macOS Dock icon:', error);
	}
}

function resolveMacDockIconPath(): string | undefined {
	const candidates = [
		path.join(app.getAppPath(), 'build', 'icon.png'),
		path.join(process.cwd(), 'build', 'icon.png'),
		path.join(__dirname, '..', 'build', 'icon.png'),
		path.join(app.getAppPath(), 'myicon.iconset', 'icon_512x512@2x.png'),
		path.join(process.cwd(), 'myicon.iconset', 'icon_512x512@2x.png'),
		path.join(__dirname, '..', 'myicon.iconset', 'icon_512x512@2x.png')
	];

	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}

	return undefined;
}

/**
 * Resolves the application icon path for the BrowserWindow. It checks multiple common locations where the icon might be placed, including the app's build directory and the current working directory. This is necessary because the location of resources can vary between development and production builds, and between different packaging configurations.
 * @returns The file path to the application icon if found, or undefined if no icon file is found in the expected locations. The function looks for 'icon.ico' on Windows, 'icon.icns' on macOS, and 'icon.png' on Linux, checking both the build directory and the current working directory for each format.
 * Note: The icon file should be named according to the platform conventions (icon.ico for Windows, icon.icns for macOS, and icon.png for Linux) and placed in either the build directory or the root of the project for it to be detected by this function.
 */
function resolveAppIconPath(): string | undefined {
	const extension = process.platform === 'win32' ? 'ico' : process.platform === 'darwin' ? 'icns' : 'png';
	const iconFileName = `icon.${extension}`;
	const candidates = [
		path.join(app.getAppPath(), 'build', iconFileName),
		path.join(process.cwd(), 'build', iconFileName),
		path.join(__dirname, '..', 'build', iconFileName)
	];

	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}

	return undefined;
}

/**
 * Security assumption (enforced control): the renderer loads ONLY local content.
 *
 * Production: BrowserWindow loads dist/index.html via file://
 * Development: BrowserWindow loads http://localhost:5173 (Vite dev server)
 *
 * The following controls make this assumption machine-enforced rather than
 * advisory:
 *
 *  1. sandbox: true         — renderer process runs in the OS sandbox; no Node.js
 *                             APIs are reachable even if the preload bridge is bypassed.
 *  2. contextIsolation: true — renderer JS context is isolated from the preload
 *                             context; window object cannot reach ipcRenderer directly.
 *  3. nodeIntegration: false — Belt-and-suspenders: Node built-ins are not injected
 *                             into the renderer even without contextIsolation.
 *                             (1–3 are applied via buildSecureWebPreferences() from
 *                             ./util/window-security — unit-tested in the suite below.)
 *  4. Navigation allowlist   — will-navigate, will-redirect and will-frame-navigate
 *                             cancel every navigation except the exact bundled entry
 *                             file (and the dev-server origin when unpackaged), so a
 *                             dropped / linked local HTML file never gets the IPC
 *                             bridge. Rule: createNavigationGuard() in
 *                             ./util/navigation-guard (unit-tested). IPC handlers also
 *                             verify their sender (see isTrustedIpcSender above).
 *  5. setWindowOpenHandler   — window.open() and target="_blank" links are denied
 *                             in-process; https:// links are forwarded to the system
 *                             browser via shell.openExternal instead. Decision logic
 *                             is resolveNewWindowAction() from ./util/window-security,
 *                             unit-tested in the security-controls suite.
 *  6. Content-Security-Policy — dev server responses get CSP via onHeadersReceived;
 *                             production file:// loads get CSP from the meta tag in
 *                             index.html. Both prohibit object-src and restrict
 *                             script-src to 'self'.
 *
 * Test coverage: electron/test/security-controls.test.ts
 */
export function createWindow(): void {
	const iconPath = resolveAppIconPath();

	if (process.platform === 'darwin') {
		applyMacDockIconSafely();
	}

	// Packaged builds ignore VITE_DEV_SERVER_URL entirely; dev builds accept localhost only (MTGINGEST-5919).
	const devServerUrl = resolveDevServerUrl(app.isPackaged, process.env.VITE_DEV_SERVER_URL);

	// Inject CSP for dev-server (localhost) requests only.
	// Production CSP comes from the <meta> tag in index.html.
	if (devServerUrl) {
		session.defaultSession.webRequest.onHeadersReceived(
			{ urls: ['http://localhost:*/*', 'https://localhost:*/*'] },
			(details, callback) => {
				callback({
					responseHeaders: {
						...details.responseHeaders,
						'Content-Security-Policy': [DEV_CSP],
					},
				});
			}
		);
	}

	const win = new BrowserWindow({
		width: 900,
		height: 700,
		...(iconPath ? { icon: iconPath } : {}),
		webPreferences: buildSecureWebPreferences(path.join(__dirname, 'preload.js')),
	});
	win.maximize();
	win.setTitle(APP_DISPLAY_NAME);

	// Only the exact entry page (or the dev server origin) may ever be loaded in this window.
	const guard = createNavigationGuard({
		entryFileUrl: pathToFileURL(path.join(__dirname, '../dist/index.html')).toString(),
		devServerUrl,
		caseInsensitivePaths: process.platform === 'win32' || process.platform === 'darwin',
	});
	navigationGuard = guard;
	const blockUnlessAllowed = (event: { preventDefault: () => void }, url: string): void => {
		if (!guard.isAllowedUrl(url)) {
			event.preventDefault();
		}
	};
	win.webContents.on('will-navigate', (event, url) => blockUnlessAllowed(event, url));
	win.webContents.on('will-redirect', (event, url) => blockUnlessAllowed(event, url));
	win.webContents.on('will-frame-navigate', (event) => blockUnlessAllowed(event, event.url));
	// The app embeds no <webview>; never allow one to be attached.
	win.webContents.on('will-attach-webview', (event) => event.preventDefault());

	// Deny all new-window creation; open https:// links in the system browser instead.
	// Decision logic lives in resolveNewWindowAction() (unit-tested in security-controls.test.ts).
	win.webContents.setWindowOpenHandler(({ url }) => {
		const decision = resolveNewWindowAction(url);
		if (decision.openExternal) {
			shell.openExternal(decision.openExternal).catch((err) => console.error('Failed to open external URL:', err));
		}
		return { action: decision.action };
	});

	if (devServerUrl) {
		win.loadURL(devServerUrl).catch((err) => {
			console.error('Failed to load Vite dev server URL:', devServerUrl, err);
			win.loadFile(path.join(__dirname, '../dist/index.html'));
		});
	} else {
		// If in dev mode but VITE_DEV_SERVER_URL is missing, show a clear error
		if (process.env.NODE_ENV === 'development') {
			win.loadFile(path.join(__dirname, '../dist/index.html'));
			win.webContents.once('did-finish-load', () => {
				win.webContents.executeJavaScript(`
					document.body.innerHTML = '<div style="color:red;font-size:1.5em;padding:2em;">VITE_DEV_SERVER_URL is not set.\n\nPlease run using <code>npm run dev</code> for development, or <code>npm run build &amp;&amp; npm start</code> for production.</div>';
				`);
			});
		} else {
			win.loadFile(path.join(__dirname, '../dist/index.html'));
		}
	}

	// Enable context menu (right-click)
	win.webContents.on('context-menu', (_event, params) => {
		win.webContents.executeJavaScript(`window.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, clientX:${params.x}, clientY:${params.y}}));`);
	});

	// DevTools shortcut — development builds only (app.isPackaged is false in dev)
	if (!app.isPackaged) {
		win.webContents.on('before-input-event', (event, input) => {
			const isDevTools =
				(input.control && input.shift && input.key.toLowerCase() === 'i') ||
				(input.meta && input.alt && input.key.toLowerCase() === 'i');
			if (isDevTools) {
				win.webContents.openDevTools({ mode: 'detach' });
				event.preventDefault();
			}
		});
	}
}
