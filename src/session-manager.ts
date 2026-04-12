/**
 * Browser session manager for portal automation.
 *
 * Each session gets its own Playwright browser context (isolated cookies/storage).
 * In-memory Map tracks live browser contexts; metadata is persisted to a JSON file
 * so session status survives queries even if the browser context is gone.
 * On container restart, all live contexts are lost (Playwright state is non-persistent),
 * but the JSON store is updated to mark them expired so callers re-login cleanly.
 */

import { Browser, BrowserContext, chromium } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import type { SessionInfo } from './types';

const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'sessions.json');
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

let browser: Browser | null = null;

// Live browser contexts keyed by sessionId
const contexts = new Map<string, BrowserContext>();

// Persisted session metadata
interface SessionRecord {
  sessionId: string;
  portal: 'oracle' | 'nphies';
  branch?: string;
  status: 'active' | 'expired' | 'error';
  createdAt: number;
  lastUsedAt: number;
  ttlMs: number;
}

function loadStore(): Record<string, SessionRecord> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveStore(store: Record<string, SessionRecord>): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

// On startup, mark all previously-active sessions as expired (contexts are gone after restart)
{
  const store = loadStore();
  let changed = false;
  for (const rec of Object.values(store)) {
    if (rec.status === 'active') {
      rec.status = 'expired';
      changed = true;
    }
  }
  if (changed) saveStore(store);
}

async function getBrowser(): Promise<Browser> {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1280,900',
      ],
    });
  }
  return browser;
}

/** Inject stealth script patches into every page created by a context */
async function applyStealthPatches(ctx: BrowserContext): Promise<void> {
  await ctx.addInitScript(() => {
    // Patch navigator.webdriver (primary Cloudflare bot signal)
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    // Non-empty plugins list
    Object.defineProperty(navigator, 'plugins', {
      get: () => ({ 0: { name: 'Chrome PDF Plugin' }, 1: { name: 'Chrome PDF Viewer' }, length: 2 }),
    });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    // chrome runtime stub (headless Chrome omits this, CF checks for it)
    if (!(window as unknown as Record<string, unknown>)['chrome']) {
      (window as unknown as Record<string, unknown>)['chrome'] = {
        runtime: {}, loadTimes: () => {}, csi: () => {},
      };
    }
  });
}

export async function createSession(opts: {
  sessionId: string;
  portal: 'oracle' | 'nphies';
  branch?: string;
}): Promise<BrowserContext> {
  const b = await getBrowser();
  const ctx = await b.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  await applyStealthPatches(ctx);

  contexts.set(opts.sessionId, ctx);

  const store = loadStore();
  store[opts.sessionId] = {
    sessionId: opts.sessionId,
    portal: opts.portal,
    branch: opts.branch,
    status: 'active',
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    ttlMs: SESSION_TTL_MS,
  };
  saveStore(store);

  return ctx;
}

export function getContext(sessionId: string): BrowserContext | null {
  return contexts.get(sessionId) ?? null;
}

export async function getOrCreateContext(opts: {
  sessionId: string;
  portal: 'oracle' | 'nphies';
  branch?: string;
}): Promise<BrowserContext> {
  const existing = contexts.get(opts.sessionId);
  if (existing) {
    touchSession(opts.sessionId);
    return existing;
  }
  return createSession(opts);
}

export function touchSession(sessionId: string): void {
  const store = loadStore();
  if (store[sessionId]) {
    store[sessionId]!.lastUsedAt = Date.now();
    saveStore(store);
  }
}

export function getSessionInfo(sessionId: string): SessionInfo | null {
  const store = loadStore();
  const rec = store[sessionId];
  if (!rec) return null;

  const isExpired = (Date.now() - rec.lastUsedAt) > rec.ttlMs;
  return {
    sessionId: rec.sessionId,
    portal: rec.portal,
    branch: rec.branch,
    status: isExpired ? 'expired' : rec.status,
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt,
    ttlSeconds: Math.floor(rec.ttlMs / 1000),
  };
}

export async function destroySession(sessionId: string): Promise<void> {
  const ctx = contexts.get(sessionId);
  if (ctx) {
    await ctx.close().catch(() => {});
    contexts.delete(sessionId);
  }

  const store = loadStore();
  if (store[sessionId]) {
    store[sessionId]!.status = 'expired';
    saveStore(store);
  }
}

// Sweep expired sessions every 5 minutes
setInterval(async () => {
  const now = Date.now();
  const store = loadStore();
  let changed = false;

  for (const [id, rec] of Object.entries(store)) {
    if (rec.status === 'active' && (now - rec.lastUsedAt) > rec.ttlMs) {
      const ctx = contexts.get(id);
      if (ctx) {
        await ctx.close().catch(() => {});
        contexts.delete(id);
      }
      store[id]!.status = 'expired';
      changed = true;
    }
  }

  if (changed) {
    saveStore(store);
    console.log('[session-manager] swept expired sessions');
  }
}, 5 * 60 * 1000);
