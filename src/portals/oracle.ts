/**
 * Oracle ADF/JSF portal automation for BrainSAIT.
 *
 * Login uses HTTP fetch (ViewState extraction) — same approach as oracle-bridge Worker.
 * Post-login page navigation uses Playwright with injected session cookie.
 *
 * Oracle OASIS login flow:
 *  1. GET /prod/faces/Login.jsf  → extract ViewState + hidden inputs + formId
 *  2. POST credentials using ADF field patterns (it1::content, userName, j_username)
 *  3. Capture JSESSIONID + ADF cookies on 302 redirect → login success
 *  4. Inject cookies into Playwright context for subsequent page navigation
 */

import { BrowserContext, Page } from 'playwright';
import {
  PatientSummary,
  Appointment,
  PortalError,
} from '../types';

/**
 * Oracle branch registry.
 *
 * Each entry has three endpoint variants for the same backend Oracle server:
 *  - `brainsait` → brainsait.org (security_level:medium, CF browser check) — Playwright browser portal config
 *  - `base`      → elfadil.com   (security_level:essentially_off)          — HTTP-fetch login (no bot challenge)
 *  - `origin`    → private IP    (actual Oracle server — only reachable via hayath-mcp CF tunnel e5cb8c86)
 *
 * Tunnel: e5cb8c86-1768-46b0-bb35-a2720f26e88d (DO NOT MODIFY)
 * Credentials: U36113 / U36113 (shared across all 6 hospitals)
 */
const BRANCH_URLS: Record<string, {
  brainsait: string;  // brainsait.org — Playwright browser portal URL (kept as-is)
  base: string;       // elfadil.com   — HTTP-fetch login (no CF browser check)
  origin: string;     // private IP    — tunnel origin (for diagnostics / direct tunnel access)
  ctx: string;
  loginPath: string;
}> = {
  riyadh:  { brainsait: 'https://oracle-riyadh.brainsait.org',  base: 'https://oracle-riyadh.elfadil.com',  origin: 'https://128.1.1.185',   ctx: '/prod',  loginPath: '/prod/faces/Login.jsf'   },
  madinah: { brainsait: 'https://oracle-madinah.brainsait.org', base: 'https://oracle-madinah.elfadil.com', origin: 'http://172.25.11.26',   ctx: '/Oasis', loginPath: '/Oasis/faces/Login.jsf'  },
  unaizah: { brainsait: 'https://oracle-unaizah.brainsait.org', base: 'https://oracle-unaizah.elfadil.com', origin: 'http://10.0.100.105',   ctx: '/prod',  loginPath: '/prod/faces/Login.jsf'   },
  khamis:  { brainsait: 'https://oracle-khamis.brainsait.org',  base: 'https://oracle-khamis.elfadil.com',  origin: 'http://172.30.0.77',    ctx: '/prod',  loginPath: '/prod/faces/Login.jsf'   },
  jizan:   { brainsait: 'https://oracle-jizan.brainsait.org',   base: 'https://oracle-jizan.elfadil.com',   origin: 'http://172.17.4.84',    ctx: '/prod',  loginPath: '/prod/faces/Login.jsf'   },
  abha:    { brainsait: 'https://oracle-abha.brainsait.org',    base: 'https://oracle-abha.elfadil.com',    origin: 'http://172.19.1.1',     ctx: '/Oasis', loginPath: '/Oasis/faces/Login.jsf'  },
};

function getBranch(branch: string) {
  const cfg = BRANCH_URLS[branch.toLowerCase()];
  if (!cfg) throw new Error(`Unknown Oracle branch: ${branch}`);
  return cfg;
}

/** Minimizes a patient name to initials only — PHI reduction */
function toInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length === 0) return '**';
  const first = (parts[0] ?? '').slice(0, 2) + '*';
  const last = parts.length > 1 ? (parts[parts.length - 1] ?? '').charAt(0) + '*' : '';
  return last ? `${first} ${last}` : first;
}

// ─────────────────── HTML Parsers ───────────────────

function extractViewState(html: string): string | null {
  const m1 = html.match(/name="javax\.faces\.ViewState"[^>]*value="([^"]+)"/);
  if (m1) return m1[1];
  const m2 = html.match(/value="([^"]+)"[^>]*name="javax\.faces\.ViewState"/);
  if (m2) return m2[1];
  return null;
}

function extractAdfCtrlState(html: string): string | null {
  const m = html.match(/name="_adf[._]ctrl-state"[^>]*value="([^"]+)"/);
  return m ? m[1] : null;
}

function extractFormId(html: string): string | null {
  const m = html.match(/<form[^>]+id="([^"]+)"/);
  return m ? m[1] : null;
}

