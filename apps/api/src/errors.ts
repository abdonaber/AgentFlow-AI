import { API_ERROR_CODES, type ApiErrorCode } from '@agentflow/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode | string,
    message: string,
    readonly details?: unknown,
  ) { super(message); this.name = 'ApiError'; }

  static validation(message = 'Validation failed', details?: unknown) {
    return new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR, message, details);
  }
  static unauthorized(message = 'Authentication required') {
    return new ApiError(401, API_ERROR_CODES.UNAUTHORIZED, message);
  }
  static forbidden(message = 'Forbidden') {
    return new ApiError(403, API_ERROR_CODES.FORBIDDEN, message);
  }
  static notMember(message = 'You are not a member of this organization') {
    return new ApiError(403, API_ERROR_CODES.NOT_MEMBER, message);
  }
  static notFound(message = 'Not found') {
    return new ApiError(404, API_ERROR_CODES.NOT_FOUND, message);
  }
  static conflict(code: ApiErrorCode, message: string) {
    return new ApiError(409, code, message);
  }
}
