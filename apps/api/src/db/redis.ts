import Redis from 'ioredis';
import type { Logger } from '../logger.js';

/** ioredis client with timeouts and offline queue DISABLED, so commands fail
 *  fast instead of silently piling up while Redis is down. */
export function createRedis(url: string, logger: Logger): Redis {
  const redis = new Redis(url, {
    connectTimeout: 5000,
    commandTimeout: 5000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => Math.min(times * 200, 5000),
  });
  redis.on('error', (err) => logger.error({ err }, 'redis error'));
  redis.on('ready', () => logger.info('redis ready'));
  return redis;
}

export async function waitRedisReady(redis: Redis, timeoutMs = 10000): Promise<void> {
  if (redis.status === 'ready') return;
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      redis.once('ready', resolve);
      redis.once('error', reject);
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Redis connection timed out')), timeoutMs)),
  ]);
}

export async function redisPing(redis: Redis, timeoutMs = 1000): Promise<boolean> {
  try {
    const pong = await Promise.race([
      redis.ping(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ping timeout')), timeoutMs)),
    ]);
    return pong === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedis(redis: Redis): Promise<void> {
  try {
    await Promise.race([redis.quit(), new Promise((r) => setTimeout(r, 3000))]);
  } catch { /* fall through to disconnect */ }
  redis.disconnect();
}
