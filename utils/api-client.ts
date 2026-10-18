import type { ApiResponse } from '~/types/api'
import type { FetchError, FetchOptions } from 'ofetch'
import { getCsrfToken, setCsrfToken } from '~/utils/csrf-token'

/**
 * Endpoints that must never trigger the session-refresh loop.
 */
export const AUTH_PATHS = [
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/mfa/verify',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
]

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export type HttpClient = <T = unknown>(request: string, options?: FetchOptions<'json'>) => Promise<T>
export type ApiClient = HttpClient

/** Custom flags marking a request as already retried (loop guards). */
type RetryableOptions = FetchOptions<'json'> & { __authRetried?: boolean; __csrfRetried?: boolean }

/**
 * Wraps the raw HTTP client (an ofetch instance) with session-refresh logic:
 *
 * - A 401 on a non-auth path triggers ONE `POST /api/auth/refresh`, then a
 *   one-time retry of the original request.
 * - Concurrent 401s share a single-flight refresh so the backend's refresh-
 *   token rotation is never raced by this client.
 * - If the refresh fails, local auth state is cleared and the user is sent
 *   to /login; the original error is rethrown either way.
 * - Mutating requests (POST/PUT/PATCH/DELETE) carry the CSRF token in the
 *   X-XSRF-TOKEN header (double-submit). The token is delivered via the
 *   same-named response header (captured in plugins/api.ts); when no token
 *   is cached, a single-flight bootstrap GET /actuator/health fetches one.
 *   A 403 on a mutating request drops the token, re-bootstraps, and retries
 *   once.
 *
 * Extracted from the $api plugin so the flow is unit-testable with a fake
 * http client. The plugin is responsible for building the real ofetch client.
 */
export interface ApiClientOptions {
  /**
   * Called when a 401 could not be recovered by refreshing (the session is
   * gone). Defaults to clearing auth state and navigating to /login.
   * Injectable so tests can observe the flow without a router.
   */
  onSessionExpired?: () => void | Promise<void>
}

export function createApiClient(http: HttpClient, options: ApiClientOptions = {}): ApiClient {
  let refreshPromise: Promise<boolean> | null = null
  let csrfBootstrapPromise: Promise<void> | null = null

  /**
   * Fetches a CSRF token via a cheap public GET — the onResponse hook in
   * plugins/api.ts stores the echoed X-XSRF-TOKEN header. Single-flight so
   * concurrent mutations share one bootstrap call.
   */
  function bootstrapCsrfToken(): Promise<void> {
    if (!csrfBootstrapPromise) {
      csrfBootstrapPromise = http('/actuator/health', { method: 'GET' })
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          csrfBootstrapPromise = null
        })
    }
    return csrfBootstrapPromise
  }

  function isMutating(options: FetchOptions<'json'>): boolean {
    return MUTATING_METHODS.has(String(options.method ?? 'GET').toUpperCase())
  }

  async function withCsrfToken(requestOptions: RetryableOptions): Promise<RetryableOptions> {
    if (!isMutating(requestOptions)) {
      return requestOptions
    }
    if (!getCsrfToken()) {
      await bootstrapCsrfToken()
    }
    const token = getCsrfToken()
    if (!token) {
      return requestOptions
    }
    return {
      ...requestOptions,
      headers: { ...(requestOptions.headers as Record<string, string>), 'X-XSRF-TOKEN': token },
    }
  }

  function refreshSession(): Promise<boolean> {
    if (!refreshPromise) {
      refreshPromise = http<ApiResponse<unknown>>('/api/auth/refresh', { method: 'POST' })
        .then(() => true)
        .catch(() => false)
        .finally(() => {
          refreshPromise = null
        })
    }
    return refreshPromise
  }

  async function handleSessionExpired() {
    if (options.onSessionExpired) {
      await options.onSessionExpired()
      return
    }
    const auth = useAuthStore()
    auth.reset()
    await navigateTo('/login')
  }

  return async function api<T>(request: string, options: RetryableOptions = {}) {
    try {
      return await http<T>(request, await withCsrfToken(options))
    }
    catch (error) {
      const status = (error as FetchError)?.response?.status
      const url = typeof request === 'string' ? request : String(request)

      // CSRF rejection — drop the stale token; the retry refetches it once.
      if (status === 403 && isMutating(options) && !options.__csrfRetried
          && !AUTH_PATHS.some(p => url.includes(p))) {
        setCsrfToken(null)
        return http<T>(request, await withCsrfToken({ ...options, __csrfRetried: true }))
      }

      if (status === 401 && !options.__authRetried && !AUTH_PATHS.some(p => url.includes(p))) {
        const refreshed = await refreshSession()
        if (refreshed) {
          return http<T>(request, { ...options, __authRetried: true } as RetryableOptions)
        }

        // Refresh failed — the session is gone. Clear local state and go to login.
        await handleSessionExpired()
      }

      throw error
    }
  }
}
