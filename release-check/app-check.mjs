import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyComposeResponse, testnetJobs } from './lib.mjs';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function args(argv) {
  const out = { testnet: false, confirmTimeoutMinutes: 90 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--testnet') out.testnet = true;
    else if (argv[i] === '--rehearse') out.rehearse = true;
    else if (argv[i].startsWith('--')) out[argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
    else throw new Error(`unexpected argument ${argv[i]}`);
  }
  for (const key of ['app', 'config', 'output', 'workDir']) if (!out[key]) throw new Error(`--${key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())} is required`);
  return out;
}

// Drive the app over --remote-debugging-pipe (fd 3 in, fd 4 out, NUL-framed JSON); the shipped NW.js flavor ignores --remote-debugging-port.
class CDP {
  constructor(child) {
    this.child = child;
    this.out = child.stdio[3];
    this.in = child.stdio[4];
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    this.session = null;
    this.buffer = '';
  }

  async open() {
    this.in.setEncoding('utf8');
    this.in.on('data', (chunk) => {
      this.buffer += chunk;
      let index;
      while ((index = this.buffer.indexOf('\0')) >= 0) {
        const frame = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(frame); } catch { continue; }
        if (message.id && this.pending.has(message.id)) {
          const { resolve, reject } = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
        } else for (const handler of this.handlers) handler(message).catch(() => {});
      }
    });
    this.child.once('exit', () => {
      for (const { reject } of this.pending.values()) reject(new Error('app exited'));
      this.pending.clear();
    });
    this.out.on('error', () => {});
  }

  async attach() {
    for (let attempt = 0; attempt < 120; attempt++) {
      const { targetInfos = [] } = await this.send('Target.getTargets');
      const target = targetInfos.find((item) => item.type === 'page' && /index\.html/.test(item.url));
      if (target) {
        this.session = (await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
        return target;
      }
      await sleep(500);
    }
    throw new Error('no index.html page target appeared on the remote debugging pipe');
  }

  send(method, params = {}) {
    if (this.child.exitCode !== null || this.child.signalCode) return Promise.reject(new Error('app exited'));
    const id = ++this.id;
    const frame = { id, method, params };
    if (this.session && !method.startsWith('Target.') && !method.startsWith('Browser.')) frame.sessionId = this.session;
    this.out.write(JSON.stringify(frame) + '\0');
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  onEvent(handler) { this.handlers.push(handler); }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
}

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 700);
}

async function launchApp(options) {
  fs.mkdirSync(options.workDir, { recursive: true });
  const appCopy = path.join(options.workDir, path.basename(options.app));
  await execFileAsync('ditto', ['--noqtn', options.app, appCopy], { timeout: 300_000 });
  const plist = path.join(appCopy, 'Contents/Info.plist');
  let executable = 'nwjs';
  try { executable = (await execFileAsync('plutil', ['-extract', 'CFBundleExecutable', 'raw', plist])).stdout.trim(); } catch {}
  const logFile = path.join(options.workDir, 'app.log');
  const log = fs.openSync(logFile, 'w');
  const profile = path.join(options.workDir, 'profile');
  // Keep timers at full rate when the window is hidden (screen locked, minimized); NW.js 0.121 throttles them to 1 s and the 1200 ms dialog wait misses.
  const awake = ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
  const child = spawn(path.join(appCopy, 'Contents/MacOS', executable), ['--remote-debugging-pipe', `--user-data-dir=${profile}`, ...awake], { stdio: ['ignore', log, log, 'pipe', 'pipe'] });
  fs.writeFileSync(path.join(options.workDir, 'app.pid'), `${child.pid}\n`);
  try {
    const cdp = new CDP(child);
    await cdp.open();
    await cdp.attach();
    return { child, cdp, appCopy, log, logFile, stopped: false };
  } catch (error) {
    if (child.exitCode === null) { try { process.kill(child.pid, 'SIGTERM'); } catch {} }
    await sleep(500);
    if (child.exitCode === null) { try { process.kill(child.pid, 'SIGKILL'); } catch {} }
    fs.closeSync(log);
    throw error;
  }
}

async function stopApp(runtime) {
  runtime.stopping = true;
  let exited = runtime.child.exitCode !== null;
  runtime.child.once('exit', () => { exited = true; });
  try { await runtime.cdp.send('Browser.close'); } catch {}
  for (let i = 0; i < 20 && !exited; i++) await sleep(250);
  if (!exited) { try { process.kill(runtime.child.pid, 'SIGTERM'); } catch {} }
  for (let i = 0; i < 20 && !exited; i++) await sleep(250);
  if (!exited) { try { process.kill(runtime.child.pid, 'SIGKILL'); } catch {} }
  await sleep(250);
  try { runtime.cdp.out.destroy(); runtime.cdp.in.destroy(); } catch {}
  fs.closeSync(runtime.log);
  runtime.stopped = exited || runtime.child.killed;
}

