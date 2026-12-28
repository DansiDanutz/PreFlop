import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** The one command the staging deploy key may run (deploy/vps/deploy.sh), against a stand-in `docker`. */
const SCRIPT = resolve(__dirname, '../../../deploy/vps/deploy.sh');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

let dir: string;
const conf = (f: string) => join(dir, 'conf', f);
const state = (f: string) => join(dir, 'state', f);
const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '');

function run(command: string, o: { input?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync('bash', [SCRIPT, command], {
    input: o.input ?? '',
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, PREFLOP_CONF: join(dir, 'conf'), PREFLOP_STATE: join(dir, 'state'), CALLS: join(dir, 'calls'), ...o.env },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}
const secrets = (values: Record<string, string>) => Object.entries(values).map(([k, v]) => `${k}=${Buffer.from(v).toString('base64')}\n`).join('');
const REQUIRED = { DATABASE_URL: 'postgres://u:p$HOME#1@db.example.com/x?sslmode=verify-full', ADMIN_EMAIL: 'a@example.com', ADMIN_PASSWORD: 'Str0ng-enough-1' };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'preflop-vps-'));
  mkdirSync(join(dir, 'bin'));
  // Records every call with the image tag; fails `compose … up` for the tag in FAIL_TAG.
  writeFileSync(join(dir, 'bin/docker'), `#!/bin/bash
echo "\${PREFLOP_TAG:-} $*" >> "$CALLS"
case "$*" in
  *" up "*) [ "\${PREFLOP_TAG:-}" != "\${FAIL_TAG:-none}" ] ;;
  "image inspect"*) [ -z "\${NO_IMAGE:-}" ] ;;
  "image ls"*) [ -z "\${NO_LIST:-}" ] || exit 1; printf '%s\\n' "preflop-api:${SHA_A}" "preflop-api:${SHA_B}" "preflop-api:${'c'.repeat(40)}" "other:1" ;;
  load) cat > /dev/null ;;
esac
`);
  chmodSync(join(dir, 'bin/docker'), 0o755);
  // As strict as the server's base64, which refuses missing padding (macOS accepts it).
  writeFileSync(join(dir, 'bin/base64'), `#!/bin/bash
v=$(cat)
[ $(( \${#v} % 4 )) -eq 0 ] || exit 1
printf '%s' "$v" | /usr/bin/base64 -d
`);
  chmodSync(join(dir, 'bin/base64'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('commands', () => {
  it.each(['', 'bash', 'deploy', 'deploy main', `deploy ${SHA_A} extra`, 'deploy ../../etc', `deploy ${SHA_A};id`, 'status; id', 'load x'])('refuses %j without calling docker', (c) => {
    expect(run(c).code).toBe(2);
    expect(calls()).toBe('');
  });
});

describe('secrets', () => {
  it('stages for each service only the values it needs, readable by the owner alone', () => {
    expect(run('secrets', { input: secrets({ ...REQUIRED, JEV_API_KEY: 'k'.repeat(20) }) }).code).toBe(0);
    const api = readFileSync(conf('next/api.env'), 'utf8');
    const sim = readFileSync(conf('next/sim.env'), 'utf8');
    // single quotes: Compose must not expand the $ or cut the value at the #
    expect(api).toContain(`DATABASE_URL='${REQUIRED.DATABASE_URL}'\n`);
    expect(api).toContain('JEV_API_KEY=');
    expect(api).not.toContain('ADMIN_PASSWORD');
    expect(sim).toContain('ADMIN_PASSWORD=');
    expect(sim).not.toContain('JEV_API_KEY');
    expect(statSync(conf('next/api.env')).mode & 0o777).toBe(0o600);
    expect(statSync(conf('next/sim.env')).mode & 0o777).toBe(0o600);
    expect(existsSync(conf('api.env'))).toBe(false);
  });

  it('never prints a value', () => {
    const r = run('secrets', { input: secrets({ ...REQUIRED, ADMIN_PASSWORD: "bad'quote" }) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('ADMIN_PASSWORD');
    expect(r.out).not.toContain("bad'quote");
  });

  it.each([
    ['an unknown name', secrets({ ...REQUIRED, NODE_OPTIONS: '--require=/x' })],
    ['no DATABASE_URL', secrets({ ADMIN_EMAIL: 'a@example.com', ADMIN_PASSWORD: 'x' })],
    ['half an admin login', secrets({ DATABASE_URL: 'x', ADMIN_EMAIL: 'a@example.com' })],
    ['a line break', secrets({ ...REQUIRED, ADMIN_EMAIL: 'a\nNODE_ENV=development' })],
    ['a line break at the end', secrets({ ...REQUIRED, ADMIN_EMAIL: 'a@example.com\n' })],
    ['a backslash at the end, which would escape the closing quote', secrets({ ...REQUIRED, ADMIN_PASSWORD: 'x\\' })],
    ['a repeated name', secrets(REQUIRED) + secrets({ DATABASE_URL: 'y' })],
  ])('refuses %s and keeps what was staged', (_, input) => {
    expect(run('secrets', { input: secrets(REQUIRED) }).code).toBe(0);
    const before = readFileSync(conf('next/api.env'), 'utf8');
    expect(run('secrets', { input }).code).toBe(1);
    expect(readFileSync(conf('next/api.env'), 'utf8')).toBe(before);
  });

  it('needs no admin login: the database may already have its admin', () => {
    expect(run('secrets', { input: secrets({ DATABASE_URL: 'x' }) }).code).toBe(0);
    expect(readFileSync(conf('next/sim.env'), 'utf8')).toBe("DATABASE_URL='x'\n");
  });

  it('refuses to drop or change MFA_ENCRYPTION_KEY: accounts with 2FA could no longer sign in', () => {
    const withKey = { ...REQUIRED, MFA_ENCRYPTION_KEY: 'key-one' };
    run('secrets', { input: secrets(withKey) });
    expect(run(`deploy ${SHA_A}`).code).toBe(0);
    expect(run('secrets', { input: secrets(REQUIRED) }).code).toBe(1);
    expect(run('secrets', { input: secrets({ ...withKey, MFA_ENCRYPTION_KEY: 'key-two' }) }).code).toBe(1);
    expect(run('secrets', { input: secrets(withKey) + secrets({ MFA_ENCRYPTION_KEY: 'key-two' }) }).code).toBe(1);
    expect(run('secrets', { input: secrets(withKey) }).code).toBe(0);
  });
});

describe('deploy', () => {
  beforeEach(() => { run('secrets', { input: secrets(REQUIRED) }); });

  it('starts the API before the simulator and records the release', () => {
    expect(run(`deploy ${SHA_A}`).code).toBe(0);
    const ups = calls().split('\n').filter((l) => l.includes(' up '));
    expect(ups).toHaveLength(2);
    expect(ups[0]).toMatch(/ api$/);
    expect(ups[1]).toMatch(/ sim$/);
    expect(readFileSync(state('current'), 'utf8').trim()).toBe(SHA_A);
  });

  it('goes back to the previous release when the new API does not become ready, and fails', () => {
    run(`deploy ${SHA_A}`);
    const r = run(`deploy ${SHA_B}`, { env: { FAIL_TAG: SHA_B } });
    expect(r.code).toBe(1);
    expect(calls().trim().split('\n').at(-1)).toMatch(new RegExp(`^${SHA_A} .* up .* api sim$`));
    expect(readFileSync(state('current'), 'utf8').trim()).toBe(SHA_A);
  });

  it('goes back to the previous secrets too: the new ones may be why it failed', () => {
    run(`deploy ${SHA_A}`);
    const before = readFileSync(conf('api.env'), 'utf8');
    run('secrets', { input: secrets({ ...REQUIRED, DATABASE_URL: 'wrong' }) });
    expect(run(`deploy ${SHA_B}`, { env: { FAIL_TAG: SHA_B } }).code).toBe(1);
    expect(readFileSync(conf('api.env'), 'utf8')).toBe(before);
    expect(existsSync(conf('next'))).toBe(false);
    expect(existsSync(conf('previous'))).toBe(false);
  });

  it('restores the working secrets first when an earlier deploy was cut off', () => {
    run(`deploy ${SHA_A}`);
    const before = readFileSync(conf('api.env'), 'utf8');
    mkdirSync(conf('previous'));
    for (const f of ['api.env', 'sim.env']) { writeFileSync(conf(`previous/${f}`), before); writeFileSync(conf(f), 'cut off'); }
    expect(run(`deploy ${SHA_B}`).code).toBe(0);
    expect(readFileSync(conf('api.env'), 'utf8')).toBe(before);
  });

  it('succeeds even if the old images cannot be listed', () => {
    const r = run(`deploy ${SHA_A}`, { env: { NO_LIST: '1' } });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`deployed ${SHA_A}`);
  });

  it('fails without a previous release to go back to, and records nothing', () => {
    expect(run(`deploy ${SHA_B}`, { env: { FAIL_TAG: SHA_B } }).code).toBe(1);
    expect(existsSync(state('current'))).toBe(false);
  });

  it('refuses a release whose images were not loaded, or without secrets', () => {
    expect(run(`deploy ${SHA_A}`, { env: { NO_IMAGE: '1' } }).code).toBe(1);
    rmSync(conf('next'), { recursive: true });
    expect(run(`deploy ${SHA_A}`).code).toBe(1);
    expect(calls()).not.toContain(' up ');
  });

  it('removes only PreFlop images older than the previous release', () => {
    run(`deploy ${SHA_A}`);
    rmSync(join(dir, 'calls'));
    run(`deploy ${SHA_B}`);
    const removed = calls().split('\n').filter((l) => l.includes('image rm'));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toContain(`preflop-api:${'c'.repeat(40)}`);
    // the same release again: the one before it stays available for a rollback
    rmSync(join(dir, 'calls'));
    run(`deploy ${SHA_B}`);
    expect(calls()).not.toContain('image rm');
  });
});
