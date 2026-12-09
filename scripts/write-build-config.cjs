#!/usr/bin/env node
/**
 * Bakes the Azure app ID into dist-electron/build-config.json at BUILD time so
 * packaged apps never read a user-writable .env at runtime (MTGINGEST-5919).
 *
 * Source: process.env.VITE_APP_ID, else VITE_APP_ID from the project .env.
 * Pass --require to fail the build when it is missing (used by `dist*`).
 */
const fs = require('node:fs');
const path = require('node:path');

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const root = path.resolve(__dirname, '..');
const required = process.argv.includes('--require');

function fromDotEnv() {
  try {
    const text = fs.readFileSync(path.join(root, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*VITE_APP_ID\s*=\s*(.*)$/.exec(line);
      if (m) return m[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    /* no .env */
  }
  return undefined;
}

const appId = (process.env.VITE_APP_ID || fromDotEnv() || '').trim();
if (!appId) {
  if (required) {
    console.error('VITE_APP_ID is required to build a distributable (set it in the environment or .env).');
    process.exit(1);
  }
  console.warn('VITE_APP_ID not set: build-config.json not written (fine for dev builds).');
  process.exit(0);
}
if (!GUID_RE.test(appId)) {
  console.error('VITE_APP_ID must be a GUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).');
  process.exit(1);
}
const outDir = path.join(root, 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'build-config.json'), JSON.stringify({ appId }, null, 2) + '\n');
console.log('Wrote dist-electron/build-config.json');
