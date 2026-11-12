// The browser's authenticated session, framework-free (the React side is auth-provider.tsx).
//
// - The access token lives in this object's memory only: never localStorage, sessionStorage, a
//   cookie written by script, or the URL. A page reload loses it and `ensure()` gets a new one with
//   the HttpOnly refresh cookie (the API rotates that cookie on each refresh).
// - `fetch` is the authenticated fetch for lib/api/client.ts: it adds the Bearer token and, on a
//   401, refreshes ONCE and repeats the request. Refreshes are single-flight: any number of
//   requests (and React StrictMode's double effect) share one refresh call, because the API treats
//   a refresh token used twice as theft and revokes the family.
// - A refresh the server refuses (401) ends the session; a network failure or 5xx does not (the
//   user may be in a lift), the original 401 goes to the caller.
// - Nothing here logs; tokens never appear in errors.
import { createApiClient, type ApiClient } from '../api/client';

export type AuthStatus = 'unknown' | 'authenticated' | 'anonymous' | 'unavailable';
export type RefreshOutcome = 'ok' | 'invalid' | 'error';
/** `established`: a login replaced the identity; `ended`: logout or an unrecoverable 401. */
export type AuthChange = 'established' | 'ended';

export interface AuthSessionOptions {
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  /**
   * Which API surface the session belongs to: a tenant's staff (default) or the Super Admin
   * (/platform/auth/*, its own cookie and token). Only the refresh and logout paths differ.
   */
  kind?: 'tenant' | 'platform';
  /** Called before listeners see the new status: drop the previous identity's cached data here. */
  onChange?: (change: AuthChange) => void;
  /**
   * S3-19d (US-PUSH-08; brainstorm §3.5; WSM lesson 9): runs before POST /auth/logout (and before
   * ending a session whose cookie could not be exchanged). Best effort: it never blocks or fails
   * the logout; any time limit is the hook's own (lib/push/device.ts unsubscribeBrowser).
   */
  beforeLogout?: () => Promise<void>;
}

export class AuthSession {
  #token: string | null = null;
  #status: AuthStatus = 'unknown';
  #refreshing: Promise<RefreshOutcome> | null = null;
  /** Bumped by every change of identity so a refresh that finishes late cannot resurrect it. */
  #generation = 0;
  readonly #listeners = new Set<() => void>();
  readonly #options: AuthSessionOptions;
  #api: ApiClient | null = null;
  #publicApi: ApiClient | null = null;

  constructor(options: AuthSessionOptions = {}) {
    this.#options = options;
  }