function extractHiddenInputs(html: string): Record<string, string> {
  const inputs: Record<string, string> = {};
  const re = /<input[^>]+type="hidden"[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const nameM = m[0].match(/name="([^"]+)"/);
    const valM  = m[0].match(/value="([^"]*)"/);
    if (nameM && valM) inputs[nameM[1]] = valM[1];
  }
  return inputs;
}

function parseCookies(headers: Headers): Record<string, string> {
  const cookies: Record<string, string> = {};
  // Node fetch returns comma-separated set-cookie or multiple headers
  const raw = headers.get('set-cookie') ?? '';
  const parts = raw.split(/,(?=[^ ;][^=]+=)/).concat(
    (headers as unknown as { getAll?: (h: string) => string[] }).getAll?.('set-cookie') ?? []
  );
  for (const part of parts) {
    const seg = part.split(';')[0].trim();
    const eq = seg.indexOf('=');
    if (eq > 0) cookies[seg.slice(0, eq).trim()] = seg.slice(eq + 1).trim();
  }
  return cookies;
}

function serializeCookies(obj: Record<string, string>): string {
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ─────────────────── HTTP-based Login ───────────────────

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Log into Oracle OASIS via HTTP fetch (no browser needed).
 * Returns the session cookie string on success, throws PortalError on failure.
 *
 * Tries three ADF/JSF field-name patterns automatically.
 */
async function oracleLoginFetch(
  base: string,
  loginPath: string,
  username: string,
  password: string,
): Promise<string> {
  const loginUrl = `${base}${loginPath}`;

  // Step 1: GET login page — extract form metadata
  const getResp = await fetch(loginUrl, {
    headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
    redirect: 'follow',
  }).catch((e: Error) => { throw { code: 'LOGIN_FAILED', message: `Oracle portal unreachable: ${e.message}` } as PortalError; });

  if (!getResp.ok) {
    throw { code: 'LOGIN_FAILED', message: `Oracle login page returned HTTP ${getResp.status}` } satisfies PortalError;
  }

  const html = await getResp.text();
  const initCookies = parseCookies(getResp.headers);
  const viewState   = extractViewState(html);
  const adfCtrl     = extractAdfCtrlState(html);
  const formId      = extractFormId(html) ?? 'f';
  const hiddenInputs = extractHiddenInputs(html);

  // Base hidden fields included in every POST attempt
  const baseFields: Record<string, string> = {
    ...hiddenInputs,
    ...(viewState && { 'javax.faces.ViewState': viewState }),
    ...(adfCtrl   && { '_adf.ctrl-state': adfCtrl }),
    'javax.faces.partial.ajax': 'false',
  };

  // Three ADF/JSF credential field patterns tried in sequence
  const patterns: Array<Record<string, string>> = [
    // Oracle ADF Rich Client inputText (most common in OASIS)
    { [`${formId}:it1::content`]: username, [`${formId}:it2::content`]: password, [`${formId}:cb1`]: 'Login' },
    // Generic JSF field names
    { [`${formId}:userName`]: username, [`${formId}:password`]: password, [`${formId}:LoginButton`]: 'Login' },
    // J2EE FORM-based auth fallback
    { 'j_username': username, 'j_password': password },
  ];

  for (let i = 0; i < patterns.length; i++) {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(baseFields)) {
      if (v !== undefined && v !== '') form.set(k, String(v));
    }
    for (const [k, v] of Object.entries(patterns[i]!)) {
      if (k && v) form.set(k, v);
    }

    const postResp = await fetch(loginUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': serializeCookies(initCookies),
        'User-Agent': UA,
        'Referer': loginUrl,
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Origin': base,
      },
      body: form.toString(),
      redirect: 'manual',
    }).catch(() => null);

    if (!postResp) continue;

    const newCookies = parseCookies(postResp.headers);
    const merged = { ...initCookies, ...newCookies };
    const cookieStr = serializeCookies(merged);
    const location  = postResp.headers.get('location') ?? '';
    const isRedirect = postResp.status === 302 || postResp.status === 303;
    const hasSession = cookieStr.includes('JSESSIONID');
    const redirectsAway = isRedirect && !location.toLowerCase().includes('login');

    if (redirectsAway || (hasSession && isRedirect)) {
      return cookieStr;  // ✅ Login success
    }
    if (hasSession && postResp.status === 200) {
      const bodyText = await postResp.text();
      if (!/login|password|sign\s*in/i.test(bodyText.slice(0, 3000))) {
        return cookieStr;  // ✅ Login success (200 + JSESSIONID + no login page)
      }
    }
  }

  throw { code: 'LOGIN_FAILED', message: 'Oracle credentials rejected — all login patterns exhausted' } satisfies PortalError;
}