function recorder(cdp, blockBroadcast) {
  const state = { step: 'boot', events: [], requests: new Map(), compose: [], composeSent: 0, blockedBroadcasts: [] };
  cdp.onEvent(async (message) => {
    const p = message.params || {};
    if (message.method === 'Fetch.requestPaused') {
      const body = p.request?.postData || '';
      const url = p.request?.url || '';
      const blocked = blockBroadcast && (/\/api\/send_tx|\/txs\/push|\/pushtx|sendrawtransaction|mempool\.space\/.*\/tx$|\/v2\/bitcoin\/transactions(\?|$)/i.test(url) || /"method"\s*:\s*"(?:broadcast_tx|sendrawtransaction|broadcast)"/i.test(body));
      if (blocked) {
        state.blockedBroadcasts.push({ step: state.step, url, method: p.request?.method });
        await cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
      } else await cdp.send('Fetch.continueRequest', { requestId: p.requestId });
    } else if (message.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(p.type)) {
      state.events.push({ step: state.step, kind: `console.${p.type}`, text: clean(p.args?.map((a) => a.value ?? a.description).join(' ')) });
    } else if (message.method === 'Runtime.exceptionThrown') {
      state.events.push({ step: state.step, kind: 'exception', text: clean(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text) });
    } else if (message.method === 'Log.entryAdded' && ['error', 'warning'].includes(p.entry?.level)) {
      state.events.push({ step: state.step, kind: `log.${p.entry.level}`, text: clean(p.entry.text), url: p.entry.url });
    } else if (message.method === 'Network.requestWillBeSent') {
      const request = { step: state.step, url: p.request.url, method: p.request.method };
      if (/\/compose\//.test(request.url)) request.composeIndex = ++state.composeSent;
      state.requests.set(p.requestId, request);
    } else if (message.method === 'Network.responseReceived') {
      const request = state.requests.get(p.requestId);
      if (request) Object.assign(request, { status: p.response.status, mimeType: p.response.mimeType });
    } else if (message.method === 'Network.loadingFailed') {
      const request = state.requests.get(p.requestId) || {};
      Object.assign(request, { failed: true, error: p.errorText, blockedReason: p.blockedReason });
      if (request.composeIndex) state.compose.push(request);
    } else if (message.method === 'Network.loadingFinished') {
      const request = state.requests.get(p.requestId);
      if (request && /\/compose\//.test(request.url)) {
        try {
          const body = await cdp.send('Network.getResponseBody', { requestId: p.requestId });
          request.body = body.base64Encoded ? Buffer.from(body.body, 'base64').toString() : body.body;
          try { request.json = JSON.parse(request.body); } catch {}
        } catch {}
        state.compose.push(request);
      }
    }
  });
  return state;
}

// Find the HTTP status of the request a network log entry is about (Chromium logs failed loads as console errors).
function eventStatus(state, event) {
  if (!event.url) return null;
  const match = [...state.requests.values()].reverse().find((r) => r.url === event.url && r.status);
  return match ? match.status : null;
}

function isRateLimited(state, event) {
  return event.kind === 'log.error' && (/status of 429/.test(event.text) || eventStatus(state, event) === 429);
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return 'unknown'; }
}

export function requestCounts(requests) {
  const out = {};
  for (const r of requests) {
    const bucket = r.step === 'boot' ? 'boot' : r.step.split(':')[0];
    const key = `${bucket} ${hostOf(r.url)}`;
    out[key] ??= { requests: 0, rateLimited: 0, failed: 0 };
    out[key].requests++;
    if (r.status === 429) out[key].rateLimited++;
    else if (r.failed || r.status >= 400) out[key].failed++;
  }
  return out;
}

async function enable(cdp, blockBroadcast) {
  const methods = ['Runtime.enable', 'Network.enable', 'Log.enable', 'Page.enable'];
  if (blockBroadcast) methods.push('Fetch.enable');
  await Promise.all(methods.map((method) => cdp.send(method)));
}

async function acceptLicense(cdp) {
  await sleep(3000);
  await cdp.evaluate(`(() => {
    const box = document.querySelector('#dialog-license-agreement-checkbox');
    if (box) { box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); }
    const button = document.querySelector('.dialog-license-agreement .btn-success');
    if (button) button.click();
    return !!button;
  })()`);
  await sleep(1200);
}

async function setupWatchOnly(cdp, address) {
  await cdp.evaluate(`(() => {
    try { BootstrapDialog.closeAll(); } catch {}
    ls.setItem('donateAgreementAccept', '1');
    if (!ls.getItem('wallet')) createWallet();
    addWalletAddress(1, ${JSON.stringify(address)}, 'Release Check Watch Only', 3, null);
    setWalletAddress(${JSON.stringify(address)}, true);
    return { address: FW.WALLET_ADDRESS, network: FW.WALLET_NETWORK };
  })()`);
  await sleep(6000);
}

// Judge one page or dialog step: app errors fail it; rate-limited loads alone leave it unverified.
function stepCheck(state, before, name, opened, detail) {
  const events = state.events.slice(before).filter((e) => !e.kind.includes('warning'));
  const limited = events.filter((e) => isRateLimited(state, e));
  const errors = events.filter((e) => !isRateLimited(state, e));
  if (!opened || errors.length) return { name, status: 'FAIL', detail: errors.length ? errors.map((e) => e.text).join('; ') : detail };
  if (limited.length) return { name, status: 'SKIP', detail: `not verified: ${limited.length} request(s) rate limited (429) by ${[...new Set(limited.map((e) => hostOf(e.url)))].join(', ')}` };
  return { name, status: 'PASS', detail };
}

// Close every dialog and wait until its DOM is gone; dialogs share field ids, so a new dialog's fields would load into a closing one.
async function closeDialogs(cdp, timeoutMs = 8_000) {
  await cdp.evaluate(`(() => { try { BootstrapDialog.closeAll(); } catch {} try { $('.modal').modal('hide'); } catch {} return true; })()`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.evaluate(`document.querySelectorAll('.modal, .bootstrap-dialog').length === 0`)) break;
    await sleep(200);
  }
  await cdp.evaluate(`(() => { document.querySelectorAll('.modal-backdrop').forEach((e) => e.remove()); document.body.classList.remove('modal-open'); return true; })()`);
  await sleep(200);
}

