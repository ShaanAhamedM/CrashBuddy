/** Authenticated test identity supplying headers and optional owned routes. */
export interface AuthIdentity {
  /** Optional display label (e.g., "Primary Customer"). */
  readonly label?: string;
  /** HTTP request headers authenticating probes for this identity. */
  readonly headers: Readonly<Record<string, string>>;
  /** Explicit private GET routes owned by this identity (e.g., ['/api/orders/order-1']). */
  readonly ownedRoutes?: readonly string[];
}

/** Optional two-account authentication context for IDOR and private cache checks. */
export interface AuthConfig {
  readonly userA?: AuthIdentity;
  readonly userB?: AuthIdentity;
}
