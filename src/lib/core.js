// The app: ties vault, models (team or solo), paper broker, Brake and evaluator together.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig, MODELS } from './config.js';
import * as V from './vault.js';
import * as T from './trading.js';
import { getPrice, getCandles, getDailyCandles, getDailyRange, dailyTrend, candleSummary, validAsset } from './market.js';
import { openInstruction, closeInstruction, chat, parseJSON, providerOf } from './llm.js';
import * as K from './kraken.js';
import * as L from './live.js';
import { seedExamples, attachExampleCharts } from './examples.js';
import { dailyReadings, readingsText, stepTrack, trackJournalEntry, trackDecision, DIP_ASSETS, DAY } from './dipbuyer.js';
import { stepTrend, trendDecision, trendJournalEntry, trendReadings } from './trendrider.js';
import { stepPullback, pullbackDecision, pullbackJournalEntry, pullbackReadings, PULLBACK_ASSETS } from './pullback.js';
import { isPerp } from './hyperliquid.js';
import { marketName } from './markets.js';
import * as W from './wallet.js';
import { RUN4_DECISIONS } from './examples-decisions.js';
import { NewsHub, SOURCES as NEWS, DEFAULT_RSS, detectShock, baseOf, relayPoll } from './news.js';
import { getCandles1m } from './market.js';
const px = L.fmtPx;

const BASE = `You are part of Kairos, a trading-journal assistant working from the user's own Obsidian vault.
Be concrete and brief. Refer to notes as [[Note name]]. Never invent trades or numbers that are not in the data you are given.
This is paper trading and journaling, not financial advice.`;

export class App {
  constructor() {
    this.config = loadConfig();
    this.locks = new Set();
    this.activity = [];
    this.news = new NewsHub();
    this.shockUntil = {};
    this.newsAt = {};
    this.openVault();
  }

