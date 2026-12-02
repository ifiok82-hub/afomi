import type { Request, Response } from 'express';
import { validateCatalogAmount } from './_catalog.ts';
import { getServerPiApiKey, sanitizeString } from './_store.ts';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const APPROVE_TIMEOUT_MS = 4000;

export async function handlePiApprove(req: Request, res: Response) {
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
    const payerUid = sanitizeString(body.payerUid, 128);
    const productId = sanitizeString(body.productId ?? body.taskId ?? body.itemId, 128);
    const itemType = sanitizeString(body.itemType, 64);
    const expectedAmount =
      body.amount !== undefined && body.amount !== null ? Number(body.amount) : undefined;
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

    const apiKey = getServerPiApiKey();
    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        piStatus: 500,
        error: 'Server PI_NETWORK_API_KEY / PI_API_KEY not configured.',
        details: null,
      });
    }

    console.log('pi-approve start', paymentId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), APPROVE_TIMEOUT_MS);
    let approveRes: globalThis.Response;
    try {
      approveRes = await fetch(
        `${PI_API_BASE}/${encodeURIComponent(paymentId)}/approve`,
        {
          method: 'POST',
          headers: {
            Authorization: `Key ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.error('pi-approve timeout', paymentId);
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

    const rawText = await approveRes.text().catch(() => '');
    let piDetails: Record<string, unknown> | string | null = null;
    try {
      piDetails = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      piDetails = rawText || null;
    }

    if (!approveRes.ok) {
      const errorMsg =
        approveRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment approval failed (${approveRes.status})`;
      console.error('pi-approve failed', paymentId, approveRes.status);
      return res.status(approveRes.status === 404 ? 400 : approveRes.status).json({
        ok: false,
        piStatus: approveRes.status,
        error: errorMsg,
        details: piDetails,
      });
    }

    if (piDetails && typeof piDetails === 'object') {
      if (piDetails.network === 'Pi Network') {
        return res.status(403).json({
          ok: false,
          piStatus: 403,
          error: 'Mainnet payments are blocked. Pi Testnet only.',
          details: null,
        });
      }

      const piAmount = Number(piDetails.amount);
      if (
        expectedAmount !== undefined &&
        Number.isFinite(expectedAmount) &&
        Number.isFinite(piAmount) &&
        Math.abs(piAmount - expectedAmount) > 0.0001
      ) {
        return res.status(400).json({
          ok: false,
          piStatus: approveRes.status,
          error: `Amount mismatch: expected ${expectedAmount}, got ${piAmount}`,
          details: piDetails,
        });
      }

      if (
        payerUid &&
        payerUid !== 'pi-authenticated-user' &&
        piDetails.user_uid &&
        piDetails.user_uid !== payerUid
      ) {
        return res.status(400).json({
          ok: false,
          piStatus: approveRes.status,
          error: 'Payment user_uid mismatch',
          details: piDetails,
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

      if (Number.isFinite(piAmount)) {
        const catalogCheck = validateCatalogAmount({
          productId: effectiveProductId,
          itemType: effectiveItemType,
          baseAmount: effectiveBaseAmount,
          amount: piAmount,
        });
        if (!catalogCheck.ok) {
          return res.status(400).json({
            ok: false,
            piStatus: approveRes.status,
            error: catalogCheck.error || 'Server catalog amount mismatch.',
            details: piDetails,
          });
        }
      }
    }

    console.log('pi-approve done', paymentId, approveRes.status);
    return res.status(200).json({
      ok: true,
      paymentId,
      piStatus: approveRes.status,
      error: null,
      details: piDetails,
    });
  } catch (err) {
    console.error('pi-approve error:', err instanceof Error ? err.message : err);
    return res.status(500).json({
      ok: false,
      piStatus: 500,
      error: err instanceof Error ? err.message : 'approve failed',
      details: null,
    });
  }
}

export default handlePiApprove;
