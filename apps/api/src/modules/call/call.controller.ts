// S36-02c, S36-05c: staff call routes (permissions.md §7.15). PermissionGuard checks call.answer; CallService
// reads the stored permissions again and applies the branch scope (out of scope or foreign: 404).
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  callDutyBodySchema,
  callDutySchema,
  placeCallBodySchema,
  staffCallListSchema,
  staffCallSessionSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded, uuidParam } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { CallService } from './call.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('calls')
@Controller('calls')
export class CallController {
  constructor(@Inject(CallService) private readonly calls: CallService) {}

  @Get()
  @RequirePermission('call.answer')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCalls',
    summary:
      'What the caller can act on now: calls ringing for them (only while on duty and free) and their own open call; also their duty, how many customers wait and the pending callbacks at the branches they cover.',
  })
  @ApiOkResponse({ schema: schema(staffCallListSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  list(@Req() req: Request) {
    return guarded(this.calls.list(actorOf(req)));
  }

  @Put('duty')
  @RequirePermission('call.answer')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'setCallDuty',
    summary: 'Switch the caller’s own duty on (it ends by itself after 12 hours) or off.',
  })
  @ApiBody({ schema: schema(callDutyBodySchema) })
  @ApiOkResponse({ schema: schema(callDutySchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  @ApiProblemResponse(503, 'CALL_UNAVAILABLE (only when switching on)')
  setDuty(@Req() req: Request, @Body() body: unknown) {
    return guarded(this.calls.setDuty(actorOf(req), body));
  }

  @Post()
  @RequirePermission('call.answer')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'placeCall',
    summary: 'Call the customer of a 1-1 conversation; also needs chat.send on it.',
  })
  @ApiBody({ schema: schema(placeCallBodySchema) })
  @ApiCreatedResponse({ schema: schema(staffCallSessionSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  @ApiProblemResponse(404, 'NOT_FOUND')
  @ApiProblemResponse(
    409,
    'CALL_STAFF_BUSY, CALL_CUSTOMER_UNREACHABLE, CALL_BUSY, CALL_NOT_RINGING',
  )
  @ApiProblemResponse(503, 'CALL_UNAVAILABLE')
  place(@Req() req: Request, @Body() body: unknown) {
    return guarded(this.calls.place(actorOf(req), body));
  }

  @Post(':id/accept')
  @RequirePermission('call.answer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'acceptCall',
    summary:
      'Answer a ringing call (the first one wins), or get a new token for one’s own active call. A closed call never gives a token.',
  })
  @ApiOkResponse({ schema: schema(staffCallSessionSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  @ApiProblemResponse(404, 'NOT_FOUND')
  @ApiProblemResponse(409, 'CALL_NOT_RINGING, CALL_STAFF_BUSY')
  @ApiProblemResponse(503, 'CALL_UNAVAILABLE')
  accept(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.calls.accept(actorOf(req), uuidParam(id)));
  }

  @Post(':id/callback')
  @RequirePermission('call.answer')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'callBack',
    summary:
      'Call the customer of a pending callback, at its branch. It stays pending until they answer.',
  })
  @ApiCreatedResponse({ schema: schema(staffCallSessionSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  @ApiProblemResponse(404, 'NOT_FOUND')
  @ApiProblemResponse(
    409,
    'CALL_STAFF_BUSY, CALL_BUSY, CALL_CUSTOMER_UNREACHABLE, CALL_NOT_RINGING',
  )
  @ApiProblemResponse(503, 'CALL_UNAVAILABLE')
  callBack(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.calls.callBack(actorOf(req), uuidParam(id)));
  }

  @Post(':id/callback/done')
  @RequirePermission('call.answer')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'settleCallback',
    summary: 'Settle a callback without calling in the app (idempotent).',
  })
  @ApiNoContentResponse({ description: 'Settled.' })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  @ApiProblemResponse(404, 'NOT_FOUND')
  settle(@Req() req: Request, @Param('id') id: string): Promise<void> {
    return guarded(this.calls.settle(actorOf(req), uuidParam(id)));
  }

  @Post(':id/end')
  @RequirePermission('call.answer')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'endCall',
    summary: 'Hang up a call the caller placed or answered (idempotent).',
  })
  @ApiNoContentResponse({ description: 'Closed.' })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED')
  @ApiProblemResponse(404, 'NOT_FOUND')
  end(@Req() req: Request, @Param('id') id: string): Promise<void> {
    return guarded(this.calls.end(actorOf(req), uuidParam(id)));
  }
}