  /* ---------- vault & state ---------- */
  openVault() {
    this.vault = this.config.vaultPath;
    V.initVault(this.vault);
    this.stateFile = path.join(this.vault, '.kairos', 'state.json');
    try { this.state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { this.state = {}; }
    this.state.accounts ||= {}; this.state.promotions ||= {}; this.state.live ||= {};
    if (process.env.KAIROS_EXAMPLES !== '0' && seedExamples(this.vault, this.state)) this.save(); // empty vault: show the paper-test trades
    if (this.state.examples === 'seeded') this.chartsReady = attachExampleCharts(this.vault).catch(() => 0);
    // an example decision history (paper test 4) until Range breakout has decisions of its own
    if (this.state.examples === 'seeded' && !(this.state.decisions ||= {})['Range breakout']?.length && !this.state.decisionsExampleShown) {
      this.state.decisions['Range breakout'] = RUN4_DECISIONS.slice().reverse().map(d => ({ ...d, example: true, mode: 'solo', reasons: [], steps: [{ role: 'lead', model: 'Claude Opus 5.5 · paper test 4', text: d.thesis }] }));
      this.state.decisionsExampleShown = true; this.save();
    }
  }
  save() {
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    fs.renameSync(tmp, this.stateFile);
  }
  setConfig(c) {
    const prev = this.config;
    this.config = c;
    if (c.vaultPath !== prev.vaultPath) {
      try { this.openVault(); }
      catch (e) { this.config = prev; this.openVault(); throw Object.assign(new Error(`Cannot use that vault folder: ${e.message}`), { status: 400 }); }
    }
    saveConfig(c);
  }
  note(msg) {
    this.activity.unshift({ at: new Date().toISOString(), msg });
    this.activity.length = Math.min(this.activity.length, 100);
    V.appendLog(this.vault, msg);
  }
  rules() { return V.readNote(this.vault, 'rules.md').data; }
  /** Notes whose text comes from a model: links to notes that do not exist are turned into plain text. */
  writeModelNote(rel, data, body) { return V.writeNote(this.vault, rel, data, V.unlinkMissing(this.vault, body, [rel])); }

  strategies() {
    return V.listNotes(this.vault, 'Strategies').map(p => {
      const n = V.readNote(this.vault, p);
      const name = String(n.data.name || path.basename(p, '.md'));
      return { path: p, name, ...n.data, assets: [].concat(n.data.assets || []).map(String), body: n.body };
    });
  }
  strategy(name) {
    const s = this.strategies().find(x => x.name === name);
    if (!s) throw Object.assign(new Error(`No strategy "${name}"`), { status: 404 });
    return s;
  }
  setStrategyStatus(name, status) {
    const s = this.strategy(name);
    const n = V.readNote(this.vault, s.path);
    V.writeNote(this.vault, s.path, { ...n.data, status }, n.body);
  }
  liveOf(name) { const l = this.state.live[name]; return l?.enabled ? l : null; }
  creds() { return this.config.kraken || null; }
  account(name) {
    return (this.state.accounts[name] ||= T.newAccount(this.rules()));
  }

  /* ---------- models ---------- */
  model(role) {
    let key = this.config.mode === 'solo' ? this.config.soloModel : this.config.roles[role];
    if (providerOf(this.config.apiKey) === 'anthropic' && !/^anthropic\//.test(this.config.models[key] || MODELS[key].id)) key = role === 'lead' ? 'opus' : 'sonnet';
    return { key, id: this.config.models[key] || MODELS[key].id, label: MODELS[key].label };
  }
  roleOn(role) { return this.config.mode === 'team' && this.config.enabledRoles[role]; }
  async call(ins, role, task, system, user, opts = {}) {
    const m = this.model(role);
    const text = await chat(ins, { modelId: m.id, system: `${BASE}\n\n${system}`, user, task, role, ...opts });
    return { role, model: m.label, text };
  }
  async instruction(kind, fn) {
    const ins = await openInstruction(this.config, kind);
    try { return await fn(ins); }
    finally { await closeInstruction(this.config, ins); }
  }

  journalContext(limit = 30) {
    // the agents learn from YOUR trades; the example paper tracks only stand in until you have logged one, and say so
    const all = V.listJournal(this.vault), own = all.filter(t => !t.tags.includes('example')), examples = !own.length && all.length > 0;
    const trades = own.length ? own : all;
    const m = T.metrics(trades, Number(this.rules().starting_balance) || 10000);
    const lines = trades.slice(-limit).map(t =>
      `- [[${path.basename(t.path, '.md')}]] ${t.date} ${t.asset} ${t.side} entry ${t.entry} stop ${t.stop} exit ${t.exit} pnl ${t.pnl} R ${t.r ?? '?'} strategy "${t.strategy}" emotion "${t.emotion}" tags ${t.tags.join(',')}\n  thesis: ${t.thesis.slice(0, 200)}\n  psychology: ${t.psychology.slice(0, 160)}\n  went well: ${t.wentWell.slice(0, 160)}\n  went wrong: ${t.wentWrong.slice(0, 160)}`);
    const extra = [...V.listNotes(this.vault, 'Strategies'), ...V.listNotes(this.vault, 'Psychology')]
      .map(p => `### [[${path.basename(p, '.md')}]]\n${V.readNote(this.vault, p).body.slice(0, 800)}`).join('\n\n');
    return `${examples ? 'NOTE: the user has not logged any trade yet. These are the example paper tracks that ship with Kairos (rules-based, not the user\'s own decisions): use them only as a reference, never as the user\'s habits or psychology.\n\n' : ''}Journal stats${own.length && own.length < all.length ? ' (your own trades only; example trades left out)' : ''}: ${trades.length} trades, wins ${m.wins} / losses ${m.losses}, profit factor ${m.profitFactor ?? 'n/a (no losses yet)'}, total PnL ${m.totalPnl}, avg R ${m.avgR}, max drawdown ${m.maxDrawdownPct}%.\n\nRecent trades:\n${lines.join('\n') || '(no trades logged yet)'}\n\nStrategy and psychology notes:\n${extra || '(none)'}`;
  }

  /* ---------- memory: each of your trades is read ONCE, turned into a lesson, and folded into a short profile ----------
   * Lives in Lessons/Your trades.md, a normal Obsidian note you can read and edit. The agents read this note (a few
   * hundred tokens) instead of re-reading every trade and thesis on every call. */
  memoryPath() { return 'Lessons/Your trades.md'; }
  ownTrades() { return V.listJournal(this.vault).filter(t => !t.tags.includes('example')); }
  tradeKey(t) { return [t.pnl, t.r, t.exit, t.emotion, t.tags.join(','), t.wentWrong.slice(0, 80), t.thesis.slice(0, 80)].join('|'); }
  /** Patterns computed by code from all your trades: no model, no tokens. */
  memoryPatterns(trades) {
    const done = trades.filter(t => t.pnl !== 0 || t.exit != null); if (done.length < 3) return [];
    const group = (k, label) => { const g = {}; for (const t of done) for (const v of [].concat(k(t)).filter(Boolean)) (g[v] ||= []).push(t);
      return Object.entries(g).filter(([, ts]) => ts.length >= 3).map(([v, ts]) => { const w = ts.filter(t => t.pnl > 0).length, pnl = ts.reduce((a, t) => a + t.pnl, 0);
        return { label: `${label} ${v}`, n: ts.length, wr: w / ts.length, pnl }; }); };
    const all = [...group(t => t.emotion.split(/[·,]/)[0].trim().toLowerCase(), 'emotion'), ...group(t => t.tags.map(x => '#' + x), 'tag'), ...group(t => t.asset, 'on'), ...group(t => t.side, 'going')];
    const best = all.filter(x => x.pnl > 0).sort((a, b) => b.pnl - a.pnl).slice(0, 3), worst = all.filter(x => x.pnl < 0).sort((a, b) => a.pnl - b.pnl).slice(0, 3);
    const fmt = x => `${x.label}: ${x.n} trades, ${Math.round(x.wr * 100)}% won, ${x.pnl >= 0 ? '+' : ''}${x.pnl.toFixed(0)} USD`;
    return [...best.map(x => `Works for you: ${fmt(x)}`), ...worst.map(x => `Costs you: ${fmt(x)}`)];
  }
  /** Facts about one trade, by code. */
  tradeFacts(t) {
    const out = [], r = t.r, wr = t.wentWrong.replace(/^-\s*/gm, '').split('\n')[0].trim();
    const th = t.thesis.replace(/\s+/g, ' ').trim(), first = (th.match(/^.{20,}?[.!?](\s|$)/) || [th])[0].trim();
    if (th) out.push(`Setup: ${first.length > 200 ? first.slice(0, 197) + '…' : first}`);
    out.push(`Result: ${t.pnl >= 0 ? '+' : ''}${t.pnl} USD${r != null ? ` (${r > 0 ? '+' : ''}${r}R)` : ''}${t.emotion ? `, felt "${t.emotion}"` : ''}${t.tags.length ? `, tags ${t.tags.map(x => '#' + x).join(' ')}` : ''}.`);
    if (r != null && r <= -1.2) out.push(`Lost more than the planned 1R (${r}R): the stop was moved or not respected.`);
    if (t.stop == null && t.pnl < 0) out.push('No stop written for a losing trade.');
    if (t.tags.some(x => /fomo|revenge|tilt|broke-plan|impulse/i.test(x))) out.push(`Tagged ${t.tags.filter(x => /fomo|revenge|tilt|broke-plan|impulse/i.test(x)).map(x => '#' + x).join(' ')}: an emotional trade${t.pnl < 0 ? ', and it lost' : ''}.`);
    if (wr) out.push(`What went wrong, in your words: ${wr.slice(0, 200)}`);
    return out;
  }
  readMemory() {
    try { return V.readNote(this.vault, this.memoryPath()); }
    catch { return { data: { tags: ['lessons', 'memory'] }, body: '# Your trading · memory\n\nKairos reads each of your trades once, writes its lesson here, and keeps the profile below up to date. The agents read this note instead of your whole journal. Edit it freely: your edits are what they read.\n\n## Profile\n- (builds up as you log trades)\n\n## Patterns\n- (needs a few closed trades)\n\n## Lessons\n' }; }
  }
  /** Learn from trades that are new or changed since last time, oldest first, a batch of 10 per model call (up to 5 batches a run). */
  async learnJournal({ useModel = true } = {}) {
    if (this.learning) return { learned: 0 }; this.learning = true;
    let total = 0, model = null;
    try { for (let k = 0; k < 5; k++) { const r = await this.learnBatch(useModel); total += r.learned; model = r.model || model; if (r.learned < 10) break; } }
    finally { this.learning = false; }
    return { learned: total, model };
  }
  async learnBatch(useModel) {
    {
      const own = this.ownTrades(), seen = (this.state.learned ||= {});
      const fresh = own.filter(t => (t.pnl !== 0 || t.exit != null) && seen[t.path] !== this.tradeKey(t)).slice(0, 10);
      const mem = this.readMemory(); let body = mem.body;
      const section = (name, text) => { const re = new RegExp(`(^## ${name}\\n)[\\s\\S]*?(?=^## |$(?![\\s\\S]))`, 'm'); body = re.test(body) ? body.replace(re, `$1${text.trim()}\n\n`) : body.trimEnd() + `\n\n## ${name}\n${text.trim()}\n`; };
      const pats = this.memoryPatterns(own); if (pats.length) section('Patterns', pats.map(p => `- ${p}`).join('\n'));
      if (!fresh.length) { if (pats.length) V.writeNote(this.vault, this.memoryPath(), mem.data, body); return { learned: 0 }; }
      const entries = fresh.map(t => ({ t, title: `${t.date.slice(0, 10)} ${t.asset} ${t.side} · ${t.r != null ? (t.r >= 0 ? '+' : '') + t.r + 'R' : (t.pnl >= 0 ? '+' : '') + t.pnl + ' USD'} · [[${path.basename(t.path, '.md')}]]`, facts: this.tradeFacts(t) }));
      let model = null;
      if (useModel && this.config.apiKey) { // only with your own key: the free trial is never spent in the background
        try {
          model = await this.instruction('learn', async ins => {
            const prof = (body.match(/^## Profile\n([\s\S]*?)(?=^## |$(?![\s\S]))/m) || [, ''])[1].trim().slice(0, 1500);
            const r = await this.call(ins, this.roleOn('psychology') ? 'psychology' : 'lead', 'learn',
              'You keep a trader\'s memory. For each NEW trade give the setup in one short line (what was traded and why, max 18 words), why it won or lost (1 sentence) and ONE concrete rule for next time. Then update the trader profile: merge the new evidence into the current profile, keep what still holds, max 10 short bullets (habits, strengths, mistakes, rules that work). Reply ONLY with JSON: {"lessons": [{"n": 1, "setup": "...", "why": "...", "next_time": "..."}], "profile": ["...", "..."]}',
              `Current profile:\n${prof || '(empty)'}\n\nNew trades:\n${entries.map((e, k) => `${k + 1}. ${e.t.date} ${e.t.asset} ${e.t.side} entry ${e.t.entry} stop ${e.t.stop} exit ${e.t.exit} pnl ${e.t.pnl} R ${e.t.r ?? '?'} strategy "${e.t.strategy}" emotion "${e.t.emotion}" tags ${e.t.tags.join(',')}\n   thesis: ${e.t.thesis.slice(0, 300)}\n   psychology: ${e.t.psychology.slice(0, 200)}\n   went well: ${e.t.wentWell.slice(0, 160)}\n   went wrong: ${e.t.wentWrong.slice(0, 160)}`).join('\n')}`, { maxTokens: 900 });
            return { ...parseJSON(r.text), model: r.model };
          });
        } catch { model = null; } // no key, or the model failed: the lessons by code still go in
      }
      section('Lessons', ((body.match(/^## Lessons\n([\s\S]*?)(?=^## |$(?![\s\S]))/m) || [, ''])[1].trim().split(/\n(?=### )/).filter(x => x.startsWith('### ') && !entries.some(e => x.includes(`[[${path.basename(e.t.path, '.md')}]]`))).join('\n') + '\n' +
        entries.map((e, k) => { const m = model?.lessons?.find(x => +x.n === k + 1);
          const facts = m?.setup ? e.facts.map(f => f.startsWith('Setup: ') ? `Setup: ${String(m.setup).replace(/\n+/g, ' ')}` : f) : e.facts;
          return `### ${e.title}\n${facts.map(f => `- ${f}`).join('\n')}${m?.why ? `\n- Why (${model.model}): ${String(m.why).replace(/\n+/g, ' ')}` : ''}${m?.next_time ? `\n- Next time (${model.model}): ${String(m.next_time).replace(/\n+/g, ' ')}` : ''}`; }).join('\n')).trim());
      if (Array.isArray(model?.profile) && model.profile.length) section('Profile', model.profile.slice(0, 12).map(p => `- ${String(p).replace(/^-\s*/, '').replace(/\n+/g, ' ')}`).join('\n') + `\n\n_Updated ${new Date().toISOString().slice(0, 10)} by ${model.model} from ${Object.keys(seen).length + fresh.length} trades._`);
      this.writeModelNote(this.memoryPath(), { ...mem.data, updated: new Date().toISOString().slice(0, 10), trades_learned: Object.keys(seen).length + fresh.length }, body);
      for (const e of entries) seen[e.t.path] = this.tradeKey(e.t);
      this.save(); this.note(`memory · learned from ${fresh.length} trade${fresh.length > 1 ? 's' : ''} in [[Your trades]]`);
      return { learned: fresh.length, model: model?.model || null };
    }
  }
  /** What the agents read instead of the whole journal: the memory note, your stats, one line per recent trade, full text for the last few. */
  memoryContext({ lines = 12, full = 3 } = {}) {
    const all = V.listJournal(this.vault), own = all.filter(t => !t.tags.includes('example')), trades = own.length ? own : all, examples = !own.length && all.length > 0;
    const m = T.metrics(trades, Number(this.rules().starting_balance) || 10000);
    const mem = this.readMemory().body;
    const pick = name => (mem.match(new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm')) || [, ''])[1].trim();
    const lessons = pick('Lessons').split(/\n(?=### )/).filter(x => x.startsWith('### ')).slice(-6).map(x => x.split('\n').filter(l => /^### |Setup:|Next time|Lost more|emotional trade|No stop/.test(l)).join('\n')).join('\n');
    const line = t => `- [[${path.basename(t.path, '.md')}]] ${t.date.slice(0, 16)} ${t.asset} ${t.side} ${t.pnl >= 0 ? '+' : ''}${t.pnl} USD${t.r != null ? ` ${t.r}R` : ''}${t.emotion ? ` "${t.emotion}"` : ''}${t.tags.length ? ' ' + t.tags.map(x => '#' + x).join(' ') : ''}`;
    const seen = this.state.learned || {}, recent = trades.slice(-lines), last = trades.slice(-full).filter(t => (t.thesis || t.wentWrong) && seen[t.path] !== this.tradeKey(t));
    const notes = [...V.listNotes(this.vault, 'Psychology')].map(p => `### [[${path.basename(p, '.md')}]]\n${V.readNote(this.vault, p).body.replace(/^# .*\n/, '').trim().slice(0, 500)}`).join('\n');
    return [
      examples ? 'NOTE: the user has not logged any trade yet. These are the example paper tracks that ship with Kairos (rules-based, not the user\'s own decisions): use them only as a reference, never as the user\'s habits or psychology.' : '',
      `Journal stats${own.length && own.length < all.length ? ' (your own trades only)' : ''}: ${trades.length} trades, wins ${m.wins} / losses ${m.losses}, profit factor ${m.profitFactor ?? 'n/a'}, total PnL ${m.totalPnl}, avg R ${m.avgR}, max drawdown ${m.maxDrawdownPct}%.`,
      `Trader profile (from [[Your trades]], kept up to date from every trade):\n${pick('Profile') || '(not built yet)'}`,
      pick('Patterns') && !/needs a few/.test(pick('Patterns')) ? `Patterns (computed from all trades):\n${pick('Patterns')}` : '',
      lessons ? `Latest lessons from your trades:\n${lessons}` : '',
      `Recent trades:\n${recent.map(line).join('\n') || '(none yet)'}`,
      last.length ? `Not in the memory yet (${last.length}):\n${last.map(t => `[[${path.basename(t.path, '.md')}]] thesis: ${t.thesis.slice(0, 220)}${t.wentWrong ? ` · went wrong: ${t.wentWrong.slice(0, 140)}` : ''}`).join('\n')}` : '',
      notes ? `Psychology notes:\n${notes}` : '',
    ].filter(Boolean).join('\n\n');
  }

  /** Most recent journal screenshots as data URLs (capped so a request stays small). */
  journalImages(n = 4, maxBytes = 3e6) {
    const out = []; let total = 0;
    for (const t of V.listJournal(this.vault).reverse()) {
      if (!t.image || out.length >= n) continue;
      try { const dataUrl = V.readImage(this.vault, t.image); if (total + dataUrl.length > maxBytes) break; total += dataUrl.length; out.push({ trade: t.path, dataUrl }); } catch { /* missing file */ }
    }
    return out;
  }

  /* ---------- chats: every conversation is a note in Chats/, so it can be reopened and continued ---------- */
  chats() {
    return V.listNotes(this.vault, 'Chats').map(p => { const n = V.readNote(this.vault, p); return { path: p, title: String(n.data.title || path.basename(p, '.md')), updated: String(n.data.updated || n.data.created || ''), messages: this.parseChat(n.body).length }; })
      .sort((a, b) => b.updated.localeCompare(a.updated));
  }
  parseChat(body) {
    const out = [], rx = /^## (You|Kairos)(?: \(([^)]*)\))? · (\S+)\n([\s\S]*?)(?=^## (?:You|Kairos)|(?![\s\S]))/gm;
    for (const m of body.matchAll(rx)) out.push({ role: m[1] === 'You' ? 'user' : 'assistant', model: m[2] || '', at: m[3], text: m[4].trim() });
    return out;
  }
  chat(rel) {
    if (!/^Chats\/[^/]+\.md$/.test(String(rel))) throw Object.assign(new Error('Not a chat'), { status: 400 });
    const n = V.readNote(this.vault, rel);
    return { path: rel, title: String(n.data.title || ''), messages: this.parseChat(n.body) };
  }
  deleteChat(rel) {
    if (!/^Chats\/[^/]+\.md$/.test(String(rel))) throw Object.assign(new Error('Not a chat'), { status: 400 });
    fs.unlinkSync(V.resolveInVault(this.vault, rel)); return { deleted: rel };
  }
  saveChatTurn(rel, q, answer, model) {
    const now = new Date().toISOString();
    let data, body;
    if (rel) { const n = V.readNote(this.vault, rel); data = n.data; body = n.body.trimEnd() + '\n\n'; }
    else {
      const title = q.replace(/\s+/g, ' ').slice(0, 60).replace(/[?.!,;:]+$/, '');
      rel = V.uniquePath(this.vault, `Chats/${now.slice(0, 10)} ${V.safeName(title).slice(0, 50) || 'Chat'}.md`);
      data = { title, created: now, mode: this.config.mode, tags: ['chat'] }; body = `# ${title}\n\n`;
    }
    body += `## You · ${now}\n${q}\n\n## Kairos (${model}) · ${now}\n${answer}\n`;
    this.writeModelNote(rel, { ...data, updated: now }, body);
    return rel;
  }

  /* ---------- ask ---------- */
  ask(question, chatPath) {
    const q = String(question || '').trim().slice(0, 2000);
    if (!q) throw Object.assign(new Error('Write a question first'), { status: 400 });
    const prior = chatPath ? this.chat(chatPath).messages.slice(-8) : [];
    const history = prior.length ? `Conversation so far (most recent last):\n${prior.map(m => `${m.role === 'user' ? 'User' : 'You'}: ${m.text.slice(0, 1500)}`).join('\n\n')}\n\n` : '';
    return this.instruction('ask', async ins => {
      const ctx = this.memoryContext({ lines: 25, full: 3 });
      const steps = [];
      const draft = await this.call(ins, 'lead', 'ask', 'You are the lead analyst. Answer the user using their journal. Keep the conversation going: refer to earlier messages when the question follows up on them.', `${ctx}\n\n${history}Question: ${q}`);
      steps.push(draft);
      let answer = draft.text, author = draft.model;
      if (this.roleOn('reviewer')) {
        const rv = await this.call(ins, 'reviewer', 'review', 'You are the second opinion. Check the draft answer against the journal data for errors, unsupported claims or missing risks. Reply ONLY with JSON: {"agree": true|false, "issues": ["..."]}',
          `${ctx}\n\nQuestion: ${q}\n\nDraft answer:\n${draft.text}`, { maxTokens: 600 });
        steps.push(rv);
        let verdict; try { verdict = parseJSON(rv.text); } catch { verdict = { agree: true, issues: [] }; }
        if (verdict.agree === false && verdict.issues?.length) {
          const rev = await this.call(ins, 'lead', 'revise', 'You are the lead analyst. Revise your answer to address the reviewer\'s issues. Output only the final answer.',
            `${ctx}\n\nQuestion: ${q}\n\nYour draft:\n${draft.text}\n\nReviewer issues:\n- ${verdict.issues.join('\n- ')}`);
          steps.push(rev); answer = rev.text; author = rev.model;
        }
      }
      this.note(`ask (${this.config.mode}) · ${q.slice(0, 80)}`);
      const chat = this.saveChatTurn(chatPath || null, q, answer, author);
      return { answer, mode: this.config.mode, steps, chat };
    });
  }

  /* ---------- analyse the journal ---------- */
  analyse() {
    return this.instruction('analyse', async ins => {
      const ctx = this.memoryContext({ lines: 40, full: 6 }); // the memory already holds every lesson and the profile
      const rules = this.rules();
      const stratSpec = `"strategy": {"name": "short name", "assets": ["BTC-USD"], "risk_per_trade_pct": 1, "hours_utc": "07:00-17:00", "rules": ["..."]}`;
      const steps = [];
      let lead, psych = { patterns: [], rules: [] }, review = null;
      if (this.config.mode === 'solo') {
        const r = await this.call(ins, 'lead', 'analyse', `Analyse the journal: performance, psychology and one strategy to paper trade. Reply ONLY with JSON: {"summary": "...", "strengths": ["..."], "weaknesses": ["..."], "psychology": {"patterns": ["..."], "rules": ["..."]}, ${stratSpec}}. Assets use Coinbase symbols like BTC-USD.`, ctx, { maxTokens: 2000 });
        steps.push(r); lead = parseJSON(r.text); psych = lead.psychology || psych;
      } else {
        const shots = this.journalImages(4);
        const r = await this.call(ins, 'lead', 'analyse', `You are the lead analyst. Find what wins and what loses in this journal and propose one strategy to paper trade.${shots.length ? ` You also get the user's chart screenshots of their ${shots.length} most recent trades with one; use what you see (entries, levels, timing).` : ''} Reply ONLY with JSON: {"summary": "...", "strengths": ["..."], "weaknesses": ["..."], ${stratSpec}}. Assets use Coinbase symbols like BTC-USD.`, ctx, { maxTokens: 2000, images: shots.map(x => x.dataUrl) });
        steps.push(r); lead = parseJSON(r.text);
        if (this.roleOn('psychology')) {
          const p = await this.call(ins, 'psychology', 'psychology', 'You are the psychology coach. From the emotion, psychology and went-wrong notes, find behaviour patterns and turn them into concrete rules. Reply ONLY with JSON: {"patterns": ["..."], "rules": ["..."]}', ctx, { maxTokens: 1000 });
          steps.push(p); try { psych = parseJSON(p.text); } catch { psych = { patterns: [p.text.slice(0, 500)], rules: [] }; }
        }
        if (this.roleOn('reviewer')) {
          const v = await this.call(ins, 'reviewer', 'review', 'You are the second opinion. Check this analysis and strategy against the journal. Reply ONLY with JSON: {"agree": true|false, "issues": ["..."]}', `${ctx}\n\nAnalysis:\n${JSON.stringify({ lead, psych })}`, { maxTokens: 700 });
          steps.push(v); try { review = parseJSON(v.text); } catch { review = null; }
        }
      }
      const day = new Date().toISOString().slice(0, 10);
      const list = a => (Array.isArray(a) && a.length ? a.map(x => `- ${x}`).join('\n') : '- (none)');
      const insight = V.uniquePath(this.vault, `Insights/${day} ${this.config.mode === 'team' ? 'Team' : 'Solo'} analysis.md`);
      this.writeModelNote(insight, { date: day, mode: this.config.mode, models: [...new Set(steps.map(s => s.model))], tags: ['insight'] },
        `# Journal analysis\n\n${lead.summary || ''}\n\n## Strengths\n${list(lead.strengths)}\n\n## Weaknesses\n${list(lead.weaknesses)}\n\n## Psychology patterns\n${list(psych.patterns)}\n\n## Suggested rules\n${list(psych.rules)}\n` +
        (review ? `\n## Second opinion (${steps.find(s => s.role === 'reviewer')?.model})\n${review.agree ? 'Agrees.' : 'Disagrees.'}\n${list(review.issues)}\n` : ''));
      let strategyPath = null;
      const s = lead.strategy;
      if (s && s.name) {
        const assets = [].concat(s.assets || []).map(a => String(a).toUpperCase()).filter(validAsset);
        const maxRisk = Number(rules.max_risk_per_trade_pct) || 2;
        strategyPath = V.uniquePath(this.vault, `Strategies/${V.safeName(s.name)} (draft).md`);
        this.writeModelNote(strategyPath, {
          name: `${V.safeName(s.name)} (draft)`, status: 'stopped', draft: true, assets: assets.length ? assets : ['BTC-USD'], timeframe: '1h',
          risk_per_trade_pct: Math.min(Math.max(Number(s.risk_per_trade_pct) || 1, 0.1), maxRisk),
          hours_utc: /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(s.hours_utc || '') ? s.hours_utc : '00:00-23:59', interval_min: 60,
        }, `# ${s.name}\n\nDrafted by the ${this.config.mode === 'team' ? 'team' : 'model'} from [[${path.basename(insight, '.md')}]]. Review it, then remove "(draft)" and start it.\n\n## Rules\n${list(s.rules)}\n`);
      }
      this.note(`analysis (${this.config.mode}) · wrote [[${path.basename(insight, '.md')}]]`);
      return { insight, strategy: strategyPath, review, steps, mode: this.config.mode };
    });
  }

  /* ---------- one trading decision for a strategy ---------- */
  async decide(name, { manual = false } = {}) {
    if (this.locks.has(name)) throw Object.assign(new Error('A decision is already running for this strategy'), { status: 409 });
    this.locks.add(name);
    try {
      const s = this.strategy(name);
      const rules = this.rules();
      const live = this.liveOf(name);
      const acc = live ? live.account : this.account(name);
      if (!s.assets.length) throw new Error('Strategy has no assets');
      const prices = {}, charts = {}, trend = {};
      for (const a of s.assets) {
        prices[a] = live ? (await K.ticker(a)).mid : await getPrice(a); charts[a] = candleSummary(await getCandles(a, 48));
        if (s.trend_filter === true) { try { const t = dailyTrend(await getDailyCandles(a, 60), prices[a]); if (t) trend[a] = t; } catch { /* no daily data: Brake can't judge the trend */ } }
      }
      let readings = null; // daily strategies: the rule numbers, computed by code
      if (s.timeframe === '1d') { try { const d = {}; for (const a of new Set(['BTC-USD', ...s.assets])) d[a] = await getDailyCandles(a, 300); readings = s.rules_engine === 'trend-rider' ? trendReadings(d) : s.rules_engine === 'pullback' ? pullbackReadings(d) : readingsText(dailyReadings(d)); } catch { /* no daily data */ } }
      T.trackExcursion(acc, prices);
      if (live) { const rs = L.liveRiskState(live, prices, rules); if (rs) await this.handleLiveRisk(s, live, rs); }
      else for (const ev of T.riskTick(acc, prices, rules)) this.handleRiskEvent(s, ev);
      if (acc.paused || this.strategy(name).status === 'stopped' && !manual) { this.save(); return { action: 'skip', reason: acc.paused?.reason || 'stopped' }; }

      return await this.instruction('trade', async ins => {
        const steps = [];
        const market = s.assets.map(a => `## ${a} price ${prices[a]}${marketName(a) !== a ? ` · ${marketName(a)}` : ''}\n${charts[a]}`).join('\n\n');
        const positions = Object.values(acc.positions).map(p => `${p.asset} ${p.side} qty ${px(p.qty)} entry ${px(p.entry)} stop ${p.stop} tp ${p.takeProfit}`).join('\n') || 'none';
        const where = live ? 'REAL-MONEY (Kraken spot: long only, no shorting, no leverage)' : 'paper';
        const ctxParts = [`Strategy note [[${s.name}]]:\n${s.body}`, `Strategy settings: assets ${s.assets.join(', ')}, hours ${s.hours_utc || 'any'} UTC, max risk ${Math.min(Number(s.risk_per_trade_pct) || 1, Number(rules.max_risk_per_trade_pct) || 2)}% per trade.`,
          `Open ${where} positions: ${positions}`, `${live ? 'Real allocation' : 'Paper'} equity ${T.equity(acc, prices).toFixed(2)} (start ${acc.startBalance}). Current UTC time ${new Date().toISOString()}.`];
        const heads = this.news.relevant(s.assets, 6 * 3600000, 8);
        if (heads.length) ctxParts.push(`Latest news about these assets (newest first; check timing against the candles, headlines can be stale or wrong):\n${heads.map(h => `- ${new Date(h.time).toISOString().slice(5, 16)} ${h.source}: ${h.title}`).join('\n')}`);
        const shocks = this.news.recentShocks(s.assets, 3 * 3600000);
        if (shocks.length) ctxParts.push(`Price shocks in the last 3h: ${shocks.map(x => `${x.asset} ${x.movePct > 0 ? '+' : ''}${x.movePct}% in ${x.mins || 3} min, volume ${x.volX}x at ${new Date(x.t).toISOString().slice(11, 16)} UTC`).join('; ')}.`);
        if (Object.keys(trend).length) ctxParts.push(`Daily trend (Brake blocks longs where it says "against"): ${Object.entries(trend).map(([a, t]) => `${a} ${t.ok ? 'with the trend' : 'against the trend'} (20-day avg ${t.s20}, 50-day ${t.s50})`).join('; ')}.`);
        if (readings) ctxParts.push(`Daily readings for this daily strategy (last completed day, computed by code with the strategy's own formulas; a "RULES SIGNAL" or "TRENDING" means every entry rule is met, you still check the news):\n${readings}`);
        const lessons = this.lessonsText(s.name, 6);
        if (lessons) ctxParts.push(`Lessons from this strategy's previous trades, written after each one closed. Apply them:\n${lessons}`);
        if (live) ctxParts.push('This strategy trades REAL money on Kraken: only "long" opens are possible. Prefer "hold" when the setup is not clean.');
        if (this.roleOn('charts')) {
          const c = await this.call(ins, 'charts', 'chart', 'You read charts. From these candles give trend, support, resistance and whether a setup matching the strategy is forming. Reply ONLY with JSON: {"assets": {"BTC-USD": {"trend": "up|down|range", "support": 0, "resistance": 0, "setup": "..."}}}', market, { maxTokens: 700 });
          steps.push(c); ctxParts.push(`Chart reading (${c.model}):\n${c.text}`);
        }
        for (const role of ['context', 'sentiment']) {
          if (this.roleOn(role) && this.config.webSearch) {
            const r = await this.call(ins, role, role, role === 'context' ? 'Summarise macro and news that matter for these assets in the next hours, in 3 bullets.' : 'Summarise current social and news sentiment for these assets in 3 bullets, and flag unusual spikes.', `Assets: ${s.assets.join(', ')}`, { maxTokens: 400, web: true });
            steps.push(r); ctxParts.push(`${role === 'context' ? 'Market context' : 'Sentiment'} (${r.model}):\n${r.text}`);
          }
        }
        const lead = await this.call(ins, 'lead', 'propose', `You are the trader for this strategy, which was built from the user's journal. Follow its rules strictly. Decide ONE action. Reply ONLY with JSON:
{"action": "open"|"close"|"hold", "asset": "BTC-USD", "side": "long"|"short", "stop": 0, "take_profit": 0, "risk_pct": 1, "thesis": "...", "links": ["journal note names that support this"]}
For "hold" only "action" and "thesis" are needed. For "close" give the asset.`, `${ctxParts.join('\n\n')}\n\n${market}\n\nUser journal memory:\n${this.memoryContext({ lines: 10, full: 2 })}`, { maxTokens: 900 });
        steps.push(lead);
        let p;
        try { p = parseJSON(lead.text); } catch (e) { p = { action: 'hold', thesis: `Unreadable proposal: ${e.message}` }; }
        p.asset = p.asset ? String(p.asset).toUpperCase() : s.assets[0];
        let reviewerAgreed, reviewReason = '';
        if (p.action !== 'hold' && this.roleOn('reviewer')) {
          const rv = await this.call(ins, 'reviewer', 'review', 'You are the second opinion on a paper trade. Check it against the strategy rules, the chart and the journal lessons. Reply ONLY with JSON: {"agree": true|false, "reason": "..."}', `${ctxParts.join('\n\n')}\n\nProposal from ${lead.model}:\n${JSON.stringify(p)}`, { maxTokens: 400 });
          steps.push(rv);
          try { const v = parseJSON(rv.text); reviewerAgreed = v.agree === true; reviewReason = String(v.reason || ''); } catch { reviewerAgreed = false; reviewReason = 'Unreadable review'; }
        }
        const price = prices[p.asset];
        let verdict = (p.action === 'open' && typeof price !== 'number')
          ? { ok: false, reasons: [`${p.asset} is not in the strategy`], offStrategy: true }
          : T.brake(p, { strategy: s, rules, acc, price, mode: this.config.mode, reviewerAgreed, trend });
        const guard = this.shockUntil[p.asset];
        if (p.action === 'open' && verdict.ok && guard && guard.until > Date.now() && (s.on_shock !== 'allow' || guard.movePct < 0)) { // momentum strategies may act on a shock up, never buy into a crash
          verdict = { ok: false, reasons: [`Shock guard: ${p.asset} moved ${guard.movePct > 0 ? '+' : ''}${guard.movePct}% in ${guard.mins || 3} min; no new entries until ${new Date(guard.until).toISOString().slice(11, 16)} UTC`], offStrategy: false };
        }
        if (live && p.action === 'open' && verdict.ok) {
          const extra = L.liveChecks(p, await K.ticker(p.asset), rules);
          if (extra.length) verdict = { ok: false, reasons: extra, offStrategy: p.side !== 'long' };
        }
        if (p.action !== 'hold') { acc.proposals.total++; if (verdict.offStrategy) acc.proposals.offStrategy++; }
        acc.lastDecisionAt = new Date().toISOString();
        let result = { action: p.action, proposal: p, verdict, reviewerAgreed, reviewReason, steps, mode: this.config.mode, live: live ? live.mode : null };
        const ctx = () => ({ prices, trend, shocks: shocks.map(x => `${x.asset} ${x.movePct > 0 ? '+' : ''}${x.movePct}% in ${x.mins || 3} min`), headlines: heads.map(h => h.title.slice(0, 160)), lessons: lessons ? lessons.split('\n').filter(l => l.startsWith('- ')).length : 0 });
        if (p.action === 'hold') this.note(`[[${s.name}]] hold · ${String(p.thesis || '').slice(0, 100)}`);
        else if (!verdict.ok) this.note(`[[${s.name}]] ${p.action} ${p.asset} blocked · ${verdict.reasons.join('; ')}${reviewReason ? ' · reviewer: ' + reviewReason.slice(0, 80) : ''}`);
        else if (p.action === 'close') {
          const t = live ? await L.closeLive({ creds: this.creds(), live, asset: p.asset, reason: 'model close', rules }) : T.closePosition(acc, p.asset, price, 'model close', rules);
          this.recordClose(s, t); result.trade = t;
        }
        else {
          const notePath = V.uniquePath(this.vault, `Agents/${V.safeName(s.name)}/${new Date().toISOString().slice(0, 10)} ${p.asset} ${p.side}.md`);
          const meta = { notePath, thesis: String(p.thesis || ''), proposer: lead.model, reviewer: steps.find(x => x.role === 'reviewer')?.model || null };
          let pos;
          try {
            pos = live ? await L.openLive({ creds: this.creds(), live, asset: p.asset, p, rules, meta })
              : T.openPosition(acc, { asset: p.asset, side: p.side, price, stop: Number(p.stop), takeProfit: p.take_profit ? Number(p.take_profit) : null, riskPct: Number(p.risk_pct), rules, meta });
          } catch (e) {
            result.verdict = { ok: false, reasons: [e.message], offStrategy: false };
            this.note(`[[${s.name}]] open ${p.asset} failed · ${e.message}`); this.recordDecision(s, result, ctx()); this.save();
            return result;
          }
          if (this.roleOn('scribe')) {
            try {
              const sc = await this.call(ins, 'scribe', 'scribe', 'You are the scribe. Rewrite this trade thesis as a clean journal entry in 2-4 short sentences: setup, why now, invalidation. Plain text, no headings.', `Proposal: ${JSON.stringify(p)}\n\n${ctxParts.slice(-1)[0] || ''}`, { maxTokens: 300 });
              steps.push(sc); pos.thesis = sc.text.trim();
            } catch { /* keep the lead's own thesis */ }
          }
          this.writeTradeNote(s, pos, p, reviewReason, steps);
          this.note(`[[${s.name}]] opened ${live ? (live.mode === 'real' ? 'REAL Kraken' : 'Kraken-validated') : 'paper'} ${p.side} ${p.asset} @ ${px(pos.entry)} stop ${pos.stop} · ${lead.model}${pos.reviewer ? ' + ' + pos.reviewer : ''}`);
          result.position = pos;
        }
        this.recordDecision(s, result, ctx());
        this.save();
        return result;
      });
    } finally { this.locks.delete(name); }
  }

  writeTradeNote(s, pos, p, reviewReason, steps, exit = null) {
    const links = [].concat(p?.links || []).map(l => `- [[${String(l).replace(/[\[\]]/g, '')}]]`).join('\n');
    this.writeModelNote(pos.notePath, {
      date: pos.openedAt.slice(0, 16).replace('T', ' '), asset: pos.asset, side: pos.side, entry: px(pos.entry), stop: pos.stop,
      take_profit: pos.takeProfit, size: px(pos.qty), exit: exit ? px(exit.exit) : null, pnl: exit ? exit.pnl : null, r: exit ? exit.r : null,
      status: exit ? 'closed' : 'open', strategy: s.name, account: pos.mode ? `kraken-${pos.mode}` : 'paper', kraken_entry: pos.entryTxid || undefined, kraken_stop: pos.stopTxid || undefined, proposer: pos.proposer, reviewer: pos.reviewer, tags: ['agent', 'paper'],
    }, `## Thesis\n${pos.thesis}\n\n## Second opinion\n${pos.reviewer ? `${pos.reviewer}: ${reviewReason || 'agreed'}` : 'Solo mode: no second opinion.'}\n\n## Sources\n${links || '- (none given)'}\n` +
      (steps ? `\n## Models involved\n${steps.map(x => `- ${x.role}: ${x.model}`).join('\n')}\n` : '') +
      (exit ? `\n## Result\nClosed by ${exit.reason} at ${px(exit.exit)}: ${exit.pnl >= 0 ? '+' : ''}${exit.pnl} USD (${exit.r}R).\n` : ''));
  }

  recordClose(s, t) {
    if (!t) return;
    if (t.notePath) {
      try {
        const n = V.readNote(this.vault, t.notePath);
        this.writeModelNote(t.notePath, { ...n.data, exit: px(t.exit), pnl: t.pnl, r: t.r, status: 'closed' },
          n.body + `\n## Result\nClosed by ${t.reason} at ${px(t.exit)}: ${t.pnl >= 0 ? '+' : ''}${t.pnl} USD (${t.r}R).\n`);
      } catch { /* note was moved or deleted by the user */ }
    }
    this.note(`[[${s.name}]] closed ${t.asset} by ${t.reason} · ${t.pnl >= 0 ? '+' : ''}${t.pnl} USD (${t.r}R)`);
    this.learn(s, t);
  }

  /* ---------- news & shocks: polled every 30 s by the server (or the web app's tab) ---------- */
  watchedAssets() {
    const running = this.strategies().filter(s => s.status === 'running' || this.liveOf(s.name)).flatMap(s => s.assets);
    return [...new Set([...(this.config.news.watch || []), ...running])];
  }
  addNews(item, source = 'webhook') {
    const title = String(item?.title || item?.text || '').trim();
    if (!title) throw Object.assign(new Error('A news item needs a title or text'), { status: 400 });
    const fresh = this.news.ingest([{ id: `${source}:${item.id || Date.now() + ':' + title.slice(0, 40)}`, time: Date.parse(item.time) || Date.now(), title: title.slice(0, 400), url: String(item.url || ''), source: String(item.source || source).slice(0, 60), tags: [].concat(item.coins || item.coin || []) }]);
    for (const n of fresh) this.recordNews(n);
    return fresh[0] || null;
  }
  recordNews(n) {
    const watch = new Set(this.watchedAssets().map(baseOf));
    if (!n.coins.some(c => watch.has(c))) return;
    V.appendLog(this.vault, `news · ${n.source} · ${n.coins.join(', ')} · ${n.title.slice(0, 160)}`);
  }
  async newsTick(now = Date.now()) {
    const due = (k, ms) => !this.newsAt[k] || now - this.newsAt[k] >= ms;
    const cfg = this.config.news, jobs = [];
    if (cfg.tree && due('tree', 25000)) { this.newsAt.tree = now; jobs.push(this.news.poll('Tree of Alpha', () => NEWS.tree())); }
    if (cfg.rss && !globalThis.KAIROS_WEB && due('rss', 120000)) { this.newsAt.rss = now; for (const u of DEFAULT_RSS) jobs.push(this.news.poll(new URL(u).hostname, () => NEWS.rss(u))); }
    if (cfg.x && this.config.xBearer && !globalThis.KAIROS_WEB && due('x', 60000)) { this.newsAt.x = now; jobs.push(this.news.poll('X API', () => NEWS.x(this.config.xBearer, cfg.xQuery))); }
    if (cfg.relay && cfg.relayTopic && due('relay', 25000)) { this.newsAt.relay = now; jobs.push(this.news.poll('Forwarded alerts', async () => { const items = await relayPoll(cfg.relayTopic, this.relaySince || '10m', process.env.KAIROS_RELAY || undefined); if (items.length) this.relaySince = items.at(-1).relayId; return items; })); }
    for (const fresh of await Promise.all(jobs)) for (const n of fresh) this.recordNews(n);
    // price alerts you set in Argus
    const fired = [];
    for (const al of (cfg.alerts || []).filter(a => !a.firedAt)) {
      let px; try { px = await getPrice(al.asset); } catch { continue; }
      if (al.op === 'above' ? px >= al.price : px <= al.price) {
        al.firedAt = new Date(now).toISOString(); al.firedPrice = px; fired.push(al);
        this.note(`ALERT ${al.asset} ${al.op} ${al.price} · now ${px}${al.note ? ' · ' + al.note : ''}`);
      }
    }
    if (fired.length) { this.firedAlerts = [...fired.map(a => ({ ...a, t: now })), ...(this.firedAlerts || [])].slice(0, 30); this.setConfig({ ...this.config, news: { ...cfg, alerts: [...cfg.alerts] } }); }
    // shocks on every watched asset
    const rules = this.rules(), triggered = [];
    for (const asset of this.watchedAssets()) {
      let c; try { c = await getCandles1m(asset, 61); } catch { continue; }
      const sh = detectShock(asset, c, { majorPct: Number(rules.shock_major_pct) || 1.2, memePct: Number(rules.shock_meme_pct) || 3 });
      if (!sh?.shock) continue;
      const prev = this.news.shocks.find(x => x.asset === asset);
      if (prev && sh.t - prev.t < 10 * 60000) continue; // one alert per move
      this.news.shocks.unshift(sh); this.news.shocks.length = Math.min(this.news.shocks.length, 100);
      this.shockUntil[asset] = { until: now + (Number(rules.shock_guard_min) || 15) * 60000, movePct: sh.movePct, mins: sh.mins };
      const heads = this.news.relevant([asset], 30 * 60000, 2).map(h => h.title.slice(0, 90));
      this.note(`SHOCK ${asset} ${sh.movePct > 0 ? '+' : ''}${sh.movePct}% in ${sh.mins} min (volume ${sh.volX}x)${heads.length ? ' · news: ' + heads.join(' | ') : ' · no headline yet'}`);
      triggered.push(sh);
    }
    // react now instead of waiting for each strategy's interval
    const out = [];
    if (triggered.length && this.config.apiKey) {
      const hit = new Set(triggered.map(x => x.asset));
      for (const s of this.strategies().filter(x => (x.status === 'running' || this.liveOf(x.name)) && x.assets.some(a => hit.has(a)))) {
        if (this.locks.has(s.name)) continue;
        try { out.push({ name: s.name, ...(await this.decide(s.name)) }); } catch (e) { this.note(`[[${s.name}]] shock decision failed · ${e.message}`); }
      }
    }
    return { shocks: triggered, decisions: out };
  }

  /** Keep what each decision saw, proposed and why, so the app can show how the AI decided. */
  recordDecision(s, r, context) {
    const list = ((this.state.decisions ||= {})[s.name] ||= []).filter(d => !d.example), p = r.proposal || {};
    list.unshift({ at: new Date().toISOString(), mode: r.mode, live: r.live, action: p.action, asset: p.asset, side: p.side || null, stop: p.stop ?? null, takeProfit: p.take_profit ?? null, riskPct: p.risk_pct ?? null,
      thesis: String(p.thesis || '').slice(0, 1500), outcome: p.action === 'hold' ? 'hold' : !r.verdict.ok ? 'blocked' : p.action === 'close' ? 'closed' : 'opened',
      reasons: r.verdict.reasons || [], reviewerAgreed: r.reviewerAgreed ?? null, reviewReason: String(r.reviewReason || '').slice(0, 600),
      entry: r.position?.entry ?? null, pnl: r.trade?.pnl ?? null, context,
      steps: (r.steps || []).map(x => ({ role: x.role, model: x.model, text: String(x.text || '').slice(0, 4000) })) });
    this.state.decisions[s.name] = list.slice(0, 60);
  }

  /* ---------- learning loop: every closed trade leaves a lesson the next decisions read ---------- */
  lessonsPath(name) { return `Lessons/${V.safeName(name)}.md`; }
  /** Deterministic lessons from what actually happened; no model needed. */
  factLessons(t) {
    const out = [], r = +t.r || 0, mfe = +(t.mfeR ?? Math.max(r, 0)).toFixed(2), mae = +(t.maeR ?? Math.min(r, 0)).toFixed(2);
    const hours = Math.max(0, (Date.parse(t.closedAt) - Date.parse(t.openedAt)) / 3600000);
    const feeShare = t.riskUsd > 0 ? (t.fees || 0) / t.riskUsd : 0;
    if (r < 0 && mfe >= 0.4) out.push(`It was +${mfe}R in favour before failing: take part of the position at +1R, or tighten the stop once +1R is reached.`);
    if (r < 0 && mfe < 0.15) out.push(`It never really went in favour (best +${mfe}R): treat this setup as a likely false breakout and demand stronger confirmation (volume above average, a second close outside).`);
    if (r < 0 && hours < 3) out.push(`Stopped within ${hours.toFixed(1)}h: the stop may be too tight for current volatility.`);
    if (r > 0 && mae <= -0.6) out.push(`Won, but went ${mae}R against first: the stop was nearly hit, so enter closer to the level or wait for a retest.`);
    if (r > 0 && /take profit/.test(t.reason)) out.push(`Target reached in ${hours.toFixed(1)}h: the 2R target fits this kind of move.`);
    if (feeShare >= 0.2) out.push(`Fees took ${Math.round(feeShare * 100)}% of the planned risk: prefer targets of 2.5R or more, and fewer, larger moves.`);
    if (/drawdown|daily loss/.test(t.reason)) out.push(`Closed by Brake (${t.reason}): the strategy was trading through a losing streak.`);
    if (!out.length) out.push(r > 0 ? 'Worked as planned.' : 'Lost within plan: the stop did its job.');
    return { out, mfe, mae, hours, feeShare };
  }
  learn(s, t) {
    if (!t) return;
    const rel = this.lessonsPath(s.name);
    const f = this.factLessons(t);
    let cur; try { cur = V.readNote(this.vault, rel); } catch { cur = { data: { strategy: s.name, tags: ['lessons'] }, body: `# Lessons · ${s.name}\n\nWritten automatically after every closed trade. The agents read the latest ones before each decision.\n` }; }
    const title = `${String(t.closedAt).slice(0, 10)} ${t.asset} ${t.side} · ${t.r >= 0 ? '+' : ''}${t.r}R · ${t.reason}`;
    const entry = `\n## ${title}\n- Result: ${t.pnl >= 0 ? '+' : ''}${t.pnl} USD (${t.r}R), held ${f.hours.toFixed(1)}h, best +${f.mfe}R / worst ${f.mae}R, fees ${(t.fees || 0).toFixed(2)} USD.\n${t.thesis ? `- Thesis: ${String(t.thesis).replace(/\n+/g, ' ').slice(0, 300)}\n` : ''}${f.out.map(x => `- Lesson: ${x}`).join('\n')}\n`;
    this.writeModelNote(rel, cur.data, cur.body.trimEnd() + '\n' + entry);
    const p = this.reflect(s, t, title, f).catch(() => {});
    (this.pendingLessons ||= new Set()).add(p); p.finally(() => this.pendingLessons.delete(p));
  }
  /** The model's own post-mortem, appended to the same entry. Needs the user's key; skipped otherwise. */
  async reflect(s, t, title, f) {
    let ins; try { ins = await openInstruction(this.config, 'trade'); } catch { return; }
    try {
      const role = this.roleOn('reviewer') ? 'reviewer' : 'lead';
      const r = await this.call(ins, role, 'reflect', 'You review a closed paper trade for the user\'s strategy. Say why it won or lost in 1-2 sentences, then give ONE concrete rule to apply next time. Reply ONLY with JSON: {"why": "...", "next_time": "..."}',
        `Strategy [[${s.name}]]:\n${s.body.slice(0, 1200)}\n\nTrade: ${t.side} ${t.asset} entry ${t.entry} stop ${t.stop} target ${t.takeProfit} exit ${t.exit} by ${t.reason}; result ${t.pnl} USD (${t.r}R); held ${f.hours.toFixed(1)}h; best +${f.mfe}R, worst ${f.mae}R; fees ${(t.fees || 0).toFixed(2)} USD.\nThesis at entry: ${t.thesis || '(none)'}`, { maxTokens: 400 });
      let v; try { v = parseJSON(r.text); } catch { v = { why: r.text.slice(0, 300), next_time: '' }; }
      const rel = this.lessonsPath(s.name), cur = V.readNote(this.vault, rel);
      const add = `- Why (${r.model}): ${String(v.why || '').replace(/\n+/g, ' ')}\n${v.next_time ? `- Next time (${r.model}): ${String(v.next_time).replace(/\n+/g, ' ')}\n` : ''}`;
      const at = cur.body.lastIndexOf(`## ${title}`);
      if (at < 0) return;
      const end = cur.body.indexOf('\n## ', at + 3);
      const body = end < 0 ? cur.body.trimEnd() + '\n' + add : cur.body.slice(0, end).trimEnd() + '\n' + add + cur.body.slice(end);
      this.writeModelNote(rel, cur.data, body);
    } finally { await closeInstruction(this.config, ins); }
  }
  /** The latest lesson entries, as text for prompts and as items for the UI. */
  lessons(name, n = 8) {
    let body; try { body = V.readNote(this.vault, this.lessonsPath(name)).body; } catch { return []; }
    return body.split(/\n(?=## )/).filter(b => b.startsWith('## ')).slice(-n).map(b => {
      const [head, ...lines] = b.split('\n');
      return { title: head.slice(3).trim(), lines: lines.filter(l => l.startsWith('- ')).map(l => l.slice(2)) };
    });
  }
  lessonsText(name, n = 6) {
    return this.lessons(name, n).map(e => `### ${e.title}\n${e.lines.filter(l => !l.startsWith('Thesis')).map(l => `- ${l}`).join('\n')}`).join('\n').slice(-3500);
  }

  handleRiskEvent(s, ev) {
    if (ev.type === 'closed') this.recordClose(s, ev.trade);
    if (ev.type === 'paused') this.note(`[[${s.name}]] paused until tomorrow · ${ev.reason}`);
    if (ev.type === 'resumed') this.note(`[[${s.name}]] resumed`);
    if (ev.type === 'stop') { this.setStrategyStatus(s.name, 'stopped'); this.note(`[[${s.name}]] stopped by Brake · ${ev.reason}`); }
  }

  /* ---------- scheduler: exits every tick, decisions on each strategy's interval ---------- */
  /** The paper tracks in the example journal (Dip buyer, Trend rider, Pullback): run their rules on every newly closed day. */
  async trackTick(now = Date.now()) {
    const tracks = [
      ['track', 'Dip buyer', stepTrack, trackDecision, trackJournalEntry],
      ['trend', 'Trend rider', stepTrend, trendDecision, trendJournalEntry],
      ['pullback', 'Pullback', stepPullback, pullbackDecision, pullbackJournalEntry],
    ].filter(([k]) => this.state[k]);
    if (!tracks.length || this.state.examples !== 'seeded' || this.trackBusy) return [];
    const lastDone = Math.floor(now / DAY) * DAY - DAY; // the last daily candle that has closed
    if (now - (lastDone + DAY) < 10 * 60000) return []; // give the exchange 10 minutes to finalise it
    const from = Math.min(...tracks.map(([k]) => this.state[k].lastT));
    if (from >= lastDone || (this.trackTried && now - this.trackTried < 30 * 60000)) return [];
    this.trackBusy = true; this.trackTried = now;
    try {
      const daily = {}, longGap = now - from > 90 * DAY; // after a long gap, fetch enough history for the 200-day average too
      for (const a of DIP_ASSETS) {
        try { daily[a] = (longGap ? await getDailyRange(a, from - 260 * DAY) : await getDailyCandles(a, 300, { fresh: true, oneExchange: true })).filter(c => c.t <= lastDone); } catch { /* coin without data today */ }
      }
      if (this.state.pullback) for (const a of PULLBACK_ASSETS) { // Nasdaq 100 and gold: Hyperliquid's own daily candles
        try { daily[a] = (longGap ? await getDailyRange(a, from - 320 * DAY) : await getDailyCandles(a, 400, { fresh: true })).filter(c => c.t <= lastDone); } catch { /* market without data today */ }
      }
      if (!daily['BTC-USD']?.some(c => c.t === lastDone)) return []; // the exchange has not published yesterday's candle yet
      const have = new Set(V.listJournal(this.vault).map(t => `${String(t.date).slice(0, 10)}|${t.asset}|${t.strategy}`)), added = [];
      for (const [key, name, step, decide, entry] of tracks) {
        const days = [], { trades } = step(this.state[key], daily, lastDone, d => days.push(decide(d)));
        const dec = (this.state.decisions ||= {})[name] ||= [];
        dec.unshift(...days.reverse()); dec.length = Math.min(dec.length, 60);
        for (const t of trades) {
          const e = entry(t, now - (t.ctx.signalT || t.t) < 3 * DAY ? this.news.relevant([t.asset], 2 * DAY, 3).map(h => h.title.slice(0, 120)) : []);
          if (have.has(`${e.date.slice(0, 10)}|${e.asset}|${e.strategy}`)) continue; // already written before a crash
          added.push(V.createJournalTrade(this.vault, e));
        }
        if (trades.length) this.note(`${name} paper track: ${trades.length} trade${trades.length > 1 ? 's' : ''} closed up to ${new Date(lastDone).toISOString().slice(0, 10)}`);
      }
      this.save();
      return added;
    } finally { this.trackBusy = false; }
  }

  async tick(now = new Date()) {
    const out = [];
    try { await this.trackTick(+now); } catch { /* the track waits for the next tick */ }
    if (!this.lastLearn || +now - this.lastLearn > 5 * 60000) { this.lastLearn = +now; this.learnJournal().catch(() => {}); }
    const watched = this.strategies().filter(x => x.status === 'running' || this.liveOf(x.name) || Object.keys(this.state.accounts[x.name]?.positions || {}).length);
    for (const s of watched) {
      try {
        const live = this.liveOf(s.name), rules = this.rules();
        const acc = live ? live.account : this.account(s.name);
        const prices = {};
        for (const a of new Set([...s.assets, ...Object.keys(acc.positions)])) prices[a] = live ? (await K.ticker(a)).bid : await getPrice(a);
        T.trackExcursion(acc, prices);
        if (live) {
          for (const t of await L.syncLive({ creds: this.creds(), live, rules, prices })) this.recordClose(s, t);
          const rs = L.liveRiskState(live, prices, rules, now); if (rs) await this.handleLiveRisk(s, live, rs);
        } else {
          for (const t of T.checkExits(acc, prices, rules, now)) this.recordClose(s, t);
          for (const ev of T.riskTick(acc, prices, rules, now)) this.handleRiskEvent(s, ev);
        }
        this.save();
        const due = !acc.lastDecisionAt || now - Date.parse(acc.lastDecisionAt) >= (Number(s.interval_min) || 60) * 60000;
        if (s.status === 'running' && due && !acc.paused && !this.locks.has(s.name) && this.strategy(s.name).status === 'running') out.push({ name: s.name, ...(await this.decide(s.name)) });
      } catch (e) {
        if (e.code === 'NEED_KEY') { this.setStrategyStatus(s.name, 'stopped'); this.note(`[[${s.name}]] stopped · ${e.message}`); }
        else this.note(`[[${s.name}]] error · ${e.message}`);
        out.push({ name: s.name, error: e.message });
      }
    }
    return out;
  }

  start(name) {
    if (!this.config.apiKey) throw Object.assign(new Error('Paper trading runs on its own schedule, so it needs your own AI key (Team settings).'), { status: 402, code: 'NEED_KEY' });
    const s = this.strategy(name);
    if (s.draft) throw Object.assign(new Error('This strategy is still a draft. Review it in Obsidian, set draft: false, then start it.'), { status: 400 });
    this.account(name); this.setStrategyStatus(name, 'running'); this.save();
    this.note(`[[${name}]] started on paper (${this.config.mode} mode)`);
  }
  stop(name) {
    this.strategy(name); this.setStrategyStatus(name, 'stopped');
    this.note(`[[${name}]] stopped by you`);
  }
  async handleLiveRisk(s, live, rs) {
    for (const a of Object.keys(live.account.positions)) this.recordClose(s, await L.closeLive({ creds: this.creds(), live, asset: a, reason: rs.action === 'stop' ? 'live max drawdown' : 'live daily loss limit', rules: this.rules() }));
    if (rs.action === 'stop') { live.enabled = false; live.stoppedReason = rs.reason; this.setStrategyStatus(s.name, 'stopped'); this.note(`[[${s.name}]] REAL MONEY STOPPED by Brake · ${rs.reason} · back to paper`); }
    else this.note(`[[${s.name}]] real money paused until tomorrow · ${rs.reason}`);
    this.save();
  }

  async setKraken({ key, secret }) {
    if (globalThis.KAIROS_WEB) throw Object.assign(new Error('Real money runs only in the desktop app, so your Kraken key never sits in a web page.'), { status: 400 });
    key = String(key || '').trim(); secret = String(secret || '').trim();
    if (!key || !secret) throw Object.assign(new Error('Paste both the API key and the private key'), { status: 400 });
    const creds = { key, secret };
    let check;
    try { check = await K.checkKey(creds); } catch (e) { throw Object.assign(new Error(`Kraken rejected the key: ${e.message}`), { status: 400 }); }
    if (!check.ok) throw Object.assign(new Error(check.reason), { status: 400 });
    this.config.kraken = { ...creds, checkedAt: new Date().toISOString() }; saveConfig(this.config);
    this.note('Kraken key connected (trade only, no withdrawals)');
  }
  removeKraken() {
    if (Object.values(this.state.live).some(l => l.enabled)) throw Object.assign(new Error('Send every live strategy back to paper first'), { status: 400 });
    delete this.config.kraken; saveConfig(this.config); this.note('Kraken key removed');
  }

  async enableLive(name, { mode, confirm }) {
    if (globalThis.KAIROS_WEB) throw Object.assign(new Error('Real money runs only in the desktop app. Download it from the landing page.'), { status: 400 });
    const s = this.strategy(name), promo = this.state.promotions[name];
    if (promo?.status !== 'approved') throw Object.assign(new Error('Approve the promotion first'), { status: 400 });
    if (!this.config.kraken) throw Object.assign(new Error('Connect a Kraken key in Team settings first'), { status: 400, code: 'NEED_EXCHANGE' });
    if (!this.config.apiKey) throw Object.assign(new Error('Live trading needs your own AI key (Team settings)'), { status: 402, code: 'NEED_KEY' });
    if (mode !== 'validate' && mode !== 'real') throw Object.assign(new Error('Mode must be validate or real'), { status: 400 });
    if (this.liveOf(name)?.mode === mode) throw Object.assign(new Error(`Already live in ${mode} mode`), { status: 400 });
    if (this.liveOf(name) && Object.keys(this.liveOf(name).account.positions).length) throw Object.assign(new Error('Close the open live positions before switching mode'), { status: 400 });
    if (mode === 'real' && confirm !== s.name) throw Object.assign(new Error('Type the strategy name to confirm real money'), { status: 400 });
    if (s.assets.some(isPerp)) throw Object.assign(new Error('Hyperliquid markets (-PERP) are paper-only for now: real money on HyperCore comes with Kairos on Elysium'), { status: 400, code: 'PAPER_ONLY' });
    for (const a of s.assets) await K.resolvePair(a); // every asset must exist on Kraken
    const allocationUsd = Number(promo.tierUsd) || 250;
    if (mode === 'real') {
      const bal = await K.quoteBalance(this.config.kraken, 'USD');
      if (bal < allocationUsd) throw Object.assign(new Error(`Kraken USD balance $${bal.toFixed(2)} is below the $${allocationUsd} allocation`), { status: 400 });
    }
    this.state.live[name] = L.newLive({ allocationUsd, mode, rules: this.rules() });
    this.setStrategyStatus(name, 'running'); this.save();
    this.note(`[[${name}]] ${mode === 'real' ? 'REAL MONEY ENABLED' : 'Kraken validate mode enabled'} · allocation $${allocationUsd} · ${this.config.mode} mode`);
    return this.state.live[name];
  }
  async disableLive(name) {
    const s = this.strategy(name), live = this.liveOf(name);
    if (!live) throw Object.assign(new Error('Not live'), { status: 400 });
    if (this.locks.has(name)) throw Object.assign(new Error('A decision is running; try again in a moment'), { status: 409 });
    for (const a of Object.keys(live.account.positions)) this.recordClose(s, await L.closeLive({ creds: this.creds(), live, asset: a, reason: 'back to paper by you', rules: this.rules() }));
    live.enabled = false; live.stoppedReason = 'by you'; this.save();
    this.note(`[[${name}]] back to paper by you · live positions closed`);
  }

  async closeAll(name) {
    if (this.liveOf(name)) await this.disableLive(name);
    const s = this.strategy(name), acc = this.account(name), rules = this.rules();
    for (const a of Object.keys(acc.positions)) this.recordClose(s, T.closePosition(acc, a, await getPrice(a), 'closed by you', rules));
    this.stop(name); this.save();
  }
  resetAccount(name) {
    this.strategy(name);
    if (this.locks.has(name)) throw Object.assign(new Error('A decision is running; try again in a moment'), { status: 409 });
    if (Object.keys(this.account(name).positions).length) throw Object.assign(new Error('Close the open positions first'), { status: 400 });
    if (this.liveOf(name)) throw Object.assign(new Error('Send the strategy back to paper first'), { status: 400 });
    this.state.accounts[name] = T.newAccount(this.rules()); delete this.state.promotions[name]; this.save();
    this.note(`[[${name}]] paper account reset`);
  }

  evaluation(name) { return T.evaluate(this.account(name), this.rules()); }

  promotion(name, action) {
    this.strategy(name);
    const ev = this.evaluation(name);
    const cur = this.state.promotions[name];
    if (action === 'request') {
      if (!ev.eligible) throw Object.assign(new Error('The strategy has not beaten all your marks yet'), { status: 400 });
      this.state.promotions[name] = { status: 'requested', at: new Date().toISOString(), tierUsd: Number(this.rules().first_tier_usd) || 250, evaluation: ev.checks };
    } else if (action === 'approve') {
      if (cur?.status !== 'requested') throw Object.assign(new Error('Nothing to approve'), { status: 400 });
      if (!ev.eligible) throw Object.assign(new Error('The strategy no longer meets your marks'), { status: 400 });
      this.state.promotions[name] = { ...cur, status: 'approved', approvedAt: new Date().toISOString() };
    } else if (action === 'reject') {
      if (!cur) throw Object.assign(new Error('Nothing to reject'), { status: 400 });
      this.state.promotions[name] = { ...cur, status: 'rejected', rejectedAt: new Date().toISOString() };
    } else throw Object.assign(new Error('Unknown action'), { status: 400 });
    this.save();
    this.note(`[[${name}]] promotion ${action}${action === 'approve' ? ` · $${cur.tierUsd} tier approved; go live from the strategy page` : ''}`);
    return this.state.promotions[name];
  }

  /* ---------- KAIROS holder gate ---------- */
  gateOn() { const g = this.config.gate || {}; return !!(W.isAddress(g.token) && Number(g.usdPerToken) > 0); }
  /** What the app shows: guest or signed in, the holding in tokens and dollars, and whether features are open. */
  async gateStatus({ refresh = false } = {}) {
    const g = this.config.gate || {}, s = this.state.session || null;
    if (!this.gateOn()) return { on: false, access: true, address: s?.address || null };
    if (s && (refresh || !s.checkedAt || Date.now() - s.checkedAt > 5 * 60000)) {
      try { s.balance = await (this.readBalance || W.tokenBalance)(g.rpc, g.token, s.address); s.checkedAt = Date.now(); this.save(); } catch { /* keep the last reading */ }
    }
    const usd = s ? +(s.balance * g.usdPerToken).toFixed(2) : 0;
    return { on: true, address: s?.address || null, balance: s?.balance ?? 0, usd, minUsd: g.minUsd, symbol: g.symbol, buyUrl: g.buyUrl, access: !!s && usd >= g.minUsd };
  }
  authNonce() {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    this.authNonces = (this.authNonces || []).filter(n => Date.now() - n.at < 10 * 60000).concat({ nonce, at: Date.now() });
    return { nonce, issuedAt: new Date().toISOString() };
  }
  /** Check the signature of the login message, remember the wallet, read its KAIROS. */
  async authVerify({ address, nonce, issuedAt, signature }) {
    if (!W.isAddress(address)) throw Object.assign(new Error('Invalid wallet address'), { status: 400 });
    const n = (this.authNonces || []).find(x => x.nonce === nonce);
    if (!n || Date.now() - n.at > 10 * 60000) throw Object.assign(new Error('The sign-in request expired. Try again.'), { status: 400 });
    this.authNonces = this.authNonces.filter(x => x !== n); // one use
    const signer = await (this.recoverSigner || W.recoverSigner)(this.config.gate.rpc, W.loginMessage(address, nonce, issuedAt), signature);
    if (!signer || signer !== address.toLowerCase()) throw Object.assign(new Error('The signature does not match this wallet'), { status: 401 });
    this.state.session = { address: signer, verifiedAt: new Date().toISOString(), balance: 0, checkedAt: 0 };
    this.save();
    return this.gateStatus({ refresh: true });
  }
  logout() { delete this.state.session; this.save(); return { ok: true }; }
  /** Throws for guests and for wallets under the minimum, when the gate is on. */
  async requireAccess() {
    if (!this.gateOn()) return;
    const st = await this.gateStatus();
    if (!st.address) throw Object.assign(new Error(`Guest mode: connect a wallet holding at least $${st.minUsd} of ${st.symbol} to use Kairos.`), { status: 401, code: 'NEED_WALLET' });
    if (!st.access) throw Object.assign(new Error(`This wallet holds $${st.usd} of ${st.symbol}; Kairos needs at least $${st.minUsd}.`), { status: 403, code: 'NEED_TOKENS' });
  }

  async strategyView(name) {
    const s = this.strategy(name), acc = this.account(name);
    const prices = {};
    for (const a of Object.keys(acc.positions)) { try { prices[a] = await getPrice(a); } catch { /* offline */ } }
    const { body, ...meta } = s;
    const lv = this.state.live[name] || null;
    let live = null;
    if (lv) {
      const lp = {};
      for (const a of Object.keys(lv.account.positions)) { try { lp[a] = (await K.ticker(a)).bid; } catch { /* offline */ } }
      live = { ...lv, equity: +T.equity(lv.account, lp).toFixed(2), prices: lp, metrics: T.metrics(lv.account.trades, lv.allocationUsd) };
    }
    return { ...meta, body, equity: +T.equity(acc, prices).toFixed(2), account: acc, prices, evaluation: T.evaluate(acc, this.rules()), promotion: this.state.promotions[name] || null, lessons: this.lessons(name, 10).reverse(),
      live, exchange: { connected: !!this.config.kraken }, decisions: (this.state.decisions?.[name] || []).slice(0, 30), hasKey: !!this.config.apiKey };
  }
}
