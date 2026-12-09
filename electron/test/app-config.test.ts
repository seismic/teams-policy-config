/**
 * MTGINGEST-5919 — trusted configuration: build-time app ID, GUID validation,
 * and ignoring VITE_DEV_SERVER_URL in packaged builds.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isGuid, readBakedAppId, resolveAppId, resolveDevServerUrl } from '../util/app-config';

const GUID = '123e4567-e89b-12d3-a456-426614174000';

describe('isGuid', () => {
  it('accepts canonical GUIDs (any case)', () => {
    expect(isGuid(GUID)).toBe(true);
    expect(isGuid(GUID.toUpperCase())).toBe(true);
  });
  it.each(['', 'abc', `{${GUID}}`, `${GUID} `, `${GUID}'; calc #`, `${GUID}\n`, '123e4567e89b12d3a456426614174000'])(
    'rejects %j',
    (v) => expect(isGuid(v)).toBe(false),
  );
  it('rejects non-strings', () => {
    expect(isGuid(undefined)).toBe(false);
    expect(isGuid(42)).toBe(false);
  });
});

describe('resolveAppId', () => {
  it('packaged: uses only the baked value and ignores the environment', () => {
    const other = '00000000-0000-0000-0000-000000000000';
    expect(resolveAppId({ isPackaged: true, env: other, baked: GUID })).toBe(GUID);
  });
  it('packaged: an environment value alone is not enough', () => {
    expect(() => resolveAppId({ isPackaged: true, env: GUID })).toThrow(/no app ID configured/);
  });
  it('dev: uses the environment', () => {
    expect(resolveAppId({ isPackaged: false, env: ` ${GUID} ` })).toBe(GUID);
    expect(() => resolveAppId({ isPackaged: false })).toThrow(/VITE_APP_ID is not configured/);
  });
  it('rejects values that are not a GUID in both modes', () => {
    expect(() => resolveAppId({ isPackaged: true, baked: 'not-a-guid' })).toThrow(/valid GUID/);
    expect(() => resolveAppId({ isPackaged: false, env: `${GUID}"; calc; "` })).toThrow(/valid GUID/);
  });
});

describe('readBakedAppId', () => {
  const dirWith = (content?: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-'));
    if (content !== undefined) fs.writeFileSync(path.join(dir, 'build-config.json'), content);
    return dir;
  };
  it('reads appId from build-config.json', () => {
    expect(readBakedAppId(dirWith(JSON.stringify({ appId: GUID })))).toBe(GUID);
  });
  it('returns undefined for missing, malformed or wrongly-typed files', () => {
    expect(readBakedAppId(dirWith())).toBeUndefined();
    expect(readBakedAppId(dirWith('{oops'))).toBeUndefined();
    expect(readBakedAppId(dirWith(JSON.stringify({ appId: 7 })))).toBeUndefined();
  });
});

describe('resolveDevServerUrl', () => {
  it('packaged builds ignore the dev server URL entirely', () => {
    expect(resolveDevServerUrl(true, 'http://localhost:5173')).toBeUndefined();
    expect(resolveDevServerUrl(true, 'https://evil.example')).toBeUndefined();
  });
  it('dev builds accept localhost / 127.0.0.1 over http(s)', () => {
    expect(resolveDevServerUrl(false, 'http://localhost:5173')).toBe('http://localhost:5173/');
    expect(resolveDevServerUrl(false, 'https://127.0.0.1:5173/')).toBe('https://127.0.0.1:5173/');
  });
  it.each([
    'https://evil.example',
    'http://localhost.evil.com',
    'http://user:pw@localhost:5173',
    'file:///C:/Users/u/AppData/evil.html',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'not a url',
    '',
  ])('dev builds reject %j', (v) => expect(resolveDevServerUrl(false, v)).toBeUndefined());
  it('returns undefined when unset', () => {
    expect(resolveDevServerUrl(false, undefined)).toBeUndefined();
  });
});
