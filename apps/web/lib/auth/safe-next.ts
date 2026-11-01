// The `next` query parameter of the login page: where to go after signing in. It comes from the URL,
// so anyone can craft it (open redirect, phishing). Only a path inside this app is accepted:
// it must start with a single "/", and cannot be protocol-relative ("//host"), use a backslash
// ("/\host" is read as "//host" by browsers), contain control characters, or point back at the
// pages of the login flow. Anything else becomes the home page.
export const LOGIN_PATH = '/dang-nhap';
export const HOME_PATH = '/';

// Pages that must never be a post-login target: they would loop or run the flow twice.
const AUTH_PATHS = [LOGIN_PATH, '/kich-hoat', '/dat-lai-mat-khau'];

// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const UNSAFE = /[\u0000-\u001f\u007f\\]/;

export function safeNextPath(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return HOME_PATH;
  if (!value.startsWith('/') || value.startsWith('//') || UNSAFE.test(value)) return HOME_PATH;
  let url: URL;
  try {
    // A base on a made-up origin: a result on any other origin means the value escaped the app.
    url = new URL(value, 'http://app.invalid');
  } catch {
    return HOME_PATH;
  }
  if (url.origin !== 'http://app.invalid') return HOME_PATH;
  // Judge the NORMALISED result, the string that is actually navigated to: dot segments collapse
  // ("/a/..//evil.example", "/.//evil.example" and "/%2e%2e//evil.example" all become
  // "//evil.example", a protocol-relative URL).
  const path = url.pathname;
  const result = `${path}${url.search}`;
  if (!result.startsWith('/') || result.startsWith('//') || UNSAFE.test(result)) return HOME_PATH;
  if (AUTH_PATHS.some((auth) => path === auth || path.startsWith(`${auth}/`))) return HOME_PATH;
  return result;
}

/** The login page URL that returns to `path` afterwards (nothing to return to for the home page). */
export function loginUrl(path: string): string {
  const next = safeNextPath(path);
  return next === HOME_PATH ? LOGIN_PATH : `${LOGIN_PATH}?next=${encodeURIComponent(next)}`;
}
