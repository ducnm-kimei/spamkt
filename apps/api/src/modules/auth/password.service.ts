// Password hashing (S1-07b; US-TEN-01, CLAUDE.md invariant 7, issue #194): argon2id with the work
// parameters fixed in code below (OWASP's 19 MiB / t=2 / p=1 baseline; the dev-container benchmark
// keeps hash and verify p95 within 300 ms: opt-in AUTH_BENCH=1, test/auth/password-timing.serial.test.ts).
//
// Library: `argon2` (node-argon2, MIT, pinned exactly): the reference C implementation through
// N-API with prebuilt binaries for linux glibc/musl x64/arm64, so no compiler in the images; it
// emits and parses PHC strings (`$argon2id$v=19$m=...`), the form user_credentials.password_hash
// requires (CHECK `$argon2id$` prefix, migration 0014).
//
// Login must not reveal whether an account exists or why it was refused (#194): every credential
// attempt runs exactly ONE argon2 verification, against the stored hash or, for an unknown, invited,
// disabled or locked account (or a malformed stored hash), against a dummy hash made with the same
// parameters at startup. Passwords are never trimmed or normalised: the exact bytes are hashed.
import { randomBytes } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';

/** argon2id work parameters of every new hash and of the dummy hash. Raise only with a benchmark. */
export const ARGON2_PARAMS = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 19_456, // KiB (19 MiB)
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
});
/** Longest password accepted, in UTF-8 bytes: longer input is refused (hash) or fails (verify)
 * after the same dummy work, never hashed. Generous for passphrases; bounds the request work. */
export const MAX_PASSWORD_BYTES = 1024;
/** Prefix of every hash this service writes (and of the column's CHECK). */
export const PASSWORD_HASH_PREFIX = '$argon2id$';

/** A password that cannot be hashed (empty, not a string, not well-formed UTF-16 or over
 * MAX_PASSWORD_BYTES). The message is fixed: never the password or its length. */
export class PasswordInputError extends TypeError {
  override readonly name = 'PasswordInputError';
  constructor() {
    super('password must be a non-empty, well-formed string of at most 1024 UTF-8 bytes');
  }
}

/** A lone UTF-16 surrogate would become U+FFFD in UTF-8, so two different passwords would hash
 * alike: such a string is refused, never hashed or verified. */
const acceptable = (password: unknown): password is string =>
  typeof password === 'string' &&
  password.length > 0 &&
  password.isWellFormed() &&
  Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_BYTES;

@Injectable()
export class PasswordService implements OnModuleInit {
  #dummy: Promise<string> | undefined;

  /** Computes the dummy hash at startup, so the first unknown-user login costs no extra hash; a
   * failure here fails startup. */
  async onModuleInit(): Promise<void> {
    await this.dummyHash();
  }

  /** A new PHC string of `password` with ARGON2_PARAMS and a random 16-byte salt. */
  async hash(password: string): Promise<string> {
    if (!acceptable(password)) throw new PasswordInputError();
    return argon2.hash(password, ARGON2_PARAMS);
  }

  /**
   * Whether `password` matches `storedHash`. Pass `undefined` whenever the account must be refused
   * whatever the password (no credential, unknown identifier, invited, disabled, suspended, locked):
   * the dummy hash is verified instead, so every call does the same work and returns false. Never
   * throws: a bad input, a malformed stored hash or a failing dummy hash is a false (after the dummy
   * work when it can be done).
   */
  async verify(storedHash: string | undefined, password: string): Promise<boolean> {
    const usable = typeof storedHash === 'string' && storedHash.startsWith(PASSWORD_HASH_PREFIX);
    if (usable && acceptable(password)) {
      try {
        return await argon2.verify(storedHash, password);
      } catch {
        // A stored hash argon2 cannot parse never reaches the hashing work: spend it on the dummy.
      }
    }
    await this.verifyDummy(acceptable(password) ? password : '-');
    return false;
  }

  /** Whether a stored hash was made with other parameters than ARGON2_PARAMS (rehash on login). */
  needsRehash(storedHash: string): boolean {
    try {
      return argon2.needsRehash(storedHash, ARGON2_PARAMS);
    } catch {
      return true;
    }
  }

  /** One verification against the dummy hash; its result is ignored and it never throws. */
  private async verifyDummy(candidate: string): Promise<void> {
    try {
      await argon2.verify(await this.dummyHash(), candidate);
    } catch {
      // argon2 unavailable: the caller refuses anyway; the next call retries the dummy hash.
    }
  }

  /** The dummy hash, made once; a rejected attempt is forgotten so the next call makes a new one. */
  private dummyHash(): Promise<string> {
    if (this.#dummy === undefined) {
      const attempt = argon2.hash(randomBytes(32).toString('base64url'), ARGON2_PARAMS);
      this.#dummy = attempt;
      attempt.catch(() => {
        if (this.#dummy === attempt) this.#dummy = undefined;
      });
    }
    return this.#dummy;
  }
}
