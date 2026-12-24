// Swagger (OpenAPI) classes of the shared HTTP contracts. They only describe responses: runtime
// values come from toProblem and the controllers, and @spamkt/shared's zod schemas stay the source
// of truth (test/openapi.test.ts compares the three). Decorators are explicit, with no
// @nestjs/swagger CLI plugin: the API compiles with tsc (build) and SWC (dev, tests) alike.
import {
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  getSchemaPath,
  type HeadersObject,
  type ResponseObject,
} from '@nestjs/swagger';
import {
  CURSOR_MAX_LENGTH,
  ERROR_CODE_PATTERN,
  type OrderShortageDetails,
  type Page,
  type Problem,
  PROBLEM_CONTENT_TYPE,
  PROBLEM_DETAIL_MAX,
} from '@spamkt/shared';

/** RFC 9457 problem (application/problem+json), as toProblem builds it. */
export class ProblemDto implements Problem {
  @ApiProperty({
    enum: ['about:blank'],
    description: 'Always about:blank: `code` names the error.',
  })
  type!: 'about:blank';

  @ApiProperty({ description: 'HTTP reason phrase of the status.', minLength: 1 })
  title!: string;

  @ApiProperty({ type: 'integer', minimum: 400, maximum: 599 })
  status!: number;

  @ApiProperty({
    pattern: ERROR_CODE_PATTERN.source,
    description: 'Stable error code (upper snake case) the web app translates.',
  })
  code!: string;

  @ApiProperty({
    pattern: '^/',
    description: 'Route pattern of the request (never raw ids), or /:unmatched.',
  })
  instance!: string;

  @ApiProperty({
    description: 'Correlates with the server log; empty if the request-id middleware did not run.',
  })
  requestId!: string;

  @ApiPropertyOptional({
    maxLength: PROBLEM_DETAIL_MAX,
    description: 'Only on a 4xx carrying a business code.',
  })
  detail?: string;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: 200,
    description: 'One-based stock-document line that caused INSUFFICIENT_STOCK.',
  })
  lineNo?: number;

  @ApiPropertyOptional({
    type: 'object',
    properties: {
      dates: { type: 'array', items: { type: 'string' }, maxItems: 84 },
      shortages: {
        type: 'array',
        maxItems: 20,
        items: { type: 'object', additionalProperties: true },
      },
    },
    description:
      'Business extras of a 4xx: the dates of a SHIFT_OVERLAP or the shortages of an ORDER_INSUFFICIENT_STOCK; nothing else passes.',
  })
  details?: { dates?: string[]; shortages?: OrderShortageDetails['shortages'] };
}

/** What a problem response may add to its description: response headers (e.g. Retry-After). */
export interface ProblemResponseOptions {
  readonly headers?: HeadersObject;
}

/** An OpenAPI response whose body is a ProblemDto as application/problem+json. */
export function problemResponse(
  description: string,
  { headers }: ProblemResponseOptions = {},
): ResponseObject {
  return {
    description,
    ...(headers === undefined ? {} : { headers: { ...headers } }),
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath(ProblemDto) } } },
  };
}

/** Documents a problem answer of an operation (say which codes in `description`). */
export const ApiProblemResponse = (
  status: number,
  description: string,
  options: ProblemResponseOptions = {},
): MethodDecorator & ClassDecorator =>
  ApiResponse({ status, ...problemResponse(description, options) });

/** Retry-After header (seconds) of a problem the client may retry. */
export const RETRY_AFTER_HEADER = (description: string): HeadersObject => ({
  'Retry-After': { description, schema: { type: 'integer', minimum: 1 } },
});

/** Body of a successful health probe (the handlers' return type too). */
export class ProbeStatusDto {
  @ApiProperty({ enum: ['ok'] })
  status!: 'ok';
}

/** Envelope of one page of a list; endpoints narrow `items` to their own schema. */
export class PageDto implements Page<unknown> {
  @ApiProperty({ type: 'array', items: {} })
  items!: unknown[];

  @ApiProperty({
    type: 'string',
    nullable: true,
    minLength: 1,
    maxLength: CURSOR_MAX_LENGTH,
    description: 'Cursor of the next page; null on the last page.',
  })
  nextCursor!: string | null;
}

/**
 * Reusable response schemas, registered even before an endpoint references them. Query DTOs are not
 * listed: a cursor list declares `cursor` and `limit` as inline query parameters (@ApiQuery).
 */
export const SHARED_MODELS = [ProblemDto, ProbeStatusDto, PageDto];
