/**
 * Trusted application configuration (MTGINGEST-5919).
 *
 * Packaged builds never read configuration from the environment or from a
 * per-user, user-writable `.env`: the Azure app ID is baked into
 * `build-config.json` at build time by scripts/write-build-config.cjs and the
 * Vite dev server URL is ignored. Development builds may still use VITE_APP_ID
 * and VITE_DEV_SERVER_URL from the environment / project `.env`.
 *
 * Everything here is pure (no Electron imports) so it can be unit tested.
 */
import fs from 'node:fs';
import path from 'node:path';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True only for a canonical 8-4-4-4-12 GUID (no braces, no surrounding text). */
export function isGuid(value: unknown): value is string {
	return typeof value === 'string' && GUID_RE.test(value);
}

export interface AppIdSources {
	isPackaged: boolean;
	/** process.env.VITE_APP_ID (only consulted when not packaged). */
	env?: string;
	/** appId from build-config.json, written at build time. */
	baked?: string;
}

/**
 * Returns the validated Azure app ID. Packaged builds use ONLY the build-time
 * value; development builds use the environment. Throws when missing or not a GUID.
 */
export function resolveAppId({ isPackaged, env, baked }: AppIdSources): string {
	const raw = (isPackaged ? baked : env)?.trim();
	if (!raw) {
		throw new Error(
			isPackaged
				? 'This build has no app ID configured. Rebuild with VITE_APP_ID set (see README).'
				: 'VITE_APP_ID is not configured. Set VITE_APP_ID in the .env file.'
		);
	}
	if (!isGuid(raw)) {
		throw new Error('The configured app ID is not a valid GUID.');
	}
	return raw;
}

/**
 * Reads the app ID baked into dist-electron/build-config.json, or undefined if the
 * file is missing or malformed. `dir` defaults to the compiled main-process folder (the parent of util/).
 */
export function readBakedAppId(dir: string = path.resolve(__dirname, '..')): string | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'build-config.json'), 'utf8')) as { appId?: unknown };
		return typeof parsed.appId === 'string' ? parsed.appId : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The only dev-server URL the window may load: unpackaged builds, http(s) on
 * localhost / 127.0.0.1, no credentials. Packaged builds always return undefined.
 */
export function resolveDevServerUrl(isPackaged: boolean, raw: string | undefined): string | undefined {
	if (isPackaged || !raw) return undefined;
	try {
		const u = new URL(raw);
		const okProtocol = u.protocol === 'http:' || u.protocol === 'https:';
		const okHost = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
		if (okProtocol && okHost && !u.username && !u.password) {
			return u.toString();
		}
	} catch {
		// fall through
	}
	return undefined;
}
