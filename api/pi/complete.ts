import type { Request, Response } from 'express';
import { validateCatalogAmount } from './_catalog.ts';
import { getServerPiApiKey, sanitizeString } from './_store.ts';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const COMPLETE_TIMEOUT_MS = 7000;

export async function handlePiComplete(req: Request, res: Response) {
  if (req.method && req.method !== 'POST') {
    return res.status(405).json({
      ok: false,
      piStatus: 405,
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
    const productId = sanitizeString(body.productId ?? body.taskId ?? body.itemId, 128);
    const itemType = sanitizeString(body.itemType, 64);
    const baseAmount =
      body.baseAmount !== undefined && body.baseAmount !== null
        ? Number(body.baseAmount)
        : undefined;

    if (!paymentId || !/^[a-zA-Z0-9_-]{2,128}$/.test(paymentId)) {
      return res.status(400).json({
        ok: false,
        piStatus: 400,
        error: 'Invalid or missing paymentId.',
        details: null,
      });
    }

    if (!txid || txid.length < 6) {
      return res.status(400).json({
        ok: false,
        piStatus: 400,
        error: 'Missing blockchain txid.',
        details: null,
      });
    }

    const apiKey = getServerPiApiKey();
    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        piStatus: 500,
        error: 'Server PI_NETWORK_API_KEY / PI_API_KEY not configured.',
        details: null,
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
          piStatus: 504,
          error: 'Pi API timeout, tap Pay again',
          details: null,
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await completeRes.text().catch(() => '');
    let piDetails: Record<string, unknown> | string | null = null;
    try {
      piDetails = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      piDetails = rawText || null;
    }

    if (!completeRes.ok) {
      const errorMsg =
        completeRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment completion failed (${completeRes.status})`;
      console.error('pi-complete failed', paymentId, completeRes.status);
      return res.status(completeRes.status === 404 ? 400 : completeRes.status).json({
        ok: false,
        piStatus: completeRes.status,
        error: errorMsg,
        details: piDetails,
      });
    }

    let piAmount = 0;
    if (piDetails && typeof piDetails === 'object') {
      if (piDetails.network === 'Pi Network') {
        return res.status(403).json({
          ok: false,
          piStatus: 403,
          error: 'Mainnet payments are blocked. Pi Testnet only.',
          details: null,
        });
      }

      const piMeta =
        piDetails.metadata && typeof piDetails.metadata === 'object'
          ? (piDetails.metadata as Record<string, unknown>)
          : {};
      const effectiveProductId =
        productId ||
        sanitizeString(piMeta.productId ?? piMeta.taskId ?? piMeta.itemId, 128);
      const effectiveItemType = itemType || sanitizeString(piMeta.type, 64);
      const effectiveBaseAmount =
        baseAmount !== undefined
          ? baseAmount
          : piMeta.baseAmount !== undefined
          ? Number(piMeta.baseAmount)
          : undefined;
      piAmount = Number(piDetails.amount || 0);

      if (Number.isFinite(piAmount) && piAmount > 0) {
        const catalogCheck = validateCatalogAmount({
          productId: effectiveProductId,
          itemType: effectiveItemType,
          baseAmount: effectiveBaseAmount,
          amount: piAmount,
        });
        if (!catalogCheck.ok) {
          return res.status(400).json({
            ok: false,
            piStatus: completeRes.status,
            error: catalogCheck.error || 'Server catalog amount mismatch.',
            details: piDetails,
          });
        }
      }
    }

    const workerShare = Number((piAmount * 0.92).toFixed(6));
    const commission = Number((piAmount * 0.08).toFixed(6));

    console.log('pi-complete done', paymentId, completeRes.status);
    return res.status(200).json({
      ok: true,
      piStatus: completeRes.status,
      error: null,
      details: piDetails,
      escrow: 'held',
      workerShare,
      commission,
    });
  } catch (err) {
    console.error('pi-complete error:', err instanceof Error ? err.message : err);
    return res.status(500).json({
      ok: false,
      piStatus: 500,
      error: err instanceof Error ? err.message : 'complete failed',
      details: null,
    });
  }
}

export default handlePiComplete;
