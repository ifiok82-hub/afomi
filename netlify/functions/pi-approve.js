import { validateCatalogAmount } from './_catalog.js';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const APPROVE_TIMEOUT_MS = 3800;

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function derivePiStatus(payment, httpStatus) {
  if (payment && typeof payment === 'object' && payment.status && typeof payment.status === 'object') {
    if (payment.status.cancelled) return 'cancelled';
    if (payment.status.developer_completed) return 'developer_completed';
    if (payment.status.transaction_verified) return 'transaction_verified';
    if (payment.status.developer_approved) return 'developer_approved';
  }
  return String(httpStatus);
}

function safeDetails(payment, rawText) {
  if (payment && typeof payment === 'object') {
    return {
      identifier: payment.identifier || null,
      amount: typeof payment.amount === 'number' ? payment.amount : null,
      network: payment.network || null,
      status: payment.status || null,
    };
  }
  return rawText ? String(rawText).slice(0, 200) : null;
}

export const handler = async (event) => {
  try {
    if (event.httpMethod !== 'POST') {
      return jsonResponse(405, {
        ok: false,
        piStatus: 'method_not_allowed',
        error: 'Method not allowed.',
        details: null,
      });
    }

    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch {
      return jsonResponse(400, {
        ok: false,
        piStatus: 'invalid_request',
        error: 'Invalid JSON request body.',
        details: null,
      });
    }

    const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
    const payerUid = typeof body.payerUid === 'string' ? body.payerUid.trim() : '';
    const checkOnly = body.checkOnly === true;

    console.log(checkOnly ? 'pi-status-check start' : 'pi-approve start', paymentId);

    if (!paymentId || !/^[a-zA-Z0-9_-]{2,128}$/.test(paymentId)) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 'invalid_payment_id',
        error: 'Invalid or missing paymentId.',
        details: null,
      });
    }

    const apiKey = (process.env.PI_NETWORK_API_KEY || process.env.PI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(500, {
        ok: false,
        piStatus: 'server_misconfigured',
        error: 'Server PI_NETWORK_API_KEY not configured.',
        details: null,
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), APPROVE_TIMEOUT_MS);
    let piRes;
    try {
      // Direct POST /approve (zero pre-GET). GET is only used post-timeout when checkOnly === true.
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
    } catch (e) {
      if (e && e.name === 'AbortError') {
        console.error('pi-approve timeout', paymentId);
        return jsonResponse(504, {
          ok: false,
          piStatus: 'timeout',
          error: 'Pi API approval timed out.',
          details: null,
        });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await piRes.text().catch(() => '');
    let payment = null;
    try {
      payment = rawText ? JSON.parse(rawText) : null;
    } catch {
      payment = null;
    }

    if (!piRes.ok) {
      const errorMsg =
        piRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment approval failed (${piRes.status}).`;
      console.error('pi-approve failed', paymentId, piRes.status);
      return jsonResponse(piRes.status === 404 ? 400 : piRes.status, {
        ok: false,
        piStatus: piRes.status === 404 ? 'not_found' : String(piRes.status),
        error: errorMsg,
        details: safeDetails(payment, rawText),
      });
    }

    const piStatus = derivePiStatus(payment, piRes.status);

    if (checkOnly) {
      return jsonResponse(200, {
        ok: Boolean(payment?.status?.developer_approved && !payment?.status?.cancelled),
        paymentId,
        piStatus,
        error: payment?.status?.cancelled ? 'Payment expired or cancelled.' : null,
        details: safeDetails(payment, rawText),
      });
    }

    // Validate Mainnet block, ownership, and authoritative server catalog price post-approve
    if (!payment || typeof payment !== 'object') {
      return jsonResponse(502, {
        ok: false,
        piStatus: 'invalid_pi_response',
        error: 'Empty or invalid response from Pi API.',
        details: null,
      });
    }

    if (payment.network === 'Pi Network') {
      return jsonResponse(403, {
        ok: false,
        piStatus: 'mainnet_blocked',
        error: 'Mainnet payments are disabled. Pi Testnet only.',
        details: safeDetails(payment, rawText),
      });
    }

    const meta = payment.metadata && typeof payment.metadata === 'object' ? payment.metadata : {};
    const effectivePayerUid =
      payerUid && payerUid !== 'pi-authenticated-user'
        ? payerUid
        : typeof meta.payerUid === 'string' && meta.payerUid !== 'pi-authenticated-user'
        ? meta.payerUid
        : '';

    if (effectivePayerUid && payment.user_uid && payment.user_uid !== effectivePayerUid) {
      return jsonResponse(403, {
        ok: false,
        piStatus: 'ownership_mismatch',
        error: 'Payment ownership mismatch.',
        details: safeDetails(payment, rawText),
      });
    }

    const productId =
      typeof meta.productId === 'string'
        ? meta.productId
        : typeof meta.taskId === 'string'
        ? meta.taskId
        : typeof meta.planId === 'string'
        ? meta.planId
        : typeof body.productId === 'string'
        ? body.productId
        : '';
    const itemType =
      typeof meta.type === 'string'
        ? meta.type
        : typeof body.itemType === 'string'
        ? body.itemType
        : '';
    const baseAmount =
      meta.baseAmount !== undefined && Number.isFinite(Number(meta.baseAmount))
        ? Number(meta.baseAmount)
        : body.baseAmount !== undefined && Number.isFinite(Number(body.baseAmount))
        ? Number(body.baseAmount)
        : undefined;
    const items = Array.isArray(meta.items)
      ? meta.items
      : Array.isArray(body.items)
      ? body.items
      : undefined;

    const piAmount = Number(payment.amount);
    const catalogCheck = validateCatalogAmount({
      productId,
      itemType,
      baseAmount,
      items,
      amount: piAmount,
    });

    if (!catalogCheck.ok) {
      console.error('pi-approve catalog rejection', paymentId, catalogCheck.error);
      return jsonResponse(400, {
        ok: false,
        piStatus: 'catalog_validation_failed',
        error: catalogCheck.error || 'Server catalog price validation failed.',
        details: safeDetails(payment, rawText),
      });
    }

    console.log('pi-approve done', paymentId, piStatus);
    return jsonResponse(200, {
      ok: true,
      paymentId,
      piStatus,
      error: null,
      details: safeDetails(payment, rawText),
    });
  } catch (e) {
    console.error('pi-approve error:', e && e.message ? e.message : e);
    return jsonResponse(500, {
      ok: false,
      piStatus: 'server_error',
      error: (e && e.message) || 'Approval failed.',
      details: null,
    });
  }
};
