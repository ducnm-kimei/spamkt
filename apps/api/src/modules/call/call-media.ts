// What a browser needs to enter a call's room (S36-02): a short LiveKit token and, when configured,
// short-lived Cloudflare TURN credentials. Never call iceServers() inside a DB transaction (it waits
// on the network). The token, the credentials and Cloudflare's answer are never logged (invariant 7).
import { Injectable } from '@nestjs/common';
import { CALL_ERROR_CODES, type CallJoin } from '@spamkt/shared';
import { SignJWT } from 'jose';
import { z } from 'zod';
import {
  type ApiCallConfig,
  type ApiConfig,
  InjectApiConfig,
} from '../../platform/config/config.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';

/** Only joining needs the token; LiveKit keeps a joined participant after it expires. */
export const CALL_TOKEN_SECONDS = 60;
const TURN_SECONDS = 3600;
/** The phone is ringing meanwhile (CALL_RING_SECONDS). */
const TURN_TIMEOUT_MS = 3_000;

const unavailable = () => new AppException(503, CALL_ERROR_CODES.CALL_UNAVAILABLE);

/** Cloudflare's answer; unknown fields are dropped. */
const turnAnswerSchema = z.object({
  iceServers: z.array(
    z.object({
      urls: z.union([z.string(), z.array(z.string())]),
      username: z.string().optional(),
      credential: z.string().optional(),
    }),
  ),
});

@Injectable()
export class CallMedia {
  constructor(@InjectApiConfig() private readonly config: ApiConfig) {}

  /** Whether calls are configured on this server; never throws. */
  get enabled(): boolean {
    return this.config.calls !== undefined;
  }

  /** 503 when calls are not configured: asked before a call row is created. */
  requireConfigured(): void {
    this.configured();
  }

  /**
   * A token to join the room of one call, microphone only. LiveKit shows its subject to the other
   * participant, so it is the side and never a user or customer id.
   */
  async token(tenantId: string, callId: string, side: 'staff' | 'customer'): Promise<string> {
    const calls = this.configured();
    return new SignJWT({
      video: {
        room: `${tenantId}:${callId}`,
        roomJoin: true,
        canPublish: true,
        canPublishSources: ['microphone'],
        canSubscribe: true,
        canPublishData: false,
      },
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(calls.apiKey)
      .setSubject(side)
      .setNotBefore('-10s')
      .setExpirationTime(`${CALL_TOKEN_SECONDS}s`)
      .sign(Buffer.from(calls.apiSecret(), 'utf8'));
  }

  /** TURN servers of one call; [] without a TURN pair, 503 when Cloudflare gives none usable. */
  async iceServers(): Promise<CallJoin['iceServers']> {
    const { turn } = this.configured();
    if (turn === undefined) return [];
    let answer: z.infer<typeof turnAnswerSchema>;
    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${turn.keyId}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${turn.apiToken()}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: TURN_SECONDS }),
          signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw unavailable();
      answer = turnAnswerSchema.parse(await response.json());
    } catch {
      throw unavailable(); // never the cause: it may quote the answer
    }
    // Browsers block port 53, and trying it delays the connection.
    const servers = answer.iceServers
      .map((server) => ({
        ...server,
        urls: [server.urls].flat().filter((url) => !/:53(\?|$)/.test(url)),
      }))
      .filter((server) => server.urls.length > 0);
    if (servers.length === 0) throw unavailable();
    return servers;
  }

  private configured(): ApiCallConfig {
    const { calls } = this.config;
    if (calls === undefined) throw unavailable();
    return calls;
  }
}
