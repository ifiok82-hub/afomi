import { afomiPiLogin } from './piAuth';

export interface PayForTaskParams {
  taskId: string;
  taskTitle: string;
  amount: number;
  workerUid?: string;
}

export interface PayForProductParams {
  productId: string;
  productTitle: string;
  amount: number;
  sellerUid?: string;
}

export interface PiU2APaymentResult {
  paymentId: string;
  txid: string;
}

export interface PiPaymentCallbacks {
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  onPhase?: (phase: 'creating' | 'approving' | 'completing' | 'verified') => void;
}

export interface PiPaymentOutcome {
  ok: boolean;
  paymentId?: string;
  txid?: string;
  cancelled?: boolean;
  error?: string;
}

const APPROVAL_TIMEOUT_MSG = 'Server approval timed out';
const COMPLETION_TIMEOUT_MSG = 'Server completion timed out';
const STALE_PAYMENT_MSG = 'Tap Pay again for fresh payment';
const APPROVE_TIMEOUT_MS = 8000;
const COMPLETE_TIMEOUT_MS = 8000;

const approvedPaymentIds = new Set<string>();
const inFlightApprovals = new Map<string, Promise<void>>();
const completedPaymentIds = new Set<string>();
const inFlightCompletions = new Map<string, Promise<void>>();

export function clearStalePaymentStorage(): void {
  const keys = ['afomi_stale_payment', 'afomi_last_payment_id', 'pi_payment_id', 'paymentId'];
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

function formatBackendError(
  data: Record<string, unknown>,
  status: number,
  fallback: string
): string {
  const rawErr = typeof data.error === 'string' ? data.error : '';
  if (rawErr === 'payment_not_found_stale' || rawErr.startsWith('payment_not_found_stale')) {
    clearStalePaymentStorage();
    return STALE_PAYMENT_MSG;
  }
  const errStr = rawErr || `${fallback} (${status})`;
  return errStr;
}

async function approvePaymentOnce(payload: {
  paymentId: string;
  amount: number;
  payerUid: string;
  productId?: string;
  itemType?: string;
  baseAmount?: number;
}): Promise<void> {
  const { paymentId } = payload;
  if (approvedPaymentIds.has(paymentId)) {
    return;
  }
  const existingInFlight = inFlightApprovals.get(paymentId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const approvalPromise = (async () => {
    const { ok, status, data } = await fetchJsonWithTimeout(
      '/.netlify/functions/pi-approve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      APPROVE_TIMEOUT_MS,
      APPROVAL_TIMEOUT_MSG
    );
    if (!ok || data.ok === false) {
      throw new Error(formatBackendError(data, status, 'Server approval failed'));
    }
    approvedPaymentIds.add(paymentId);
  })();

  inFlightApprovals.set(paymentId, approvalPromise);
  try {
    await approvalPromise;
  } finally {
    inFlightApprovals.delete(paymentId);
  }
}

async function completePaymentOnce(payload: {
  paymentId: string;
  txid: string;
  amount: number;
  payerUid: string;
  productId?: string;
  itemType?: string;
  baseAmount?: number;
}): Promise<void> {
  const { paymentId, txid } = payload;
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
    const { ok, status, data } = await fetchJsonWithTimeout(
      '/.netlify/functions/pi-complete',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      COMPLETE_TIMEOUT_MS,
      COMPLETION_TIMEOUT_MSG
    );
    if (!ok || data.ok === false) {
      throw new Error(formatBackendError(data, status, 'Server completion failed'));
    }
    completedPaymentIds.add(paymentId);
  })();

  inFlightCompletions.set(paymentId, completionPromise);
  try {
    await completionPromise;
  } finally {
    inFlightCompletions.delete(paymentId);
  }
}

export function isPiBrowserEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent.toLowerCase();
  return ua.includes('pibrowser') || ua.includes('pinet');
}

export async function fetchPiBackendStatus(): Promise<{
  ok: boolean;
  network: 'testnet';
  sandbox: boolean;
  piApiConfigured: boolean;
}> {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) {
      return { ok: false, network: 'testnet', sandbox: true, piApiConfigured: false };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      sandbox?: boolean;
      piApiConfigured?: boolean;
    };
    return {
      ok: Boolean(data.ok),
      network: 'testnet',
      sandbox: data.sandbox !== false,
      piApiConfigured: Boolean(data.piApiConfigured),
    };
  } catch {
    return { ok: false, network: 'testnet', sandbox: true, piApiConfigured: false };
  }
}

export async function handleIncompletePayment(payment: {
  identifier: string;
  transaction?: { txid?: string };
}): Promise<{ resolved: boolean; status: string }> {
  console.log('Ignoring stale incomplete payment', payment?.identifier);
  return { resolved: false, status: 'IGNORED' };
}

export async function checkServerIncompletePayments(): Promise<number> {
  return 0;
}

