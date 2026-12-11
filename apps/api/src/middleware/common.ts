import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import { API_ERROR_CODES } from '@agentflow/shared';
import { ZodError, type ZodType } from 'zod';
import { ApiError } from '../errors.js';
import type { Logger } from '../logger.js';

/** request-id (honoring a sane incoming one) + structured access log. */
export function requestContext(logger: Logger): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.header('x-request-id');
    req.requestId = incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('x-request-id', req.requestId);
    const started = Date.now();
    res.on('finish', () => {
      logger.info({
        requestId: req.requestId, method: req.method, path: req.path,
        status: res.statusCode, durationMs: Date.now() - started,
        userId: req.auth?.userId, organizationId: req.tenant?.organizationId,
      }, 'request completed');
    });
    next();
  };
}

export function validateBody<T>(schema: ZodType<T>): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) return next(ApiError.validation('Validation failed', result.error.flatten().fieldErrors));
    req.body = result.data;
    next();
  };
}
export function validateQuery<T>(schema: ZodType<T>): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) return next(ApiError.validation('Validation failed', result.error.flatten().fieldErrors));
    // Express 4 allows replacing query via defineProperty (getter-only in 5).
    Object.defineProperty(req, 'query', { value: result.data, writable: true, configurable: true });
    next();
  };
}

/** Unified error envelope: { error: { code, message, requestId, details? } } */
export function errorHandler(logger: Logger, isProduction: boolean): ErrorRequestHandler {
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({
        error: { code: err.code, message: err.message, requestId: req.requestId, details: err.details },
      });
      return;
    }
    if (err instanceof ZodError) {
      res.status(422).json({
        error: { code: API_ERROR_CODES.VALIDATION_ERROR, message: 'Validation failed', requestId: req.requestId, details: err.flatten().fieldErrors },
      });
      return;
    }
    // Body-parser size limit (raw document upload / JSON).
    if (err && typeof err === 'object' && (err as { type?: unknown }).type === 'entity.too.large') {
      res.status(413).json({ error: { code: API_ERROR_CODES.FILE_TOO_LARGE, message: 'Request body exceeds the size limit', requestId: req.requestId } });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: { code: API_ERROR_CODES.VALIDATION_ERROR, message: 'Malformed JSON body', requestId: req.requestId } });
      return;
    }
    // Duplicate-key from Mongo (unique email/slug/membership races).
    if (err && typeof err === 'object' && (err as { code?: unknown }).code === 11000) {
      res.status(409).json({ error: { code: API_ERROR_CODES.CONFLICT, message: 'Resource already exists', requestId: req.requestId } });
      return;
    }
    logger.error({ err, requestId: req.requestId }, 'unhandled error');
    res.status(500).json({
      error: {
        code: API_ERROR_CODES.INTERNAL_ERROR,
        message: isProduction ? 'Internal server error' : (err instanceof Error ? err.message : 'Internal server error'),
        requestId: req.requestId,
      },
    });
  };
}
