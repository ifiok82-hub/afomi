import { validateCatalogAmount } from './_catalog.js';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const COMPLETE_TIMEOUT_MS = 7000;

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
    const txid = typeof body.txid === 'string' ? body.txid.trim() : '';
    const productId =
      typeof (body.productId ?? body.taskId ?? body.itemId) === 'string'
        ? String(body.productId ?? body.taskId ?? body.itemId).trim()
        : '';
    const itemType = typeof body.itemType === 'string' ? body.itemType.trim() : '';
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

    if (!txid || txid.length < 6) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 400,
        error: 'Missing blockchain txid.',
        details: null,
      });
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

    console.log('pi-complete start', paymentId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), COMPLETE_TIMEOUT_MS);
    let completeRes;
    try {
      completeRes = await fetch(`${PI_API_BASE}/${encodeURIComponent(paymentId)}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ txid }),
        signal: controller.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        console.error('pi-complete timeout', paymentId);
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

    const rawText = await completeRes.text().catch(() => '');
    let piDetails = null;
    try {
      piDetails = rawText ? JSON.parse(rawText) : null;
    } catch {
      piDetails = rawText || null;
    }

    if (!completeRes.ok) {
      const errorMsg =
        completeRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment completion failed (${completeRes.status})`;
      console.error('pi-complete failed', paymentId, completeRes.status);
      return jsonResponse(completeRes.status === 404 ? 400 : completeRes.status, {
        ok: false,
        piStatus: completeRes.status,
        error: errorMsg,
        details: piDetails,
      });
    }

    let piAmount = 0;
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
      piAmount = Number(piDetails.amount || 0);

      if (Number.isFinite(piAmount) && piAmount > 0) {
        const catalogCheck = validateCatalogAmount({
          productId: effectiveProductId,
          itemType: effectiveItemType,
          baseAmount: effectiveBaseAmount,
          amount: piAmount,
        });
        if (!catalogCheck.ok) {
          return jsonResponse(400, {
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
    return jsonResponse(200, {
      ok: true,
      piStatus: completeRes.status,
      error: null,
      details: piDetails,
      escrow: 'held',
      workerShare,
      commission,
    });
  } catch (e) {
    console.error('pi-complete error:', e && e.message ? e.message : e);
    return jsonResponse(500, {
      ok: false,
      piStatus: 500,
      error: (e && e.message) || 'complete failed',
      details: null,
    });
  }
};