async function pageChecks(cdp, state) {
  const checks = [];
  const navigation = await cdp.evaluate(`[...document.querySelectorAll('.navbar-nav:first-of-type a[id]')].map((a) => a.id)`);
  for (const id of navigation) {
    state.step = `page:${id}`;
    const before = state.events.length;
    const result = await cdp.evaluate(`(() => { const e = document.querySelector(${JSON.stringify('#' + id)}); if (!e) return 'missing'; e.click(); return 'opened'; })()`);
    await sleep(3500);
    checks.push(stepCheck(state, before, `page ${id}`, result === 'opened', result));
  }
  const menuIds = await cdp.evaluate(`[...document.querySelectorAll('#actions-dropdown + .dropdown-menu a[id], #address-dropdown + .dropdown-menu a[id]')].map((a) => a.id)`);
  for (const id of menuIds) {
    state.step = `menu:${id}`;
    const before = state.events.length;
    const result = await cdp.evaluate(`(() => { const e = document.querySelector(${JSON.stringify('#' + id)}); if (!e) return 'missing'; e.click(); return 'opened'; })()`);
    await sleep(1200);
    const visible = await cdp.evaluate(`[...document.querySelectorAll('.modal.in, .bootstrap-dialog')].some((e) => e.offsetParent !== null || getComputedStyle(e).display !== 'none')`);
    checks.push(stepCheck(state, before, `menu ${id}`, result === 'opened' && visible, `${result}, dialog ${visible ? 'visible' : 'missing'}`));
    await closeDialogs(cdp);
  }
  const owned = await cdp.evaluate(`(() => {
    const hosts = [];
    Object.values(FW.WALLET_SERVER_INFO || {}).forEach((v) => { if (v.host) hosts.push(v.host); if (v.api_host) hosts.push(v.api_host); });
    try { hosts.push(new URL(FW.EXPLORER_API).hostname); } catch {}
    return [...new Set(hosts)];
  })()`);
  const ownedFailures = [...state.requests.values()].filter((r) => owned.includes(hostOf(r.url)) && (r.failed || r.status >= 400) && !/\/compose\//.test(r.url));
  const failedOwned = ownedFailures.filter((r) => r.status !== 429);
  const limitedOwned = ownedFailures.filter((r) => r.status === 429);
  const all = state.events.filter((e) => !e.kind.includes('warning'));
  const limited = all.filter((e) => isRateLimited(state, e));
  const errors = all.filter((e) => !isRateLimited(state, e));
  const warnings = state.events.filter((e) => e.kind.includes('warning'));
  const line = (e) => `${e.step}: ${e.kind} ${e.text}${e.url ? ` (${e.url})` : ''}`;
  checks.push({ name: 'console and uncaught errors', status: errors.length ? 'FAIL' : limited.length ? 'SKIP' : 'PASS', detail: `${errors.length} error(s), ${warnings.length} warning(s), ${limited.length} rate-limited load(s) not judged`, evidence: [...errors, ...warnings, ...limited].map(line) });
  checks.push({ name: 'app-owned requests', status: failedOwned.length ? 'FAIL' : limitedOwned.length ? 'SKIP' : 'PASS', detail: `${failedOwned.length} failed request(s), ${limitedOwned.length} rate limited (429) and not verified`, evidence: [...failedOwned, ...limitedOwned].map((r) => `${r.status || r.error} ${r.url}`) });
  checks.push({ name: 'no signing or broadcast attempt', status: state.blockedBroadcasts.length ? 'FAIL' : 'PASS', detail: `${state.blockedBroadcasts.length} blocked broadcast attempt(s)`, evidence: state.blockedBroadcasts.map((r) => `${r.step}: ${r.method} ${r.url}`) });
  return { checks };
}

const FORM_RECIPES = [
  ['send', '#action-send', [['#destination-address', 'destination'], ['#token-name-select', 'asset'], ['#amount', '1']]],
  ['multi send', '#action-send', [['@multi', ''], ['#send-list', 'multiList']]],
  ['new token issuance', '#action-asset-create', [['#token-name', 'newAsset'], ['#token-amount', '10'], ['#token-description', 'release check']]],
  ['description change', '#action-asset-description', [['#token-name', 'ownedAsset'], ['#token-description', 'release check']], { issuer: true }],
  ['supply increase', '#action-asset-supply', [['#token-name', 'ownedAsset'], ['#amount', '1']], { issuer: true }],
  ['lock', '#action-asset-lock', [['#token-name', 'ownedAsset']], { issuer: true }],
  ['transfer', '#action-asset-transfer', [['#token-name', 'ownedAsset'], ['#destination-address', 'destination']], { issuer: true }],
  ['broadcast', '#action-broadcast-message', [['#broadcast-message', 'release check']]],
  ['dispenser create', '#action-dispenser', [['#destination-address', 'watchOnly'], ['#token-name-select', 'asset'], ['#escrow-amount', '10'], ['#give-amount', '1'], ['#btc-amount', '0.0001']]],
  ['destroy', '#action-asset-destroy', [['#token-name-select', 'asset'], ['#amount', '1']]],
  ['dividend', '#action-dividend', [['#token-name', 'ownedAsset'], ['#token-name-select', 'XCP'], ['#amount', '0.001']], { issuer: true }],
];

// Wait until no jQuery request is in flight (the dialogs load their fields and lookups with jQuery).
async function settle(cdp, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.evaluate(`!window.jQuery || jQuery.active === 0`)) return true;
    await sleep(250);
  }
  return false;
}

