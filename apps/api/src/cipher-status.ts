/**
 * Operator cipher-status check (no HTTP endpoint, by design).
 *
 * Prints ONE JSON object: webhook cipher counts by format and keyId,
 * how many still need re-wrap, how many are undecryptable/unknown, the
 * keyring as keyIds+roles, and readyToRemovePreviousKeys. It never
 * prints key material, passwords, IVs, tags or cipher data; decrypted
 * secrets are discarded inside the aggregation.
 *
 * Exit codes: 0 = readyToRemovePreviousKeys (safe to remove previous /
 * JWT-legacy material), 2 = NOT ready (keep every previous key), 1 =
 * the check itself failed (config/connection).
 *
 * Usage (Compose):  docker compose exec api bun apps/api/dist/cipher-status.js
 * Usage (local):    bun run cipher-status   (env must point at the DB)
 */
import { loadConfig } from './config.js';
import { connectMongo, disconnectMongo } from './db/mongo.js';
import { createLogger } from './logger.js';
import { MongooseWorkflowTriggerRepository } from './repositories.js';
import { computeWebhookSecretCipherStatus } from './triggers/service.js';

async function main(): Promise<number> {
  const config = loadConfig();
  const logger = createLogger('silent');
  await connectMongo(config.mongoUri, logger, 1);
  try {
    const ciphers = await new MongooseWorkflowTriggerRepository()
      .listWebhookSecretCiphers();
    const status = computeWebhookSecretCipherStatus(
      ciphers, config.triggers.secretKeyring, {
        writeVersion: config.triggers.cipherWriteVersion,
        keyRotationStage: config.triggers.keyRotationStage,
        nextSecretEncryptionKey: config.triggers.nextSecretEncryptionKey,
      });
    console.log(JSON.stringify(status, null, 2));
    return status.readyToRemovePreviousKeys ? 0 : 2;
  } finally {
    await disconnectMongo().catch(() => undefined);
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error('cipher-status failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
