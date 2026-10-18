/**
 * Holds the latest CSRF token for the double-submit check.
 *
 * The backend sets a host-only XSRF-TOKEN cookie on the API domain — the SPA
 * cannot read it via document.cookie cross-origin. Instead, every API
 * response echoes the token in the X-XSRF-TOKEN response header (CORS-exposed
 * to this origin); plugins/api.ts captures it here, and the api client sends
 * it back on mutating requests. The server validates header === cookie.
 */
let csrfToken: string | null = null

export function getCsrfToken(): string | null {
  return csrfToken
}

export function setCsrfToken(value: string | null): void {
  csrfToken = value
}
