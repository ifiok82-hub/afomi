export const handler = async (event) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'Method not allowed.' }),
    };
  }

  const networkKey = (process.env.PI_NETWORK_API_KEY || '').trim();
  const legacyKey = (process.env.PI_API_KEY || '').trim();
  const keySource = networkKey ? 'PI_NETWORK_API_KEY' : legacyKey ? 'PI_API_KEY' : null;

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
