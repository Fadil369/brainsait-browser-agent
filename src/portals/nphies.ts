/**
 * NPHIES portal automation for BrainSAIT.
 *
 * Target: https://portal.nphies.sa
 * Use case: eligibility checks, claim status, prior authorization
 *
 * Returns structured JSON only — no raw HTML or screenshots in production.
 */

import { Page } from 'playwright';
import {
  EligibilityResult,
  ClaimStatusResult,
  PreauthResult,
  PortalError,
} from '../types';

const NPHIES_BASE = 'https://portal.nphies.sa';
const NPHIES_LOGIN_URL = `${NPHIES_BASE}/#!/login`;

/**
 * Log into the NPHIES portal.
 */
export async function nphiesLogin(
  page: Page,
  username: string,
  password: string,
): Promise<void> {
  await page.goto(NPHIES_LOGIN_URL, { waitUntil: 'networkidle', timeout: 30000 });

  const usernameField = page.locator('input[type="text"], input[name="username"], input[id*="user"]').first();
  const passwordField = page.locator('input[type="password"]').first();
  const loginBtn = page.locator('button[type="submit"], button:has-text("Login"), button:has-text("تسجيل الدخول")').first();

  await usernameField.fill(username);
  await passwordField.fill(password);
  await loginBtn.click();

  try {
    await page.waitForURL((url) => !url.toString().includes('/login'), { timeout: 20000 });
  } catch {
    const errorEl = await page.locator('.error, .alert-danger, [class*="error"]').first().textContent().catch(() => '');
    throw {
      code: 'LOGIN_FAILED',
      message: errorEl || 'NPHIES login failed',
    } satisfies PortalError;
  }
}

/**
 * Check if the current NPHIES session is valid.
 */
export async function nphiesIsSessionValid(page: Page): Promise<boolean> {
  return !page.url().includes('/login');
}

/**
 * Check member eligibility.
 */
export async function nphiesCheckEligibility(
  page: Page,
  memberId: string,
  nationalId?: string,
): Promise<EligibilityResult> {
  // Navigate to eligibility module
  await page.goto(`${NPHIES_BASE}/#!/eligibility`, { waitUntil: 'networkidle', timeout: 20000 }).catch(() => {});

  const memberInput = page.locator('input[placeholder*="Member"], input[id*="member"], input[name*="member"]').first();
  await memberInput.fill(memberId);

  if (nationalId) {
    const nationalIdInput = page.locator('input[placeholder*="National"], input[id*="national"]').first();
    const exists = await nationalIdInput.count();
    if (exists > 0) await nationalIdInput.fill(nationalId);
  }

  const checkBtn = page.locator('button:has-text("Check"), button:has-text("Verify"), button[type="submit"]').first();
  await checkBtn.click();
  await page.waitForLoadState('networkidle');

  // Parse eligibility response
  const eligible = await page.locator('[class*="eligible"], [class*="approved"], .status-eligible').count() > 0;
  const planText = await page.locator('[class*="plan"], [id*="plan"], label:has-text("Plan") + span').first().textContent().catch(() => '');
  const networkText = await page.locator('[class*="network"], label:has-text("Network") + span').first().textContent().catch(() => '');
  const effectiveText = await page.locator('[class*="effective"], label:has-text("Effective") + span').first().textContent().catch(() => '');
  const expiryText = await page.locator('[class*="expir"], label:has-text("Expiry") + span').first().textContent().catch(() => '');

  return {
    eligible,
    memberId,
    plan: planText?.trim() || undefined,
    network: networkText?.trim() || undefined,
    effectiveDate: effectiveText?.trim() || undefined,
    expiryDate: expiryText?.trim() || undefined,
  };
}

/**
 * Get claim adjudication status.
 */
export async function nphiesGetClaimStatus(
  page: Page,
  claimId: string,
): Promise<ClaimStatusResult> {
  await page.goto(`${NPHIES_BASE}/#!/claims`, { waitUntil: 'networkidle', timeout: 20000 }).catch(() => {});

  const claimInput = page.locator('input[placeholder*="Claim"], input[id*="claim"]').first();
  await claimInput.fill(claimId);

  const searchBtn = page.locator('button:has-text("Search"), button[type="submit"]').first();
  await searchBtn.click();
  await page.waitForLoadState('networkidle');

  const statusText = await page.locator('[class*="claim-status"], [id*="status"], .badge').first().textContent().catch(() => 'unknown');
  const approvedText = await page.locator('[class*="approved-amount"], label:has-text("Approved") + span').first().textContent().catch(() => '');
  const deniedText = await page.locator('[class*="denied-amount"], label:has-text("Denied") + span').first().textContent().catch(() => '');
  const pendingReason = await page.locator('[class*="pending-reason"], [id*="reason"]').first().textContent().catch(() => '');

  return {
    claimId,
    status: statusText?.trim() ?? 'unknown',
    approved: approvedText ? parseFloat(approvedText.replace(/[^0-9.]/g, '')) || undefined : undefined,
    denied: deniedText ? parseFloat(deniedText.replace(/[^0-9.]/g, '')) || undefined : undefined,
    pendingReason: pendingReason?.trim() || undefined,
  };
}

/**
 * Submit a prior authorization request.
 */
export async function nphiesSubmitPreauth(
  page: Page,
  opts: {
    patientId: string;
    diagnosis: string[];
    procedures: string[];
    clinician?: string;
  },
): Promise<PreauthResult> {
  await page.goto(`${NPHIES_BASE}/#!/preauth/new`, { waitUntil: 'networkidle', timeout: 20000 }).catch(() => {});

  const patientInput = page.locator('input[id*="patient"], input[placeholder*="patient"]').first();
  await patientInput.fill(opts.patientId);

  // Fill diagnosis codes
  for (let i = 0; i < opts.diagnosis.length; i++) {
    const diagInput = page.locator(`input[id*="diagnosis-${i}"], input[name*="diagnosis"]`).nth(i);
    const exists = await diagInput.count();
    if (exists > 0) await diagInput.fill(opts.diagnosis[i] ?? '');
  }

  // Fill procedure codes
  for (let i = 0; i < opts.procedures.length; i++) {
    const procInput = page.locator(`input[id*="procedure-${i}"], input[name*="procedure"]`).nth(i);
    const exists = await procInput.count();
    if (exists > 0) await procInput.fill(opts.procedures[i] ?? '');
  }

  const submitBtn = page.locator('button:has-text("Submit"), button[type="submit"]').first();
  await submitBtn.click();
  await page.waitForLoadState('networkidle');

  const refId = await page.locator('[class*="reference"], [id*="ref-id"], .confirmation-id').first().textContent().catch(() => '');
  const statusText = await page.locator('[class*="status"], .badge').first().textContent().catch(() => 'submitted');

  if (!refId?.trim()) {
    const errorText = await page.locator('.error, .alert-danger').first().textContent().catch(() => '');
    throw {
      code: 'PORTAL_ERROR',
      message: errorText || 'Prior auth submission failed — no reference ID returned',
    } satisfies PortalError;
  }

  return {
    referenceId: refId.trim(),
    status: 'submitted',
    notes: statusText?.trim() || undefined,
  };
}