export async function executePiPayment(params: PiPaymentCallbacks): Promise<PiPaymentOutcome> {
  const { amount, memo, metadata, onPhase } = params;

  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) {
    return {
      ok: false,
      error: 'Pi amount must be between 0.1 Pi and 1000 Pi.',
    };
  }

  if (typeof window === 'undefined' || !window.Pi) {
    return {
      ok: false,
      error: 'Please open AFOMI in Pi Browser to complete real Pi U2A payment.',
    };
  }

  try {
    clearStalePaymentStorage();
    const session = await afomiPiLogin();
    clearStalePaymentStorage();

    const Pi = window.Pi;
    if (!Pi?.createPayment) {
      return {
        ok: false,
        error: 'Pi.createPayment is unavailable in this Pi SDK environment.',
      };
    }

    const itemType = String(metadata.type || 'market');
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
    const baseAmount =
      metadata.baseAmount !== undefined && Number.isFinite(Number(metadata.baseAmount))
        ? Number(metadata.baseAmount)
        : undefined;
    const itemId = String(productId || taskId || metadata.id || `afomi_${Date.now()}`);
    const cleanAmount = Number(amount.toFixed(7));

    return await new Promise<PiPaymentOutcome>((resolve) => {
      let settled = false;
      const resolveOnce = (outcome: PiPaymentOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      onPhase?.('creating');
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
              onPhase?.('approving');
              await approvePaymentOnce({
                paymentId,
                amount: cleanAmount,
                payerUid: session.uid,
                productId,
                itemType,
                baseAmount,
              });
            } catch (err) {
              const errMsg =
                err instanceof Error ? err.message : STALE_PAYMENT_MSG;
              resolveOnce({ ok: false, paymentId, error: errMsg });
              throw err instanceof Error ? err : new Error(errMsg);
            }
          },
          onReadyForServerCompletion: async (paymentId: string, txid: string) => {
            try {
              onPhase?.('completing');
              await completePaymentOnce({
                paymentId,
                txid,
                amount: cleanAmount,
                payerUid: session.uid,
                productId,
                itemType,
                baseAmount,
              });
              onPhase?.('verified');
              resolveOnce({ ok: true, paymentId, txid });
            } catch (err) {
              resolveOnce({
                ok: false,
                paymentId,
                txid,
                error: err instanceof Error ? err.message : STALE_PAYMENT_MSG,
              });
            }
          },
          onCancel: (paymentId: string) => {
            clearStalePaymentStorage();
            resolveOnce({
              ok: false,
              paymentId,
              cancelled: true,
              error: 'Payment cancelled by user. Escrow funds were NOT locked.',
            });
          },
          onError: (error: unknown, payment?: { identifier?: string }) => {
            console.log('Pi.createPayment onError:', error, payment);
            clearStalePaymentStorage();
            const msg =
              error instanceof Error
                ? error.message
                : error && typeof error === 'object' && 'message' in error
                ? String((error as { message: unknown }).message)
                : typeof error === 'string'
                ? error
                : STALE_PAYMENT_MSG;
            resolveOnce({
              ok: false,
              paymentId: payment?.identifier || undefined,
              error: msg || STALE_PAYMENT_MSG,
            });
          },
        }
      ) as unknown;

      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        (maybePromise as Promise<unknown>).catch((err: unknown) => {
          console.log('Pi.createPayment rejected:', err);
          clearStalePaymentStorage();
          resolveOnce({
            ok: false,
            error: err instanceof Error ? err.message : STALE_PAYMENT_MSG,
          });
        });
      }
    });
  } catch (err) {
    clearStalePaymentStorage();
    return {
      ok: false,
      error: err instanceof Error ? err.message : STALE_PAYMENT_MSG,
    };
  }
}

export async function payForTask({
  taskId,
  taskTitle,
  amount,
  workerUid = '',
}: PayForTaskParams): Promise<PiU2APaymentResult> {
  const outcome = await executePiPayment({
    amount,
    memo: `AFOMI Task - ${taskTitle}`,
    metadata: {
      type: 'task_escrow',
      taskId,
      productId: taskId,
      workerUid,
      app: 'AFOMI',
    },
  });
  if (!outcome.ok || !outcome.paymentId || !outcome.txid) {
    throw new Error(outcome.error || STALE_PAYMENT_MSG);
  }
  return { paymentId: outcome.paymentId, txid: outcome.txid };
}

export async function payForProduct({
  productId,
  productTitle,
  amount,
  sellerUid = '',
}: PayForProductParams): Promise<PiU2APaymentResult> {
  const outcome = await executePiPayment({
    amount,
    memo: `AFOMI Product - ${productTitle}`,
    metadata: {
      type: 'product_escrow',
      productId,
      itemId: productId,
      sellerUid,
      app: 'AFOMI',
    },
  });
  if (!outcome.ok || !outcome.paymentId || !outcome.txid) {
    throw new Error(outcome.error || STALE_PAYMENT_MSG);
  }
  return { paymentId: outcome.paymentId, txid: outcome.txid };
}
