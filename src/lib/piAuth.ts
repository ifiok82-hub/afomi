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
  }
}

const APP_STUDIO_LOGIN =
  'https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login';

export type PiSession = {
  sessionToken: string;
  uid: string;
  username: string;
  accessToken?: string;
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

let piLoginInFlight: Promise<PiSession> | null = null;

export async function afomiPiLogin(): Promise<PiSession> {
  if (piLoginInFlight) return piLoginInFlight;
  piLoginInFlight = (async () => {
    await initPi();
    const Pi = window.Pi;
    if (!Pi) throw new Error('Pi SDK unavailable');

    const auth = await Pi.authenticate(['username', 'payments'], onIncompletePaymentFound);
    const accessToken = auth?.accessToken;
    const sdkUid = auth?.user?.uid ? String(auth.user.uid) : '';
    const sdkUsername = auth?.user?.username ? String(auth.user.username) : '';
    if (!accessToken) throw new Error('No accessToken returned by Pi authentication');

    // App Studio verification is non-blocking: failures only log to console and never block Pay
    let sessionToken = `pi_sdk_${Date.now()}`;
    let appStudioUid = '';
    let appStudioUsername = '';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(APP_STUDIO_LOGIN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ accessToken }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data?.sessionToken) sessionToken = String(data.sessionToken);
        if (data?.user?.uid) appStudioUid = String(data.user.uid);
        if (data?.user?.username) appStudioUsername = String(data.user.username);
      } else {
        console.log('AppStudio auth failed', res.status);
      }
    } catch (err) {
      console.log('AppStudio auth failed', err);
    } finally {
      clearTimeout(timer);
    }

    const uid = sdkUid || appStudioUid;
    const username = sdkUsername || appStudioUsername;
    if (!uid || !username) {
      throw new Error('Pi authentication did not return uid/username');
    }

    const session: PiSession = { sessionToken, uid, username, accessToken };
    window.__AFOMI_PI_SESSION__ = session;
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
