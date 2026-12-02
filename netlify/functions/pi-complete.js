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
    } catch {
      return jsonResponse(400, { ok: false, error: 'Invalid JSON request body' });
    }

    const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
    const txid = typeof body.txid === 'string' ? body.txid.trim() : '';
    const bodyAmount =
      body.amount !== undefined && body.amount !== null ? Number(body.amount) : 0;

    console.log('pi-complete start', paymentId);

    if (!paymentId) {
      return jsonResponse(400, { ok: false, error: 'Missing paymentId.' });
    }

    if (!txid || txid.length < 6) {
      return jsonResponse(400, { ok: false, error: 'Missing blockchain txid.' });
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
        return jsonResponse(504, { ok: false, error: 'Pi API timeout, tap Pay again' });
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

    if (!completeRes.ok) {
      const errorMsg =
        completeRes.status === 404
          ? 'payment_not_found_stale'
          : `Pi Platform payment completion failed (${completeRes.status})`;
      console.error('pi-complete POST failed', paymentId, completeRes.status);
      return jsonResponse(completeRes.status === 404 ? 400 : completeRes.status, {
        ok: false,
        piStatus: completeRes.status,
        error: errorMsg,
        details: payment || rawText || null,
      });
    }

    const amount = Number(
      payment && typeof payment.amount === 'number' ? payment.amount : bodyAmount
    );
    const workerShare = Number((amount * 0.92).toFixed(6));
    const commission = Number((amount * 0.08).toFixed(6));

    console.log('pi-complete done', paymentId);
    return jsonResponse(200, {
      ok: true,
      paymentId,
      escrow: 'held',
      workerShare,
      commission,
    });
  } catch (e) {
    console.error('pi-complete error:', e && e.message ? e.message : e);
    return jsonResponse(500, {
      ok: false,
      error: (e && e.message) || 'complete failed',
    });
  }
};
