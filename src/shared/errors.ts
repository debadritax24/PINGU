export class PinguError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ValidationError extends PinguError {
  constructor(message: string, code: string = 'INVALID_REQUEST') {
    super(message, code, 400);
  }
}

export class NotFoundError extends PinguError {
  constructor(message: string) {
    super(message, 'NOT_FOUND', 404);
  }
}

export class ConflictError extends PinguError {
  constructor(message: string) {
    super(message, 'STATE_CONFLICT', 409);
  }
}

export class NoEligibleChannelError extends PinguError {
  constructor(message: string) {
    super(message, 'NO_ELIGIBLE_CHANNEL', 422);
  }
}
