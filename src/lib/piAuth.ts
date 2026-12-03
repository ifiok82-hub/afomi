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
  }
}

const PI_AUTH_TIMEOUT_MS = 60000;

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
  authenticatedAt: number;
};

export interface PiEnvironmentDiagnostics {
  sdkLoaded: boolean;
  initialized: boolean;
  sandbox: boolean;
  isPiBrowser: boolean;
  isHostedFrame: boolean;
  authenticated: boolean;
  verified: boolean;
}

let activePiSession: PiSession | null = null;
let piInitPromise: Promise<void> | null = null;
let piInitialized = false;
let piLoginInFlight: Promise<PiSession> | null = null;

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
  return piInitialized;
}

export function getPiSession(): PiSession | null {
  if (activePiSession) return activePiSession;
  if (typeof window !== 'undefined' && window.__AFOMI_PI_SESSION__) {
    return window.__AFOMI_PI_SESSION__;
  }
  return null;
}

export function getPiEnvironmentDiagnostics(): PiEnvironmentDiagnostics {
  const sdkLoaded = typeof window !== 'undefined' && Boolean(window.Pi);
  const sandbox = isPiSandboxEnvironment();
  const isPiBrowser = isPiBrowserEnvironment();
  const isHostedFrame =
    typeof window !== 'undefined' ? window.parent !== window : false;
  const session = getPiSession();
  const authenticated = Boolean(
    session?.accessToken && session?.uid && session?.username
  );
  const verified = Boolean(sdkLoaded && piInitialized && authenticated && !sandbox);

  return {
    sdkLoaded,
    initialized: piInitialized,
    sandbox,
    isPiBrowser,
    isHostedFrame,
    authenticated,
    verified,
  };
}

export function isPiVerifiedEnvironment(): boolean {
  return getPiEnvironmentDiagnostics().verified;
}

async function waitForPiSdk(
  onStatus?: (status: PiAuthDiagnosticStatus) => void,
  timeoutMs = 5000
): Promise<NonNullable<Window['Pi']>> {
  if (typeof window === 'undefined') {
    throw new Error('Pi SDK requires a browser environment.');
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
  throw new Error(
    'Pi SDK failed to load from https://sdk.minepi.com/pi-sdk.js. Check network/CSP and reload inside Pi Browser.'
  );
}

export async function initPi(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<void> {
  if (typeof window === 'undefined') return;
  if (piInitialized && window.Pi) {
    onStatus?.('Pi SDK ready.');
    return;
  }
  if (piInitPromise) return piInitPromise;

  piInitPromise = (async () => {
    try {
      const Pi = await waitForPiSdk(onStatus);
      onStatus?.('Initializing Pi.');
      const sandbox = isPiSandboxEnvironment();
      await Pi.init({ version: '2.0', sandbox });
      piInitialized = true;
      onStatus?.('Pi SDK ready.');
    } catch (err) {
      piInitialized = false;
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
  const paymentId =
    typeof payment?.identifier === 'string' ? payment.identifier.trim() : '';
  const txid =
    typeof payment?.transaction?.txid === 'string'
      ? payment.transaction.txid.trim()
      : '';

  console.log('Pi incomplete payment callback received:', paymentId || '(none)');

  if (paymentId && txid) {
    // Only complete payments that actually have an on-chain txid; never throw inside SDK callback.
    void fetch('/api/pi/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentId, txid }),
    }).catch((err) => {
      console.log(
        'Incomplete payment server completion notice:',
        err instanceof Error ? err.message : String(err)
      );
    });
    return;
  }

  try {
    if (typeof sessionStorage !== 'undefined' && paymentId) {
      sessionStorage.setItem('afomi_stale_payment', paymentId);
    }
  } catch {
    // ignore storage errors
  }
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
    return 'Pi authentication was cancelled. Tap Login with Pi to try again.';
  }
  if (lower.includes('pinet')) {
    return 'Payments scope requires opening AFOMI inside the official Pi Browser app container.';
  }
  if (lower.includes('timed out')) {
    const diag = getPiEnvironmentDiagnostics();
    if (!diag.isHostedFrame) {
      return 'Pi authentication timed out (no Pi host bridge detected). Open AFOMI from Pi Browser via your registered Pi App / Develop / PiNet link rather than a standalone tab.';
    }
    return 'Pi authentication timed out waiting for consent. Ensure Pi Browser is signed in, clear Pi Browser cache if stale, and tap Login with Pi again.';
  }
  return raw;
}

function invokeOfficialAuthenticate(
  Pi: NonNullable<Window['Pi']>,
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<PiSession> {
  onStatus?.('Waiting for Pi authentication.');
  let timer: ReturnType<typeof setTimeout> | undefined;

  const authPromise = Pi.authenticate(
    ['username', 'payments'],
    onIncompletePaymentFound
  );

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const diag = getPiEnvironmentDiagnostics();
      console.error('Pi.authenticate timeout diagnostics:', {
        sdkLoaded: diag.sdkLoaded,
        initialized: diag.initialized,
        sandbox: diag.sandbox,
        isPiBrowser: diag.isPiBrowser,
        isHostedFrame: diag.isHostedFrame,
      });
      reject(new Error('Pi authentication timed out waiting for consent popup.'));
    }, PI_AUTH_TIMEOUT_MS);
  });

  return Promise.race([authPromise, timeoutPromise])
    .then((auth) => {
      const accessToken =
        typeof auth?.accessToken === 'string' ? auth.accessToken.trim() : '';
      const uid =
        typeof auth?.user?.uid === 'string' ? auth.user.uid.trim() : '';
      const username =
        typeof auth?.user?.username === 'string'
          ? auth.user.username.trim()
          : '';

      if (!accessToken || !uid || !username) {
        throw new Error(
          'Pi authentication response missing verified user credentials.'
        );
      }

      const session: PiSession = {
        sessionToken: `pi_sdk_${Date.now()}`,
        uid,
        username,
        accessToken,
        authenticatedAt: Date.now(),
      };
      activePiSession = session;
      if (typeof window !== 'undefined') {
        window.__AFOMI_PI_SESSION__ = session;
      }
      onStatus?.('Authentication successful.');
      return session;
    })
    .catch((err) => {
      const message = formatAuthError(err);
      console.error('Pi.authenticate error:', message);
      throw new Error(message);
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

export async function afomiPiLogin(
  onStatus?: (status: PiAuthDiagnosticStatus) => void
): Promise<PiSession> {
  if (piLoginInFlight) return piLoginInFlight;

  const run = async (): Promise<PiSession> => {
    // Call Pi.authenticate directly inside user gesture turn when already initialized.
    if (piInitialized && typeof window !== 'undefined' && window.Pi) {
      return await invokeOfficialAuthenticate(window.Pi, onStatus);
    }

    await initPi(onStatus);
    const Pi = typeof window !== 'undefined' ? window.Pi : undefined;
    if (!Pi) {
      throw new Error('Pi SDK is unavailable. Open AFOMI inside Pi Browser.');
    }
    return await invokeOfficialAuthenticate(Pi, onStatus);
  };

  piLoginInFlight = run();
  try {
    return await piLoginInFlight;
  } finally {
    piLoginInFlight = null;
  }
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

export function signOutPi() {
  activePiSession = null;
  if (typeof window !== 'undefined') {
    window.__AFOMI_PI_SESSION__ = null;
  }
}
