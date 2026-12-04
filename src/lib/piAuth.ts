declare global {
  interface Window {
    Pi?: {
      init: (opts: { version: string; sandbox?: boolean }) => Promise<void> | void;
      authenticate: (
        scopes: string[],
        onIncompletePaymentFound: (payment: any) => void
      ) => Promise<{
        accessToken?: string;
        user?: { uid?: string; username?: string };
      }>;
      createPayment?: (
        paymentData: { amount: number; memo: string; metadata: Record<string, unknown> },
        callbacks: {
          onReadyForServerApproval: (paymentId: string) => void | Promise<void>;
          onReadyForServerCompletion: (paymentId: string, txid: string) => void | Promise<void>;
          onCancel: (paymentId: string) => void;
          onError: (error: unknown, payment?: { identifier?: string }) => void;
        }
      ) => void;
    };
    __AFOMI_PI_SESSION__?: PiSession | null;
    __afomi_paying?: boolean;
    __afomi_authing?: boolean;
    __afomi_authPromise?: Promise<PiSession> | null;
    __afomi_pi_inited?: boolean;
  }
}

const PI_AUTH_TIMEOUT_MS = 30000;
export const PI_USER_STORAGE_KEY = 'afomi_pi_user';
export const PI_PAYMENTS_SCOPE_KEY = 'afomi_payments_scope';

export type PiAuthDiagnosticStatus =
  | 'Pi SDK loading.'
  | 'Pi SDK ready.'
  | 'Initializing Pi.'
  | 'Waiting for Pi authentication.'
  | 'Authentication successful.';

export type PiSession = {
  sessionToken: string;
  uid: string;
  username: string;
  accessToken: string;
  scopes: string[];
  authenticatedAt: number;
};

export interface PiEnvironmentDiagnostics {
  sdkLoaded: boolean;
  initialized: boolean;
  sandbox: boolean;
  isPiBrowser: boolean;
  authenticated: boolean;
  verified: boolean;
}

let activePiSession: PiSession | null = null;
let piInitPromise: Promise<void> | null = null;
let piInitialized = false;

export function isPiSandboxEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const ancestors = window.location.ancestorOrigins;
    if (ancestors) {
      for (let i = 0; i < ancestors.length; i += 1) {
        if (ancestors[i].includes('sandbox.minepi.com')) return true;
      }
    }
  } catch {
    // ignore cross-origin ancestor inspection errors
  }
  const host = window.location.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return true;
  return new URLSearchParams(window.location.search).get('sandbox') === 'true';
}

export function isPiBrowserEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent.toLowerCase();
  return ua.includes('pibrowser') || ua.includes('pinet');
}

export function isPiInitialized(): boolean {
  return piInitialized || (typeof window !== 'undefined' && Boolean(window.__afomi_pi_inited));
}

export function isPaymentsScopeError(errOrMsg: unknown): boolean {
  const msg =
    errOrMsg instanceof Error
      ? errOrMsg.message
      : typeof errOrMsg === 'string'
      ? errOrMsg
      : errOrMsg && typeof errOrMsg === 'object' && 'message' in errOrMsg
      ? String((errOrMsg as { message: unknown }).message)
      : '';
  const lower = msg.toLowerCase();
  return (
    lower.includes('payments" scope') ||
    lower.includes('payments scope') ||
    lower.includes('without "payments"') ||
    lower.includes('payments permission')
  );
}

export function clearPaymentsScopeSession(): void {
  activePiSession = null;
  if (typeof window !== 'undefined') {
    window.__afomi_authing = false;
    window.__afomi_authPromise = null;
    window.__AFOMI_PI_SESSION__ = null;
    try {
      window.sessionStorage.removeItem(PI_USER_STORAGE_KEY);
      window.sessionStorage.removeItem(PI_PAYMENTS_SCOPE_KEY);
    } catch {
      // ignore storage errors
    }
    try {
      window.localStorage.removeItem('afomi_paymentId');
    } catch {
      // ignore storage errors
    }
  }
}

