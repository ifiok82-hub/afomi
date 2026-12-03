function hasValidKeyCandidate(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/^Key\s+/i, '')
    .trim();
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  return !(
    lower === 'demo' ||
    lower === 'null' ||
    lower === 'undefined' ||
    lower.startsWith('your_') ||
    lower.startsWith('replace') ||
    lower.startsWith('<')
  );
}

export const handler = async (event) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'Method not allowed.' }),
    };
  }

  const keySource = hasValidKeyCandidate(process.env.PI_NETWORK_API_KEY)
    ? 'PI_NETWORK_API_KEY'
    : hasValidKeyCandidate(process.env.PI_API_KEY)
    ? 'PI_API_KEY'
    : null;

  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify({
      ok: true,
      app: 'AFOMI',
      network: 'testnet',
      sandbox: false,
      piApiConfigured: Boolean(keySource),
      keySource,
    }),
  };
};
