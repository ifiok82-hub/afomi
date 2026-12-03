import {
  getPiSession,
  initPi,
  isPiBrowserEnvironment,
  isPiInitialized,
  type PiAuthDiagnosticStatus,
  type PiSession,
} from './piAuth';

export type PiPaymentPhase =
  | PiAuthDiagnosticStatus
  | 'Opening Pi Wallet.'
  | 'Waiting for payment approval.'
  | 'Payment approved.'
  | 'Completing payment.'
  | 'Payment completed.'
  | 'Payment expired.'
  | 'Payment failed.';

export interface PiPaymentCallbacks {
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  onPhase?: (phase: PiPaymentPhase) => void;
  onAuthenticated?: (session: PiSession) => void;
}

export interface PiPaymentOutcome {
  ok: boolean;
  paymentId?: string;
  txid?: string;
  cancelled?: boolean;
  expired?: boolean;
  phase?: PiPaymentPhase;
  error?: string;
}

export { isPiBrowserEnvironment };

const APPROVE_TIMEOUT_MS = 4200;
const COMPLETE_TIMEOUT_MS = 8000;
const CREATE_PAYMENT_TIMEOUT_MS = 120000;
const STATUS_CHECK_TIMEOUT_MS = 4000;
const UNCERTAIN_TX_TTL_MS = 120000;

const approvedPaymentIds = new Set<string>();
const inFlightApprovals = new Map<string, Promise<void>>();
const completedPaymentIds = new Set<string>();
const inFlightCompletions = new Map<string, Promise<void>>();

let lastUncertainTransaction: {
  paymentId: string;
  txid?: string;
  timestamp: number;
} | null = null;

export function resetPiPaymentLock(): void {
  if (typeof window !== 'undefined') {
    window.__afomi_paying = false;
  }
  inFlightApprovals.clear();
  inFlightCompletions.clear();
  lastUncertainTransaction = null;
}

export function clearStalePaymentStorage(): void {
  const keys = [
    'afomi_paymentId',
    'afomi_last_failed_payment',
    'afomi_stale_payment',
    'afomi_last_payment_id',
    'pi_payment_id',
    'paymentId',
  ];
  for (const key of keys) {
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
    } catch {
      // ignore storage errors
    }
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    } catch {
      // ignore storage errors
    }
  }
}

async function fetchJsonWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number,
  timeoutMessage: string
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(timeoutMessage);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function checkServerPaymentState(paymentId: string): Promise<{
  checked: boolean;
  piStatus?: string;
  approved?: boolean;
  completed?: boolean;
  expired?: boolean;
}> {
  try {
    const { ok, data } = await fetchJsonWithTimeout(
      '/api/pi/approve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId, checkOnly: true }),
      },
      STATUS_CHECK_TIMEOUT_MS,
      'Status check timed out'
    );
    const piStatus = typeof data.piStatus === 'string' ? data.piStatus : undefined;
    return {
      checked: true,
      piStatus,
      completed: piStatus === 'developer_completed',
      approved: Boolean(ok && (piStatus === 'developer_approved' || piStatus === 'transaction_verified')),
      expired: piStatus === 'cancelled' || piStatus === 'not_found',
    };
  } catch {
    return { checked: false };
  }
}

async function reconcileUncertainTransaction(): Promise<{
  blockedByActivePayment: boolean;
  message?: string;
}> {
  if (!lastUncertainTransaction) {
    return { blockedByActivePayment: false };
  }
  const { paymentId, txid, timestamp } = lastUncertainTransaction;
  if (Date.now() - timestamp > UNCERTAIN_TX_TTL_MS) {
    lastUncertainTransaction = null;
    return { blockedByActivePayment: false };
  }

  const state = await checkServerPaymentState(paymentId);
  if (!state.checked) {
    return {
      blockedByActivePayment: true,
      message: 'Previous transaction status is still uncertain over the network. Please wait a moment and tap Pay again.',
    };
  }

  if (state.expired) {
    lastUncertainTransaction = null;
    return { blockedByActivePayment: false };
  }

  if (state.completed) {
    lastUncertainTransaction = null;
    return {
      blockedByActivePayment: true,
      message: `Previous payment (${paymentId}) already completed on Pi Network. Refresh or check your orders before charging again.`,
    };
  }

  if (txid && state.piStatus === 'transaction_verified') {
    try {
      await completePaymentOnce(paymentId, txid);
      lastUncertainTransaction = null;
      return {
        blockedByActivePayment: true,
        message: `Previous payment (${paymentId}) was verified and completed on retry.`,
      };
    } catch {
      return {
        blockedByActivePayment: true,
        message: `Previous payment (${paymentId}) is still awaiting completion confirmation.`,
      };
    }
  }

  if (state.approved) {
    return {
      blockedByActivePayment: true,
      message: `A payment (${paymentId}) is currently approved and awaiting Pi Wallet completion. Finish or cancel it in Pi Wallet first.`,
    };
  }

  lastUncertainTransaction = null;
  return { blockedByActivePayment: false };
}

