import mongoose from 'mongoose';
import type { Logger } from '../logger.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Connect with bounded timeouts and initial retry; Mongoose then handles
 *  reconnection of an established connection. Fails loudly after retries. */
export async function connectMongo(uri: string, logger: Logger, retries = 5): Promise<void> {
  mongoose.connection.on('disconnected', () => logger.warn('mongodb disconnected'));
  mongoose.connection.on('reconnected', () => logger.info('mongodb reconnected'));
  mongoose.connection.on('error', (err) => logger.error({ err }, 'mongodb connection error'));
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 10000,
        maxPoolSize: 10,
      });
      logger.info('mongodb connected');
      return;
    } catch (err) {
      lastError = err;
      logger.warn({ attempt, retries }, 'mongodb connect failed, retrying');
      if (attempt < retries) await sleep(Math.min(1000 * 2 ** (attempt - 1), 10000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('MongoDB connection failed');
}

export function mongoReady(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}
