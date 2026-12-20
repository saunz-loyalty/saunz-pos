/**
 * Supabase REST client for the SAUNz POS PWA (no external library).
 * Uses email/password Supabase Auth and SECURITY DEFINER RPCs only.
 * The browser never receives a service_role key.
 */
import { defaultMealWindows } from './pricing.js';

export const CLOUD_SESSION_KEY = 'saunz-pos-cloud-session-v1';
export const CONFIG_DOC_KEYS = ['settings', 'categories', 'items', 'flavors', 'specials', 'mealWindows'];

function defaultError(data, fallback) {
  if (!data) return fallback;
  return data.error_description || data.msg || data.message || data.error || data.error_description || fallback;
}

export class CloudClient {
  constructor({ url, publishableKey, storage = null, fetchImpl = globalThis.fetch }) {
    this.url = String(url || '').replace(/\/+$/, '');
    this.key = String(publishableKey || '');
    // Call through a closure: browser fetch throws "Illegal invocation" when called as this.fetchImpl(...).
    this.fetchImpl = (input, init) => fetchImpl(input, init);
    this.storage = storage;
    this.session = null;
    this.lastBootstrap = null;
    if (!/^https:\/\//.test(this.url) || !this.key) throw new Error('Supabase URL / publishable key missing');
    if (storage) {
      try { this.session = JSON.parse(storage.getItem(CLOUD_SESSION_KEY) || 'null'); } catch { this.session = null; }
    }
  }

  _saveSession() {
    if (!this.storage) return;
    try {
      if (this.session) this.storage.setItem(CLOUD_SESSION_KEY, JSON.stringify(this.session));
      else this.storage.removeItem(CLOUD_SESSION_KEY);
    } catch { /* storage unavailable */ }
  }

  _authHeaders(token) {
    const headers = { apikey: this.key, 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  async _authRequest(path, options = {}) {
    const res = await this.fetchImpl(`${this.url}/auth/v1${path}`, {
      ...options,
      headers: { ...this._authHeaders(options.token), ...(options.headers || {}) }
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = new Error(defaultError(data, `Auth request failed (${res.status})`));
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  }

  async signIn(email, password) {
    const data = await this._authRequest('/token?grant_type=password', {
      method: 'POST', body: JSON.stringify({ email: String(email).trim(), password: String(password) })
    });
    this._setSessionFromAuthResponse(data);
    return this.session;
  }

  /** Admin-driven staff account creation through Supabase Auth's public signup endpoint.
   *  Does NOT replace the current admin session. If email confirmation is enabled in
   *  Supabase, the returned signup has no access_token and the staff must confirm first.
   */
  async signUpStaff(email, password, displayName = '') {
    return this._authRequest('/signup', {
      method: 'POST',
      body: JSON.stringify({
        email: String(email).trim(),
        password: String(password),
        data: { display_name: String(displayName || '').trim() }
      })
    });
  }

  async authSettings() {
    return this._authRequest('/settings', { method: 'GET' });
  }

  _setSessionFromAuthResponse(data) {
    if (!data?.access_token) throw new Error('No access token returned by Supabase Auth');
    this.session = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || this.session?.refreshToken || '',
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      user: data.user || this.session?.user || null
    };
    this._saveSession();
  }

  async refreshSession() {
    if (!this.session?.refreshToken) throw new Error('No refresh token');
    const data = await this._authRequest('/token?grant_type=refresh_token', {
      method: 'POST', body: JSON.stringify({ refresh_token: this.session.refreshToken })
    });
    this._setSessionFromAuthResponse(data);
    return this.session;
  }

  async signOut() {
    const token = this.session?.accessToken;
    this.session = null;
    this._saveSession();
    if (token) {
      try { await this._authRequest('/logout', { method: 'POST', token }); } catch { /* already invalid */ }
    }
  }

  /** Restore saved session and validate it with pos_whoami. */
  async restore() {
    if (!this.session?.accessToken) return null;
    if (Date.now() > (this.session.expiresAt || 0) - 60000) {
      try { await this.refreshSession(); } catch { this.session = null; this._saveSession(); return null; }
    }
    try {
      const who = await this.rpc('pos_whoami', {});
      if (!who?.ok) { this.session = null; this._saveSession(); return null; }
      return who.user;
    } catch (err) {
      if (err.status === 401) { this.session = null; this._saveSession(); return null; }
      throw err;
    }
  }

  /** Call a PostgREST RPC with the current staff access token. */
  async rpc(name, args = {}) {
    if (!this.session?.accessToken) throw new Error('Not signed in');
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (Date.now() > (this.session.expiresAt || 0) - 60000) {
        try { await this.refreshSession(); } catch { this.session = null; this._saveSession(); throw new Error('Session expired. Please sign in again.'); }
      }
      res = await this.fetchImpl(`${this.url}/rest/v1/rpc/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { ...this._authHeaders(this.session.accessToken) },
        body: JSON.stringify(args || {})
      });
      if (res.status !== 401 || attempt === 1) break;
      // One retry after a token refresh.
      try { await this.refreshSession(); } catch { break; }
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = new Error(defaultError(data, `${name} failed (${res.status})`));
      err.status = res.status; err.code = data?.code; err.data = data;
      throw err;
    }
    return data;
  }

  async bootstrap() {
    const boot = await this.rpc('pos_bootstrap', {});
    if (boot?.ok) this.lastBootstrap = boot;
    return boot;
  }

  async replaceConfig(doc) {
    return this.rpc('pos_replace_config', { p_doc: doc });
  }
}

/**
 * Send only configuration/menu fields (not orders/customers/cards) to the cloud.
 */
export function configDocFromState(state) {
  const doc = {};
  for (const key of CONFIG_DOC_KEYS) doc[key] = state[key];
  return doc;
}

/**
 * Convert the relational bootstrap payload to the same state shape used by the local PWA.
 * Throws CONFIG_NOT_READY when no config has been uploaded yet.
 */
export function stateFromBootstrap(boot, previous = null) {
  if (!boot?.ok) throw new Error(boot?.error || 'Invalid bootstrap');
  const cfg = boot.config || {};
  if (!cfg.settings || !Array.isArray(cfg.categories) || !Array.isArray(cfg.items)) {
    const err = new Error('POS config has not been uploaded yet.');
    err.code = 'CONFIG_NOT_READY';
    throw err;
  }
  return {
    version: 2,
    createdAt: previous?.createdAt || new Date().toISOString(),
    settings: cfg.settings,
    categories: cfg.categories,
    items: cfg.items,
    flavors: Array.isArray(cfg.flavors) ? cfg.flavors : [],
    specials: Array.isArray(cfg.specials) ? cfg.specials : [],
    mealWindows: cfg.mealWindows || defaultMealWindows(),
    customers: boot.customers || [],
    cards: boot.cards || [],
    loyaltyTransactions: boot.loyaltyTransactions || [],
    orders: boot.orders || [],
    counters: boot.counters || { refByDate: {}, freeByDate: {} },
    cloud: { fetchedAt: new Date().toISOString(), businessDate: boot.businessDate, me: boot.me || null }
  };
}