async function approvePaymentOnce(paymentId: string): Promise<void> {
  if (approvedPaymentIds.has(paymentId)) {
    return;
  }
  const existingInFlight = inFlightApprovals.get(paymentId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const approvalPromise = (async () => {
    try {
      const { ok, status, data } = await fetchJsonWithTimeout(
        '/api/pi/approve',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentId }),
        },
        APPROVE_TIMEOUT_MS,
        'Server approval timed out'
      );
      if (!ok || data.ok === false) {
        const rawErr = typeof data.error === 'string' ? data.error : '';
        const piStatus = typeof data.piStatus === 'string' ? data.piStatus : '';
        if (piStatus === 'cancelled') {
          clearStalePaymentStorage();
          throw new Error('Payment expired or cancelled. Tap Pay again for a fresh payment.');
        }
        if (rawErr === 'payment_not_found_stale' || piStatus === 'not_found' || status === 404) {
          clearStalePaymentStorage();
          throw new Error(
            rawErr && rawErr !== 'payment_not_found_stale'
              ? rawErr
              : `Pi API returned 404 for payment ${paymentId}. Verify Netlify PI_NETWORK_API_KEY matches this AFOMI app.`
          );
        }
        throw new Error(rawErr || `Developer approval failed (${status}).`);
      }
      approvedPaymentIds.add(paymentId);
      if (lastUncertainTransaction?.paymentId === paymentId) {
        lastUncertainTransaction = null;
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message === 'Server approval timed out' || err.message.includes('timed out'))
      ) {
        lastUncertainTransaction = { paymentId, timestamp: Date.now() };
        let state = await checkServerPaymentState(paymentId);
        if (state.checked && !state.approved && !state.expired) {
          await new Promise((r) => setTimeout(r, 800));
          state = await checkServerPaymentState(paymentId);
        }
        if (state.checked && state.approved) {
          approvedPaymentIds.add(paymentId);
          lastUncertainTransaction = null;
          return;
        }
        if (state.checked && state.expired) {
          lastUncertainTransaction = null;
          throw new Error(
            'Payment expired before approval completed. Tap Pay again for a fresh payment.'
          );
        }
        throw new Error(
          'Approval timed out awaiting server confirmation. Tap Pay again to reconcile and retry.'
        );
      }
      throw err;
    }
  })();

  inFlightApprovals.set(paymentId, approvalPromise);
  try {
    await approvalPromise;
  } finally {
    inFlightApprovals.delete(paymentId);
  }
}

async function completePaymentOnce(paymentId: string, txid: string): Promise<void> {
  if (!txid) {
    throw new Error('Missing blockchain txid.');
  }
  if (completedPaymentIds.has(paymentId)) {
    return;
  }
  const existingInFlight = inFlightCompletions.get(paymentId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const completionPromise = (async () => {
    try {
      const res = await fetchJsonWithTimeout(
        '/api/pi/complete',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentId, txid }),
        },
        COMPLETE_TIMEOUT_MS,
        'Server completion timed out'
      );
      if (!res.ok || res.data.ok === false) {
        const rawErr = typeof res.data.error === 'string' ? res.data.error : '';
        throw new Error(rawErr || `Server completion failed (${res.status}).`);
      }
      completedPaymentIds.add(paymentId);
      if (lastUncertainTransaction?.paymentId === paymentId) {
        lastUncertainTransaction = null;
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message === 'Server completion timed out' || err.message.includes('timed out'))
      ) {
        lastUncertainTransaction = { paymentId, txid, timestamp: Date.now() };
      }
      throw err;
    }
  })();

  inFlightCompletions.set(paymentId, completionPromise);
  try {
    await completionPromise;
  } finally {
    inFlightCompletions.delete(paymentId);
  }
}