  get #platform(): boolean {
    return this.#options.kind === 'platform';
  }

  readonly getStatus = (): AuthStatus => this.#status;

  /**
   * The in-memory access token, read ONLY by lib/realtime/ for the Socket.IO handshake
   * (`auth.token`, S2-15). Never log it, store it or put it in a URL.
   */
  accessToken(): string | null {
    return this.#token;
  }

  /** Bumped by every change of identity (establish, end), not by a refresh: read-only. */
  identityGeneration(): number {
    return this.#generation;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Typed client that sends the Bearer token and refreshes on 401. Built on first use (browser). */
  api(): ApiClient {
    this.#api ??= createApiClient({ ...this.#clientOptions(), fetch: this.fetch });
    return this.#api;
  }

  /** Typed client for the public auth endpoints (login, OTP, activation): no token, no refresh. */
  publicApi(): ApiClient {
    this.#publicApi ??= createApiClient({ ...this.#clientOptions(), fetch: this.#baseFetch });
    return this.#publicApi;
  }

  /** After a successful login or OTP: take the access token of the answer. */
  establish(accessToken: string): void {
    this.#generation++;
    this.#refreshing = null; // a refresh of the previous identity must not be joined by the new one
    this.#token = accessToken; // token first, then the cache is dropped, then listeners hear of it
    this.#options.onChange?.('established');
    this.#setStatus('authenticated');
  }

  /** Make sure there is a session on page load: one refresh unless it is already known. */
  async ensure(): Promise<AuthStatus> {
    if (this.#status === 'unknown' || this.#status === 'unavailable') await this.refresh();
    return this.#status;
  }

  /** Rotate the refresh cookie for a new access token; single-flight. */
  refresh(): Promise<RefreshOutcome> {
    if (this.#refreshing) return this.#refreshing;
    const refreshing = this.#doRefresh();
    this.#refreshing = refreshing;
    void refreshing.finally(() => {
      if (this.#refreshing === refreshing) this.#refreshing = null; // not a newer identity's
    });
    return refreshing;
  }

  /**
   * Log out on the server, then drop the session here whatever the server says. The server must
   * revoke the refresh cookie too, and /auth/logout needs a valid access token: so this goes through
   * the refreshing client (an expired token is renewed and the call repeated), and with no token in
   * memory (a reload before the first refresh) the cookie is exchanged for one first.
   */
  async logout(): Promise<void> {
    try {
      if (this.#token === null && (await this.refresh()) !== 'ok') {
        // 'invalid': the server already refused (and cleared) the cookie; 'error': offline.
        await this.#beforeLogout();
        return this.end();
      }
      await this.#beforeLogout();
      await (this.#platform
        ? this.api().POST('/platform/auth/logout')
        : this.api().POST('/auth/logout'));
    } catch {
      // Offline: the session is gone here; the server expires it on its own.
    }
    this.end();
  }

  /** Runs the beforeLogout option, swallowing whatever it throws or rejects with. */
  async #beforeLogout(): Promise<void> {
    try {
      await this.#options.beforeLogout?.();
    } catch {
      // Never blocks the logout: the server drops this session's subscriptions itself (S3-14).
    }
  }

  /** Forget the session locally. Idempotent. */
  end(): void {
    if (this.#status === 'anonymous' && this.#token === null) return;
    this.#generation++;
    this.#refreshing = null;
    this.#token = null;
    this.#options.onChange?.('ended');
    this.#setStatus('anonymous');
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const retry = request.clone(); // the first send consumes the body
    const sentWith = this.#token;
    const generation = this.#generation;
    const first = await this.#baseFetch(this.#withToken(request, sentWith));
    if (first.status !== 401 || this.#status !== 'authenticated') return first;
    // The identity changed while the request was out (logout, another login): this 401 belongs to
    // the old one, and replaying with the new token would act as somebody else.
    if (generation !== this.#generation) return first;

    // Another request may have refreshed already while this one was in flight.
    const outcome = this.#token !== null && this.#token !== sentWith ? 'ok' : await this.refresh();
    if (outcome !== 'ok' || this.#token === null || generation !== this.#generation) return first;

    const second = await this.#baseFetch(this.#withToken(retry, this.#token));
    if (second.status === 401 && generation === this.#generation) this.end();
    return second;
  };

  readonly #baseFetch: typeof globalThis.fetch = (input, init) =>
    (this.#options.fetch ?? globalThis.fetch)(input, init);

  #clientOptions() {
    return this.#options.baseUrl === undefined ? {} : { baseUrl: this.#options.baseUrl };
  }

  #withToken(request: Request, token: string | null): Request {
    if (token === null) return request;
    const headers = new Headers(request.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return new Request(request, { headers });
  }

  async #doRefresh(): Promise<RefreshOutcome> {
    const generation = this.#generation;
    let outcome: RefreshOutcome;
    let accessToken: string | undefined;
    try {
      const { data, response } = await (this.#platform
        ? this.publicApi().POST('/platform/auth/refresh')
        : this.publicApi().POST('/auth/refresh'));
      accessToken = data?.accessToken;
      if (response.ok && accessToken) outcome = 'ok';
      // Only 401 (AUTH_REFRESH_INVALID: missing, expired, revoked or reused cookie, and the tenant
      // suspension cut-off, all alike) proves the cookie is dead. 403 (not same-origin: proxy or
      // configuration), 404/415/503 and the rest are not about this user's session: transient.
      else outcome = response.status === 401 ? 'invalid' : 'error';
    } catch {
      outcome = 'error';
    }
    if (generation !== this.#generation) return outcome;
    if (outcome === 'ok' && accessToken) {
      this.#token = accessToken;
      this.#setStatus('authenticated');
    } else if (outcome === 'invalid') {
      this.end();
    } else if (this.#status === 'unknown') {
      this.#setStatus('unavailable');
    }
    return outcome;
  }

  #setStatus(status: AuthStatus): void {
    this.#status = status;
    for (const listener of this.#listeners) listener();
  }
}
