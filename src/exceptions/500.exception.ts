import { HttpStatus } from '@api/routes/index.router';

export class InternalServerErrorException {
  constructor(...objectError: any[]) {
    throw {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      error: 'Internal Server Error',
      message: objectError.length > 0 ? objectError : undefined,
    };
  }
}

/**
 * A 500 that names its cause in `reason`, answered as `response.reason` beside `response.message`. `reason` must come
 * from a fixed set chosen by the caller (e.g. `GroupQueryErrorReason`), never from an error's text.
 */
export class InternalServerErrorWithReasonException {
  constructor(reason: string, ...objectError: any[]) {
    throw {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      error: 'Internal Server Error',
      message: objectError.length > 0 ? objectError : undefined,
      reason,
    };
  }
}
