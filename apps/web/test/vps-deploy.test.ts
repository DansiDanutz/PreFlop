import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** The one command the staging deploy key may run (deploy/vps/deploy.sh), against a stand-in `docker`. */
const SCRIPT = resolve(__dirname, '../../../deploy/vps/deploy.sh');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const KEY_ONE = Buffer.alloc(32, 1).toString('base64');
const KEY_TWO = Buffer.alloc(32, 2).toString('base64');

let dir: string;
const conf = (f: string) => join(dir, 'conf', f);
const state = (f: string) => join(dir, 'state', f);
const recorded = (line: number) => (readFileSync(state('current'), 'utf8').split('\n')[line] ?? '').split(' ');
const running = () => recorded(0)[0];
const previous = () => recorded(1)[0];
/** A file of the secrets that the running release, or the one before it, is recorded with. */
const inUse = (f: string) => conf(`sets/${recorded(0)[1]}/${f}`);
const ofPrevious = (f: string) => conf(`sets/${recorded(1)[1]}/${f}`);
const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '');

function run(command: string, o: { input?: string | Buffer; env?: Record<string, string> } = {}) {
  const r = spawnSync('bash', [SCRIPT, command], {
    input: o.input ?? '',
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, PREFLOP_CONF: join(dir, 'conf'), PREFLOP_STATE: join(dir, 'state'), CALLS: join(dir, 'calls'), ...o.env },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}
const secrets = (values: Record<string, string>) => Object.entries(values).map(([k, v]) => `${k}=${Buffer.from(v).toString('base64')}\n`).join('');
const REQUIRED = { DATABASE_URL: 'postgres://u:p$HOME#1@db.example.com/x?sslmode=verify-full', ADMIN_EMAIL: 'a@example.com', ADMIN_PASSWORD: 'Str0ng-enough-1' };
const IMAGES = gzipSync('IMAGES\n\nMORE');
/** What the workflow sends: the secrets, an empty line, the images. */
const deployNew = (sha: string, values: Record<string, string> = REQUIRED, env: Record<string, string> = {}) =>
  run(`release ${sha}`, { input: Buffer.concat([Buffer.from(`${secrets(values)}\n`), IMAGES]), env });
const ups = () => calls().split('\n').filter((l) => l.includes(' up '));
const forgetCalls = () => rmSync(join(dir, 'calls'));

/** Replaces `mv`, which puts the record in place, with this script. */
const mv = (script: string) => { writeFileSync(join(dir, 'bin/mv'), `#!/bin/bash\n${script}\n`); chmodSync(join(dir, 'bin/mv'), 0o755); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'preflop-vps-'));
  mkdirSync(join(dir, 'bin'));
  // Records every call with the image tag; fails `compose … up` for the tag in FAIL_TAG.
  writeFileSync(join(dir, 'bin/docker'), `#!/bin/bash
echo "\${PREFLOP_TAG:-} \${PREFLOP_CONF:-} $*" >> "$CALLS"
case "$*" in
  *" up "*) [ "\${PREFLOP_TAG:-}" != "\${KILL_TAG:-none}" ] || kill -9 $PPID; echo progress && [ "\${PREFLOP_TAG:-}" != "\${FAIL_TAG:-none}" ] && echo "$PREFLOP_TAG" >> "$CALLS.started" ;;
  "image inspect"*) [ -z "\${NO_IMAGE:-}" ] ;;
  "image ls"*) [ -z "\${NO_LIST:-}" ] || exit 1; printf '%s\\n' "preflop-api:${SHA_A}" "preflop-api:${SHA_B}" "preflop-api:${'c'.repeat(40)}" "other:1" ;;
  "ps --all --filter"*) [ -z "\${RUNNING:-}" ] || echo "$RUNNING" ;;
  load) [ -z "\${BAD_ARCHIVE:-}" ] || exit 1; cat > "$CALLS.loaded" ;;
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
  it.each(['', 'bash', 'secrets', 'load', 'release', 'release main', 'deploy', 'deploy main', `deploy ${SHA_A} extra`, 'deploy ../../etc', `deploy ${SHA_A};id`, `release ${SHA_A}\n`, 'rollback x', 'status; id'])('refuses %j without calling docker', (c) => {
    expect(run(c).code).toBe(2);
    expect(calls()).toBe('');
  });
});

describe('secrets of a release', () => {
  it('gives each service only the values it needs, readable by the owner alone', () => {
    expect(deployNew(SHA_A, { ...REQUIRED, JEV_API_KEY: 'k'.repeat(20) }).code).toBe(0);
    const api = readFileSync(inUse('api.env'), 'utf8');
    const sim = readFileSync(inUse('sim.env'), 'utf8');
    // single quotes: Compose must not expand the $ or cut the value at the #
    expect(api).toContain(`DATABASE_URL='${REQUIRED.DATABASE_URL}'\n`);
    expect(api).toContain('JEV_API_KEY=');
    expect(api).not.toContain('ADMIN_PASSWORD');
    expect(sim).toContain('ADMIN_PASSWORD=');
    expect(sim).not.toContain('JEV_API_KEY');
    expect(statSync(inUse('api.env')).mode & 0o777).toBe(0o600);
    expect(statSync(inUse('sim.env')).mode & 0o777).toBe(0o600);
  });

  it('leaves everything after the first empty line for docker load', () => {
    expect(deployNew(SHA_A).code).toBe(0);
    expect(readFileSync(join(dir, 'calls.loaded')).equals(IMAGES)).toBe(true);
  });

  it('never prints a value', () => {
    const r = deployNew(SHA_A, { ...REQUIRED, ADMIN_PASSWORD: "bad'quote" });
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
    ['a malformed 2FA key, which would stop the running release too', secrets({ ...REQUIRED, MFA_ENCRYPTION_KEY: 'ab'.repeat(32) })],
    ['a repeated name', secrets(REQUIRED) + secrets({ DATABASE_URL: 'y' })],
  ])('refuses %s, starts nothing and leaves no copy', (_, input) => {
    expect(run(`release ${SHA_A}`, { input: `${input}\nIMAGES` }).code).toBe(1);
    expect(calls()).not.toMatch(/ up | load/);
    expect(readdirSync(conf('sets'))).toHaveLength(0);
  });

  it('refuses secrets that were cut off, even when the images are there already', () => {
    deployNew(SHA_A);
    forgetCalls();
    expect(run(`release ${SHA_A}`, { input: secrets(REQUIRED) }).code).toBe(1);
    expect(ups()).toHaveLength(0);
  });

  it('needs no admin login: the database may already have its admin', () => {
    expect(deployNew(SHA_A, { DATABASE_URL: 'x' }).code).toBe(0);
    expect(readFileSync(inUse('sim.env'), 'utf8')).toBe("DATABASE_URL='x'\n");
  });

  it('refuses to drop or change MFA_ENCRYPTION_KEY: accounts with 2FA could no longer sign in', () => {
    const withKey = { ...REQUIRED, MFA_ENCRYPTION_KEY: KEY_ONE };
    expect(deployNew(SHA_A, withKey).code).toBe(0);
    expect(deployNew(SHA_B).code).toBe(1);
    expect(deployNew(SHA_B, { ...withKey, MFA_ENCRYPTION_KEY: KEY_TWO }).code).toBe(1);
    expect(running()).toBe(SHA_A);
    expect(deployNew(SHA_B, withKey).code).toBe(0);
  });
});

describe('starting a release', () => {
  it('starts the API before the simulator and records the release', () => {
    expect(deployNew(SHA_A).code).toBe(0);
    expect(ups()).toHaveLength(2);
    expect(ups()[0]).toMatch(/ api$/);
    expect(ups()[1]).toMatch(/ sim$/);
    expect(running()).toBe(SHA_A);
  });

  it('goes back to the running release and its own secrets when the new one does not become ready, and fails', () => {
    deployNew(SHA_A);
    const before = inUse('api.env');
    forgetCalls();
    expect(deployNew(SHA_B, { ...REQUIRED, DATABASE_URL: 'wrong' }, { FAIL_TAG: SHA_B }).code).toBe(1);
    expect(ups()[0]).not.toContain(before.replace('/api.env', ' '));
    expect(ups().at(-1)).toMatch(new RegExp(`^${SHA_A} .* up .* api sim$`));
    expect(ups().at(-1)).toContain(before.replace('/api.env', ' '));
    expect(running()).toBe(SHA_A);
    expect(inUse('api.env')).toBe(before);
    expect(readdirSync(conf('sets'))).toHaveLength(1);
  });

  it('keeps the running release and its secrets on record when a deploy is cut off, and can be repeated', () => {
    deployNew(SHA_A);
    const before = inUse('api.env');
    deployNew(SHA_B, { ...REQUIRED, JEV_API_KEY: 'new' }, { KILL_TAG: SHA_B });
    expect(running()).toBe(SHA_A);
    expect(inUse('api.env')).toBe(before);
    expect(existsSync(before)).toBe(true);
    expect(deployNew(SHA_B, { ...REQUIRED, JEV_API_KEY: 'new' }).code).toBe(0);
    expect(running()).toBe(SHA_B);
    expect(readFileSync(inUse('api.env'), 'utf8')).toContain("JEV_API_KEY='new'");
    expect(readdirSync(conf('sets'))).toHaveLength(2);
  });

  it.each([
    ['cannot be replaced', 'exit 1', SHA_B, SHA_A],
    ['was just replaced when the run is stopped', '/bin/mv "$@"; kill -TERM $PPID', SHA_C, SHA_B],
  ])('keeps the secrets the record names when it %s', (_, script, now, before) => {
    deployNew(SHA_A);
    deployNew(SHA_B);
    mv(script);
    expect(deployNew(SHA_C).code).not.toBe(0);
    rmSync(join(dir, 'bin/mv'));
    expect([running(), previous()]).toEqual([now, before]);
    expect(existsSync(inUse('api.env'))).toBe(true);
    expect(existsSync(ofPrevious('api.env'))).toBe(true);
    expect(run('rollback').code).toBe(0);
  });

  it('goes back even when the client has gone', () => {
    deployNew(SHA_A);
    forgetCalls();
    writeFileSync(join(dir, 'input'), `${secrets(REQUIRED)}\nIMAGES`);
    const env = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, PREFLOP_CONF: join(dir, 'conf'), PREFLOP_STATE: join(dir, 'state'), CALLS: join(dir, 'calls'), FAIL_TAG: SHA_B };
    rmSync(join(dir, 'calls.started'));
    // the reader of its output ends at once; no stdin for the outer bash, which would take a socket there for
    // a remote login and read ~/.bashrc, with another PATH
    spawnSync('bash', ['-c', `(sleep 0.3; bash "$0" "release ${SHA_B}" < "$1") 2>&1 | true`, SCRIPT, join(dir, 'input')], { env, stdio: 'ignore' });
    expect(ups()).toHaveLength(2);
    expect(ups().at(-1)).toMatch(new RegExp(`^${SHA_A} .* api sim$`));
    expect(readFileSync(join(dir, 'calls.started'), 'utf8')).toBe(`${SHA_A}\n`);
  });

  it('keeps the images of the running release when it is sent again: they are known to start', () => {
    deployNew(SHA_A);
    rmSync(join(dir, 'calls.loaded'));
    expect(deployNew(SHA_A, { ...REQUIRED, JEV_API_KEY: 'new' }).code).toBe(0);
    expect(existsSync(join(dir, 'calls.loaded'))).toBe(false);
    expect(readFileSync(inUse('api.env'), 'utf8')).toContain('JEV_API_KEY');
  });

  it('starts nothing when images it would not even need are cut off', () => {
    deployNew(SHA_A);
    forgetCalls();
    const input = Buffer.concat([Buffer.from(`${secrets(REQUIRED)}\n`), IMAGES.subarray(0, -9)]);
    expect(run(`release ${SHA_A}`, { input }).code).toBe(1);
    expect(ups()).toHaveLength(0);
  });

  it.each([['', REQUIRED], [' that brings the 2FA key', { ...REQUIRED, MFA_ENCRYPTION_KEY: KEY_ONE }]])('goes back from a release%s even when the record cannot be written', (_, values) => {
    deployNew(SHA_A);
    forgetCalls();
    mv('case $2 in */mfa-key.new) exec /bin/mv "$@" ;; esac; exit 1');
    expect(deployNew(SHA_B, values, { FAIL_TAG: SHA_B }).code).toBe(1);
    expect(ups().at(-1)).toMatch(new RegExp(`^${SHA_A} .* api sim$`));
    expect(running()).toBe(SHA_A);
  });

  it('keeps the record when a full disk stops it from being written', () => {
    deployNew(SHA_A);
    deployNew(SHA_B);
    // As on a full disk: the file is there, its content is not.
    writeFileSync(join(dir, 'full'), `printf() { if [[ "\${2:-}" == ${SHA_B}\\ * ]]; then return 1; fi; builtin printf "$@"; }\n`);
    const r = deployNew(SHA_C, { ...REQUIRED, MFA_ENCRYPTION_KEY: KEY_ONE }, { FAIL_TAG: SHA_C, BASH_ENV: join(dir, 'full') });
    expect(r.out).toContain('could not update the record');
    expect([running(), previous()]).toEqual([SHA_B, SHA_A]);
    expect(ups().at(-1)).toMatch(new RegExp(`^${SHA_B} .* api sim$`));
  });

  it('starts nothing when the images do not arrive whole', () => {
    deployNew(SHA_A);
    forgetCalls();
    expect(deployNew(SHA_B, REQUIRED, { BAD_ARCHIVE: '1' }).code).toBe(1);
    expect(deployNew(SHA_B, REQUIRED, { NO_IMAGE: '1' }).code).toBe(1);
    expect(ups()).toHaveLength(0);
    expect(running()).toBe(SHA_A);
    expect(readdirSync(conf('sets'))).toHaveLength(1);
  });

  it('succeeds even if the old images cannot be listed', () => {
    const r = deployNew(SHA_A, REQUIRED, { NO_LIST: '1' });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`deployed ${SHA_A}`);
  });

  it('fails without a release to go back to, records nothing and still shows the containers', () => {
    expect(deployNew(SHA_B, REQUIRED, { FAIL_TAG: SHA_B }).code).toBe(1);
    expect(existsSync(state('current'))).toBe(false);
    forgetCalls();
    expect(run('status').out).toContain('release: none');
    expect(calls()).toContain('label=com.docker.compose.project=preflop');
  });

  it('changes nothing while another deploy holds the lock', () => {
    deployNew(SHA_A);
    const before = readFileSync(state('current'), 'utf8');
    forgetCalls();
    expect(deployNew(SHA_B, REQUIRED, { LOCKED: '1' }).code).toBe(1);
    expect(run(`deploy ${SHA_B}`, { env: { LOCKED: '1' } }).code).toBe(1);
    expect(run('rollback', { env: { LOCKED: '1' } }).code).toBe(1);
    expect(calls()).not.toMatch(/ up | load/);
    expect(readFileSync(state('current'), 'utf8')).toBe(before);
    expect(readdirSync(conf('sets'))).toHaveLength(1);
  });

  it('refuses to go on from a record without its secrets: it could neither check the 2FA key nor go back', () => {
    deployNew(SHA_A);
    writeFileSync(state('current'), `${SHA_A}\n`);
    expect(deployNew(SHA_B).code).toBe(1);
    expect(run(`deploy ${SHA_B}`).code).toBe(1);
    expect(running()).toBe(SHA_A);
    expect(readdirSync(conf('sets'))).toHaveLength(1);
  });

  it('removes only PreFlop images older than the previous release', () => {
    deployNew(SHA_A);
    forgetCalls();
    deployNew(SHA_B);
    const removed = calls().split('\n').filter((l) => l.includes('image rm'));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toContain(`preflop-api:${'c'.repeat(40)}`);
  });
});

describe('status', () => {
  it.each([[SHA_A, false], [SHA_B, true]])('says so when the containers are not of the release on record (%s: %s)', (tag, told) => {
    deployNew(SHA_A);
    expect(run('status', { env: { RUNNING: `preflop-api:${tag}` } }).out.includes('not all of that release')).toBe(told);
  });
});

describe('going back by hand', () => {
  const NEW = { ...REQUIRED, JEV_API_KEY: 'new' };

  it('rollback starts the previous release with the secrets it ran with', () => {
    deployNew(SHA_A);
    const before = inUse('api.env');
    deployNew(SHA_B, NEW);
    expect(ofPrevious('api.env')).toBe(before);
    expect(run('rollback').code).toBe(0);
    expect(running()).toBe(SHA_A);
    expect(inUse('api.env')).toBe(before);
    expect(previous()).toBe(SHA_B);
  });

  it('deploy starts it with the secrets now in use', () => {
    deployNew(SHA_A);
    deployNew(SHA_B, NEW);
    const now = inUse('api.env');
    expect(run(`deploy ${SHA_A}`).code).toBe(0);
    expect(running()).toBe(SHA_A);
    expect(inUse('api.env')).toBe(now);
  });

  it('still has the release before it after the running one is started again', () => {
    deployNew(SHA_A);
    deployNew(SHA_B);
    deployNew(SHA_B, NEW);
    expect(run(`deploy ${SHA_B}`).code).toBe(0);
    expect(previous()).toBe(SHA_A);
    expect(existsSync(ofPrevious('api.env'))).toBe(true);
    expect(calls()).not.toContain(`image rm preflop-api:${SHA_A}`);
  });

  it('refuses without a previous release, or any release', () => {
    expect(run(`deploy ${SHA_A}`).code).toBe(1);
    deployNew(SHA_A);
    forgetCalls();
    expect(run('rollback').code).toBe(1);
    expect(ups()).toHaveLength(0);
  });
});

describe('the first MFA_ENCRYPTION_KEY', () => {
  const KEY = `MFA_ENCRYPTION_KEY='${KEY_ONE}'\n`;
  const withKey = { ...REQUIRED, DATABASE_URL: 'changed', MFA_ENCRYPTION_KEY: KEY_ONE };
  const api = (file: string) => readFileSync(file, 'utf8');

  it('stays with the running release when the one that brought it fails: it may have encrypted secrets', () => {
    deployNew(SHA_A);
    expect(deployNew(SHA_B, withKey, { FAIL_TAG: SHA_B }).code).toBe(1);
    expect(running()).toBe(SHA_A);
    expect(api(inUse('api.env'))).toBe(`DATABASE_URL='${REQUIRED.DATABASE_URL}'\n${KEY}`);
    expect(api(inUse('sim.env'))).toContain('ADMIN_PASSWORD=');
    expect(ups().at(-1)).toContain(inUse('api.env').replace('/api.env', ' '));
  });

  it('stays even if the deploy that brought it is cut off', () => {
    deployNew(SHA_A);
    deployNew(SHA_B, withKey, { KILL_TAG: SHA_B });
    expect(running()).toBe(SHA_A);
    expect(deployNew(SHA_B).code).toBe(1); // cannot be dropped any more
    expect(run(`deploy ${SHA_A}`).code).toBe(0);
    expect(api(inUse('api.env'))).toContain(KEY);
  });

  it('stays even if the very first release brought it and failed: its API may have run', () => {
    expect(deployNew(SHA_A, withKey, { FAIL_TAG: SHA_A }).code).toBe(1);
    expect(existsSync(state('current'))).toBe(false);
    expect(statSync(conf('mfa-key')).mode & 0o777).toBe(0o600);
    expect(deployNew(SHA_B).code).toBe(1);
    expect(deployNew(SHA_B, { ...withKey, MFA_ENCRYPTION_KEY: KEY_TWO }).code).toBe(1);
    expect(deployNew(SHA_B, withKey).code).toBe(0);
  });

  it('is held on to on a server that had it before the key had a file of its own', () => {
    deployNew(SHA_B);
    deployNew(SHA_A, withKey);
    rmSync(conf('mfa-key'));
    expect(deployNew(SHA_B).code).toBe(1);
    rmSync(conf('mfa-key'));
    expect(deployNew(SHA_B, { ...withKey, MFA_ENCRYPTION_KEY: KEY_TWO }).code).toBe(1);
    rmSync(conf('mfa-key'));
    expect(run('rollback').code).toBe(0);
    expect(api(inUse('api.env'))).toContain(KEY);
  });

  it('is not held on to when no API was started with it', () => {
    expect(deployNew(SHA_A, withKey, { BAD_ARCHIVE: '1' }).code).toBe(1);
    expect(deployNew(SHA_A, withKey, { NO_IMAGE: '1' }).code).toBe(1);
    expect(deployNew(SHA_A).code).toBe(0);
  });

  it('goes along with a rollback, also to a release from two deploys before it', () => {
    deployNew(SHA_A);
    deployNew(SHA_B);
    expect(deployNew(SHA_B, withKey).code).toBe(0);
    expect(run('rollback').code).toBe(0);
    expect(running()).toBe(SHA_A);
    expect(api(inUse('api.env'))).toBe(`DATABASE_URL='${REQUIRED.DATABASE_URL}'\n${KEY}`);
  });
});
