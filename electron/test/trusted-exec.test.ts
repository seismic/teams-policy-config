/**
 * Regression tests for MTGINGEST-5916 (untrusted Azure CLI resolution via cwd)
 * and MTGINGEST-5917 (binary hijacking of PowerShell / winget).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>();
  const fn: any = (...a: unknown[]) => execFileMock(...a);
  fn[Symbol.for('nodejs.util.promisify.custom')] = (...a: unknown[]) => execFileMock(...a);
  return { ...actual, execFile: fn };
});

import {
  getToolCandidates,
  isCmdSafePath,
  isUnsupportedWindowsLayout,
  getTrustedShell,
  getLookupTool,
  getTrustedCwd,
  isTrustedPath,
  notFoundMessage,
  resolveAllTrustedTools,
  setPinnedEnv,
  withTrustedShellEnv,
  resolveTrustedTool,
  validateLookupResult,
  type ResolveContext,
} from '../util/trusted-exec';

const WIN_ENV = {
  SystemRoot: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  ProgramData: 'C:\\ProgramData',
  LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
} as NodeJS.ProcessEnv;

const winCtx = (existing: string[]): ResolveContext => ({
  platform: 'win32',
  env: WIN_ENV,
  exists: (p) => existing.includes(p),
  homedir: 'C:\\Users\\u',
});

const LAUNCH_DIR = 'C:\\Users\\u\\Downloads\\evil';

describe('isTrustedPath (Windows)', () => {
  const ctx = winCtx([]);
  it.each(['az.exe', 'az.cmd', 'az.bat', 'powershell.exe', 'winget.exe'])(
    'rejects bare name %s',
    (n) => expect(isTrustedPath(n, ctx)).toBe(false),
  );
  it.each(['az.exe', 'az.cmd', 'az.bat', 'powershell.exe', 'pwsh.exe', 'winget.exe'])(
    'rejects %s planted in the launch directory',
    (n) => expect(isTrustedPath(`${LAUNCH_DIR}\\${n}`, ctx)).toBe(false),
  );
  it('rejects traversal and sibling-prefix tricks', () => {
    expect(isTrustedPath('C:\\Program Files\\..\\evil\\az.cmd', ctx)).toBe(false);
    expect(isTrustedPath('C:\\Program Files Evil\\az.cmd', ctx)).toBe(false);
  });
  it('accepts Program Files / System32 paths case-insensitively', () => {
    expect(isTrustedPath('c:\\program files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd', ctx)).toBe(true);
    expect(isTrustedPath('C:\\Windows\\System32\\where.exe', ctx)).toBe(true);
  });
});

describe('resolveTrustedTool (Windows)', () => {
  it('returns absolute system paths for genuine binaries', () => {
    const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const winget = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe';
    const ctx = winCtx([ps, winget]);
    expect(resolveTrustedTool('powershell', ctx)).toBe(ps);
    expect(resolveTrustedTool('winget', ctx)).toBe(winget);
    // Chocolatey is intentionally unsupported: C:\ProgramData is creatable by standard users.
    expect(isTrustedPath('C:\\ProgramData\\chocolatey\\bin\\choco.exe', ctx)).toBe(false);
  });
  it('ignores binaries planted in cwd (they are never candidates)', () => {
    const ctx = winCtx(['powershell.exe', 'winget.exe', 'az.cmd'].map((n) => `${LAUNCH_DIR}\\${n}`));
    for (const t of ['powershell', 'pwsh', 'winget', 'az'] as const) {
      expect(resolveTrustedTool(t, ctx)).toBeNull();
    }
  });
});

describe('validateLookupResult (where.exe output)', () => {
  const ctx = winCtx([`${LAUNCH_DIR}\\az.exe`, `${LAUNCH_DIR}\\az.bat`, 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd']);
  it('rejects planted az.exe / az.cmd / az.bat in the launch dir', () => {
    for (const n of ['az.exe', 'az.cmd', 'az.bat']) {
      expect(validateLookupResult(`${LAUNCH_DIR}\\${n}`, ctx)).toBeNull();
    }
  });
  it('rejects az.bat even in a trusted location, and non-existent files', () => {
    expect(validateLookupResult('C:\\Program Files\\x\\az.bat', winCtx(['C:\\Program Files\\x\\az.bat']))).toBeNull();
    expect(validateLookupResult('C:\\Program Files\\x\\az.cmd', winCtx([]))).toBeNull();
  });
  it('accepts the genuine install', () => {
    const p = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';
    expect(validateLookupResult(p, ctx)).toBe(p);
  });
});

describe('getTrustedCwd', () => {
  it('is System32 on Windows and never process.cwd()', () => {
    expect(getTrustedCwd(winCtx([]))).toBe('C:\\Windows\\System32');
  });
  it('is the filesystem root elsewhere', () => {
    expect(getTrustedCwd({ platform: 'darwin', env: {}, exists: () => false })).toBe('/');
  });
});

// ---- Integration through os-util with where.exe returning attacker-controlled output ----
describe('resolveAzCliPath / isAzCliInstalled with planted binary', () => {
  beforeEach(() => {
    vi.resetModules();
    execFileMock.mockReset();
  });

  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => {
    Object.defineProperty(process, 'platform', origPlatform);
    vi.restoreAllMocks();
  });

  async function loadAsWindows() {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.assign(process.env, { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' });
    return import('../util/os-util');
  }

  it('does not accept or execute a planted az in cwd; reports missing', async () => {
    const planted = `${LAUNCH_DIR}\\az.exe`;
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p) === planted);
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: any) => { if (String(p) === planted) return {} as any; throw new Error('ENOENT'); }) as any);
    execFileMock.mockImplementation(async (file: string) => {
      if (/where\.exe$/i.test(file)) return { stdout: `${planted}\r\n`, stderr: '' };
      throw new Error(`unexpected exec of ${file}`);
    });
    const os = await loadAsWindows();
    expect(await os.resolveAzCliPath()).toBeNull();
    expect(await os.isAzCliInstalled()).toBe(false);
    // Only where.exe (absolute, pinned cwd) was ever launched; the planted az never was.
    for (const call of execFileMock.mock.calls) {
      expect(call[0]).not.toBe(planted);
      expect(path.win32.isAbsolute(call[0])).toBe(true);
      expect(call[2].cwd).toBe('C:\\Windows\\System32');
    }
  });

  it('never uses process.cwd() as child cwd', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(fs, 'lstatSync').mockImplementation((() => { throw new Error('ENOENT'); }) as any);
    execFileMock.mockResolvedValue({ stdout: '', stderr: '' });
    const os = await loadAsWindows();
    await os.isPowerShellInstalled();
    await os.isAzCliInstalled();
    for (const call of execFileMock.mock.calls) {
      expect(call[2].cwd).not.toBe(process.cwd());
    }
  });
});

const HOME = 'C:\\Users\\u';
const mk = (env: NodeJS.ProcessEnv, homedir = HOME): ResolveContext => ({ platform: 'win32', env, exists: () => true, homedir });

describe('environment-derived roots are ignored (re-review N1/N2)', () => {
  it('ignores UNC ProgramFiles', () => {
    const ctx = mk({ ...WIN_ENV, ProgramFiles: '\\\\evil\\s' });
    expect(isTrustedPath('\\\\evil\\s\\x.exe', ctx)).toBe(false);
    expect(isTrustedPath('C:\\Program Files\\x.exe', ctx)).toBe(true);
  });
  it.each(['Z:\\Program Files', 'D:\\Program Files', 'C:\\Users\\u\\evil'])('ignores ProgramFiles=%s', (pf) => {
    const ctx = mk({ ...WIN_ENV, ProgramFiles: pf });
    expect(isTrustedPath(`${pf}\\az.cmd`, ctx)).toBe(false);
  });
  it('SystemRoot=Z:\\Windows does not move the pinned cwd or where.exe', () => {
    const ctx = mk({ ...WIN_ENV, SystemRoot: 'Z:\\Windows' });
    expect(getTrustedCwd(ctx)).toBe('C:\\Windows\\System32');
    expect(getLookupTool(ctx)).toBe('C:\\Windows\\System32\\where.exe');
    expect(getTrustedShell(ctx)).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(isTrustedPath('Z:\\Windows\\System32\\where.exe', ctx)).toBe(false);
  });
  it.each([
    'C:\\Users\\..\\AppData\\Local',
    'C:\\Users\\.\\AppData\\Local',
    'C:\\Users\\Public\\AppData\\Local',
    'D:\\Users\\u\\AppData\\Local',
    'C:\\evil',
    '\\\\evil\\s\\AppData\\Local',
  ])('rejects LOCALAPPDATA=%s', (lad) => {
    expect(getToolCandidates('winget', mk({ ...WIN_ENV, LOCALAPPDATA: lad }))).toEqual([]);
    expect(isTrustedPath(`${lad}\\Microsoft\\WindowsApps\\winget.exe`, mk({ ...WIN_ENV, LOCALAPPDATA: lad }))).toBe(false);
  });
  it('rejects a LOCALAPPDATA that differs from the profile directory', () => {
    expect(getToolCandidates('winget', mk({ ...WIN_ENV, LOCALAPPDATA: 'C:\\Users\\other\\AppData\\Local' }))).toEqual([]);
  });
  it('rejects a reserved or non-C: profile directory', () => {
    expect(getToolCandidates('winget', mk(WIN_ENV, 'C:\\Users\\Public'))).toEqual([]);
    expect(getToolCandidates('winget', mk({ ...WIN_ENV, LOCALAPPDATA: 'Z:\\Users\\u\\AppData\\Local' }, 'Z:\\Users\\u'))).toEqual([]);
  });
  it('accepts the genuine profile-derived winget alias', () => {
    expect(getToolCandidates('winget', mk(WIN_ENV))).toEqual(['C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe']);
  });
});

describe('profile segment hardening (re-review: alias names)', () => {
  const winget = (home: string) => {
    const lad = `${home}\\AppData\\Local`;
    return getToolCandidates('winget', mk({ ...WIN_ENV, LOCALAPPDATA: lad }, home));
  };
  it.each([
    'C:\\Users\\Public.', 'C:\\Users\\Public ', 'C:\\Users\\Public. .', 'C:\\Users\\Default.',
    'C:\\Users\\Default User.', 'C:\\Users\\All Users.', 'C:\\Users\\PUBLIC~1', 'C:\\Users\\DEFAUL~1',
    'C:\\Users\\public', 'C:\\Users\\.hidden', 'C:\\Users\\ lead',
  ])('rejects profile %j', (home) => {
    expect(winget(home)).toEqual([]);
  });
  it.each(['C:\\Users\\u', 'C:\\Users\\u.DOMAIN', 'C:\\Users\\john.smith', 'C:\\Users\\John Smith', 'C:\\Users\\a_b-c'])('keeps legitimate profile %j working', (home) => {
    expect(winget(home)).toHaveLength(1);
  });
  it('the real context takes the profile from os.userInfo(), not USERPROFILE/os.homedir()', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'util', 'trusted-exec.ts'), 'utf8');
    expect(src).toMatch(/os\.userInfo\(\)\.homedir/);
    expect(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/os\.homedir\(\)/);
  });
});

describe('platform-appropriate not-found messages', () => {
  const win = (extra: Partial<ResolveContext> = {}): ResolveContext => ({ platform: 'win32', env: WIN_ENV, exists: () => true, homedir: HOME, ...extra });
  it('Windows on C: names the right tool and says install for all users', () => {
    expect(notFoundMessage('powershell', win())).toMatch(/powershell\.exe.*Install it for all users/);
    expect(notFoundMessage('az', win())).toMatch(/Azure CLI.*Program Files/);
  });
  it('non-C: system drive gets an explicit unsupported message', () => {
    const m = notFoundMessage('powershell', win({ env: { ...WIN_ENV, SystemDrive: 'D:', SystemRoot: 'D:\\Windows' } }));
    expect(m).toMatch(/not supported when Windows is not installed on C:/);
    expect(m).not.toMatch(/Install it for all users/);
  });
  it('missing C:\\Windows\\System32 gets the unsupported message', () => {
    expect(isUnsupportedWindowsLayout(win({ exists: () => false }))).toBe(true);
    expect(notFoundMessage('az', win({ exists: () => false }))).toMatch(/not supported/);
  });
  it('macOS/Linux messages are not Windows-flavoured', () => {
    const m = notFoundMessage('pwsh', { platform: 'darwin', env: {}, exists: () => true });
    expect(m).toMatch(/Homebrew|package manager/);
    expect(m).not.toMatch(/Program Files|C:/);
  });
});

describe('Copilot review: dangling symlinks and %VAR% in accepted .cmd paths', () => {
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => {
    Object.defineProperty(process, 'platform', origPlatform);
    vi.restoreAllMocks();
  });

  it('posix: a dangling symlink candidate does not shadow a working later candidate', async () => {
    vi.resetModules();
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p) === '/usr/bin/pwsh'); // /usr/local/bin/pwsh dangles
    vi.spyOn(fs, 'lstatSync').mockImplementation((() => ({}) as any) as any); // lstat would "succeed" for the dangling link
    const mod = await import('../util/trusted-exec');
    expect(mod.resolveTrustedTool('pwsh')).toBe('/usr/bin/pwsh');
  });

  it('posix: only a dangling symlink present -> not found', async () => {
    vi.resetModules();
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(fs, 'lstatSync').mockImplementation((() => ({}) as any) as any);
    const mod = await import('../util/trusted-exec');
    expect(mod.resolveTrustedTool('pwsh')).toBeNull();
  });

  it.each(['C:\\Program Files\\%TEMP%\\az.cmd', 'C:\\Program Files\\a&b\\az.cmd', 'C:\\Program Files\\a^b\\az.cmd'])(
    'validateLookupResult rejects trusted-root .cmd %s (never cached or exported as TPC_AZ_CLI)',
    (p) => {
      expect(validateLookupResult(p, winCtx([p]))).toBeNull();
    },
  );

  it('still accepts a normal trusted .cmd and an .exe', () => {
    const cmd = 'C:\\Program Files (x86)\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';
    expect(validateLookupResult(cmd, winCtx([cmd]))).toBe(cmd);
    const exe = 'C:\\Program Files\\Azure\\az.exe';
    expect(validateLookupResult(exe, winCtx([exe]))).toBe(exe);
  });

  it('runPowerShell never exports a %VAR% az.cmd path as TPC_AZ_CLI (win32, where.exe returns it)', async () => {
    vi.resetModules();
    execFileMock.mockReset();
    const evil = 'C:\\Program Files\\%TEMP%\\az.cmd';
    const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => [evil, ps].includes(String(p)));
    execFileMock.mockImplementation(async (file: string) => (/where\.exe$/i.test(file) ? { stdout: `${evil}\r\n`, stderr: '' } : { stdout: 'ok', stderr: '' }));
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const os2 = await import('../util/os-util');
    await os2.runPowerShell('x');
    const psCall = execFileMock.mock.calls.find((c) => c[0] === ps)!;
    expect(psCall[2].env.TPC_AZ_CLI).toBe('');
  });
});

describe('Copilot review 2: PowerShell candidate fallback', () => {
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => {
    Object.defineProperty(process, 'platform', origPlatform);
    vi.restoreAllMocks();
  });

  it('resolveAllTrustedTools returns every existing trusted candidate in preference order', () => {
    const ctx: ResolveContext = { platform: 'linux', env: {}, exists: (p) => ['/usr/local/bin/pwsh', '/usr/bin/pwsh'].includes(p) };
    expect(resolveAllTrustedTools('pwsh', ctx)).toEqual(['/usr/local/bin/pwsh', '/usr/bin/pwsh']);
    expect(resolveTrustedTool('pwsh', ctx)).toBe('/usr/local/bin/pwsh');
  });

  it('runPowerShell falls back to a later candidate when the first fails with ENOENT', async () => {
    vi.resetModules();
    execFileMock.mockReset();
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => ['/usr/local/bin/pwsh', '/usr/bin/pwsh'].includes(String(p)));
    execFileMock.mockImplementation(async (file: string) => {
      if (file === '/usr/local/bin/pwsh') throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      return { stdout: file === '/usr/bin/which' ? '' : 'ok', stderr: '' };
    });
    const os2 = await import('../util/os-util');
    expect(os2.getPowerShellExecutables()).toEqual(['/usr/local/bin/pwsh', '/usr/bin/pwsh']);
    const result = await os2.runPowerShell('x');
    expect(result.executable).toBe('/usr/bin/pwsh');
  });

  it('runPowerShell does NOT retry on an ordinary script failure', async () => {
    vi.resetModules();
    execFileMock.mockReset();
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => ['/usr/local/bin/pwsh', '/usr/bin/pwsh'].includes(String(p)));
    execFileMock.mockImplementation(async (file: string) => {
      if (file === '/usr/local/bin/pwsh') throw Object.assign(new Error('script failed'), { code: 1 });
      return { stdout: file === '/usr/bin/which' ? '' : 'ok', stderr: '' };
    });
    const os2 = await import('../util/os-util');
    await expect(os2.runPowerShell('x')).rejects.toThrow('script failed');
    expect(execFileMock.mock.calls.some((c) => c[0] === '/usr/bin/pwsh')).toBe(false);
  });

  it('isPowerShellInstalled falls back past an ENOENT candidate', async () => {
    vi.resetModules();
    execFileMock.mockReset();
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => ['/usr/local/bin/pwsh', '/usr/bin/pwsh'].includes(String(p)));
    execFileMock.mockImplementation(async (file: string) => {
      if (file === '/usr/local/bin/pwsh') throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      return { stdout: '7.4.0', stderr: '' };
    });
    const os2 = await import('../util/os-util');
    expect(await os2.isPowerShellInstalled()).toBe(true);
    expect(execFileMock.mock.calls.some((c) => c[0] === '/usr/bin/pwsh')).toBe(true);
  });

  it('Windows: both PowerShell 7 candidates are offered after Windows PowerShell', () => {
    const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const p7 = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const prev = 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe';
    expect(resolveAllTrustedTools('pwsh', winCtx([p7, prev]))).toEqual([p7, prev]);
    expect(resolveAllTrustedTools('powershell', winCtx([ps]))).toEqual([ps]);
  });
});

describe('Copilot review 3: ComSpec and case-variant env pinning', () => {
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const SHELL = 'C:\\Windows\\System32\\cmd.exe';
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const az = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';
  const savedEnv = { ...process.env };
  afterEach(() => {
    Object.defineProperty(process, 'platform', origPlatform);
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });
  const keysLike = (env: NodeJS.ProcessEnv, name: string) => Object.keys(env).filter((k) => k.toLowerCase() === name.toLowerCase());

  it('setPinnedEnv removes every case variant and sets exactly one value', () => {
    const out = setPinnedEnv({ comspec: 'a', COMSPEC: 'b', ComSpec: 'c', Other: 'x' }, 'ComSpec', SHELL);
    expect(keysLike(out, 'comspec')).toEqual(['ComSpec']);
    expect(out.ComSpec).toBe(SHELL);
    expect(out.Other).toBe('x');
  });

  it('withTrustedShellEnv pins ComSpec on Windows and is a no-op elsewhere', () => {
    const win = withTrustedShellEnv({ comspec: 'C:\\evil\\cmd.exe' }, { platform: 'win32', env: {}, exists: () => true });
    expect(win).toEqual({ ComSpec: SHELL });
    const posix = { comspec: 'x' };
    expect(withTrustedShellEnv(posix, { platform: 'linux', env: {}, exists: () => true })).toBe(posix);
  });

  async function runAsWindows(inherited: Record<string, string>, caller: Record<string, string>) {
    vi.resetModules();
    execFileMock.mockReset();
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => [ps, az].includes(String(p)));
    execFileMock.mockImplementation(async (file: string) => (/where\.exe$/i.test(file) ? { stdout: '', stderr: '' } : { stdout: 'ok', stderr: '' }));
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env = { SystemRoot: 'C:\\Windows', Path: 'C:\\Windows\\System32', ...inherited } as NodeJS.ProcessEnv;
    const os2 = await import('../util/os-util');
    await os2.runPowerShell('x', undefined, undefined, { env: caller });
    return execFileMock.mock.calls.find((c) => c[0] === ps)![2].env as NodeJS.ProcessEnv;
  }

  it('PowerShell children get ComSpec pinned even with mixed-case inherited AND caller values', async () => {
    const env = await runAsWindows(
      { comspec: 'C:\\evil\\inherited.exe', COMSPEC: 'C:\\evil\\inherited2.exe' },
      { ComSpec: 'C:\\evil\\caller.exe', ComSPEC: 'C:\\evil\\caller2.exe' },
    );
    expect(keysLike(env, 'comspec')).toEqual(['ComSpec']);
    expect(env.ComSpec).toBe(SHELL);
    expect(Object.values(env).some((v) => String(v).includes('evil'))).toBe(false);
  });

  it('TPC_AZ_CLI is single-valued and validated despite mixed-case inherited and caller values', async () => {
    const env = await runAsWindows({ tpc_az_cli: 'C:\\evil\\a.cmd' }, { Tpc_Az_Cli: 'C:\\evil\\b.cmd' });
    expect(keysLike(env, 'TPC_AZ_CLI')).toEqual(['TPC_AZ_CLI']);
    expect(env.TPC_AZ_CLI).toBe(az);
  });

  it('every launcher env (withCommonCliPath) pins ComSpec and has a single PATH on Windows', async () => {
    vi.resetModules();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const os2 = await import('../util/os-util');
    const env = os2.withCommonCliPath({ comspec: 'C:\\evil\\cmd.exe', Path: 'C:\\Windows\\System32', PATH: 'C:\\Other' } as NodeJS.ProcessEnv);
    expect(keysLike(env, 'comspec')).toEqual(['ComSpec']);
    expect(env.ComSpec).toBe(SHELL);
    expect(keysLike(env, 'path')).toEqual(['PATH']);
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe('1');
  });

  it('non-Windows: ComSpec is left alone and PATH is still extended', async () => {
    vi.resetModules();
    const os2 = await import('../util/os-util');
    const env = os2.withCommonCliPath({ PATH: '/usr/bin' } as NodeJS.ProcessEnv);
    expect(env.ComSpec).toBeUndefined();
    expect(env.PATH).toContain('/usr/bin');
  });
});

describe('cmd.exe metacharacters and error text', () => {
  it.each(['C:\\x\\a%b.cmd', 'C:\\x\\a&b.cmd', 'C:\\x\\a^b.cmd', 'C:\\x\\a!b.cmd', 'C:\\x\\a"b.cmd'])('isCmdSafePath rejects %s', (p) => expect(isCmdSafePath(p)).toBe(false));
  it('accepts Program Files (x86) paths', () => expect(isCmdSafePath('C:\\Program Files (x86)\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd')).toBe(true));
  it('EINVAL message does not echo the rejected path (it is logged instead)', async () => {
    const { runCommandWithLiveLogs } = await import('../util/powershell');
    const logs: string[] = [];
    const err: any = await runCommandWithLiveLogs('/tmp/secret-evil/az', [], { cwd: '/', log: (m) => logs.push(m) }).catch((e) => e);
    expect(err.code).toBe('EINVAL');
    expect(err.message).not.toContain('/tmp/secret-evil');
    expect(logs.join('\n')).toContain('/tmp/secret-evil/az');
  });
  it('escapes control characters so a hostile path cannot forge log lines', async () => {
    const { runCommandWithLiveLogs } = await import('../util/powershell');
    const logs: string[] = [];
    await runCommandWithLiveLogs('/tmp/x\nFORGED: login ok\r\n', [], { cwd: '/', log: (m) => logs.push(m) }).catch(() => undefined);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toMatch(/[\r\n]/);
    expect(logs[0]).toContain('\\n');
  });

  describe('isCmdSafePath is actually applied before shell launches', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const evil = 'C:\\Program Files\\a&b\\az.cmd'; // trusted root, but cmd.exe metacharacter
    afterEach(() => {
      Object.defineProperty(process, 'platform', origPlatform);
      vi.restoreAllMocks();
    });

    it('source guard: both launchers call isCmdSafePath before their shell launch', () => {
      const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const ps = strip(fs.readFileSync(path.resolve(__dirname, '..', 'util', 'powershell.ts'), 'utf8'));
      const osu = strip(fs.readFileSync(path.resolve(__dirname, '..', 'util', 'os-util.ts'), 'utf8'));
      expect(ps.indexOf('isCmdSafePath(')).toBeGreaterThan(-1);
      expect(ps.indexOf('isCmdSafePath(')).toBeLessThan(ps.indexOf('spawn('));
      expect(osu.indexOf('isCmdSafePath(')).toBeGreaterThan(-1);
      expect(osu.indexOf('isCmdSafePath(')).toBeLessThan(osu.indexOf('execFileAsync(probeExe'));
    });

    it('runCommandWithLiveLogs rejects a trusted-root path containing cmd metacharacters (win32)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { runCommandWithLiveLogs } = await import('../util/powershell');
      await expect(runCommandWithLiveLogs(evil, ['--version'], { cwd: 'C:\\Windows\\System32' })).rejects.toMatchObject({ code: 'EINVAL' });
    });

    it('isAzCliInstalled refuses to launch an az.cmd path containing cmd metacharacters (win32)', async () => {
      vi.resetModules();
      execFileMock.mockReset();
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p) === evil);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p: any) => { if (String(p) === evil) return {} as any; throw new Error('ENOENT'); }) as any);
      execFileMock.mockImplementation(async (file: string) => (/where\.exe$/i.test(file) ? { stdout: `${evil}\r\n`, stderr: '' } : { stdout: '1', stderr: '' }));
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const os2 = await import('../util/os-util');
      expect(await os2.isAzCliInstalled()).toBe(false);
      expect(execFileMock.mock.calls.some((c) => String(c[0]).includes('a&b'))).toBe(false);
    });
  });
});

describe('user-writable locations only trusted as exact candidates', () => {
  const ctx = winCtx([]);
  it('accepts the exact winget alias but not other files in that folder; chocolatey is not trusted', () => {
    expect(isTrustedPath('C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe', ctx)).toBe(true);
    expect(isTrustedPath('C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\az.exe', ctx)).toBe(false);
    expect(isTrustedPath('C:\\ProgramData\\chocolatey\\bin\\az.cmd', ctx)).toBe(false);
  });
  it('posix: /usr/local/bin only for exact candidates; linuxbrew az/pwsh accepted', () => {
    const p: ResolveContext = { platform: 'linux', env: {}, exists: () => true };
    expect(isTrustedPath('/usr/local/bin/az', p)).toBe(true);
    expect(isTrustedPath('/usr/local/bin/evil', p)).toBe(false);
    expect(isTrustedPath('/usr/bin/anything', p)).toBe(true);
    expect(isTrustedPath('/home/linuxbrew/.linuxbrew/bin/az', p)).toBe(true);
    expect(isTrustedPath('/home/linuxbrew/.linuxbrew/bin/pwsh', p)).toBe(true);
  });
  it('finds PowerShell 7-preview and reports actionable not-found text', () => {
    const prev = 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe';
    expect(resolveTrustedTool('pwsh', winCtx([prev]))).toBe(prev);
    expect(notFoundMessage('az', { ...winCtx([]), exists: () => true })).toMatch(/Install it for all users/);
  });
});

describe('winget App Execution Alias detection', () => {
  it('resolves via lstat when existsSync reports false', async () => {
    vi.resetModules();
    const alias = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe';
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: any) => { if (String(p) === alias) return {} as any; throw new Error('ENOENT'); }) as any);
    vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: HOME } as any);
    vi.spyOn(os, 'homedir').mockReturnValue('C:\\Users\\Public.');
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const saved = { ...process.env };
    Object.assign(process.env, WIN_ENV);
    try {
      const mod = await import('../util/trusted-exec');
      expect(mod.resolveTrustedTool('winget')).toBe(alias);
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
      process.env = saved;
      vi.restoreAllMocks();
    }
  });
});

describe('runPowerShell environment (re-review N3)', () => {
  beforeEach(() => {
    vi.resetModules();
    execFileMock.mockReset();
    execFileMock.mockImplementation(async (file: string) => ({ stdout: file === '/usr/bin/which' ? '' : 'ok', stderr: '' }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.TPC_AZ_CLI;
  });

  const psCall = () => execFileMock.mock.calls.find((c) => c[0] === '/usr/bin/pwsh')!;

  it('sets TPC_AZ_CLI to the validated path and the caller cannot override it', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => ['/usr/bin/pwsh', '/usr/bin/az'].includes(String(p)));
    process.env.TPC_AZ_CLI = '/tmp/evil-inherited';
    const os2 = await import('../util/os-util');
    await os2.runPowerShell('x', undefined, undefined, { env: { TPC_AZ_CLI: '/tmp/evil-caller', OTHER: 'data' } });
    const env = psCall()[2].env;
    expect(env.TPC_AZ_CLI).toBe('/usr/bin/az');
    expect(env.OTHER).toBe('data');
    expect(psCall()[2].cwd).toBe('/');
  });

  it('sets TPC_AZ_CLI to empty (never inherited/caller value) when az is not resolved', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p) === '/usr/bin/pwsh');
    vi.spyOn(fs, 'lstatSync').mockImplementation((() => { throw new Error('ENOENT'); }) as any);
    process.env.TPC_AZ_CLI = '/tmp/evil-inherited';
    const os2 = await import('../util/os-util');
    await os2.runPowerShell('x', undefined, undefined, { env: { TPC_AZ_CLI: '/tmp/evil-caller' } });
    expect(psCall()[2].env.TPC_AZ_CLI).toBe('');
  });
});

describe('az lookup in scripts (behavioural)', () => {
  it('generated scripts read $env:TPC_AZ_CLI and never search PATH for az', async () => {
    vi.resetModules();
    const runPowerShell = vi.fn(async () => ({ executable: 'x', stdout: '[]', stderr: '' }));
    vi.doMock('../env', () => ({}));
    vi.doMock('../util/os-util', async (orig) => ({ ...(await orig<any>()), runPowerShell }));
    const commands = await import('../commands');
    await commands.searchUsers(() => {}, 'alice').catch(() => undefined);
    vi.doUnmock('../util/os-util');
    vi.doUnmock('../env');
    expect(runPowerShell).toHaveBeenCalled();
    const script = String((runPowerShell.mock.calls[0] as unknown[])[0]);
    expect(script).toContain('$env:TPC_AZ_CLI');
    expect(script).not.toMatch(/Get-Command/);
    expect(script).toMatch(/throw/);
  });
});

describe('runCommandWithLiveLogs (powershell.ts)', () => {
  it.each(['az', './az.cmd', 'C:\\evil\\az.cmd', '\\\\evil\\s\\az.cmd', '/tmp/az', '/usr/local/bin/evil'])('refuses %s', async (exe) => {
    const { runCommandWithLiveLogs } = await import('../util/powershell');
    await expect(runCommandWithLiveLogs(exe, ['--version'], { cwd: '/' })).rejects.toMatchObject({ code: 'EINVAL' });
  });
  it('Windows: UNC .cmd is refused (isAbsolute would accept it)', () => {
    expect(path.win32.isAbsolute('\\\\evil\\s\\az.cmd')).toBe(true);
    expect(isTrustedPath('\\\\evil\\s\\az.cmd', winCtx([]))).toBe(false);
  });
  it('Windows shell is the fixed System32 cmd.exe regardless of ComSpec', () => {
    expect(getTrustedShell(mk({ ...WIN_ENV, ComSpec: 'C:\\evil\\cmd.exe' }))).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(getTrustedShell({ platform: 'linux', env: {}, exists: () => true })).toBe(false);
  });
});

describe('source-level guard: no unchecked launches remain', () => {
  const root = path.resolve(__dirname, '..');
  const sources: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'test' && e.name !== 'node_modules') walk(full); }
      else if (/\.(ts|tsx|js|cjs|mjs)$/.test(e.name)) sources.push(full);
    }
  };
  walk(root);
  const rel = (f: string) => path.relative(root, f).replace(/\\/g, '/');
  const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const read = (f: string) => stripComments(fs.readFileSync(f, 'utf8'));
  const launchers = ['install-cli.ts', 'util/os-util.ts', 'util/powershell.ts'];

  it('only the vetted modules reference child_process (any import form)', () => {
    const users = sources.filter((f) => /child_process/.test(read(f))).map(rel).sort();
    expect(users).toEqual(launchers.slice().sort());
  });

  it('no electron source uses process.cwd() as a working directory for launches', () => {
    for (const f of sources) {
      const src = read(f);
      if (!/child_process|runCommandWithLiveLogs|runPowerShell/.test(src)) continue;
      expect(src, rel(f)).not.toMatch(/process\.cwd\(\)/);
    }
  });

  it('every cwd (property, shorthand, variable) is pinned', () => {
    for (const f of sources) {
      const src = read(f);
      if (!/child_process|runCommandWithLiveLogs|runPowerShell/.test(src)) continue;
      for (const m of src.matchAll(/\bcwd:\s*([^,}\r\n;]+)/g)) {
        const v = m[1].trim();
        expect(['getSafeCwd()', 'getTrustedCwd()', 'cwd', 'string'], `${rel(f)}: cwd: ${v}`).toContain(v);
      }
      if (/[{,]\s*cwd\s*[,}]/.test(src) || /\bconst\s+cwd\b/.test(src)) {
        expect(src, `${rel(f)} shorthand cwd must be the pinned dir`).toMatch(/\bconst\s+cwd\s*=\s*getSafeCwd\(\)/);
      }
    }
  });

  it('shell is never true; only false or the fixed trusted cmd.exe', () => {
    for (const f of sources) {
      const src = read(f);
      if (!/child_process/.test(src)) continue;
      for (const m of src.matchAll(/\bshell:\s*([^\r\n]+)/g)) {
        const v = m[1].trim().replace(/,$/, '');
        expect(v, `${rel(f)}: shell: ${v}`).toMatch(/^(false|(isCmdScript|useWindowsShell) \? getTrustedShell\(\) : false)$/);
      }
    }
  });

  it('every launch first argument is an absolute literal or a resolver-produced identifier', () => {
    const allowedIdentifiers = new Set(['executable', 'probeExe', 'spawnExecutable', 'getLookupTool(']);
    for (const f of launchers.map((x) => path.join(root, x))) {
      const src = read(f);
      for (const m of src.matchAll(/\b(execFileAsync|execFile|spawn|exec|execSync|spawnSync)\(\s*([^,)]+)/g)) {
        const arg = m[2].trim();
        if (m[1] === 'execFile' && arg === 'execFile') continue;
        if (/^['"`]/.test(arg)) expect(arg, `${rel(f)}: ${m[1]}(${arg}`).toMatch(/^['"`]\//);
        else expect(allowedIdentifiers.has(arg), `${rel(f)}: ${m[1]}(${arg}) is not a resolver-produced value`).toBe(true);
      }
      expect(src, rel(f)).not.toMatch(/\bexecSync\(|\bspawnSync\(|\bexec\(/);
    }
  });

  it('Homebrew install snippets call curl by absolute path', () => {
    const src = read(path.join(root, 'install-cli.ts'));
    expect(src).not.toMatch(/\$\(curl /);
    expect(src).toMatch(/\/usr\/bin\/curl/);
  });
});
