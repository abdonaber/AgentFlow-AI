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
    expect(composeSmoke).toContain('verify_stack "restart"');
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
    'if [ "$line" = "CONNREFUSED" ]; then exit 1; fi',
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
  it('percent-encodes reserved characters in generated host URIs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agentflow-init-env-'));
    const envFile = path.join(dir, '.env');
    writeFileSync(envFile, 'MONGO_APP_PASSWORD=p@ss:w/rd#1\nREDIS_PASSWORD=r@d:is\n');
    const script = path.join(repoRoot, 'scripts/init-env.sh');
    expect((await run([script, '--output', envFile, '--secrets-dir', path.join(dir, '.secrets')])).code).toBe(0);
    const out = readFileSync(envFile, 'utf8');
    expect(out).toContain('mongodb://agentflow:p%40ss%3Aw%2Frd%231@127.0.0.1:27017/');
    expect(out).toContain('redis://:r%40d%3Ais@127.0.0.1:6379');
  });
});