// ─────────────────── Public API ───────────────────

/**
 * Log into Oracle portal via HTTP fetch, then inject session cookies into
 * the Playwright browser context so subsequent page.goto() calls are authenticated.
 */
export async function oracleLogin(
  ctx: BrowserContext,
  branch: string,
  username: string,
  password: string,
): Promise<void> {
  const { base, loginPath } = getBranch(branch);

  const cookieStr = await oracleLoginFetch(base, loginPath, username, password);

  // Inject session cookies into Playwright context
  const cookiePairs = cookieStr.split('; ').map((p) => {
    const eq = p.indexOf('=');
    return { name: p.slice(0, eq), value: p.slice(eq + 1), domain: new URL(base).hostname, path: '/' };
  });
  await ctx.addCookies(cookiePairs);
}

/**
 * Check if current Playwright page session is still valid.
 */
export async function oracleIsSessionValid(page: Page): Promise<boolean> {
  const url = page.url();
  return url !== 'about:blank' && !url.includes('Login.jsf') && !url.includes('session-expired');
}

/**
 * Log into Oracle portal via Playwright browser using the brainsait.org portal URL.
 * Cookie-based sessions are also injected so page.goto() calls stay authenticated.
 *
 * Use this when full browser interaction is required (screenshots, form automation).
 * For headless API access, use oracleLogin() which is faster and bypass-proof.
 */
export async function oracleLoginBrowser(
  page: Page,
  branch: string,
  username: string,
  password: string,
): Promise<void> {
  const { brainsait, loginPath } = getBranch(branch);
  const loginUrl = `${brainsait}${loginPath}`;

  // Oracle ADF pages are AJAX-heavy — use domcontentloaded + explicit element wait
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

  // Wait for page to settle and any JS init to complete
  await page.waitForTimeout(2000);

  // Oracle ADF / JSF / Oracle OHIP login field patterns (ordered by probability)
  const usernameSelectors = [
    'input[name="j_username"]',
    'input[id="j_username"]',
    'input[name="userid"]',
    'input[id="userid"]',
    'input[id="usernameId"]',
    'input[autocomplete="username"]',
    'input[id*="username" i]',
    'input[name*="username" i]',
    'input[id*="user" i][type="text"]',
    'input[type="text"]',  // fallback: first visible text input
  ];

  const passwordSelectors = [
    'input[name="j_password"]',
    'input[id="j_password"]',
    'input[name="password"]',
    'input[id="passwordId"]',
    'input[autocomplete="current-password"]',
    'input[type="password"]',
  ];

  const submitSelectors = [
    'input[type="submit"]',
    'button[type="submit"]',
    'a[id*="login" i]',
    'button[id*="login" i]',
    'input[value*="Login" i]',
    'input[value*="Sign" i]',
  ];
  void submitSelectors; // kept for reference — submission uses keyboard/JS instead

  // Find and fill username
  let filledUser = false;
  for (const sel of usernameSelectors) {
    const el = page.locator(sel).first();
    if (await el.count() > 0 && await el.isVisible().catch(() => false)) {
      await el.fill(username);
      filledUser = true;
      break;
    }
  }
  if (!filledUser) {
    throw { code: 'LOGIN_FAILED', message: 'Could not locate username field on Oracle login page' } satisfies PortalError;
  }

  // Find and fill password
  let filledPass = false;
  for (const sel of passwordSelectors) {
    const el = page.locator(sel).first();
    if (await el.count() > 0 && await el.isVisible().catch(() => false)) {
      await el.fill(password);
      filledPass = true;
      break;
    }
  }
  if (!filledPass) {
    throw { code: 'LOGIN_FAILED', message: 'Could not locate password field on Oracle login page' } satisfies PortalError;
  }

  // Submit — try multiple strategies for Oracle ADF (JSF) portals
  // Strategy 1: keyboard Enter (works if password field is focused)
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1000);

  const checkLogin = () => page.url().includes('Login.jsf');

  // Strategy 2: JS click on login button (bypasses pointer-event overlays)
  if (checkLogin()) {
    await page.evaluate(() => {
      const btn = (
        document.getElementById('login') ??
        document.querySelector<HTMLElement>('input[type="submit"]') ??
        document.querySelector<HTMLElement>('button[type="submit"]') ??
        document.querySelector<HTMLElement>('a[onclick*="submit" i]') ??
        document.querySelector<HTMLElement>('[id*="login"]')
      );
      if (btn) btn.click();
    });
    await page.waitForTimeout(1000);
  }

  // Strategy 3: Oracle ADF submitForm() function
  if (checkLogin()) {
    await page.evaluate(() => {
      const forms = document.querySelectorAll('form');
      for (const form of Array.from(forms)) {
        // Oracle ADF exposes submitForm globally
        const sf = (window as unknown as Record<string, unknown>)['submitForm'];
        if (typeof sf === 'function') {
          (sf as (id: string) => void)(form.id || form.name || 'form1');
          return;
        }
        // Fallback: native form submit
        form.submit();
        return;
      }
    });
    await page.waitForTimeout(1000);
  }

  // Strategy 4: Tab to submit and press Enter
  if (checkLogin()) {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  }

  // Wait for redirect away from login page
  try {
    await page.waitForURL((url) => !url.toString().includes('Login.jsf'), { timeout: 25000 });
  } catch {
    const errorText = await page.locator(
      '.login-error, .error-message, [class*="error"], [id*="error"], [class*="alert"], .af_messages'
    ).first().textContent().catch(() => '');
    const title = await page.title().catch(() => '');
    const bodySnippet = await page.locator('body').innerHTML()
      .then((h) => h.slice(0, 500).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      .catch(() => '');
    throw {
      code: 'LOGIN_FAILED',
      message: errorText
        || `Login failed (still on login page). Title: "${title}". Page: ${bodySnippet}`,
    } satisfies PortalError;
  }
}