async function waitForSelectors(cdp, selectors, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let missing = selectors;
  while (Date.now() < deadline) {
    missing = await cdp.evaluate(`${JSON.stringify(selectors)}.filter((s) => !document.querySelector(s))`);
    if (!missing.length) return [];
    await sleep(250);
  }
  return missing;
}

async function openAndFill(cdp, selector, fields, values) {
  await closeDialogs(cdp);
  await cdp.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`);
  const needed = ['#source-address', ...fields.map(([s]) => s === '@multi' ? '#send-button-multiple a' : s)];
  const missing = await waitForSelectors(cdp, needed);
  await settle(cdp);
  await sleep(500);
  for (const [selectorOrAction, key] of fields) {
    if (selectorOrAction === '@multi') {
      await cdp.evaluate(`(() => { const e = document.querySelector('#send-button-multiple a'); if (e) e.click(); return !!e; })()`);
      await waitForSelectors(cdp, ['#send-list']);
      await sleep(400);
      continue;
    }
    const value = values[key] ?? key;
    await cdp.evaluate(`(() => {
      const e = document.querySelector(${JSON.stringify(selectorOrAction)});
      if (!e) return false;
      if (e.tagName === 'SELECT' && ![...e.options].some((o) => o.value === ${JSON.stringify(value)})) e.add(new Option(${JSON.stringify(value)}, ${JSON.stringify(value)}));
      const proto = e.tagName === 'SELECT' ? HTMLSelectElement.prototype : e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, ${JSON.stringify(value)});
      for (const name of ['input', 'keyup']) e.dispatchEvent(new Event(name, { bubbles: true }));
      // Fire change once, as a user edit does; jQuery handlers also run on a native change, so a second trigger would double-fire them.
      if (window.jQuery) jQuery(e).trigger('change'); else e.dispatchEvent(new Event('change', { bubbles: true }));
      if (window.jQuery && e.tagName === 'SELECT') { try { jQuery(e).selectpicker('refresh'); } catch {} }
      return true;
    })()`);
    await sleep(300);
  }
  await settle(cdp);
  return missing;
}

// Wait for the MPMA list to validate; re-validate it as a user would when an explorer lookup was refused (429).
async function waitForMpmaValid(cdp) {
  for (let attempt = 0; attempt < 5; attempt++) {
    for (let i = 0; i < 12; i++) {
      if (await cdp.evaluate(`FW.MPMA_VALID === true`)) return true;
      await sleep(1000);
    }
    await cdp.evaluate(`(() => { try { Object.values(BootstrapDialog.dialogs || {}).filter((d) => d.getTitle && /Error/.test(String(d.getTitle()))).forEach((d) => d.close()); } catch {} jQuery('#send-list').trigger('change'); return true; })()`);
    await sleep(3000);
  }
  return false;
}

async function waitForCompose(cdp, state, marker, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const callback = await cdp.evaluate(`window.__releaseCheckCompose`);
    if (callback) return { response: callback };
    const request = state.compose.find((r) => r.composeIndex > marker);
    if (request) return { response: request.json, request };
    await sleep(250);
  }
  return {};
}

async function composeChecks(cdp, state, config, checks = []) {
  const values = {
    ...config.compose,
    watchOnly: config.watchOnly,
    ownedAsset: config.issuer?.asset,
    newAsset: `A${1000000000000000000n + BigInt(Date.now())}`,
  };
  values.multiList = `${values.destination},${values.asset},1\n${values.secondDestination || values.destination},${values.secondAsset || values.asset},1`;
  let current = config.watchOnly;
  for (const [name, selector, fields, recipe = {}] of FORM_RECIPES) {
    state.step = `compose:${name}`;
    // Owner-only forms (description, supply, lock, transfer, dividend) compose from a watch-only address that owns config.issuer.asset.
    const source = recipe.issuer && config.issuer?.address ? config.issuer.address : config.watchOnly;
    if (recipe.issuer && !config.issuer?.address) { checks.push({ name, status: 'SKIP', detail: 'config.issuer is not set' }); continue; }
    if (source !== current) {
      await closeDialogs(cdp);
      await cdp.evaluate(`(() => { addWalletAddress(1, ${JSON.stringify(source)}, 'Release Check Watch Only', 3, null); setWalletAddress(${JSON.stringify(source)}, true); return FW.WALLET_ADDRESS; })()`);
      await sleep(3000);
      await settle(cdp);
      current = source;
    }
    const before = state.compose.length;
    const errorsBefore = state.events.length;
    let classified;
    // Record a page exception thrown while driving one form as that form's failure, then move on to the next form.
    try {
      const missing = await openAndFill(cdp, selector, fields, values);
      if (missing.length) throw new Error(`form field(s) never appeared: ${missing.join(', ')}`);
      if (fields.some(([s]) => s === '@multi')) await waitForMpmaValid(cdp);
      const marker = state.composeSent;
      await cdp.evaluate(`(() => { window.__releaseCheckCompose = null; if (typeof generateTransaction !== 'function') return false; generateTransaction((o) => { window.__releaseCheckCompose = o || { releaseCheckEmpty: true }; }, false); return true; })()`);
      const outcome = await waitForCompose(cdp, state, marker);
      const response = outcome.response;
      if (response?.releaseCheckEmpty) classified = { status: 'FAIL', detail: 'the form returned without composing (its required fields were missing or rejected)' };
      else if (response) classified = classifyComposeResponse(response);
      else if (outcome.request?.failed) classified = { status: 'FAIL', detail: `compose request failed: ${outcome.request.error}` };
      else classified = { status: 'FAIL', detail: 'the form sent no compose request within 45 seconds' };
    } catch (error) {
      classified = { status: 'FAIL', detail: `page exception while driving the form: ${clean(error.message)}` };
    }
    // The compose response's own load entry is already classified above; other errors still fail the form.
    const events = state.events.slice(errorsBefore).filter((e) => !e.kind.includes('warning') && !(e.kind === 'log.error' && /\/compose\//.test(e.url || '')));
    const limited = events.filter((e) => isRateLimited(state, e));
    const errors = events.filter((e) => !isRateLimited(state, e));
    if (errors.length) { classified.status = 'FAIL'; classified.detail += `; ${errors.map((e) => e.text).join('; ')}`; }
    if (limited.length) {
      classified.detail += `; ${limited.length} request(s) rate limited (429) by ${[...new Set(limited.map((e) => hostOf(e.url)))].join(', ')}`;
      // Only a refused lookup the form needs (an asset lookup for the MPMA list) excuses a form that never composed.
      const lookupLimited = limited.some((e) => /\/api\/asset\//.test(e.url || ''));
      if (classified.status === 'FAIL' && !errors.length && (/no compose request/.test(classified.detail) || (lookupLimited && /returned without composing/.test(classified.detail)))) classified.status = 'SKIP';
    }
    checks.push({ name, ...classified });
    await closeDialogs(cdp);
  }
  state.step = 'compose:DEX order';
  await closeDialogs(cdp);
  const errorsBefore = state.events.length;
  // Cache BTC and XCP divisibility from the live explorer the way the market page does (never force it: 2.1.0 shipped a bug that forcing hid)
  const divisibility = await cdp.evaluate(`(async () => {
    const out = {};
    for (const a of ['BTC', 'XCP']) {
      try { FreeWalletDex.cacheAssetDivisibility(FW.ASSET_DIVISIBLE, a, await $.getJSON(FW.EXPLORER_API + '/api/asset/' + a)); out[a] = FW.ASSET_DIVISIBLE[a]; }
      catch (e) { out[a] = 'lookup failed: ' + String((e && (e.status || e.message)) || e); }
    }
    return out;
  })()`);
  const divisibilityOk = divisibility.BTC === true && divisibility.XCP === true;
  const divisibilityLimited = Object.values(divisibility).some((v) => /lookup failed: 429/.test(String(v)));
  checks.push({ name: 'DEX BTC and XCP divisible after explorer lookup', status: divisibilityOk ? 'PASS' : (divisibilityLimited ? 'SKIP' : 'FAIL'), detail: JSON.stringify(divisibility) });
  await cdp.evaluate(`(() => {
    FW.DIALOG_DATA = { type: 'buy', get_asset: 'XCP', give_asset: 'BTC', get_amount: '0.0001', give_amount: '0.00001' };
    dialogOrder(); return true;
  })()`);
  await waitForSelectors(cdp, ['#source-address']);
  await settle(cdp);
  await sleep(500);
  const marker = state.composeSent;
  await cdp.evaluate(`(() => { window.__releaseCheckCompose = null; generateTransaction((o) => { window.__releaseCheckCompose = o || { releaseCheckEmpty: true }; }, false); return true; })()`);
  const outcome = await waitForCompose(cdp, state, marker);
  const dex = outcome.response?.releaseCheckEmpty ? { status: 'FAIL', detail: 'the form returned without composing' }
    : outcome.response ? classifyComposeResponse(outcome.response) : { status: 'FAIL', detail: 'the form sent no compose request within 45 seconds' };
  const dexErrors = state.events.slice(errorsBefore).filter((e) => !e.kind.includes('warning') && !(e.kind === 'log.error' && /\/compose\//.test(e.url || '')) && !isRateLimited(state, e));
  if (dexErrors.length) { dex.status = 'FAIL'; dex.detail += `; ${dexErrors.map((e) => e.text).join('; ')}`; }
  checks.push({ name: 'DEX order', ...dex });
  await cdp.evaluate(`(() => { try { BootstrapDialog.closeAll(); } catch {} return true; })()`);
  return { checks };
}

// Poll mempool.space until the transaction confirms; return its block height.
async function pollTransaction(txid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`https://mempool.space/testnet4/api/tx/${txid}`, { signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        const transaction = await response.json();
        if (transaction.status?.confirmed) return transaction;
      }
    } catch {}
    await sleep(20_000);
  }
  throw new Error('confirmation timeout');
}

