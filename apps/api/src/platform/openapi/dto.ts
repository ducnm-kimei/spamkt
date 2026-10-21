// Swagger (OpenAPI) classes of the shared HTTP contracts. They only describe responses: runtime
// values come from toProblem and the controllers, and @spamkt/shared's zod schemas stay the source
// of truth (test/openapi.test.ts compares the three). Decorators are explicit, with no
// @nestjs/swagger CLI plugin: the API compiles with tsc (build) and SWC (dev, tests) alike.
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  CURSOR_MAX_LENGTH,
  ERROR_CODE_PATTERN,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  type Page,
  type Problem,
  PROBLEM_DETAIL_MAX,
} from '@spamkt/shared';
import type { ProbeStatus } from '../health/health.module.js';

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
}

/** Body of a successful health probe. */
export class ProbeStatusDto implements ProbeStatus {
  @ApiProperty({ enum: ['ok'] })
  status!: 'ok';
}

/** Query of every cursor-paginated list (`?cursor=&limit=`). */
export class CursorQueryDto {
  @ApiPropertyOptional({
    minLength: 1,
    maxLength: CURSOR_MAX_LENGTH,
    description: 'Opaque cursor from the previous page; absent on the first page.',
  })
  cursor?: string;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: PAGE_LIMIT_MAX,
    default: PAGE_LIMIT_DEFAULT,
  })
  limit?: number;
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

/** Every reusable schema, registered even before an endpoint references it. */
export const SHARED_MODELS = [ProblemDto, ProbeStatusDto, CursorQueryDto, PageDto];
