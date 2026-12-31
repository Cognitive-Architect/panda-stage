import type { FlaImportErrorCode } from '../../shared/fla-import-api';

/** Main-side typed worker failure, shared without starting the parser window. */
export class FlaParserOperationError extends Error {
  readonly code: FlaImportErrorCode;

  constructor(code: FlaImportErrorCode, message: string) {
    super(message);
    this.name = 'FlaParserOperationError';
    this.code = code;
  }
}