// Read Counterparty's parse of a transaction; v2 reports a boolean `valid`, and the parser can lag the block.
async function counterpartyStatus(txid, timeoutMs = 15 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`https://testnet4.counterparty.io:44000/v2/transactions/${txid}?verbose=true`, { signal: AbortSignal.timeout(30_000) });
      const body = await response.json();
      last = body;
      const item = Array.isArray(body.result) ? body.result[0] : body.result;
      if (response.ok && item) {
        const valid = item.valid === true || String(item.status || item.validity || '').toLowerCase() === 'valid';
        return { ok: valid, item, body };
      }
    } catch (error) { last = { error: error.message }; }
    await sleep(30_000);
  }
  return { ok: false, body: last || { error: 'not parsed before timeout' } };
}

// Sum the UTXOs (confirmed and unconfirmed) a source holds on testnet4.
async function sourceSats(address) {
  const response = await fetch(`https://mempool.space/testnet4/api/address/${address}/utxo`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`utxo lookup HTTP ${response.status}`);
  return (await response.json()).reduce((sum, utxo) => sum + utxo.value, 0);
}

async function runTestnet(cdp, state, options, config) {
  const secret = fs.readFileSync(options.testnetSecret, 'utf8').trim();
  const password = fs.readFileSync(options.testnetPassword, 'utf8').trim();
  const t = config.testnet;
  const sources = t.sources || {};
  const allowed = new Set(Object.values(sources).filter(Boolean));
  const forbidden = new Set(t.forbiddenSources || []);
  const checks = [];
  if (!sources.legacy || [...allowed].some((a) => forbidden.has(a))) {
    checks.push({ name: 'testnet sources', status: 'FAIL', detail: 'config.testnet.sources must name the legacy source and no forbidden address' });
    return { checks };
  }
  state.step = 'testnet:restore';
  await cdp.evaluate(`(() => { dialogManualPassphrase(); return true; })()`);
  await waitForSelectors(cdp, ['#manualPassphrase', '#dialog-manual-passphrase #btn-ok']);
  await sleep(1000);
  await cdp.evaluate(`(() => {
    const e = document.querySelector('#manualPassphrase');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ${JSON.stringify(secret)});
    e.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#format-select').value = ${JSON.stringify(t.bip39 ? 'BIP39' : 'Counterwallet')};
    document.querySelector('#format-select').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#dialog-manual-passphrase #btn-ok').click();
    return true;
  })()`);
  await sleep(3500);
  const restored = await cdp.evaluate(`(() => {
    if (!getWallet()) return { ok: false };
    encryptWallet(${JSON.stringify(password)}); decryptWallet(${JSON.stringify(password)});
    const first = FW.WALLET_ADDRESSES.find((a) => a.network == 2 && a.type == 1 && a.index == 0);
    return { ok: true, legacy0: first && first.address };
  })()`);
  const restoreOk = restored?.ok && restored.legacy0 === sources.legacy;
  checks.push({ name: 'restore wallet through UI', status: restoreOk ? 'PASS' : 'FAIL', detail: restoreOk ? `wallet restored, password accepted, testnet index 0 is ${restored.legacy0}` : `wallet ${restored?.ok ? `restored to testnet index 0 ${restored.legacy0}, expected ${sources.legacy}` : 'was not restored'}` });
  if (!restoreOk) return { checks };
  await closeDialogs(cdp);
  state.step = 'testnet:switch';
  await cdp.evaluate(`(() => { document.querySelector('#settings').click(); return true; })()`);
  await waitForSelectors(cdp, ['#settings-network']);
  await sleep(1000);
  const switched = await cdp.evaluate(`(() => { const e = document.querySelector('#settings-network'); if (!e) return false; e.value = '2'; e.dispatchEvent(new Event('change', { bubbles: true })); return FW.WALLET_NETWORK == 2; })()`);
  await sleep(2500);
  checks.push({ name: 'switch to testnet through UI', status: switched ? 'PASS' : 'FAIL', detail: switched ? 'testnet4 selected' : 'network switch failed' });
  if (!switched) return { checks };
  await closeDialogs(cdp);

  // Add Taproot and Segwit addresses with the app's own derivation until the configured sources appear (a restore adds no Taproot and 10 Segwit).
  const derived = await cdp.evaluate(`(() => {
    const want = ${JSON.stringify(sources)};
    const have = (type) => FW.WALLET_ADDRESSES.filter((a) => a.network == 2 && a.type == type).map((a) => a.address);
    let added = 0;
    while (want.taproot && !have(8).includes(want.taproot) && added < 10) { addNewWalletAddress('testnet', 'taproot'); added++; }
    let addedSegwit = 0;
    while (want.segwit && !have(7).includes(want.segwit) && addedSegwit < 10) { addNewWalletAddress('testnet', 'bech32'); addedSegwit++; }
    return { legacy: have(1).includes(want.legacy), segwit: !want.segwit || have(7).includes(want.segwit), taproot: !want.taproot || have(8).includes(want.taproot), added, addedSegwit };
  })()`);
  const derivedOk = derived.legacy && derived.segwit && derived.taproot;
  checks.push({ name: 'configured sources derived by the wallet', status: derivedOk ? 'PASS' : 'FAIL', detail: `legacy ${derived.legacy}, Segwit ${derived.segwit}, Taproot ${derived.taproot} (${derived.added} Taproot and ${derived.addedSegwit} Segwit address(es) added)` });
  if (!derivedOk) return { checks };

  const asset = `A${1000000000000000000n + BigInt(Date.now())}`;
  const jobs = testnetJobs(t, asset);
  const feeRate = Number(t.feeRate);
  const minFeeRate = Number(t.minFeeRate || 0);
  const reserve = t.reserveSats || {};
  const estimate = jobs.reduce((sum, job) => sum + (job.sats || 0) + Number(reserve[job.kind] || t.exactFeeSatoshis || 0), 0);
  if (estimate / 1e8 > Number(t.totalSpendCap)) {
    checks.push({ name: 'total spend cap', status: 'FAIL', detail: `${estimate / 1e8} BTC planned exceeds ${t.totalSpendCap}` });
    return { checks };
  }
  checks.push({ name: 'total spend cap', status: 'PASS', detail: `${estimate / 1e8} BTC maximum planned across ${jobs.length} rows (cap ${t.totalSpendCap})` });

  // Capture each broadcast txid, the Taproot reveal (sent through sendTaprootReveal) included; a retry re-passes the same callback, so wrap it once.
  await cdp.evaluate(`(() => {
    window.__releaseCheckTxids = [];
    const wrap = (name, index) => {
      const original = window[name];
      window[name] = function() {
        const argv = [...arguments];
        const callback = argv[index];
        if (typeof callback === 'function' && !callback.__releaseCheck) {
          const wrapped = function(txid) {
            if (txid && !window.__releaseCheckTxids.includes(txid)) window.__releaseCheckTxids.push(txid);
            return callback.apply(this, arguments);
          };
          wrapped.__releaseCheck = true;
          argv[index] = wrapped;
        }
        return original.apply(this, argv);
      };
    };
    wrap('broadcastTransaction', 2);
    wrap('sendTaprootReveal', 3);
    return true;
  })()`);

  const txids = [];
  for (const job of jobs) {
    state.step = `testnet:${job.name}`;
    if (!allowed.has(job.source) || forbidden.has(job.source)) { checks.push({ name: job.name, status: 'FAIL', detail: `refused: source ${job.source} is not an allowed source` }); continue; }
    const need = (job.sats || 0) + Number(reserve[job.kind] || 0);
    let held = null;
    try { held = await sourceSats(job.source); } catch (error) { checks.push({ name: job.name, status: 'SKIP', detail: `not run: balance lookup failed (${error.message})` }); continue; }
    if (held < need) { checks.push({ name: job.name, status: 'SKIP', detail: `not run for lack of funds: ${job.source} holds ${held} sats, the row needs about ${need}` }); continue; }
    await closeDialogs(cdp);
    const start = await cdp.evaluate(`window.__releaseCheckTxids.length`);
    const blockedBefore = state.blockedBroadcasts.length;
    const eventsBefore = state.events.length;
    await cdp.evaluate(`(() => { setWalletAddress(${JSON.stringify(job.source)}, true); return FW.WALLET_ADDRESS; })()`);
    await sleep(3000);
    await settle(cdp);
    const missing = await openAndFill(cdp, job.open, job.fields, {});
    await sleep(7000);
    if (job.kind === 'multi' && !(await waitForMpmaValid(cdp))) {
      const limited = state.events.slice(eventsBefore).some((e) => isRateLimited(state, e) && /\/api\/asset\//.test(e.url || ''));
      checks.push({ name: job.name, status: limited ? 'SKIP' : 'FAIL', detail: limited ? 'not verified: the MPMA list never validated because the explorer asset lookup was rate limited (429)' : 'the MPMA list never validated' });
      continue;
    }
    // Re-apply the configured rate (the app refreshes fee_info) and read back what the form will pay.
    const fee = await cdp.evaluate(`(async () => {
      FW.NETWORK_INFO = FW.NETWORK_INFO || {};
      FW.NETWORK_INFO.fee_info = Object.assign({}, FW.NETWORK_INFO.fee_info, { optimal: ${feeRate * 1000}, low_priority: ${feeRate * 1000} });
      const priority = document.querySelector('#fee-priority');
      if (priority) { priority.value = 'High'; try { jQuery(priority).selectpicker('refresh'); } catch {} }
      if (typeof updateMinersFee === 'function') updateMinersFee();
      await new Promise((r) => setTimeout(r, 1000));
      const size = Number(document.querySelector('#tx-size')?.value);
      const amount = Number(String(document.querySelector('#fee-amount')?.value || '').replace(/,/g, ''));
      return { size, sats: Math.round(amount * 1e8), rate: size > 0 ? Math.round(amount * 1e8) / size : 0, network: FW.WALLET_NETWORK, address: FW.WALLET_ADDRESS, form: document.querySelector('#source-address')?.value || null };
    })()`);
    const feeText = `fee ${fee.sats} sats for ${fee.size} vB (${fee.rate.toFixed(2)} sat/vB)`;
    if (missing.length) { checks.push({ name: job.name, status: 'FAIL', detail: `form field(s) never appeared: ${missing.join(', ')}` }); continue; }
    if (fee.network != 2 || fee.address !== job.source || (fee.form && fee.form !== job.source)) { checks.push({ name: job.name, status: 'FAIL', detail: `refused: network ${fee.network}, wallet address ${fee.address}, form source ${fee.form}, expected ${job.source}` }); continue; }
    if (minFeeRate && fee.rate < minFeeRate) { checks.push({ name: job.name, status: 'FAIL', detail: `refused: ${feeText} is under the ${minFeeRate} sat/vB floor` }); continue; }
    await cdp.evaluate(`(() => { const e = document.querySelector('#btn-submit'); if (!e) return false; e.click(); return true; })()`);
    for (let attempt = 0; attempt < 5; attempt++) {
      await sleep(1200);
      await cdp.evaluate(`(() => { const buttons = [...document.querySelectorAll('.bootstrap-dialog-footer-buttons .btn-success')].filter((e) => e.offsetParent !== null); if (buttons.length) buttons.at(-1).click(); return buttons.length; })()`);
    }
    const needed = options.rehearse ? 1 : job.txCount || 1;
    const deadline = Date.now() + (options.rehearse ? 60_000 : 180_000);
    let current = [];
    while (Date.now() < deadline) {
      current = options.rehearse ? state.blockedBroadcasts.slice(blockedBefore) : await cdp.evaluate(`window.__releaseCheckTxids.slice(${start})`);
      if (current.length >= needed) break;
      await sleep(1000);
    }
    // Keep what the form showed and logged, so a row that never broadcasts says why.
    const formState = await cdp.evaluate(`(() => ({ status: (document.querySelector('#transaction-status')?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300), errors: [...document.querySelectorAll('.has-error')].map((e) => e.id || e.querySelector('[id]')?.id || 'field'), submit: document.querySelector('#btn-submit')?.className || null }))()`);
    const evidence = [`form status: ${formState.status || 'none'}; error fields: ${formState.errors.join(', ') || 'none'}; submit: ${formState.submit}`, ...state.events.slice(eventsBefore).filter((e) => !e.kind.includes('warning')).slice(0, 10).map((e) => `${e.kind} ${e.text}${e.url ? ` (${e.url})` : ''}`)];
    const dialogText = await cdp.evaluate(`[...document.querySelectorAll('.bootstrap-dialog')].filter((e) => e.offsetParent !== null).map((e) => e.innerText.replace(/\\s+/g, ' ').trim().slice(0, 300)).join('; ')`);
    if (options.rehearse) {
      const reached = current.length >= 1;
      checks.push({ name: job.name, status: reached ? 'PASS' : 'FAIL', detail: reached ? `rehearsal: signed and reached broadcast (blocked) from ${job.source}, ${feeText}` : `rehearsal: no broadcast attempt from ${job.source}, ${feeText}; ${dialogText || 'no dialog'}`, evidence: reached ? [] : evidence });
      continue;
    }
    const newTxids = current.slice(0, needed);
    const ok = newTxids.length >= needed;
    const lackOfFunds = /insufficient|not enough (funds|btc|balance)|no (spendable|utxos)|balance is too low/i.test(dialogText);
    checks.push({ name: job.name, status: ok ? 'PASS' : lackOfFunds ? 'SKIP' : 'FAIL', detail: ok ? `${newTxids.join(', ')} from ${job.source}, ${feeText}` : `${lackOfFunds ? 'not run for lack of funds: ' : ''}${dialogText || 'transaction timeout'} (${feeText})`, evidence: ok ? [] : evidence });
    newTxids.forEach((txid, index) => txids.push({
      name: job.name + (job.txCount === 2 ? (index === 0 ? ' commit' : ' reveal') : ''),
      txid,
      counterparty: job.txCount === 2 ? index === 1 : job.counterparty,
      expectAsset: job.expectAsset,
    }));
  }
  if (options.rehearse) return { checks, txids };
  const timeoutMs = Number(options.confirmTimeoutMinutes) * 60_000;
  await Promise.all(txids.map(async (item) => {
    try {
      const transaction = await pollTransaction(item.txid, timeoutMs);
      checks.push({ name: `${item.name} confirmation`, status: 'PASS', detail: `${item.txid} in block ${transaction.status.block_height}` });
      if (item.counterparty) {
        const status = await counterpartyStatus(item.txid);
        const text = JSON.stringify(status.body || {});
        const assetOk = !item.expectAsset || text.includes(item.expectAsset);
        const ok = status.ok && assetOk;
        checks.push({ name: `${item.name} Counterparty validity`, status: ok ? 'PASS' : 'FAIL', detail: ok ? `valid ${status.item?.transaction_type || ''} in block ${status.item?.block_index}` : `${assetOk ? '' : `asset ${item.expectAsset} not in the parsed transaction; `}${clean(text)}` });
      }
    } catch (error) { checks.push({ name: `${item.name} confirmation`, status: 'FAIL', detail: `${item.txid}: ${error.message}` }); }
  }));
  return { checks, txids };
}

async function main() {
  const options = args(process.argv.slice(2));
  const config = JSON.parse(fs.readFileSync(options.config, 'utf8'));
  let runtime;
  let state;
  const result = { pages: { checks: [] }, compose: { checks: [] }, testnet: { checks: [] }, process: {} };
  try {
    runtime = await launchApp(options);
    result.process.pid = runtime.child.pid;
    // A testnet rehearsal signs every row but blocks each broadcast, like quick mode.
    const blockBroadcast = !options.testnet || !!options.rehearse;
    state = recorder(runtime.cdp, blockBroadcast);
    // Record an app exit that the driver did not ask for, with the step it happened in.
    runtime.child.once('exit', (code, signal) => { if (!runtime.stopping) result.process.unexpectedExit = { code, signal, step: state.step, at: new Date().toISOString() }; });
    await enable(runtime.cdp, blockBroadcast);
    await acceptLicense(runtime.cdp);
    if (options.testnet) result.testnet = await runTestnet(runtime.cdp, state, options, config);
    else {
      await setupWatchOnly(runtime.cdp, config.watchOnly);
      result.pages = await pageChecks(runtime.cdp, state);
      await composeChecks(runtime.cdp, state, config, result.compose.checks);
    }
  } catch (error) {
    const target = options.testnet ? result.testnet : state?.step?.startsWith('compose:') ? result.compose : result.pages;
    const exit = result.process.unexpectedExit;
    const detail = exit ? `app exited on its own during ${exit.step} (code ${exit.code}, signal ${exit.signal})` : error.stack || error.message;
    target.checks.push({ name: 'app driver', status: 'FAIL', detail });
  } finally {
    if (runtime) {
      await stopApp(runtime);
      result.process.stopped = runtime.stopped;
      result.process.log = runtime.logFile;
      if (state) result.requestCounts = requestCounts([...state.requests.values()]);
    }
    fs.writeFileSync(options.output, JSON.stringify(result, null, 2) + '\n');
  }
  if ([...result.pages.checks, ...result.compose.checks, ...result.testnet.checks].some((item) => item.status === 'FAIL')) process.exitCode = 1;
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
