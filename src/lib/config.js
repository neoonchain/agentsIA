// App settings live outside the vault (the vault may be synced or shared; API keys must not be).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const MODELS = {
  opus:   { label: 'Claude Opus 5.5',   id: 'anthropic/claude-opus-5.5', logo: 'claude' },
  fable:  { label: 'Claude Fable 5.1',  id: 'anthropic/claude-fable-5.1', logo: 'claude' },
  sonnet: { label: 'Claude Sonnet 5.5', id: 'anthropic/claude-sonnet-5.5', logo: 'claude' },
  gpt:    { label: 'GPT-6.1 Terra',     id: 'openai/gpt-6.1-terra', logo: 'chatgpt' },
  astra:  { label: 'GPT-6 Astra',       id: 'openai/gpt-6-astra', logo: 'chatgpt' },
  gemini: { label: 'Gemini Pro (latest)', id: '~google/gemini-pro-latest', logo: 'gemini' },
  grok:   { label: 'Grok (latest)',     id: '~x-ai/grok-latest', logo: 'grok' },
};

export const ROLES = {
  lead:       { label: 'Lead analyst',   desc: 'Reads the vault, finds patterns, proposes trades and strategies' },
  psychology: { label: 'Psychology',     desc: 'Reads emotion and tilt notes, turns behaviour patterns into rules' },
  scribe:     { label: 'Scribe',         desc: 'Writes clean, templated notes for every trade' },
  reviewer:   { label: 'Second opinion', desc: 'Reviews every proposal; no agreement, no trade' },
  charts:     { label: 'Charts',         desc: 'Reads price candles and marks levels and trend' },
  context:    { label: 'Market context', desc: 'Macro and news around the asset (needs web search)' },
  sentiment:  { label: 'Sentiment',      desc: 'Social and news sentiment (needs web search)' },
};

export const FREE_LIMIT = 2;
// Set this to your deployed proxy before distributing the app (or use KAIROS_FREE_PROXY).
export const DEFAULT_FREE_PROXY = '';
export const freeProxyUrl = c => (process.env.KAIROS_FREE_PROXY ?? c.freeProxyUrl ?? DEFAULT_FREE_PROXY).replace(/\/+$/, '');

// What Argus follows out of the box: X accounts and news sources that Tree of Alpha's free feed carries (checked on its
// last 1,000 posts, 5-9 Nov 2026). Each can be removed or get another sound. kind 'source' = a news desk, not an X account.
export const DEFAULT_ACCOUNTS = [
  { handle: 'realDonaldTrump', sound: 'alarm' }, { handle: 'elonmusk', sound: 'chime' }, { handle: 'cz_binance', sound: 'chime' },
  { handle: 'saylor', sound: 'coin' }, { handle: 'VitalikButerin', sound: 'ping' }, { handle: 'WuBlockchain', sound: 'pop' },
  { handle: 'CoinDesk', sound: 'pop' }, { handle: 'TheBlockCo', sound: 'ping' }, { handle: 'lookonchain', sound: 'coin' },
  { handle: 'CoinbaseAssets', sound: 'alert' },
  { handle: 'BLOOMBERG', kind: 'source', sound: 'alert' }, { handle: 'WHITEHOUSE', kind: 'source', sound: 'alarm' }, { handle: 'FEDERAL RESERVE', kind: 'source', sound: 'alarm' },
];
// version 1 shipped these too, but they never appear in the free feed (they need your own X key): dropped unless you changed them
const V1_ONLY = { deitaone: 'alert', whale_alert: 'pop', federalreserve: 'alarm', secgov: 'alert' };

const DEFAULTS = {
  vaultPath: path.join(os.homedir(), 'TradingVault'),
  apiKey: '',
  mode: 'team',            // 'team' | 'solo'
  soloModel: 'opus',
  models: Object.fromEntries(Object.entries(MODELS).map(([k, v]) => [k, v.id])),
  roles: { lead: 'opus', psychology: 'fable', scribe: 'sonnet', reviewer: 'gpt', charts: 'astra', context: 'gemini', sentiment: 'grok' },
  enabledRoles: { lead: true, psychology: true, scribe: true, reviewer: true, charts: true, context: false, sentiment: false },
  webSearch: false,
  news: { tree: true, rss: true, x: false, xQuery: '(from:tier10k OR from:WatcherGuru OR from:DeItaone OR from:whale_alert OR from:elonmusk) -is:retweet', watch: ['BTC-USD', 'ETH-USD', 'DOGE-USD', 'PEPE-USD'], webhookToken: '', relay: true, relayTopic: '', alerts: [], notify: { shocks: true, headlines: true, alerts: true },
    // X accounts you follow in Argus (from Tree of Alpha or your X key): every post notifies you with its own sound
    accounts: DEFAULT_ACCOUNTS.map(a => ({ ...a })), accountsVersion: 3, sounds: { alerts: 'alarm', shocks: 'alert', headlines: 'pop' } },
  xBearer: '',
  // KAIROS holder gate: off until the token exists. With a token address and a price, using the app's features needs a
  // signed-in wallet holding at least minUsd of KAIROS; guests can still look at everything.
  gate: { token: '', rpc: 'https://testnet-rpc.elysium.kinetiq.xyz', chainId: 99801, symbol: 'KAIROS', minUsd: 1, usdPerToken: 0, buyUrl: '' },
  freeRemaining: null,     // last value reported by the free-trial proxy
  installId: '',
};

