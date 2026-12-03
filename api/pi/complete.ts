import type { Request, Response } from 'express';
import { type CartCatalogItem, validateCatalogAmount } from './_catalog.ts';
import { getServerPiKeyInfo, sanitizeString } from './_store.ts';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const COMPLETE_TIMEOUT_MS = 7500;

function derivePiStatus(payment: Record<string, unknown> | null, httpStatus: number): string {
  const status = payment?.status as Record<string, unknown> | undefined;
  if (status && typeof status === 'object') {
    if (status.cancelled) return 'cancelled';
    if (status.developer_completed) return 'developer_completed';
    if (status.transaction_verified) return 'transaction_verified';
    if (status.developer_approved) return 'developer_approved';
  }
  if (httpStatus === 404) return 'not_found';
  return String(httpStatus);
}

function safeDetails(
  payment: Record<string, unknown> | null,
  rawText: string,
  piHttpStatus: number,
  keySource: string | null
) {
  if (payment && typeof payment === 'object') {
    const tx = payment.transaction as Record<string, unknown> | undefined;
    return {
      piHttpStatus,
      keySource,
      piError: payment.error ?? payment.error_code ?? payment.message ?? null,
      identifier: payment.identifier ?? null,
      amount: typeof payment.amount === 'number' ? payment.amount : null,
      network: payment.network ?? null,
      status: payment.status ?? null,
      txid: tx?.txid ?? null,
    };
  }
  return {
    piHttpStatus,
    keySource,
    rawSnippet: rawText ? rawText.slice(0, 200) : null,
  };
}

export async function handlePiComplete(req: Request, res: Response) {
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
    const txid = sanitizeString(body.txid, 160);
    const payerUid = sanitizeString(body.payerUid, 128);

    if (!paymentId || !/^[a-zA-Z0-9_-]{2,128}$/.test(paymentId)) {
      return res.status(400).json({
        ok: false,
        piStatus: 'invalid_payment_id',
        error: 'Invalid or missing paymentId.',
        details: null,
      });
    }

    if (!txid || txid.length < 6) {
      return res.status(400).json({
        ok: false,
        piStatus: 'invalid_txid',
        error: 'Missing or invalid blockchain txid.',
        details: null,
      });
    }

    const { apiKey, keySource } = getServerPiKeyInfo();
    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        piStatus: 'server_misconfigured',
        error: 'Server PI_NETWORK_API_KEY / PI_API_KEY not configured.',
        details: { keySource: null },
      });
    }

    console.log('pi-complete start', paymentId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), COMPLETE_TIMEOUT_MS);
    let completeRes: globalThis.Response;
    try {
      completeRes = await fetch(
        `${PI_API_BASE}/${encodeURIComponent(paymentId)}/complete`,
        {
          method: 'POST',
          headers: {
            Authorization: `Key ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ txid }),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.error('pi-complete timeout', paymentId);
        return res.status(504).json({
          ok: false,
          piStatus: 'timeout',
          error: 'Pi API completion timed out.',
          details: { keySource },
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await completeRes.text().catch(() => '');
    let payment: Record<string, unknown> | null = null;
    try {
      const parsed = rawText ? JSON.parse(rawText) : null;
      payment = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      payment = null;
    }

    const piStatus = derivePiStatus(payment, completeRes.status);

    if (!completeRes.ok) {
      const piErr =
        payment && typeof payment === 'object'
          ? payment.error ?? payment.error_code ?? payment.message ?? null
          : null;
      const piErrStr = typeof piErr === 'string' ? piErr : '';
      const errorMsg =
        completeRes.status === 404
          ? `Pi API returned 404 (${piErrStr || 'payment_not_found'}) during completion for ${paymentId}.`
          : `Pi Platform payment completion failed (${completeRes.status}${piErrStr ? `: ${piErrStr}` : ''}).`;
      console.error('pi-complete failed', paymentId, completeRes.status, piErrStr);
      return res.status(completeRes.status).json({
        ok: false,
        piStatus,
        error: errorMsg,
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    if (!payment) {
      return res.status(502).json({
        ok: false,
        piStatus: 'invalid_pi_response',
        error: 'Empty or invalid response from Pi API.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    if (payment.network === 'Pi Network') {
      return res.status(403).json({
        ok: false,
        piStatus: 'mainnet_blocked',
        error: 'Mainnet payments are disabled. Pi Testnet only.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    const statusObj = (payment.status as Record<string, unknown> | undefined) || {};
    if (statusObj.cancelled || !statusObj.developer_completed) {
      return res.status(400).json({
        ok: false,
        piStatus,
        error: 'Pi Platform did not confirm payment completion.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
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
        details: safeDetails(payment, rawText, completeRes.status, keySource),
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
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    const workerShare = Number((piAmount * 0.92).toFixed(6));
    const commission = Number((piAmount * 0.08).toFixed(6));

    console.log('pi-complete done', paymentId, piStatus);
    return res.status(200).json({
      ok: true,
      paymentId,
      txid,
      piStatus,
      error: null,
      details: safeDetails(payment, rawText, completeRes.status, keySource),
      escrow: 'held',
      workerShare,
      commission,
    });
  } catch (err) {
    console.error('pi-complete error:', err instanceof Error ? err.message : err);
    return res.status(500).json({
      ok: false,
      piStatus: 'server_error',
      error: err instanceof Error ? err.message : 'Completion failed.',
      details: null,
    });
  }
}

export default handlePiComplete;
