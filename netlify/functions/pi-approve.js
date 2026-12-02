const PI_API_BASE = 'https://api.minepi.com/v2/payments';
const TIMEOUT = 4000;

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
      return jsonResponse(405, { ok: false, error: 'Method not allowed.' });
    }

    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch (e) {
      return jsonResponse(400, {
        ok: false,
        error: 'Invalid JSON request body',
      });
    }

    const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
    const payerUid = typeof body.payerUid === 'string' ? body.payerUid.trim() : '';
    const expectedAmount =
      body.amount !== undefined && body.amount !== null ? Number(body.amount) : undefined;

    console.log('pi-approve start', paymentId);

    if (!paymentId) {
      return jsonResponse(400, { ok: false, error: 'Missing paymentId.' });
    }

    const apiKey = (process.env.PI_NETWORK_API_KEY || process.env.PI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(500, {
        ok: false,
        error: 'Server PI_NETWORK_API_KEY not configured in Netlify',
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    let approveRes;
    try {
      approveRes = await fetch(`${PI_API_BASE}/${encodeURIComponent(paymentId)}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
        signal: controller.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        console.error('pi-approve POST timeout', paymentId);
        return jsonResponse(504, { ok: false, error: 'Pi API timeout, tap Pay again' });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await approveRes.text().catch(() => '');
    let payment = null;
    try {
      payment = rawText ? JSON.parse(rawText) : null;
    } catch {
      payment = null;
    }

    if (!approveRes.ok) {
      const errorMsg =
        approveRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment approval failed (${approveRes.status})`;
      console.error('pi-approve POST failed', paymentId, approveRes.status);
      return jsonResponse(approveRes.status === 404 ? 400 : approveRes.status, {
        ok: false,
        piStatus: approveRes.status,
        error: errorMsg,
        details: payment || rawText || null,
      });
    }

    // Validate amount / user_uid AFTER approve succeeds (do NOT delay approve for validation)
    if (payment && typeof payment === 'object') {
      if (
        expectedAmount !== undefined &&
        Number.isFinite(expectedAmount) &&
        typeof payment.amount === 'number' &&
        Math.abs(payment.amount - expectedAmount) > 0.0001
      ) {
        console.error('pi-approve post-approve amount mismatch', {
          paymentId,
          expectedAmount,
          actualAmount: payment.amount,
        });
        return jsonResponse(400, {
          ok: false,
          paymentId,
          error: `Amount mismatch: expected ${expectedAmount}, got ${payment.amount}`,
        });
      }

      if (
        payerUid &&
        payerUid !== 'pi-authenticated-user' &&
        payment.user_uid &&
        payment.user_uid !== payerUid
      ) {
        console.error('pi-approve post-approve user_uid mismatch', paymentId);
        return jsonResponse(400, {
          ok: false,
          paymentId,
          error: 'Payment user_uid mismatch',
        });
      }
    }

    console.log('pi-approve done', paymentId);
    return jsonResponse(200, { ok: true, paymentId });
  } catch (e) {
    console.error('pi-approve error:', e && e.message ? e.message : e);
    return jsonResponse(500, {
      ok: false,
      error: (e && e.message) || 'approve failed',
    });
  }
};