export function configDir() {
  const env = process.env.KAIROS_HOME || process.env.AGENTSIA_HOME;
  if (env) return env;
  const dir = path.join(os.homedir(), '.kairos'), old = path.join(os.homedir(), '.agentsia'); // the app was called agentsIA
  try { if (!fs.existsSync(dir) && fs.existsSync(old)) fs.renameSync(old, dir); } catch { /* keep going with a fresh config */ }
  return dir;
}
const file = () => path.join(configDir(), 'config.json');

export function loadConfig() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { /* first run */ }
  const c = { ...DEFAULTS, ...saved };
  c.models = { ...DEFAULTS.models, ...(saved.models || {}) };
  c.roles = { ...DEFAULTS.roles, ...(saved.roles || {}) };
  c.enabledRoles = { ...DEFAULTS.enabledRoles, ...(saved.enabledRoles || {}) };
  if (process.env.KAIROS_VAULT || process.env.AGENTSIA_VAULT) c.vaultPath = process.env.KAIROS_VAULT || process.env.AGENTSIA_VAULT;
  c.news = { ...DEFAULTS.news, ...(saved.news || {}) };
  if (!c.news.webhookToken) c.news.webhookToken = crypto.randomUUID().replace(/-/g, '');
  if (!c.news.relayTopic) c.news.relayTopic = 'kairos-' + crypto.randomUUID().replace(/-/g, '').slice(0, 24); // private ntfy.sh topic for forwarded alerts
  c.news.alerts ||= []; c.news.notify ||= { shocks: true, headlines: true, alerts: true };
  if (saved.news && (saved.news.accountsVersion || 0) < 2) { // add the defaults next to the user's own; drop v1 defaults the feed never carried
    const v = saved.news.accountsVersion || 0;
    const kept = (c.news.accounts || []).filter(a => !(v === 1 && V1_ONLY[a.handle.toLowerCase()] === a.sound));
    const have = new Set(kept.map(a => a.handle.toLowerCase()));
    c.news.accounts = [...kept, ...DEFAULT_ACCOUNTS.filter(a => !have.has(a.handle.toLowerCase())).map(a => ({ ...a }))];
    c.news.accountsVersion = 2;
  }
  if (saved.news && (saved.news.accountsVersion || 0) < 3) { // v3: tier10k and Watcher.Guru out (never in the free feed)
    c.news.accounts = (c.news.accounts || []).filter(a => !['tier10k', 'watcherguru'].includes(a.handle.toLowerCase()));
    c.news.accountsVersion = 3;
  }
  if (!c.installId) { c.installId = crypto.randomUUID(); try { saveConfig(c); } catch { /* read-only home: id stays per session */ } }
  return c;
}

export function saveConfig(c) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
}

/** Apply a partial update coming from the UI, validating every field. */
export function updateConfig(c, patch) {
  const n = structuredClone(c);
  if (typeof patch.vaultPath === 'string' && patch.vaultPath.trim()) n.vaultPath = path.resolve(patch.vaultPath.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  if (typeof patch.apiKey === 'string') n.apiKey = patch.apiKey.trim();
  if (patch.mode === 'team' || patch.mode === 'solo') n.mode = patch.mode;
  if (patch.soloModel && MODELS[patch.soloModel]) n.soloModel = patch.soloModel;
  if (typeof patch.webSearch === 'boolean') n.webSearch = patch.webSearch;
  for (const [k, v] of Object.entries(patch.models || {})) {
    if (MODELS[k] && typeof v === 'string' && /^~?[\w.\-]+\/[\w.:\-]+$/.test(v.trim())) n.models[k] = v.trim();
  }
  for (const [r, m] of Object.entries(patch.roles || {})) if (ROLES[r] && MODELS[m]) n.roles[r] = m;
  for (const [r, on] of Object.entries(patch.enabledRoles || {})) if (ROLES[r] && typeof on === 'boolean') n.enabledRoles[r] = on;
  n.enabledRoles.lead = true; // the team always needs a lead
  return n;
}

export function publicConfig(c) {
  const { apiKey, installId, kraken, xBearer, ...rest } = c;
  rest.news = { ...c.news, webhookToken: undefined };
  const left = c.freeRemaining ?? FREE_LIMIT;
  return { ...rest, hasApiKey: !!apiKey, apiProvider: /^sk-ant-/.test(String(apiKey || '').trim()) ? 'anthropic' : apiKey ? 'openrouter' : null, apiKeyHint: apiKey ? '…' + apiKey.slice(-4) : '', freeLimit: FREE_LIMIT, freeUsed: Math.max(FREE_LIMIT - left, 0),
    freeAvailable: !!freeProxyUrl(c), hasXBearer: !!xBearer, web: !!globalThis.KAIROS_WEB, vaultLabel: globalThis.KAIROS_VAULT_LABEL || c.vaultPath, hasKraken: !!kraken, krakenHint: kraken ? '…' + kraken.key.slice(-4) : '', krakenCheckedAt: kraken?.checkedAt || null, catalog: { models: MODELS, roles: ROLES } };
}