export async function fetchPiBackendStatus(): Promise<{
  ok: boolean;
  network: 'testnet';
  sandbox: boolean;
  piApiConfigured: boolean;
  keySource?: string | null;
}> {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) {
      return { ok: false, network: 'testnet', sandbox: false, piApiConfigured: false };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      sandbox?: boolean;
      piApiConfigured?: boolean;
      keySource?: string | null;
    };
    return {
      ok: Boolean(data.ok),
      network: 'testnet',
      sandbox: Boolean(data.sandbox),
      piApiConfigured: Boolean(data.piApiConfigured),
      keySource: data.keySource ?? null,
    };
  } catch {
    return { ok: false, network: 'testnet', sandbox: false, piApiConfigured: false };
  }
}

export async function handleIncompletePayment(payment: {
  identifier: string;
  transaction?: { txid?: string };
}): Promise<{ resolved: boolean; status: string }> {
  console.log('Incomplete payment observed:', payment?.identifier);
  return { resolved: false, status: 'IGNORED' };
}

export async function checkServerIncompletePayments(): Promise<number> {
  return 0;
}

export async function executePiPayment(
  params: PiPaymentCallbacks
): Promise<PiPaymentOutcome> {
  const { amount, memo, metadata, onPhase } = params;

  if (typeof window !== 'undefined' && window.__afomi_paying) {
    throw new Error('Payment already in progress');
  }

  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) {
    onPhase?.('Payment failed.');
    return {
      ok: false,
      phase: 'Payment failed.',
      error: 'Pi amount must be between 0.1 Pi and 1000 Pi.',
    };
  }

  if (typeof window === 'undefined' || !window.Pi) {
    onPhase?.('Payment failed.');
    return {
      ok: false,
      phase: 'Payment failed.',
      error: 'Pi SDK is not loaded. Open AFOMI inside Pi Browser.',
    };
  }

  // Only allow payment after genuine in-memory Pi authentication
  const session = getPiSession();
  if (!session || !session.accessToken || !session.uid || !session.username) {
    onPhase?.('Waiting for Pi authentication.');
    return {
      ok: false,
      phase: 'Waiting for Pi authentication.',
      error: 'Please authenticate with Pi first before paying.',
    };
  }

  try {
    clearStalePaymentStorage();

    // Reconcile any uncertain network-timed-out payment before creating a new charge
    const reconciliation = await reconcileUncertainTransaction();
    if (reconciliation.blockedByActivePayment) {
      onPhase?.('Payment failed.');
      return {
        ok: false,
        phase: 'Payment failed.',
        error:
          reconciliation.message ||
          'Previous transaction could not be reconciled yet. Please try again shortly.',
      };
    }

    if (!isPiInitialized()) {
      onPhase?.('Initializing Pi.');
      await initPi((s) => onPhase?.(s));
    }

    if (window.__afomi_paying) {
      throw new Error('Payment already in progress');
    }

    const Pi = window.Pi;
    if (!Pi?.createPayment) {
      onPhase?.('Payment failed.');
      return {
        ok: false,
        phase: 'Payment failed.',
        error: 'Pi.createPayment is unavailable in this Pi SDK environment.',
      };
    }

    const taskId = typeof metadata.taskId === 'string' ? metadata.taskId : undefined;
    const productId =
      typeof metadata.productId === 'string'
        ? metadata.productId
        : taskId
        ? taskId
        : typeof metadata.planId === 'string'
        ? metadata.planId
        : typeof metadata.id === 'string'
        ? metadata.id
        : undefined;
    const itemId = String(productId || taskId || metadata.id || `afomi_${Date.now()}`);
    const cleanAmount = Number(amount.toFixed(7));

    window.__afomi_paying = true;
    try {
      return await new Promise<PiPaymentOutcome>((resolve) => {
        let settled = false;
        let safetyTimer: ReturnType<typeof setTimeout> | undefined;
        const resolveOnce = (outcome: PiPaymentOutcome) => {
          if (settled) return;
          settled = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          resolve(outcome);
        };

        safetyTimer = setTimeout(() => {
          clearStalePaymentStorage();
          onPhase?.('Payment expired.');
          resolveOnce({
            ok: false,
            expired: true,
            phase: 'Payment expired.',
            error:
              'Payment expired before completion. Product was NOT unlocked — tap Pay again.',
          });
        }, CREATE_PAYMENT_TIMEOUT_MS);

        onPhase?.('Opening Pi Wallet.');
        try {
          const maybePromise = Pi.createPayment!(
            {
              amount: cleanAmount,
              memo: memo.slice(0, 100),
              metadata: {
                ...metadata,
                productId,
                itemId,
                payerUid: session.uid,
                app: 'AFOMI',
              },
            },
            {
              onReadyForServerApproval: async (paymentId: string) => {
                try {
                  onPhase?.('Waiting for payment approval.');
                  await approvePaymentOnce(paymentId);
                  onPhase?.('Payment approved.');
                } catch (err) {
                  const errMsg =
                    err instanceof Error ? err.message : 'Developer approval failed.';
                  const isExpired = errMsg.toLowerCase().includes('expired');
                  const nextPhase: PiPaymentPhase = isExpired
                    ? 'Payment expired.'
                    : 'Payment failed.';
                  onPhase?.(nextPhase);
                  resolveOnce({
                    ok: false,
                    paymentId,
                    expired: isExpired,
                    phase: nextPhase,
                    error: errMsg,
                  });
                  throw err instanceof Error ? err : new Error(errMsg);
                }
              },
              onReadyForServerCompletion: async (paymentId: string, txid: string) => {
                try {
                  onPhase?.('Completing payment.');
                  await completePaymentOnce(paymentId, txid);
                  onPhase?.('Payment completed.');
                  resolveOnce({
                    ok: true,
                    paymentId,
                    txid,
                    phase: 'Payment completed.',
                  });
                } catch (err) {
                  const errMsg =
                    err instanceof Error ? err.message : 'Payment completion failed.';
                  onPhase?.('Payment failed.');
                  resolveOnce({
                    ok: false,
                    paymentId,
                    txid,
                    phase: 'Payment failed.',
                    error: errMsg,
                  });
                }
              },
              onCancel: (paymentId: string) => {
                clearStalePaymentStorage();
                if (lastUncertainTransaction?.paymentId === paymentId) {
                  lastUncertainTransaction = null;
                }
                onPhase?.('Payment failed.');
                resolveOnce({
                  ok: false,
                  paymentId,
                  cancelled: true,
                  phase: 'Payment failed.',
                  error:
                    'Payment was cancelled and not completed. Tap Pay again to retry.',
                });
              },
              onError: (error: unknown, payment?: { identifier?: string }) => {
                console.log('Pi.createPayment onError:', error, payment?.identifier);
                clearStalePaymentStorage();
                const msg =
                  error instanceof Error
                    ? error.message
                    : error && typeof error === 'object' && 'message' in error
                    ? String((error as { message: unknown }).message)
                    : typeof error === 'string'
                    ? error
                    : 'Payment failed.';
                const isExpired = msg.toLowerCase().includes('expired');
                const nextPhase: PiPaymentPhase = isExpired
                  ? 'Payment expired.'
                  : 'Payment failed.';
                onPhase?.(nextPhase);
                resolveOnce({
                  ok: false,
                  paymentId: payment?.identifier || undefined,
                  expired: isExpired,
                  phase: nextPhase,
                  error: msg || 'Tap Pay again for a fresh payment.',
                });
              },
            }
          ) as unknown;

          if (
            maybePromise &&
            typeof (maybePromise as Promise<unknown>).catch === 'function'
          ) {
            (maybePromise as Promise<unknown>).catch((err: unknown) => {
              console.log('Pi.createPayment rejected:', err);
              clearStalePaymentStorage();
              const msg = err instanceof Error ? err.message : 'Payment failed.';
              const isExpired = msg.toLowerCase().includes('expired');
              const nextPhase: PiPaymentPhase = isExpired
                ? 'Payment expired.'
                : 'Payment failed.';
              onPhase?.(nextPhase);
              resolveOnce({
                ok: false,
                expired: isExpired,
                phase: nextPhase,
                error: msg,
              });
            });
          }
        } catch (syncErr) {
          console.log('Pi.createPayment sync throw:', syncErr);
          clearStalePaymentStorage();
          onPhase?.('Payment failed.');
          resolveOnce({
            ok: false,
            phase: 'Payment failed.',
            error: syncErr instanceof Error ? syncErr.message : 'Payment failed.',
          });
        }
      });
    } finally {
      window.__afomi_paying = false;
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'Payment already in progress') {
      throw err;
    }
    clearStalePaymentStorage();
    onPhase?.('Payment failed.');
    return {
      ok: false,
      phase: 'Payment failed.',
      error:
        err instanceof Error ? err.message : 'Tap Pay again for a fresh payment.',
    };
  }
}
