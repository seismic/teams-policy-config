/**
 * Navigation / IPC-sender allowlist (MTGINGEST-6028).
 *
 * The renderer holds a privileged IPC bridge, so it must only ever display the
 * app's own entry page. A blanket "any file:// URL" rule is not enough: a
 * dropped or linked local HTML file would load with the full bridge. This module
 * allows exactly:
 *   - the bundled entry file (exact path; no query string, hash changes allowed)
 *   - in unpackaged dev builds only, the exact dev-server origin
 *
 * Pure (no Electron imports) so the same rule is used at runtime and in tests.
 */

export interface NavigationGuardOptions {
	/** file:// URL of the bundled dist/index.html (e.g. from url.pathToFileURL). */
	entryFileUrl: string;
	/** Exact dev server URL (unpackaged builds only); its origin is allowed. */
	devServerUrl?: string;
	/** Compare file paths case-insensitively (Windows, macOS default volumes). */
	caseInsensitivePaths?: boolean;
}

export interface NavigationGuard {
	isAllowedUrl(url: string): boolean;
}

function filePathOf(u: URL): string | null {
	if (u.protocol !== 'file:' || u.hostname !== '' || u.username || u.password || u.search) {
		return null;
	}
	try {
		return decodeURIComponent(u.pathname);
	} catch {
		return null;
	}
}

export function createNavigationGuard(options: NavigationGuardOptions): NavigationGuard {
	const fold = (s: string) => (options.caseInsensitivePaths ? s.toLowerCase() : s);
	const entryPath = filePathOf(new URL(options.entryFileUrl));
	if (entryPath === null) {
		throw new Error('entryFileUrl must be a file:// URL');
	}
	const devOrigin = options.devServerUrl ? new URL(options.devServerUrl).origin : undefined;

	return {
		isAllowedUrl(url: string): boolean {
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				return false;
			}
			if (parsed.protocol === 'file:') {
				const p = filePathOf(parsed);
				// Reject traversal / encoded separators so only the exact file matches.
				return p !== null && !p.split(/[\\/]/).includes('..') && fold(p) === fold(entryPath);
			}
			// blob:/filesystem: URLs report their inner origin, so require a real http(s) scheme.
			const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
			return isHttp && devOrigin !== undefined && parsed.origin === devOrigin && !parsed.username && !parsed.password;
		},
	};
}

export interface SenderInfo {
	/** URL of the frame that sent the IPC message (event.senderFrame?.url). */
	frameUrl: string | undefined;
	/** True only when the sending frame is the window's top-level main frame. */
	isMainFrame: boolean;
}

/** An IPC message is trusted only from the top-level frame showing an allowed URL. */
export function isTrustedSender(sender: SenderInfo, guard: NavigationGuard): boolean {
	return sender.isMainFrame && !!sender.frameUrl && guard.isAllowedUrl(sender.frameUrl);
}
