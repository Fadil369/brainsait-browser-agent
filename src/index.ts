/**
 * BrainSAIT Browser Agent Service
 *
 * Exposes task-level portal automation endpoints (NOT generic browser commands).
 * Auth: short-lived HS256 JWT (BROWSER_SERVICE_SECRET shared with AI Mesh Worker).
 * PHI minimized: patient names returned as initials only; no raw HTML.
 *
 * Exposed via Cloudflare Tunnel at: https://browser-agent.elfadil.com
 * Port: 3001
 */

import express from 'express';
import { authMiddleware } from './auth';
import { destroySession, getOrCreateContext, getSessionInfo } from './session-manager';
import {
  OracleLoginRequest,
  OraclePatientSearchRequest,
  OracleAppointmentsRequest,
  NphiesEligibilityRequest,
  NphiesClaimStatusRequest,
  NphiesPreauthRequest,
} from './types';
import {
  oracleLogin,
  oracleLoginBrowser,
  oracleSearchPatients,
  oracleGetAppointments,
  oracleIsSessionValid,
} from './portals/oracle';
import {
  nphiesLogin,
  nphiesCheckEligibility,
  nphiesGetClaimStatus,
  nphiesSubmitPreauth,
  nphiesIsSessionValid,
} from './portals/nphies';

const app = express();
app.use(express.json({ limit: '1mb' }));

// Health endpoint (unauthenticated — used by Docker healthcheck)
app.get('/health', (_req, res) => {
  res.json({ status: 'healthy', service: 'browser-service', timestamp: Date.now() });
});

// All portal routes require auth
app.use('/portal', authMiddleware);

// ── SESSION MANAGEMENT ───────────────────────────────────────────────────────

app.get('/portal/session/:id', async (req, res) => {
  const info = getSessionInfo(req.params.id!);
  if (!info) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  res.json(info);
});

app.delete('/portal/session/:id', async (req, res) => {
  await destroySession(req.params.id!);
  res.json({ ok: true });
});

// ── ORACLE PORTAL ─────────────────────────────────────────────────────────────

app.post('/portal/oracle/login', async (req, res) => {
  const parsed = OracleLoginRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return;
  }

  const { branch, username, password, sessionId: existingId } = parsed.data;
  const sessionId = existingId ?? crypto.randomUUID();

  try {
    const ctx = await getOrCreateContext({ sessionId, portal: 'oracle', branch });

    // Primary: HTTP-fetch login (uses elfadil.com — no CF browser check), injects cookies into ctx
    await oracleLogin(ctx, branch, username, password);

    res.json({ sessionId, status: 'active', portal: 'oracle', branch });
  } catch (err: any) {
    res.status(401).json({ error: err.message ?? 'Login failed', code: err.code ?? 'LOGIN_FAILED' });
  }
});

app.post('/portal/oracle/patient/search', async (req, res) => {
  const parsed = OraclePatientSearchRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return;
  }

  const { sessionId, query, branch } = parsed.data;
  const ctx = await getOrCreateContext({ sessionId, portal: 'oracle', branch });
  const page = await ctx.newPage();

  try {
    const valid = await oracleIsSessionValid(page);
    if (!valid) {
      await page.close();
      res.status(401).json({ code: 'SESSION_EXPIRED', message: 'Oracle session expired. Please re-login.' });
      return;
    }

    const patients = await oracleSearchPatients(page, query);
    await page.close();
    res.json({ patients, count: patients.length });
  } catch (err: any) {
    await page.close().catch(() => {});
    res.status(500).json({ error: err.message, code: err.code ?? 'PORTAL_ERROR' });
  }
});

app.post('/portal/oracle/appointments', async (req, res) => {
  const parsed = OracleAppointmentsRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return;
  }

  const { sessionId, patientId, date, branch } = parsed.data;
  const ctx = await getOrCreateContext({ sessionId, portal: 'oracle', branch });
  const page = await ctx.newPage();

  try {
    const appointments = await oracleGetAppointments(page, { patientId, date });
    await page.close();
    res.json({ appointments, count: appointments.length });
  } catch (err: any) {
    await page.close().catch(() => {});
    res.status(500).json({ error: err.message, code: err.code ?? 'PORTAL_ERROR' });
  }
});

// ── NPHIES PORTAL ────────────────────────────────────────────────────────────

app.post('/portal/nphies/login', async (req, res) => {
  const { sessionId: existingId, username, password } = req.body;
  if (!username || !password) {
    res.status(400).json({ error: 'username and password required' });
    return;
  }

  const sessionId = existingId ?? crypto.randomUUID();
  const ctx = await getOrCreateContext({ sessionId, portal: 'nphies' });
  const page = await ctx.newPage();

  try {
    await nphiesLogin(page, username, password);
    await page.close();
    res.json({ sessionId, status: 'active', portal: 'nphies' });
  } catch (err: any) {
    await page.close().catch(() => {});
    res.status(401).json({ error: err.message, code: err.code ?? 'LOGIN_FAILED' });
  }
});

app.post('/portal/nphies/eligibility', async (req, res) => {
  const parsed = NphiesEligibilityRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return;
  }

  const { sessionId, memberId, nationalId } = parsed.data;
  const ctx = await getOrCreateContext({ sessionId, portal: 'nphies' });
  const page = await ctx.newPage();

  try {
    const valid = await nphiesIsSessionValid(page);
    if (!valid) {
      await page.close();
      res.status(401).json({ code: 'SESSION_EXPIRED', message: 'NPHIES session expired. Please re-login.' });
      return;
    }

    const result = await nphiesCheckEligibility(page, memberId, nationalId);
    await page.close();
    res.json(result);
  } catch (err: any) {
    await page.close().catch(() => {});
    res.status(500).json({ error: err.message, code: err.code ?? 'PORTAL_ERROR' });
  }
});

app.post('/portal/nphies/claim-status', async (req, res) => {
  const parsed = NphiesClaimStatusRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return;
  }

  const { sessionId, claimId } = parsed.data;
  const ctx = await getOrCreateContext({ sessionId, portal: 'nphies' });
  const page = await ctx.newPage();

  try {
    const result = await nphiesGetClaimStatus(page, claimId);
    await page.close();
    res.json(result);
  } catch (err: any) {
    await page.close().catch(() => {});
    res.status(500).json({ error: err.message, code: err.code ?? 'PORTAL_ERROR' });
  }
});

app.post('/portal/nphies/preauth', async (req, res) => {
  const parsed = NphiesPreauthRequest.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return;
  }

  const { sessionId, patientId, diagnosis, procedures, clinician } = parsed.data;
  const ctx = await getOrCreateContext({ sessionId, portal: 'nphies' });
  const page = await ctx.newPage();

  try {
    const result = await nphiesSubmitPreauth(page, { patientId, diagnosis, procedures, clinician });
    await page.close();
    res.json(result);
  } catch (err: any) {
    await page.close().catch(() => {});
    res.status(500).json({ error: err.message, code: err.code ?? 'PORTAL_ERROR' });
  }
});

const PORT = parseInt(process.env.PORT ?? '3001', 10);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[browser-service] listening on port ${PORT}`);
  console.log('[browser-service] portals: oracle, nphies');
});