export function readStoredPiSession(): PiSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PI_USER_STORAGE_KEY);
    if (!raw) return null;
    const scopeFlag = window.sessionStorage.getItem(PI_PAYMENTS_SCOPE_KEY);
    const parsed = JSON.parse(raw) as Partial<PiSession>;
    const uid = typeof parsed?.uid === 'string' ? parsed.uid.trim() : '';
    const username = typeof parsed?.username === 'string' ? parsed.username.trim() : '';
    const accessToken =
      typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : '';
    const scopes = Array.isArray(parsed?.scopes)
      ? parsed.scopes.filter((s): s is string => typeof s === 'string')
      : [];

    if (!uid || !username || !accessToken || !scopes.includes('payments') || scopeFlag !== 'true') {
      // Old session without payments scope — clear it immediately
      window.sessionStorage.removeItem(PI_USER_STORAGE_KEY);
      window.sessionStorage.removeItem(PI_PAYMENTS_SCOPE_KEY);
      return null;
    }

    return {
      sessionToken:
        typeof parsed?.sessionToken === 'string' && parsed.sessionToken
          ? parsed.sessionToken
          : `pi_sdk_${Date.now()}`,
      uid,
      username,
      accessToken,
      scopes,
      authenticatedAt:
        typeof parsed?.authenticatedAt === 'number' ? parsed.authenticatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function hasPaymentsScope(): boolean {
  const session = readStoredPiSession();
  return Boolean(
    session &&
      Array.isArray(session.scopes) &&
      session.scopes.includes('payments') &&
      typeof window !== 'undefined' &&
      window.sessionStorage.getItem(PI_PAYMENTS_SCOPE_KEY) === 'true'
  );
}

export function getPiSession(): PiSession | null {
  if (
    activePiSession &&
    Array.isArray(activePiSession.scopes) &&
    activePiSession.scopes.includes('payments') &&
    (typeof window === 'undefined' ||
      window.sessionStorage.getItem(PI_PAYMENTS_SCOPE_KEY) === 'true')
  ) {
    return activePiSession;
  }
  activePiSession = null;
  if (
    typeof window !== 'undefined' &&
    window.__AFOMI_PI_SESSION__ &&
    Array.isArray(window.__AFOMI_PI_SESSION__.scopes) &&
    window.__AFOMI_PI_SESSION__.scopes.includes('payments') &&
    window.sessionStorage.getItem(PI_PAYMENTS_SCOPE_KEY) === 'true'
  ) {
    activePiSession = window.__AFOMI_PI_SESSION__;
    return activePiSession;
  }
  const stored = readStoredPiSession();
  if (stored) {
    activePiSession = stored;
    if (typeof window !== 'undefined') {
      window.__AFOMI_PI_SESSION__ = stored;
    }
    return stored;
  }
  return null;
}

function persistPiSession(session: PiSession): void {
  const normalized: PiSession = {
    ...session,
    scopes: ['username', 'payments'],
  };
  activePiSession = normalized;
  if (typeof window !== 'undefined') {
    window.__AFOMI_PI_SESSION__ = normalized;
    try {
      window.sessionStorage.setItem(
        PI_USER_STORAGE_KEY,
        JSON.stringify({
          uid: normalized.uid,
          username: normalized.username,
          accessToken: normalized.accessToken,
          sessionToken: normalized.sessionToken,
          scopes: normalized.scopes,
          authenticatedAt: normalized.authenticatedAt,
        })
      );
      window.sessionStorage.setItem(PI_PAYMENTS_SCOPE_KEY, 'true');
    } catch {
      // ignore storage errors
    }
  }
}

export function getPiEnvironmentDiagnostics(): PiEnvironmentDiagnostics {
  const sdkLoaded = typeof window !== 'undefined' && Boolean(window.Pi);
  const initialized = isPiInitialized();
  const sandbox = isPiSandboxEnvironment();
  const isPiBrowser = isPiBrowserEnvironment();
  const session = getPiSession();
  const authenticated = Boolean(
    session?.accessToken &&
      session?.uid &&
      session?.username &&
      Array.isArray(session.scopes) &&
      session.scopes.includes('payments')
  );
  const verified = Boolean(sdkLoaded && initialized && authenticated && !sandbox);

  return {
    sdkLoaded,
    initialized,
    sandbox,
    isPiBrowser,
    authenticated,
    verified,
  };
}

export function isPiVerifiedEnvironment(): boolean {
  return getPiEnvironmentDiagnostics().verified;
}

async function waitForPiSdk(
  onStatus?: (status: PiAuthDiagnosticStatus) => void,
  timeoutMs = 3500
): Promise<NonNullable<Window['Pi']>> {
  if (typeof window === 'undefined') {
    throw new Error('Open in Pi Browser');
  }
  if (window.Pi) {
    onStatus?.('Pi SDK ready.');
    return window.Pi;
  }

  onStatus?.('Pi SDK loading.');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 80));
    if (window.Pi) {
      onStatus?.('Pi SDK ready.');
      return window.Pi;
    }
  }
  throw new Error('Open in Pi Browser');
}

