import { validateCatalogAmount } from './_catalog.js';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const APPROVE_TIMEOUT_MS = 3900;

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export const handler = async (event) => {
  try {
    if (event.httpMethod !== 'POST') {
      return jsonResponse(405, {
        ok: false,
        piStatus: 405,
        error: 'Method not allowed.',
        details: null,
      });
    }

    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch (e) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 400,
        error: 'Invalid JSON request body',
        details: e && e.message ? e.message : String(e),
      });
    }

    const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
    const productId =
      typeof (body.productId ?? body.taskId ?? body.itemId) === 'string'
        ? String(body.productId ?? body.taskId ?? body.itemId).trim()
        : '';
    const itemType = typeof body.itemType === 'string' ? body.itemType.trim() : '';
    const bodyAmount =
      body.amount !== undefined && body.amount !== null ? Number(body.amount) : undefined;
    const baseAmount =
      body.baseAmount !== undefined && body.baseAmount !== null
        ? Number(body.baseAmount)
        : undefined;

    if (!paymentId) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 400,
        error: 'Missing paymentId.',
        details: null,
      });
    }

    if (bodyAmount !== undefined) {
      const preCheck = validateCatalogAmount({
        productId,
        itemType,
        baseAmount,
        amount: bodyAmount,
      });
      if (!preCheck.ok) {
        return jsonResponse(400, {
          ok: false,
          piStatus: 400,
          error: preCheck.error || 'Invalid payment amount.',
          details: null,
        });
      }
    }

    const apiKey = (process.env.PI_NETWORK_API_KEY || process.env.PI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(500, {
        ok: false,
        piStatus: 500,
        error: 'Server PI_NETWORK_API_KEY / PI_API_KEY not configured.',
        details: null,
      });
    }

    console.log('pi-approve start', paymentId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), APPROVE_TIMEOUT_MS);
    let approveRes;
    try {
      approveRes = await fetch(`${PI_API_BASE}/${encodeURIComponent(paymentId)}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        console.error('pi-approve timeout', paymentId);
        return jsonResponse(504, {
          ok: false,
          piStatus: 504,
          error: 'Pi API timeout, tap Pay again',
          details: null,
        });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await approveRes.text().catch(() => '');
    let piDetails = null;
    try {
      piDetails = rawText ? JSON.parse(rawText) : null;
    } catch {
      piDetails = rawText || null;
    }

    if (!approveRes.ok) {
      const errorMsg =
        approveRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment approval failed (${approveRes.status})`;
      console.error('pi-approve failed', paymentId, approveRes.status);
      return jsonResponse(approveRes.status === 404 ? 400 : approveRes.status, {
        ok: false,
        piStatus: approveRes.status,
        error: errorMsg,
        details: piDetails,
      });
    }

    if (piDetails && typeof piDetails === 'object') {
      if (piDetails.network === 'Pi Network') {
        return jsonResponse(403, {
          ok: false,
          piStatus: 403,
          error: 'Mainnet payments are blocked. Pi Testnet only.',
          details: null,
        });
      }

      const piMeta =
        piDetails.metadata && typeof piDetails.metadata === 'object' ? piDetails.metadata : {};
      const effectiveProductId = String(
        productId || piMeta.productId || piMeta.taskId || piMeta.itemId || ''
      ).trim();
      const effectiveItemType = String(itemType || piMeta.type || '').trim();
      const effectiveBaseAmount =
        baseAmount !== undefined
          ? baseAmount
          : piMeta.baseAmount !== undefined
          ? Number(piMeta.baseAmount)
          : undefined;
      const piAmount = Number(piDetails.amount);

      if (Number.isFinite(piAmount)) {
        const catalogCheck = validateCatalogAmount({
          productId: effectiveProductId,
          itemType: effectiveItemType,
          baseAmount: effectiveBaseAmount,
          amount: piAmount,
        });
        if (!catalogCheck.ok) {
          return jsonResponse(400, {
            ok: false,
            piStatus: approveRes.status,
            error: catalogCheck.error || 'Server catalog amount mismatch.',
            details: piDetails,
          });
        }
      }
    }

    console.log('pi-approve done', paymentId, approveRes.status);
    return jsonResponse(200, {
      ok: true,
      piStatus: approveRes.status,
      error: null,
      details: piDetails,
    });
  } catch (e) {
    console.error('pi-approve error:', e && e.message ? e.message : e);
    return jsonResponse(500, {
      ok: false,
      piStatus: 500,
      error: (e && e.message) || 'approve failed',
      details: null,
    });
  }
};
