import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { KNOWN_SHIPPED_PLACEHOLDER_SECRETS } from '../config.js';

/**
 * Regression tests for the docker-compose stack (Codex P1/P2):
 *  P1 MongoDB replica set must self-initialise and gate the API on PRIMARY.
 *  P2 Compose must run the API in production mode so the built web app is
 *     actually served by `docker compose up --build`.
 * Docker is not required here: structure is asserted from the compose file
 * and the init script logic is exercised against a stub `mongosh`.
 * Real end-to-end proof is scripts/compose-smoke.sh in a Docker environment.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const compose = readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
const initScript = readFileSync(path.join(repoRoot, 'scripts/mongo-rs-init.sh'), 'utf8');
const composeSmoke = readFileSync(path.join(repoRoot, 'scripts/compose-smoke.sh'), 'utf8');
const workflow = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');

describe('docker-compose structure', () => {
  it('P2: api runs in production mode so the built web app is served', () => {
    expect(compose).toMatch(/NODE_ENV:\s*production/);
    expect(compose).not.toMatch(/NODE_ENV:\s*development/);
  });

  it('P1: mongo-init one-shot gates the api on replica-set PRIMARY', () => {
    expect(compose).toContain('mongo-init:');
    expect(compose).toContain('scripts/mongo-rs-init.sh');
    expect(compose).toMatch(/mongo-init:\s*\{\s*condition:\s*service_completed_successfully\s*\}/);
    expect(compose).toMatch(/redis:\s*\{\s*condition:\s*service_healthy\s*\}/);
  });

  it('P1: mongo healthcheck verifies PRIMARY, not a bare ping', () => {
    expect(compose).toContain('isWritablePrimary');
    expect(compose).not.toContain("adminCommand('ping')");
  });

  it('init script initiates only when needed and waits for PRIMARY', () => {
    expect(initScript).toContain('rs.initiate');
    expect(initScript).toContain('isWritablePrimary');
    expect(initScript).toContain('rs.conf()');
    // Stale member host on an existing volume is renamed, data preserved.
    expect(initScript).toContain('rs.reconfig');
  });

  it('compose-smoke covers clean boot and restart with web checks', () => {
    expect(composeSmoke).toContain('up --build');
    expect(composeSmoke).toContain('verify_stack "clean boot"');
    expect(composeSmoke).toContain('verify_stack "restart (spaced passwords)"');
    expect(composeSmoke).toContain('trimmed Mongo app password unexpectedly authenticated');
    expect(composeSmoke).toContain('/readiness');
    expect(composeSmoke).toContain('isWritablePrimary');
    expect(composeSmoke).toContain('redis-cli ping');
    expect(composeSmoke).toContain('/dashboard/agents');
  });

  it('compose-smoke proves pre-restart data survives the restart', () => {
    expect(composeSmoke).toContain('compose_smoke_markers.insertOne');
    expect(composeSmoke).toContain('compose_smoke_markers.countDocuments');
    expect(composeSmoke).toContain('pre-restart data survived');
  });

  it('compose-smoke never deletes volumes unintentionally', () => {
    // down -v exists exactly once, behind the FRESH opt-in, and FRESH is
    // refused on the default project without an explicit override.
    expect(composeSmoke.match(/^\s*"\$\{COMPOSE\[@\]\}" down -v/gm)).toHaveLength(1);
    expect(composeSmoke).toContain('COMPOSE_SMOKE_ALLOW_VOLUME_DELETE');
    expect(composeSmoke).toContain('--project-name "$COMPOSE_SMOKE_PROJECT"');
  });

  it('CI runs compose-smoke and migration-smoke as mandatory, isolated jobs', () => {
    expect(workflow).toContain('compose-smoke:');
    expect(workflow).toContain('bash scripts/compose-smoke.sh');
    expect(workflow).toContain('COMPOSE_SMOKE_PROJECT: agentflow-compose-${{ github.run_id }}');
    expect(workflow).toContain('migration-smoke:');
    expect(workflow).toContain('COMPOSE_SMOKE_PROJECT: agentflow-migration-${{ github.run_id }}');
    expect(workflow).toContain('bash scripts/migrate-mongo-auth.sh');
    // CI Success requires all four jobs, including migration-smoke.
    expect(workflow).toContain(
      'needs: [audit-typecheck-test-build, docker-smoke, compose-smoke, migration-smoke]',
    );
    expect(workflow).toContain('needs.audit-typecheck-test-build.result');
    expect(workflow).toContain('needs.docker-smoke.result');
    expect(workflow).toContain('needs.compose-smoke.result');
    expect(workflow).toContain('needs.migration-smoke.result');
  });

  it('CI actions run on the supported Node.js 24 runtime', () => {
    expect(workflow).toContain('actions/checkout@v7');
    expect(workflow).toContain('docker/setup-buildx-action@v4');
    expect(workflow).not.toContain('actions/checkout@v4');
    expect(workflow).not.toContain('docker/setup-buildx-action@v3');
  });
});

/** Run scripts/mongo-rs-init.sh against a stub mongosh printing `sequence`. */
function runInitScript(sequence: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'agentflow-mongosh-stub-'));
  const seqFile = path.join(dir, 'sequence.txt');
  const countFile = path.join(dir, 'count.txt');
  writeFileSync(seqFile, `${sequence.join('\n')}\n`);
  writeFileSync(countFile, '0');
  const stub = [
    '#!/usr/bin/env bash',
    `seq_file="${seqFile}"`,
    `count_file="${countFile}"`,
    'n=$(cat "$count_file"); n=$((n + 1)); echo "$n" > "$count_file"',
    'line=$(sed -n "${n}p" "$seq_file")',
    '[ -n "$line" ] || line=$(tail -n 1 "$seq_file")',
    'if [ "$line" = "CONNREFUSED" ]; then echo "MongoNetworkError: connect ECONNREFUSED 127.0.0.1:27017" >&2; exit 1; fi',
    // Real mongosh reports auth failure on stderr (and a careless
    // diagnostic could echo the password — the script must redact it).
    'if [ "$line" = "AUTHFAIL" ]; then echo "MongoServerError: Authentication failed. password=$MONGO_ROOT_PASSWORD" >&2; exit 1; fi',
    'echo "$line"',
    '',
  ].join('\n');
  writeFileSync(path.join(dir, 'mongosh'), stub);
  chmodSync(path.join(dir, 'mongosh'), 0o755);
  return new Promise((resolve) => {
    execFile('bash', [path.join(repoRoot, 'scripts/mongo-rs-init.sh')], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        MONGO_INIT_POLL_SECONDS: '0',
        MONGO_INIT_TIMEOUT_SECONDS: '30',
        ...env,
      },
      timeout: 20_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number'
        ? (error as { code: number }).code : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

describe('mongo-rs-init logic (stub mongosh)', () => {
  it('fresh volume: waits for mongod, initiates, then waits for PRIMARY', async () => {
    const r = await runInitScript(['CONNREFUSED', 'INITIATED {"ok":1}', 'WAITING myState=5', 'PRIMARY']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('INITIATED');
    expect(r.stdout).toContain('PRIMARY');
  });

  it('restart with existing volume: already PRIMARY succeeds immediately', async () => {
    const r = await runInitScript(['PRIMARY']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('attempt 1');
  });

  it('restart during election / already-initialized race keeps waiting', async () => {
    const r = await runInitScript([
      'WAITING myState=5',
      'ERROR MongoServerError: already initialized',
      'RECONFIGURED {"ok":1}',
      'PRIMARY',
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('RECONFIGURED');
  });

  it('authentication failure stops immediately, sanitized, without burning the timeout', async () => {
    // Regression (Codex P2): probe stderr was discarded, so an auth
    // failure looked like "not ready" and mongo-init retried for the
    // full 180s instead of directing the operator to the migration.
    const r = await runInitScript(['AUTHFAIL', 'PRIMARY'], {
      MONGO_ROOT_PASSWORD: 'wr0ng $ecret value',
      MONGO_INIT_TIMEOUT_SECONDS: '180',
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('authentication failed');
    expect(r.stderr).toContain('migrate-mongo-auth.sh');
    // Stopped on the first probe: PRIMARY was never consumed.
    expect(r.stdout).not.toContain('attempt 2');
    expect(r.stdout).not.toContain('app user synced');
    // The leaked password in mongosh stderr is redacted, not printed.
    expect(r.stderr).not.toContain('wr0ng');
    expect(r.stderr).toContain('[redacted]');
  });

  it('connection failure is temporary unavailability: keeps waiting, then succeeds', async () => {
    const r = await runInitScript(['CONNREFUSED', 'CONNREFUSED', 'PRIMARY']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('connection/not-ready');
    expect(r.stdout).toContain('ECONNREFUSED');
    expect(r.stdout).toContain('attempt 3');
  });

  it('fails loudly when PRIMARY never arrives within the timeout', async () => {
    const r = await runInitScript(['WAITING myState=5'], {
      MONGO_INIT_POLL_SECONDS: '1',
      MONGO_INIT_TIMEOUT_SECONDS: '2',
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('did not reach PRIMARY');
  });
});

describe('PR1 hardening structure', () => {
  it('binds loopback, requires auth, mandatory secrets, no env_file/root pw on api', () => {
    expect(compose).toContain('${AGENTFLOW_API_BIND:-127.0.0.1}');
    expect(compose).toContain('${AGENTFLOW_MONGO_BIND:-127.0.0.1}');
    expect(compose).toContain('${AGENTFLOW_REDIS_BIND:-127.0.0.1}');
    expect(compose).toContain('--auth');
    expect(compose).toContain('--keyFile');
    expect(compose).toContain('--requirepass');
    expect(compose).toContain('REDISCLI_AUTH');
    expect(compose).toContain('${MONGO_ROOT_PASSWORD:?');
    expect(compose).not.toContain('dev-only');
    const api = compose.slice(compose.indexOf('\n  api:'));
    expect(api).not.toMatch(/^\s*env_file:/m);
    expect(api).not.toContain('MONGO_ROOT_PASSWORD');
    // Cipher write version must reach the API or v2 opt-in is a no-op.
    expect(api).toContain('TRIGGER_SECRET_CIPHER_WRITE_VERSION: ${TRIGGER_SECRET_CIPHER_WRITE_VERSION:-v1}');
    expect(api).toContain('TRIGGER_SECRET_ENCRYPTION_KEY_NEXT:');
    expect(api).toContain('TRIGGER_SECRET_KEY_ROTATION_STAGE:');
    expect(api).toContain('TRIGGER_SECRET_KEY_ROTATION_FLEET_READY:');
    // Previous JWT (decrypt-only legacy) must reach the API, and the
    // operator cipher-status CLI must be exercised against real Mongo.
    expect(api).toContain('JWT_SECRET_PREVIOUS: ${JWT_SECRET_PREVIOUS:-}');
    expect(composeSmoke).toContain('apps/api/dist/cipher-status.js');
    expect(composeSmoke).toContain('readyToRemovePreviousKeys');
    // Passwords travel separately, never interpolated raw into URIs
    // (reserved chars like @ and : would break URI parsing).
    expect(api).toContain('MONGO_APP_PASSWORD: ${MONGO_APP_PASSWORD:?');
    expect(api).toContain('REDIS_PASSWORD: ${REDIS_PASSWORD:?');
    expect(api).not.toContain('agentflow:${MONGO_APP_PASSWORD');
    expect(api).not.toContain('redis://:${REDIS_PASSWORD');
  });
  it('migrate script authenticates with previous root password before rotating', () => {
    const migrate = readFileSync(path.join(repoRoot, 'scripts/migrate-mongo-auth.sh'), 'utf8');
    expect(migrate).toContain('MONGO_ROOT_PASSWORD_PREVIOUS');
    expect(migrate).toContain('tryAuth(prevRootPw)');
    expect(migrate).not.toContain('down -v');
    const smoke = readFileSync(path.join(repoRoot, 'scripts/mongo-auth-migration-smoke.sh'), 'utf8');
    expect(smoke).toContain('root rotation');
    expect(smoke).toContain('MONGO_ROOT_PASSWORD_PREVIOUS');
  });
  it('migrate authenticates as root after creating it, before the app user', () => {
    // Regression: creating the first user via the localhost exception
    // does not authenticate the connection, so the app-user upsert used
    // to fail Unauthorized on every pre-auth volume (migration-smoke CI).
    const migrate = readFileSync(path.join(repoRoot, 'scripts/migrate-mongo-auth.sh'), 'utf8');
    const rootUpsert = migrate.indexOf('upsert("admin", "root"');
    const reauth = migrate.indexOf('if (!tryAuth(rootPw))', rootUpsert);
    const appUpsert = migrate.indexOf('upsert("agentflow", "agentflow"');
    expect(rootUpsert).toBeGreaterThan(-1);
    expect(reauth).toBeGreaterThan(rootUpsert);
    expect(appUpsert).toBeGreaterThan(reauth);
    // Failures surface as sanitized GitHub annotations, never raw secrets.
    expect(migrate).toContain('title=migrate-mongo-auth::');
    expect(migrate).toContain('sanitize()');
    // Regression: current mongosh db.auth() returns { ok: 1 }, not the
    // number 1 — a strict `=== 1` check reported root login FAILED
    // after a successful login (migration-smoke CI). Accept both
    // shapes, verify identity, and print a sanitized auth detail.
    expect(migrate).toContain('r.ok === 1');
    expect(migrate).toContain('connectionStatus');
    expect(migrate).toContain('lastAuthDetail');
    expect(migrate).not.toContain('auth("root", pwd) === 1');
    expect(migrate).not.toContain('.auth("agentflow", appPw) !== 1');
  });
  it('migration smoke seeds with a resolvable replica member host and annotates failures', () => {
    const smoke = readFileSync(path.join(repoRoot, 'scripts/mongo-auth-migration-smoke.sh'), 'utf8');
    expect(smoke).toContain('--hostname mongo');
    expect(smoke).toContain('::error title=migration-smoke::');
    expect(smoke).toContain('sanitize()');
  });
  it('.secrets ignored by git and docker', () => {
    expect(readFileSync(path.join(repoRoot, '.gitignore'), 'utf8')).toContain('.secrets/');
    expect(readFileSync(path.join(repoRoot, '.dockerignore'), 'utf8')).toContain('.secrets/');
  });
});

describe('init-env placeholder handling (Codex P2)', () => {
  const run = (args: string[]) => new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile('bash', args, (err, stdout) => resolve({ code: err ? 1 : 0, stdout }));
  });
  it('keeps a valid secret containing "secret"/"password" substrings, byte-identical on re-run', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agentflow-init-env-'));
    const envFile = path.join(dir, '.env');
    const triggerKey = 'mysecretvalue-0123456789abcdef0123456789';
    const jwt = 'password-containing-jwt-0123456789abcdef01';
    writeFileSync(envFile, `JWT_SECRET=${jwt}\nTRIGGER_SECRET_ENCRYPTION_KEY=${triggerKey}\nJWT_REFRESH_SECRET=change-me\n`);
    const script = path.join(repoRoot, 'scripts/init-env.sh');
    const args = [script, '--output', envFile, '--secrets-dir', path.join(dir, '.secrets')];
    expect((await run(args)).code).toBe(0);
    const once = readFileSync(envFile, 'utf8');
    expect(once).toContain(`JWT_SECRET=${jwt}`);
    expect(once).toContain(`TRIGGER_SECRET_ENCRYPTION_KEY=${triggerKey}`);
    // Exact placeholder still replaced.
    expect(once).not.toContain('JWT_REFRESH_SECRET=change-me');
    expect((await run(args)).code).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe(once);
  });
  it('regenerates every shipped placeholder config.ts rejects (lists stay in sync)', async () => {
    // The two lists must not drift: every value loadConfig rejects as a
    // known shipped placeholder must be regenerated by init-env, or a
    // copied old .env.example survives init-env and then fails to boot.
    const script = readFileSync(path.join(repoRoot, 'scripts/init-env.sh'), 'utf8');
    const listed = script.match(/^PLACEHOLDERS="([^"]*)"$/m)?.[1].split(' ') ?? [];
    for (const shipped of KNOWN_SHIPPED_PLACEHOLDER_SECRETS) {
      expect(listed).toContain(shipped);
    }
    const keys = [
      'JWT_SECRET', 'JWT_REFRESH_SECRET', 'TRIGGER_SECRET_ENCRYPTION_KEY',
      'MONGO_ROOT_PASSWORD', 'MONGO_APP_PASSWORD', 'REDIS_PASSWORD',
    ];
    expect(KNOWN_SHIPPED_PLACEHOLDER_SECRETS.length).toBeLessThanOrEqual(keys.length);
    const dir = mkdtempSync(path.join(tmpdir(), 'agentflow-init-env-'));
    const envFile = path.join(dir, '.env');
    writeFileSync(envFile, KNOWN_SHIPPED_PLACEHOLDER_SECRETS
      .map((v, i) => `${keys[i]}=${v}`).join('\n') + '\n');
    const args = [path.join(repoRoot, 'scripts/init-env.sh'),
      '--output', envFile, '--secrets-dir', path.join(dir, '.secrets')];
    expect((await run(args)).code).toBe(0);
    const once = readFileSync(envFile, 'utf8');
    for (const shipped of KNOWN_SHIPPED_PLACEHOLDER_SECRETS) {
      expect(once).not.toContain(`=${shipped}`);
    }
    expect((await run(args)).code).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe(once);
  });
  it('percent-encodes reserved characters and spaces in generated host URIs, preserving values literally', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agentflow-init-env-'));
    const envFile = path.join(dir, '.env');
    writeFileSync(envFile, 'MONGO_APP_PASSWORD=  p@ss:w/rd#1  \nREDIS_PASSWORD= r@d:is \n');
    const script = path.join(repoRoot, 'scripts/init-env.sh');
    expect((await run([script, '--output', envFile, '--secrets-dir', path.join(dir, '.secrets')])).code).toBe(0);
    const out = readFileSync(envFile, 'utf8');
    expect(out).toContain('mongodb://agentflow:%20%20p%40ss%3Aw%2Frd%231%20%20@127.0.0.1:27017/');
    // The stored values themselves are byte-identical, spaces included.
    expect(out).toContain('MONGO_APP_PASSWORD=  p@ss:w/rd#1  \n');
    expect(out).toContain('REDIS_PASSWORD= r@d:is \n');
    expect(out).toContain('redis://:%20r%40d%3Ais%20@127.0.0.1:6379');
  });
});

describe('break-glass lost-root recovery (stub docker)', () => {
  // Regression (Codex P2): README told operators to run a standalone
  // no-auth mongod and then the migration script, but the script targets
  // the Compose mongo service — the two could race the same volume.
  // Recovery is now one path inside the script; a stub docker records
  // every call so ordering and exclusivity are asserted, not assumed.
  function runMigrate(scenario: 'ok' | 'foreign', args: string[], envContent?: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'agentflow-break-glass-'));
    const envFile = path.join(dir, '.env');
    const logFile = path.join(dir, 'docker.log');
    writeFileSync(envFile, envContent
      ?? ('MONGO_ROOT_PASSWORD=new-root-password-0123456789abcdef\n'
        + 'MONGO_APP_PASSWORD=app-password-0123456789abcdef0123\n'));
    writeFileSync(logFile, '');
    const stub = [
      '#!/usr/bin/env bash',
      'echo "docker $*" >> "$STUB_LOG"',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "-f" ] && [ -f "$a" ] && grep -q "!override" "$a"; then',
      '    echo "--- break-glass override" >> "$STUB_LOG"; cat "$a" >> "$STUB_LOG"; fi',
      '  prev="$a"',
      'done',
      'case "$*" in',
      '  *"ps -aq mongo"*) echo "compose-mongo-full-id" ;;',
      '  *"inspect --format {{.Id}}"*) echo "compose-mongo-full-id" ;;',
      '  *"inspect --format {{range .Mounts}}"*) echo "testproj_mongo-data" ;;',
      '  *"volume inspect"*) exit 0 ;;',
      '  *"volume ls"*) echo "testproj_mongo-data" ;;',
      '  *"ps -q --no-trunc --filter volume="*)',
      '    if [ "$STUB_SCENARIO" = "foreign" ]; then echo "foreign-full-id";',
      '    elif [ -f "$STUB_STATE/stopped" ]; then :;',
      '    else echo "compose-mongo-full-id"; fi ;;',
      '  *"stop mongo"*) touch "$STUB_STATE/stopped" ;;',
      '  *"up -d"*) rm -f "$STUB_STATE/stopped"; echo started ;;',
      '  *"exec"*"isWritablePrimary"*) echo true ;;',
      '  *"exec"*"break_glass_probe"*) exit 1 ;;',
      '  *"exec"*"upsert"*) echo "env root=[$MONGO_ROOT_PASSWORD] app=[$MONGO_APP_PASSWORD] prev=[$MONGO_ROOT_PASSWORD_PREVIOUS]" >> "$STUB_LOG"; echo "root and app users verified" ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n');
    writeFileSync(path.join(dir, 'docker'), stub);
    chmodSync(path.join(dir, 'docker'), 0o755);
    return new Promise<{ code: number; stdout: string; log: string }>((resolve) => {
      execFile('bash',
        [path.join(repoRoot, 'scripts/migrate-mongo-auth.sh'), '--env-file', envFile, ...args],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            STUB_LOG: logFile,
            STUB_STATE: dir,
            STUB_SCENARIO: scenario,
            COMPOSE_FILE: 'docker-compose.yml',
            COMPOSE_SMOKE_PROJECT: 'testproj',
          },
          timeout: 20_000,
        },
        (error, stdout) => resolve({
          code: error && typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code : 0,
          stdout,
          log: readFileSync(logFile, 'utf8'),
        }));
    });
  }

  it('stops the stack, reuses the same service/volume without auth or ports, then restores auth', async () => {
    const r = await runMigrate('ok', ['--break-glass']);
    expect(r.code).toBe(0);
    const lines = r.log.split('\n');
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    // Stack (incl. mongo) stops before any mongod starts again, and the
    // volume-holder check runs between stop and start.
    expect(at('stop api mongo-init')).toBeGreaterThan(-1);
    expect(at('stop mongo')).toBeGreaterThan(at('stop api mongo-init'));
    expect(at('ps -q --no-trunc --filter volume=testproj_mongo-data'))
      .toBeGreaterThan(at('stop mongo'));
    const ups = lines.filter((l) => l.includes('up -d --force-recreate --no-deps mongo'));
    expect(ups).toHaveLength(2); // temporary no-auth, then normal restore
    expect(at('up -d --force-recreate'))
      .toBeGreaterThan(at('ps -q --no-trunc --filter volume='));
    // Temporary override: same service, no auth/keyFile, no published port.
    expect(r.log).toContain('command: ["--replSet", "rs0", "--bind_ip_all"]');
    expect(r.log).toContain('ports: !override []');
    const override = r.log.slice(r.log.indexOf('--- break-glass override'));
    expect(override.slice(0, override.indexOf('docker compose', 10))).not.toContain('--auth');
    // Users reset on the temporary, verified again after restore, and
    // unauthenticated refusal probed last.
    expect(lines.filter((l) => l.includes('upsert("admin", "root"'))).toHaveLength(2);
    expect(at('break_glass_probe')).toBeGreaterThan(lines.lastIndexOf(ups[1]));
    // Never a standalone mongod, never volume deletion/creation.
    expect(r.log).not.toContain('down -v');
    expect(r.log).not.toContain('volume rm');
    expect(r.log).not.toContain('volume create');
    expect(r.log).not.toMatch(/^docker run /m);
    expect(r.stdout).toContain('break-glass complete');
  });

  it('refuses to race a foreign container holding the volume (both paths)', async () => {
    const bg = await runMigrate('foreign', ['--break-glass']);
    expect(bg.code).toBe(1);
    expect(bg.log).toContain('stop mongo');
    expect(bg.log).not.toContain('up -d');
    const normal = await runMigrate('foreign', []);
    expect(normal.code).toBe(1);
    expect(normal.log).not.toContain('up -d');
  });
  it('unescapes $$ exactly like Compose, preserving spaces, single $ and reserved chars', async () => {
    // File values use the documented $$ escape; services receive one $.
    // The script reads the file directly and must pass the SAME actual
    // passwords to mongosh — leading/trailing/internal spaces included,
    // never trimmed — or migration/rotation authenticates wrong.
    const r = await runMigrate('ok', [],
      'MONGO_ROOT_PASSWORD=  ro$$ot$@:/%40  \n'
      + 'MONGO_APP_PASSWORD= a$$$$b$c#d \n'
      + 'MONGO_ROOT_PASSWORD_PREVIOUS= prev$$x$y \n');
    expect(r.code).toBe(0);
    expect(r.log).toContain('env root=[  ro$ot$@:/%40  ] app=[ a$$b$c#d ] prev=[ prev$x$y ]');
    expect(r.log).not.toContain('ro$$ot');
    // Passwords themselves never print on stdout.
    expect(r.stdout).not.toContain('ro$ot');
  });

});
