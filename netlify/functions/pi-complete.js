import { validateCatalogAmount } from './_catalog.js';

const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const COMPLETE_TIMEOUT_MS = 7500;

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function normalizeKeyCandidate(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/^Key\s+/i, '')
    .trim();
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (
    lower === 'demo' ||
    lower === 'null' ||
    lower === 'undefined' ||
    lower.startsWith('your_') ||
    lower.startsWith('replace') ||
    lower.startsWith('<')
  ) {
    return '';
  }
  return cleaned;
}

function resolveServerPiKey() {
  const networkKey = normalizeKeyCandidate(process.env.PI_NETWORK_API_KEY);
  if (networkKey) {
    return { apiKey: networkKey, keySource: 'PI_NETWORK_API_KEY' };
  }
  const legacyKey = normalizeKeyCandidate(process.env.PI_API_KEY);
  if (legacyKey) {
    return { apiKey: legacyKey, keySource: 'PI_API_KEY' };
  }
  return { apiKey: '', keySource: null };
}

function derivePiStatus(payment, httpStatus) {
  if (payment && typeof payment === 'object' && payment.status && typeof payment.status === 'object') {
    if (payment.status.cancelled) return 'cancelled';
    if (payment.status.developer_completed) return 'developer_completed';
    if (payment.status.transaction_verified) return 'transaction_verified';
    if (payment.status.developer_approved) return 'developer_approved';
  }
  if (httpStatus === 404) return 'not_found';
  return String(httpStatus);
}

function safeDetails(payment, rawText, piHttpStatus, keySource) {
  if (payment && typeof payment === 'object') {
    return {
      piHttpStatus,
      keySource: keySource || null,
      piError: payment.error || payment.error_code || payment.message || null,
      identifier: payment.identifier || null,
      amount: typeof payment.amount === 'number' ? payment.amount : null,
      network: payment.network || null,
      status: payment.status || null,
      txid: payment.transaction?.txid || null,
    };
  }
  return {
    piHttpStatus,
    keySource: keySource || null,
    rawSnippet: rawText ? String(rawText).slice(0, 200) : null,
  };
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
    const txid = typeof body.txid === 'string' ? body.txid.trim() : '';
    const payerUid = typeof body.payerUid === 'string' ? body.payerUid.trim() : '';

    console.log('pi-complete start', paymentId);

    if (!paymentId || !/^[a-zA-Z0-9_-]{2,128}$/.test(paymentId)) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 'invalid_payment_id',
        error: 'Invalid or missing paymentId.',
        details: null,
      });
    }

    if (!txid || txid.length < 6 || txid.length > 160) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 'invalid_txid',
        error: 'Missing or invalid blockchain txid.',
        details: null,
      });
    }

    const { apiKey, keySource } = resolveServerPiKey();
    if (!apiKey) {
      return jsonResponse(500, {
        ok: false,
        piStatus: 'server_misconfigured',
        error: 'Server PI_NETWORK_API_KEY / PI_API_KEY not configured.',
        details: { keySource: null },
      });
    }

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
        console.error('pi-complete POST timeout', paymentId);
        return jsonResponse(504, {
          ok: false,
          piStatus: 'timeout',
          error: 'Pi API completion timed out.',
          details: { keySource },
        });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await completeRes.text().catch(() => '');
    let payment = null;
    try {
      payment = rawText ? JSON.parse(rawText) : null;
    } catch {
      payment = null;
    }

    const piStatus = derivePiStatus(payment, completeRes.status);

    if (!completeRes.ok) {
      const piErr =
        payment && typeof payment === 'object'
          ? payment.error || payment.error_code || payment.message || null
          : null;
      const errorMsg =
        completeRes.status === 404
          ? `Pi API returned 404 (${piErr || 'payment_not_found'}) during completion for ${paymentId}.`
          : `Pi Platform payment completion failed (${completeRes.status}${piErr ? `: ${piErr}` : ''}).`;
      console.error('pi-complete POST failed', paymentId, completeRes.status, piErr || '');
      return jsonResponse(completeRes.status, {
        ok: false,
        piStatus,
        error: errorMsg,
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    if (!payment || typeof payment !== 'object') {
      return jsonResponse(502, {
        ok: false,
        piStatus: 'invalid_pi_response',
        error: 'Empty or invalid response from Pi API.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    if (payment.network === 'Pi Network') {
      return jsonResponse(403, {
        ok: false,
        piStatus: 'mainnet_blocked',
        error: 'Mainnet payments are disabled. Pi Testnet only.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    if (payment.status?.cancelled || !payment.status?.developer_completed) {
      return jsonResponse(400, {
        ok: false,
        piStatus,
        error: 'Pi Platform did not confirm payment completion.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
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
        details: safeDetails(payment, rawText, completeRes.status, keySource),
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

    const amount = Number(payment.amount);
    const catalogCheck = validateCatalogAmount({
      productId,
      itemType,
      baseAmount,
      items,
      amount,
    });

    if (!catalogCheck.ok) {
      return jsonResponse(400, {
        ok: false,
        piStatus: 'catalog_validation_failed',
        error: catalogCheck.error || 'Server catalog price validation failed.',
        details: safeDetails(payment, rawText, completeRes.status, keySource),
      });
    }

    const workerShare = Number((amount * 0.92).toFixed(6));
    const commission = Number((amount * 0.08).toFixed(6));

    console.log('pi-complete done', paymentId, piStatus);
    return jsonResponse(200, {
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
  } catch (e) {
    console.error('pi-complete error:', e && e.message ? e.message : e);
    return jsonResponse(500, {
      ok: false,
      piStatus: 'server_error',
      error: (e && e.message) || 'Completion failed.',
      details: null,
    });
  }
};
