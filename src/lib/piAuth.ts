declare global {
  interface Window {
    Pi?: {
      init: (opts: { version: string }) => Promise<void> | void;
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

const APP_STUDIO_LOGIN =
  'https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login';
const PI_AUTH_TIMEOUT_MS = 60000;

export type PiSession = {
  sessionToken: string;
  uid: string;
  username: string;
  accessToken?: string;
  appStudioVerified?: boolean;
  authenticatedAt?: number;
};

let piInitPromise: Promise<void> | null = null;

async function waitForPiSdk(timeoutMs = 4000): Promise<NonNullable<Window['Pi']>> {
  if (typeof window === 'undefined') {
    throw new Error('Pi SDK requires a browser environment');
  }
  if (window.Pi) return window.Pi;

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 80));
    if (window.Pi) return window.Pi;
  }
  throw new Error('Pi SDK not loaded');
}

export async function initPi(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (piInitPromise) return piInitPromise;
  piInitPromise = (async () => {
    try {
      const Pi = await waitForPiSdk();
      await Pi.init({ version: '2.0' });
    } catch (err) {
      piInitPromise = null;
      throw err;
    }
  })();
  return piInitPromise;
}

export function onIncompletePaymentFound(payment: {
  identifier?: string;
  transaction?: { txid?: string };
}) {
  console.log('Ignoring stale incomplete payment', payment?.identifier);
  try {
    if (typeof sessionStorage !== 'undefined' && payment?.identifier) {
      sessionStorage.setItem('afomi_stale_payment', payment.identifier);
    }
  } catch {
    // ignore storage errors
  }
  return;
}

async function authenticateWithTimeout(
  Pi: NonNullable<Window['Pi']>,
  timeoutMs = PI_AUTH_TIMEOUT_MS
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Pi.authenticate(['username', 'payments'], onIncompletePaymentFound),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Pi authentication timed out (60s). Please tap again.')),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function fireAndForgetAppStudioVerify(accessToken: string, session: PiSession) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    void fetch(APP_STUDIO_LOGIN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ accessToken }),
    })
      .then(async (res) => {
        if (!res.ok) {
          console.log('AppStudio auth failed', res.status);
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (data?.sessionToken) session.sessionToken = String(data.sessionToken);
        if (data?.user?.uid) session.uid = String(data.user.uid);
        if (data?.user?.username) session.username = String(data.user.username);
        session.appStudioVerified = Boolean(
          data?.user?.uid || data?.user?.username || data?.sessionToken
        );
      })
      .catch((err) => {
        console.log('AppStudio auth failed', err);
      })
      .finally(() => clearTimeout(timer));
  } catch (err) {
    console.log('AppStudio auth failed', err);
  }
}

let piLoginInFlight: Promise<PiSession> | null = null;

export async function afomiPiLogin(): Promise<PiSession> {
  if (piLoginInFlight) return piLoginInFlight;
  piLoginInFlight = (async () => {
    await initPi();
    const Pi = window.Pi;
    if (!Pi) throw new Error('Pi SDK unavailable');

    const auth = await authenticateWithTimeout(Pi, PI_AUTH_TIMEOUT_MS);
    const accessToken = auth?.accessToken;
    const sdkUid = auth?.user?.uid ? String(auth.user.uid) : '';
    const sdkUsername = auth?.user?.username ? String(auth.user.username) : '';
    if (!accessToken) throw new Error('No accessToken returned by Pi authentication');

    const session: PiSession = {
      sessionToken: `pi_sdk_${Date.now()}`,
      uid: sdkUid || 'pi-authenticated-user',
      username: sdkUsername || 'Pioneer',
      accessToken,
      appStudioVerified: false,
      authenticatedAt: Date.now(),
    };
    window.__AFOMI_PI_SESSION__ = session;

    // App Studio POST is non-blocking, fire-and-forget only — NEVER awaited before Pay/approve
    fireAndForgetAppStudioVerify(accessToken, session);

    return session;
  })();

  try {
    return await piLoginInFlight;
  } finally {
    piLoginInFlight = null;
  }
}

export async function signInWithPi(): Promise<PiSession> {
  return afomiPiLogin();
}

export async function loginWithPi(): Promise<PiSession> {
  return afomiPiLogin();
}

export function getPiSession(): PiSession | null {
  return typeof window !== 'undefined' ? (window.__AFOMI_PI_SESSION__ ?? null) : null;
}

export function signOutPi() {
  if (typeof window !== 'undefined') {
    window.__AFOMI_PI_SESSION__ = null;
  }
}
