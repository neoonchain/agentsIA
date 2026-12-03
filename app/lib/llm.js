// Model client. Two kinds of key:
//   - an Anthropic key (sk-ant-...): calls go straight to the Claude API; every role runs on Claude
//   - an OpenRouter key (sk-or-...) or anything else: one endpoint for Claude, GPT, Astra, Gemini and Grok
// Raw fetch on purpose: the app has no runtime dependencies and the same file runs in the browser.
import { saveConfig, freeProxyUrl } from './config.js';

export class NeedKeyError extends Error {
  constructor(msg) { super(msg); this.code = 'NEED_KEY'; this.status = 402; }
}

/** Which provider a key belongs to. */
export const providerOf = key => (/^sk-ant-/.test(String(key || '').trim()) ? 'anthropic' : 'openrouter');
/** Kairos model ids ("anthropic/claude-opus-5.5") to Claude API ids ("claude-opus-5-5"). */
export const claudeId = id => String(id).replace(/^~?anthropic\//, '').replace(/\./g, '-');
export const ANTHROPIC_VERSION = '2026-10-21';

let mockFn = null;
/** Tests replace the network with fn({task, role, modelId, system, user}) → string. */
export function setMockLLM(fn) { mockFn = fn; }

/**
 * Decide who pays for an instruction. With the user's own key, calls go straight to OpenRouter.
 * Without it, Ask/Analyse can use the free-trial proxy (which holds the operator key and counts
 * instructions server-side). Autonomous paper trading always needs the user's own key.
 */
export async function openInstruction(config, kind) {
  if (config.apiKey) return { key: config.apiKey, free: false, kind, calls: 0 };
  const proxy = freeProxyUrl(config);
  if (!proxy) throw new NeedKeyError('Connect your AI key in Team settings to use the models.');
  if (kind === 'trade') throw new NeedKeyError('Paper trading runs on its own schedule, so it needs your own AI key (Team settings).');
  if (mockFn) return { free: true, kind, calls: 0, mock: true };
  let r, j;
  try {
    r = await fetch(`${proxy}/v1/free/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ installId: config.installId, kind }), signal: AbortSignal.timeout(15000) });
    j = await r.json().catch(() => ({}));
  } catch (e) { throw new Error(`The free trial server is unreachable (${e.message}). Add your own AI key in Team to keep going.`); }
  if (r.status === 429 || r.status === 503) { config.freeRemaining = r.status === 429 ? 0 : config.freeRemaining; saveConfig(config); throw new NeedKeyError(j.error || 'Free trial used up.'); }
  if (!r.ok || !j.ticket) throw new Error(`Free trial: ${j.error || 'HTTP ' + r.status}`);
  return { proxy, ticket: j.ticket, free: true, kind, calls: 0 };
}

export async function closeInstruction(config, ins) {
  if (ins.free && typeof ins.remaining === 'number') { config.freeRemaining = ins.remaining; saveConfig(config); }
  if (ins.ticket && typeof ins.remaining !== 'number') { // nothing succeeded: release the reserved slot
    await fetch(`${ins.proxy}/v1/free/release`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: ins.ticket }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}

export async function chat(ins, { modelId, system, user, task, role, maxTokens = 1500, web = false, images = [] }) {
  ins.calls++;
  if (mockFn) return mockFn({ task, role, modelId, system, user, images });
  if (ins.ticket) return proxyChat(ins, { modelId, system, user, maxTokens }); // free trial: text only
  if (providerOf(ins.key) === 'anthropic') return anthropicChat(ins, { modelId, system, user, maxTokens, web, images });
  const content = images.length ? [{ type: 'text', text: user }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))] : user;
  const body = { model: modelId, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content }] };
  if (web) body.plugins = [{ id: 'web', max_results: 3 }];
  let r;
  try {
    r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ins.key}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://github.com/neoonchain/agentsIA', 'X-Title': 'Kairos' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120000),
    });
  } catch (e) { ins.calls--; throw new Error(`Could not reach the models: ${e.message}`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    ins.calls--;
    const msg = j.error?.message || `HTTP ${r.status}`;
    if (r.status === 401) throw new NeedKeyError(`The model provider rejected your AI key (${msg}).`);
    if (r.status === 402) throw new NeedKeyError(`Your AI key has run out of credits (${msg}).`);
    throw new Error(`${modelId}: ${msg}`);
  }
  const text = j.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${modelId} returned an empty answer`);
  return text;
}

/** One Claude API call (Messages API). Thinking is always on for the current models: max_tokens leaves it room, and
 *  short structured tasks run at low effort. A refusal is retried server-side on a fallback model ("default"). */
async function anthropicChat(ins, { modelId, system, user, maxTokens, web, images }) {
  const model = claudeId(modelId);
  const content = [
    ...images.map(url => { const m = /^data:(image\/[a-z+]+);base64,(.+)$/.exec(url); return m ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } } : { type: 'image', source: { type: 'url', url } }; }),
    { type: 'text', text: user },
  ];
  const body = { model, max_tokens: 16000, system, messages: [{ role: 'user', content }], output_config: { effort: maxTokens <= 1000 ? 'low' : 'medium' }, fallbacks: 'default' };
  if (web) body.tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }];
  const headers = { 'x-api-key': ins.key.trim(), 'anthropic-version': ANTHROPIC_VERSION, 'anthropic-beta': 'server-side-fallback-2026-07-01', 'content-type': 'application/json' };
  if (typeof window !== 'undefined') headers['anthropic-dangerous-direct-browser-access'] = 'true'; // the web app: your own key, from your own browser
  let r;
  try { r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) }); }
  catch (e) { ins.calls--; throw new Error(`Could not reach the Claude API: ${e.message}`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    ins.calls--;
    const msg = j.error?.message || `HTTP ${r.status}`;
    if (r.status === 401 || r.status === 403) throw new NeedKeyError(`Anthropic rejected your Claude key (${msg}).`);
    if (/credit balance/i.test(msg)) throw new NeedKeyError(`Your Anthropic account has no credits left (${msg}).`);
    if (r.status === 429) throw new Error(`Claude rate limit reached, try again in a minute (${msg}).`);
    if (r.status === 529) throw new Error('Claude is overloaded right now, try again shortly.');
    throw new Error(`${model}: ${msg}`);
  }
  if (j.stop_reason === 'refusal') throw new Error(`${model} declined this request${j.stop_details?.explanation ? `: ${j.stop_details.explanation}` : ''}.`);
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  if (!text.trim()) throw new Error(`${model} returned an empty answer${j.stop_reason === 'max_tokens' ? ' (ran out of tokens)' : ''}`);
  return text;
}

async function proxyChat(ins, { modelId, system, user, maxTokens }) {
  let r, j;
  try {
    r = await fetch(`${ins.proxy}/v1/free/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(130000),
      body: JSON.stringify({ ticket: ins.ticket, model: modelId, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
    j = await r.json().catch(() => ({}));
  } catch (e) { ins.calls--; throw new Error(`The free trial server is unreachable (${e.message}).`); }
  if (!r.ok) {
    ins.calls--;
    if (r.status === 429 && j.code !== 'TICKET_CALLS') throw new NeedKeyError(j.error || 'Free trial used up.');
    throw new Error(`Free trial: ${j.error || 'HTTP ' + r.status}`);
  }
  if (typeof j.remaining === 'number') ins.remaining = j.remaining;
  const text = j.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${modelId} returned an empty answer`);
  return text;
}

/** Pull the first JSON object out of a model answer (handles ``` fences and prose around it). */
export function parseJSON(text) {
  const s = String(text).replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) throw new Error('Model did not return JSON');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(s.slice(start, i + 1));
  }
  throw new Error('Model returned incomplete JSON');
}
