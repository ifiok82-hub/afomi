import type { Request, Response } from 'express';
import { type CartCatalogItem, validateCatalogAmount } from './_catalog.ts';
import { getServerPiApiKey, sanitizeString } from './_store.ts';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const APPROVE_TIMEOUT_MS = 3800;

function derivePiStatus(payment: Record<string, unknown> | null, httpStatus: number): string {
  const status = payment?.status as Record<string, unknown> | undefined;
  if (status && typeof status === 'object') {
    if (status.cancelled) return 'cancelled';
    if (status.developer_completed) return 'developer_completed';
    if (status.transaction_verified) return 'transaction_verified';
    if (status.developer_approved) return 'developer_approved';
  }
  return String(httpStatus);
}

function safeDetails(payment: Record<string, unknown> | null, rawText: string) {
  if (payment && typeof payment === 'object') {
    return {
      identifier: payment.identifier ?? null,
      amount: typeof payment.amount === 'number' ? payment.amount : null,
      network: payment.network ?? null,
      status: payment.status ?? null,
    };
  }
  return rawText ? rawText.slice(0, 200) : null;
}

export async function handlePiApprove(req: Request, res: Response) {
  if (req.method && req.method !== 'POST') {
    return res.status(405).json({
      ok: false,
      piStatus: 'method_not_allowed',
      error: 'Method not allowed.',
      details: null,
    });
  }

  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const paymentId = sanitizeString(body.paymentId, 128);
    const payerUid = sanitizeString(body.payerUid, 128);
    const checkOnly = body.checkOnly === true;

    if (!paymentId || !/^[a-zA-Z0-9_-]{2,128}$/.test(paymentId)) {
      return res.status(400).json({
        ok: false,
        piStatus: 'invalid_payment_id',
        error: 'Invalid or missing paymentId.',
        details: null,
      });
    }

    const apiKey = getServerPiApiKey();
    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        piStatus: 'server_misconfigured',
        error: 'Server PI_NETWORK_API_KEY / PI_API_KEY not configured.',
        details: null,
      });
    }

    console.log(checkOnly ? 'pi-status-check start' : 'pi-approve start', paymentId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), APPROVE_TIMEOUT_MS);
    let piRes: globalThis.Response;
    try {
      const url = checkOnly
        ? `${PI_API_BASE}/${encodeURIComponent(paymentId)}`
        : `${PI_API_BASE}/${encodeURIComponent(paymentId)}/approve`;
      piRes = await fetch(url, {
        method: checkOnly ? 'GET' : 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        ...(checkOnly ? {} : { body: JSON.stringify({}) }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.error('pi-approve timeout', paymentId);
        return res.status(504).json({
          ok: false,
          piStatus: 'timeout',
          error: 'Pi API approval timed out.',
          details: null,
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await piRes.text().catch(() => '');
    let payment: Record<string, unknown> | null = null;
    try {
      const parsed = rawText ? JSON.parse(rawText) : null;
      payment = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      payment = null;
    }

    if (!piRes.ok) {
      const errorMsg =
        piRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment approval failed (${piRes.status}).`;
      console.error('pi-approve failed', paymentId, piRes.status);
      return res.status(piRes.status === 404 ? 400 : piRes.status).json({
        ok: false,
        piStatus: piRes.status === 404 ? 'not_found' : String(piRes.status),
        error: errorMsg,
        details: safeDetails(payment, rawText),
      });
    }

    const piStatus = derivePiStatus(payment, piRes.status);

    if (checkOnly) {
      const st = (payment?.status as Record<string, unknown> | undefined) || {};
      return res.status(200).json({
        ok: Boolean(st.developer_approved && !st.cancelled),
        paymentId,
        piStatus,
        error: st.cancelled ? 'Payment expired or cancelled.' : null,
        details: safeDetails(payment, rawText),
      });
    }

    if (!payment) {
      return res.status(502).json({
        ok: false,
        piStatus: 'invalid_pi_response',
        error: 'Empty or invalid response from Pi API.',
        details: null,
      });
    }

    if (payment.network === 'Pi Network') {
      return res.status(403).json({
        ok: false,
        piStatus: 'mainnet_blocked',
        error: 'Mainnet payments are disabled. Pi Testnet only.',
        details: safeDetails(payment, rawText),
      });
    }

    const piMeta =
      payment.metadata && typeof payment.metadata === 'object'
        ? (payment.metadata as Record<string, unknown>)
        : {};

    const metaUid = sanitizeString(piMeta.payerUid, 128);
    const effectivePayerUid =
      payerUid && payerUid !== 'pi-authenticated-user'
        ? payerUid
        : metaUid && metaUid !== 'pi-authenticated-user'
        ? metaUid
        : '';

    if (effectivePayerUid && payment.user_uid && payment.user_uid !== effectivePayerUid) {
      return res.status(403).json({
        ok: false,
        piStatus: 'ownership_mismatch',
        error: 'Payment ownership mismatch.',
        details: safeDetails(payment, rawText),
      });
    }

    const productId =
      sanitizeString(piMeta.productId ?? piMeta.taskId ?? piMeta.planId, 128) ||
      sanitizeString(body.productId ?? body.taskId ?? body.planId, 128);
    const itemType = sanitizeString(piMeta.type, 64) || sanitizeString(body.itemType, 64);
    const baseAmount =
      piMeta.baseAmount !== undefined && Number.isFinite(Number(piMeta.baseAmount))
        ? Number(piMeta.baseAmount)
        : body.baseAmount !== undefined && Number.isFinite(Number(body.baseAmount))
        ? Number(body.baseAmount)
        : undefined;
    const items = (Array.isArray(piMeta.items)
      ? piMeta.items
      : Array.isArray(body.items)
      ? body.items
      : undefined) as CartCatalogItem[] | undefined;

    const piAmount = Number(payment.amount);
    const catalogCheck = validateCatalogAmount({
      productId,
      itemType,
      baseAmount,
      items,
      amount: piAmount,
    });

    if (!catalogCheck.ok) {
      return res.status(400).json({
        ok: false,
        piStatus: 'catalog_validation_failed',
        error: catalogCheck.error || 'Server catalog price validation failed.',
        details: safeDetails(payment, rawText),
      });
    }

    console.log('pi-approve done', paymentId, piStatus);
    return res.status(200).json({
      ok: true,
      paymentId,
      piStatus,
      error: null,
      details: safeDetails(payment, rawText),
    });
  } catch (err) {
    console.error('pi-approve error:', err instanceof Error ? err.message : err);
    return res.status(500).json({
      ok: false,
      piStatus: 'server_error',
      error: err instanceof Error ? err.message : 'Approval failed.',
      details: null,
    });
  }
}

export default handlePiApprove;