/**
 * Search for patients by MRN or name.
 * Returns minimal structured data — no raw HTML.
 */
export async function oracleSearchPatients(
  page: Page,
  query: string,
): Promise<PatientSummary[]> {
  // Navigate to patient search — Oracle Health/Cerner typical path
  const searchNavLinks = page.locator('a[href*="patient"], a[title*="Patient"], a[title*="Search"]');
  const linkCount = await searchNavLinks.count();
  if (linkCount > 0) {
    await searchNavLinks.first().click();
    await page.waitForLoadState('networkidle');
  }

  // Search input
  const searchInput = page.locator(
    'input[id*="search"], input[placeholder*="MRN"], input[placeholder*="patient"], input[id*="mrn"]'
  ).first();

  await searchInput.fill(query);
  await searchInput.press('Enter');
  await page.waitForLoadState('networkidle');

  // Extract results table
  const rows = await page.locator('table tr[id*="result"], table tbody tr').all();
  const patients: PatientSummary[] = [];

  for (const row of rows.slice(0, 10)) {  // limit to 10 results
    const cells = await row.locator('td').all();
    if (cells.length < 3) continue;

    const texts = await Promise.all(cells.map((c) => c.textContent().then((t) => (t ?? '').trim())));

    const [idCell, nameCell, mrnCell, ...rest] = texts;
    if (!mrnCell && !nameCell) continue;

    patients.push({
      patientId: idCell ?? '',
      mrn: mrnCell ?? idCell ?? '',
      nameInitials: nameCell ? toInitials(nameCell) : '**',
      gender: rest[0] ?? '',
      dateOfBirth: rest[1] ?? '',
    });
  }

  return patients;
}

/**
 * Get appointment list for a given date or patient.
 */
export async function oracleGetAppointments(
  page: Page,
  opts: { patientId?: string; date?: string },
): Promise<Appointment[]> {
  // Navigate to schedule/appointments module
  const scheduleLink = page.locator(
    'a[href*="schedule"], a[href*="appointment"], a[title*="Schedule"]'
  ).first();

  const exists = await scheduleLink.count();
  if (exists > 0) {
    await scheduleLink.click();
    await page.waitForLoadState('networkidle');
  }

  if (opts.date) {
    const dateInput = page.locator('input[type="date"], input[id*="date"], input[placeholder*="date"]').first();
    const dateExists = await dateInput.count();
    if (dateExists > 0) {
      await dateInput.fill(opts.date);
      const searchBtn = page.locator('button[id*="search"], input[type="submit"]').first();
      await searchBtn.click().catch(() => {});
      await page.waitForLoadState('networkidle');
    }
  }

  const rows = await page.locator('table tr[id*="appt"], table tbody tr').all();
  const appointments: Appointment[] = [];

  for (const row of rows.slice(0, 20)) {
    const cells = await row.locator('td').all();
    if (cells.length < 3) continue;

    const texts = await Promise.all(cells.map((c) => c.textContent().then((t) => (t ?? '').trim())));
    const [apptId, dateTime, type, status, dept, clinician] = texts;

    if (!apptId) continue;
    appointments.push({
      appointmentId: apptId,
      dateTime: dateTime ?? '',
      type: type ?? '',
      status: status ?? '',
      department: dept ?? '',
      clinician: clinician ?? '',
    });
  }

  return appointments;
}
