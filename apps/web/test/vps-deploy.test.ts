import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
/** The folder of the secrets staged for the next deploy, and of those the running release uses. */
const staged = (f: string) => conf(`sets/${readFileSync(conf('staged'), 'utf8').trim()}/${f}`);
const inUse = (f: string) => conf(`sets/${readFileSync(state('current'), 'utf8').trim().split(' ')[1]}/${f}`);
const release = () => readFileSync(state('current'), 'utf8').split(' ')[0] ?? '';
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
echo "\${PREFLOP_TAG:-} \${PREFLOP_CONF:-} $*" >> "$CALLS"
case "$*" in
  *" up "*) [ "\${PREFLOP_TAG:-}" != "\${KILL_TAG:-none}" ] || kill -9 $PPID; [ "\${PREFLOP_TAG:-}" != "\${FAIL_TAG:-none}" ] ;;
  "image inspect"*) [ -z "\${NO_IMAGE:-}" ] ;;
  "image ls"*) [ -z "\${NO_LIST:-}" ] || exit 1; printf '%s\\n' "preflop-api:${SHA_A}" "preflop-api:${SHA_B}" "preflop-api:${'c'.repeat(40)}" "other:1" ;;
  load) cat > /dev/null ;;
esac
`);
  chmodSync(join(dir, 'bin/docker'), 0o755);
  // macOS has no flock: records the request, and fails as if another deploy held the lock when LOCKED is set.
  writeFileSync(join(dir, 'bin/flock'), '#!/bin/bash\necho "flock $*" >> "$CALLS"\n[ -z "${LOCKED:-}" ]\n');
  chmodSync(join(dir, 'bin/flock'), 0o755);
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
    const api = readFileSync(staged('api.env'), 'utf8');
    const sim = readFileSync(staged('sim.env'), 'utf8');
    // single quotes: Compose must not expand the $ or cut the value at the #
    expect(api).toContain(`DATABASE_URL='${REQUIRED.DATABASE_URL}'\n`);
    expect(api).toContain('JEV_API_KEY=');
    expect(api).not.toContain('ADMIN_PASSWORD');
    expect(sim).toContain('ADMIN_PASSWORD=');
    expect(sim).not.toContain('JEV_API_KEY');
    expect(statSync(staged('api.env')).mode & 0o777).toBe(0o600);
    expect(statSync(staged('sim.env')).mode & 0o777).toBe(0o600);
    expect(existsSync(state('current'))).toBe(false);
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
    const before = readFileSync(staged('api.env'), 'utf8');
    expect(run('secrets', { input }).code).toBe(1);
    expect(readFileSync(staged('api.env'), 'utf8')).toBe(before);
  });

  it('needs no admin login: the database may already have its admin', () => {
    expect(run('secrets', { input: secrets({ DATABASE_URL: 'x' }) }).code).toBe(0);
    expect(readFileSync(staged('sim.env'), 'utf8')).toBe("DATABASE_URL='x'\n");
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
    expect(release()).toBe(SHA_A);
  });

  it('goes back to the previous release when the new API does not become ready, and fails', () => {
    run(`deploy ${SHA_A}`);
    const r = run(`deploy ${SHA_B}`, { env: { FAIL_TAG: SHA_B } });
    expect(r.code).toBe(1);
    expect(calls().trim().split('\n').at(-1)).toMatch(new RegExp(`^${SHA_A} .* up .* api sim$`));
    expect(release()).toBe(SHA_A);
  });

  it('starts the previous release with its own secrets: the new ones may be why it failed', () => {
    run(`deploy ${SHA_A}`);
    const before = inUse('api.env');
    run('secrets', { input: secrets({ ...REQUIRED, DATABASE_URL: 'wrong' }) });
    rmSync(join(dir, 'calls'));
    expect(run(`deploy ${SHA_B}`, { env: { FAIL_TAG: SHA_B } }).code).toBe(1);
    const ups = calls().split('\n').filter((l) => l.includes(' up '));
    expect(ups[0]).not.toContain(before.replace('/api.env', ' '));
    expect(ups.at(-1)).toContain(before.replace('/api.env', ' '));
    expect(inUse('api.env')).toBe(before);
    // and the refused secrets are not picked up by the next deploy
    expect(run(`deploy ${SHA_B}`).code).toBe(0);
    expect(readFileSync(inUse('api.env'), 'utf8')).toContain(REQUIRED.DATABASE_URL);
  });

  it('keeps the running release and its secrets on record when a deploy is cut off, and can be repeated', () => {
    run(`deploy ${SHA_A}`);
    const before = inUse('api.env');
    run('secrets', { input: secrets({ ...REQUIRED, JEV_API_KEY: 'new' }) });
    run(`deploy ${SHA_B}`, { env: { KILL_TAG: SHA_B } });
    expect(release()).toBe(SHA_A);
    expect(inUse('api.env')).toBe(before);
    expect(existsSync(before)).toBe(true);
    expect(run(`deploy ${SHA_B}`).code).toBe(0);
    expect(release()).toBe(SHA_B);
    expect(readFileSync(inUse('api.env'), 'utf8')).toContain("JEV_API_KEY='new'");
  });

  it('keeps the secrets of the running release only, and uses them again when none are staged', () => {
    run(`deploy ${SHA_A}`);
    run('secrets', { input: secrets({ ...REQUIRED, JEV_API_KEY: 'new' }) });
    run(`deploy ${SHA_B}`);
    expect(readdirSync(conf('sets'))).toHaveLength(1);
    expect(existsSync(conf('staged'))).toBe(false);
    const before = inUse('api.env');
    expect(run(`deploy ${SHA_A}`).code).toBe(0);
    expect(inUse('api.env')).toBe(before);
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

  it('changes nothing while another deploy holds the lock', () => {
    run(`deploy ${SHA_A}`);
    rmSync(join(dir, 'calls'));
    expect(run('secrets', { input: secrets(REQUIRED), env: { LOCKED: '1' } }).code).toBe(1);
    expect(run(`deploy ${SHA_B}`, { env: { LOCKED: '1' } }).code).toBe(1);
    expect(existsSync(conf('staged'))).toBe(false);
    expect(calls()).not.toContain(' up ');
    expect(release()).toBe(SHA_A);
  });

  it('refuses to go on from a record without its secrets: it could neither check the 2FA key nor go back', () => {
    run(`deploy ${SHA_A}`);
    writeFileSync(state('current'), `${SHA_A}\n`);
    expect(run('secrets', { input: secrets(REQUIRED) }).code).toBe(1);
    expect(run(`deploy ${SHA_B}`).code).toBe(1);
    expect(release().trim()).toBe(SHA_A);
  });

  it('shows the containers of a first release that did not start', () => {
    run(`deploy ${SHA_B}`, { env: { FAIL_TAG: SHA_B } });
    rmSync(join(dir, 'calls'));
    expect(run('status').out).toContain('release: none');
    expect(calls()).toContain('label=com.docker.compose.project=preflop');
  });

  it('refuses a release whose images were not loaded, or without secrets', () => {
    expect(run(`deploy ${SHA_A}`, { env: { NO_IMAGE: '1' } }).code).toBe(1);
    rmSync(conf('staged'));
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
