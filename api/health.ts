import type { Request, Response } from 'express';
import { getServerPiKeyInfo } from './pi/_store.ts';

export default function handler(_req: Request, res: Response) {
  const { keySource } = getServerPiKeyInfo();
  res.json({
    ok: true,
    app: 'AFOMI',
    network: 'testnet',
    sandbox: false,
    piApiConfigured: Boolean(keySource),
    keySource,
  });
}
