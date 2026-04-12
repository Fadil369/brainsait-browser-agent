/**
 * JWT authentication middleware for browser service.
 * The AI Mesh Worker generates a short-lived HS256 JWT using BROWSER_SERVICE_SECRET.
 * This service validates it using the same secret.
 */

import { Request, Response, NextFunction } from 'express';
import { jwtVerify } from 'jose';

const secretStr = process.env.BROWSER_SERVICE_SECRET ?? '';
if (!secretStr) {
  console.warn('[auth] BROWSER_SERVICE_SECRET not set — all requests will be rejected');
}

// jose accepts Uint8Array directly as HMAC secret
const secretBytes = Buffer.from(secretStr, 'hex');

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers['authorization'];
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing Authorization header' });
    return;
  }

  const token = authHeader.slice(7);

  try {
    const { payload } = await jwtVerify(token, secretBytes, {
      issuer: 'brainsait-ai-mesh',
      audience: 'browser-service',
    });
    (req as any).caller = payload.sub;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}