export async function initPi(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<void> {
  if (typeof window === 'undefined') return;
  if ((piInitialized || window.__afomi_pi_inited) && window.Pi) {
    piInitialized = true;
    window.__afomi_pi_inited = true;
    onStatus?.('Pi SDK ready.');
    return;
  }
  if (piInitPromise) return piInitPromise;

  piInitPromise = (async () => {
    try {
      const Pi = await waitForPiSdk(onStatus);
      if (window.__afomi_pi_inited) {
        piInitialized = true;
        onStatus?.('Pi SDK ready.');
        return;
      }
      onStatus?.('Initializing Pi.');
      const sandbox = isPiSandboxEnvironment();
      await Pi.init({ version: '2.0', sandbox });
      piInitialized = true;
      window.__afomi_pi_inited = true;
      onStatus?.('Pi SDK ready.');
    } catch (err) {
      piInitialized = false;
      window.__afomi_pi_inited = false;
      piInitPromise = null;
      console.error(
        'Pi.init error:',
        err instanceof Error ? err.message : String(err)
      );
      throw err;
    }
  })();

  return piInitPromise;
}

export function onIncompletePaymentFound(payment: {
  identifier?: string;
  transaction?: { txid?: string };
}) {
  console.log('Ignoring stale incomplete', payment?.identifier);
  return;
}

function formatAuthError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
      ? err
      : 'Pi authentication failed.';
  const lower = raw.toLowerCase();

  if (lower.includes('cancel') || lower.includes('reject')) {
    return 'Pi authentication cancelled. Tap Login with Pi to try again.';
  }
  if (lower.includes('pinet')) {
    return 'Open AFOMI inside Pi Browser to authenticate with Pi.';
  }
  if (lower.includes('timed out')) {
    return 'Pi authentication timed out. Tap Login with Pi again.';
  }
  return raw;
}

