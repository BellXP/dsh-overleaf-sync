/**
 * Typed failures. Every user-facing message is `code: message (hint)` so the
 * agent can branch on the code and the user still gets a next step.
 */

export type OverleafErrorCode =
  | 'E_AUTH_REQUIRED'
  | 'E_AUTH_EXPIRED'
  | 'E_NOT_LINKED'
  | 'E_PROJECT_NOT_FOUND'
  | 'E_TRANSPORT'
  | 'E_TIMEOUT'
  /** Overleaf refused a file upload (too large, wrong type, or an API change). */
  | 'E_UPLOAD'
  /** Overleaf took an update but did not apply it (server-side rejection or no show in the document). */
  | 'E_APPLY'
  | 'E_LOCAL_IO'
  | 'E_CONFLICT'
  | 'E_APPROVAL_DENIED'
  | 'E_GIT_UNAVAILABLE'
  | 'E_GIT_INIT_FAILED'
  | 'E_GIT_BROKEN'
  | 'E_CONFIG'
  /** An SSH-host link was asked for, but no such host (or no `ssh` service) exists. */
  | 'E_HOST_UNAVAILABLE'
  /** The SSH host of a link could not be reached. */
  | 'E_HOST_UNREACHABLE'
  // GUI surface (M4a): HTTP-facing codes, see docs/m4a-api-contract.md.
  | 'E_AUTH_INVALID'
  | 'E_VALIDATION'
  | 'E_LOCAL_DIR_INVALID'
  | 'E_LOCAL_DIR_CONFIRM_REQUIRED'
  | 'E_CONFIRM_REQUIRED'
  | 'E_BUSY'
  | 'E_SETTINGS_CONFLICT'
  | 'E_CROSS_SITE'
  | 'E_INTERNAL'

export class OverleafSyncError extends Error {
  readonly code: OverleafErrorCode
  readonly hint?: string

  constructor(code: OverleafErrorCode, message: string, hint?: string) {
    super(message)
    this.name = 'OverleafSyncError'
    this.code = code
    if (hint !== undefined) this.hint = hint
  }
}

export function isOverleafError(err: unknown): err is OverleafSyncError {
  return err instanceof OverleafSyncError
}

/** One-line rendering used by every tool result. */
export function describeError(err: unknown): string {
  if (isOverleafError(err)) {
    return err.hint ? `${err.code}: ${err.message} — ${err.hint}` : `${err.code}: ${err.message}`
  }
  if (err instanceof Error) return err.message
  return String(err)
}

/** Map an HTTP status / socket rejection onto our codes. */
export function authErrorFor(status: number): OverleafSyncError | undefined {
  if (status === 401 || status === 403) {
    return new OverleafSyncError(
      'E_AUTH_EXPIRED',
      `Overleaf rejected the stored session (HTTP ${status})`,
      'run overleaf_login again with a fresh Cookie + CSRF token',
    )
  }
  return undefined
}
