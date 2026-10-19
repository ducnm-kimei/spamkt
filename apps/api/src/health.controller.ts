import { Controller, Get, Header } from '@nestjs/common';

export interface Liveness {
  status: 'ok';
}

/**
 * GET /healthz: public, tenant-free liveness probe for Caddy, Compose and the deploy check. It only
 * says the process serves HTTP; it reads no tenant data and touches no database, so it needs no
 * tenant context, permission or scope. Readiness (DB, Redis) is a separate concern for later tasks.
 */
@Controller()
export class HealthController {
  @Get('healthz')
  @Header('Cache-Control', 'no-store')
  liveness(): Liveness {
    return { status: 'ok' };
  }
}