export async function afomiPiLogin(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<PiSession> {
  if (typeof window === 'undefined' || !window.Pi) {
    if (typeof window !== 'undefined') {
      window.alert('Open in Pi Browser');
    }
    throw new Error('Open in Pi Browser');
  }

  // Reuse stored auth only when it includes payments scope
  const existingSession = getPiSession();
  if (
    existingSession?.uid &&
    existingSession?.username &&
    existingSession?.accessToken &&
    Array.isArray(existingSession.scopes) &&
    existingSession.scopes.includes('payments')
  ) {
    if (!window.__afomi_pi_inited) {
      await initPi(onStatus);
    }
    onStatus?.('Authentication successful.');
    return existingSession;
  }

  if (window.__afomi_authing && window.__afomi_authPromise) {
    console.log('Auth already in progress, ignoring duplicate');
    return window.__afomi_authPromise;
  }

  window.__afomi_authing = true;

  const run = async (): Promise<PiSession> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!window.__afomi_pi_inited) {
        onStatus?.('Initializing Pi.');
        const sandbox = isPiSandboxEnvironment();
        await window.Pi!.init({ version: '2.0', sandbox });
        window.__afomi_pi_inited = true;
        piInitialized = true;
      }

      onStatus?.('Waiting for Pi authentication.');
      const auth = await Promise.race([
        window.Pi!.authenticate(['username', 'payments'], onIncompletePaymentFound),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Pi authentication timed out. Tap Login with Pi again.'));
          }, PI_AUTH_TIMEOUT_MS);
        }),
      ]);

      const accessToken =
        typeof auth?.accessToken === 'string' ? auth.accessToken.trim() : '';
      const uid = typeof auth?.user?.uid === 'string' ? auth.user.uid.trim() : '';
      const username =
        typeof auth?.user?.username === 'string' ? auth.user.username.trim() : '';

      if (!accessToken || !uid || !username) {
        throw new Error('Pi authentication response missing verified user credentials.');
      }

      const session: PiSession = {
        sessionToken: `pi_sdk_${Date.now()}`,
        uid,
        username,
        accessToken,
        scopes: ['username', 'payments'],
        authenticatedAt: Date.now(),
      };
      persistPiSession(session);
      onStatus?.('Authentication successful.');
      return session;
    } catch (err) {
      const message = formatAuthError(err);
      console.error('Pi.authenticate error:', message);
      throw new Error(message);
    } finally {
      if (timer) clearTimeout(timer);
      window.__afomi_authing = false;
      window.__afomi_authPromise = null;
    }
  };

  window.__afomi_authPromise = run();
  return window.__afomi_authPromise;
}

export async function ensurePaymentsScope(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<PiSession> {
  if (typeof window === 'undefined' || !window.Pi) {
    if (typeof window !== 'undefined') {
      window.alert('Open in Pi Browser');
    }
    throw new Error('Open in Pi Browser');
  }

  try {
    const raw = window.sessionStorage.getItem(PI_USER_STORAGE_KEY);
    const scopeFlag = window.sessionStorage.getItem(PI_PAYMENTS_SCOPE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<PiSession>;
      if (
        saved &&
        typeof saved.uid === 'string' &&
        saved.uid.trim() &&
        typeof saved.username === 'string' &&
        saved.username.trim() &&
        typeof saved.accessToken === 'string' &&
        saved.accessToken.trim() &&
        Array.isArray(saved.scopes) &&
        saved.scopes.includes('payments') &&
        scopeFlag === 'true'
      ) {
        const valid: PiSession = {
          sessionToken:
            typeof saved.sessionToken === 'string' && saved.sessionToken
              ? saved.sessionToken
              : `pi_sdk_${Date.now()}`,
          uid: saved.uid.trim(),
          username: saved.username.trim(),
          accessToken: saved.accessToken.trim(),
          scopes: saved.scopes,
          authenticatedAt:
            typeof saved.authenticatedAt === 'number' ? saved.authenticatedAt : Date.now(),
        };
        activePiSession = valid;
        window.__AFOMI_PI_SESSION__ = valid;
        if (!window.__afomi_pi_inited) {
          await initPi(onStatus);
        }
        return valid;
      }
    }
  } catch {
    // clear corrupted session below
  }

  // Old session without payments scope — clear it before re-authenticating
  clearPaymentsScopeSession();
  return afomiPiLogin(onStatus);
}

export async function signInWithPi(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<PiSession> {
  return afomiPiLogin(onStatus);
}

export async function loginWithPi(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<PiSession> {
  return afomiPiLogin(onStatus);
}

export function resetPiAuthLock(): void {
  clearPaymentsScopeSession();
}

export function signOutPi(): void {
  clearPaymentsScopeSession();
}
