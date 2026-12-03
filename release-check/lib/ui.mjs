import { basename, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { runCommand, spawnRecorded, stopRecorded } from "./command.mjs";
import { connectCdpPipe, evaluate, sleep, waitForValue } from "./cdp.mjs";
import { classifyComposeResponse } from "./pure.mjs";

const ACTIONS = [
  "action-send", "action-sign-message", "action-sign-transaction", "action-dividend",
  "action-broadcast-message", "action-burn", "action-dispenser", "action-close-dispenser",
  "action-cancel-order", "action-asset-create", "action-asset-description", "action-asset-supply",
  "action-asset-reset", "action-asset-destroy", "action-asset-transfer", "action-asset-lock",
];
const ADDRESS_ACTIONS = [
  "action-change-address", "action-add-address", "action-import-privkey", "action-sweep",
  "action-view-address", "action-view-privkey",
];
const PAGES = ["balances", "history", "exchange", "dispensers", "betting", "settings"];

const PAGE_HELPERS = String.raw`(() => {
  const visible = (element) => { if (!element) return false; const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; };
  window.__releaseCheck = {
    visible,
    find(selector) { return [...document.querySelectorAll(selector)].filter(visible).at(-1) || null; },
    click(selector) { const element = this.find(selector); if (!element) throw new Error('missing ' + selector); element.scrollIntoView({block:'center'}); element.dispatchEvent(new MouseEvent('mousedown', {bubbles:true})); element.dispatchEvent(new MouseEvent('mouseup', {bubbles:true})); element.dispatchEvent(new MouseEvent('click', {bubbles:true})); return true; },
    type(selector, value) { const element = this.find(selector) || document.querySelector(selector); if (!element) throw new Error('missing ' + selector); const proto = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, String(value)); ['input','keyup','change'].forEach((name) => element.dispatchEvent(new Event(name, {bubbles:true}))); if (window.jQuery) jQuery(element).trigger('keyup').trigger('change'); return element.value; },
    select(selector, value) { const element = document.querySelector(selector); if (!element) throw new Error('missing ' + selector); if (![...element.options].some((option) => option.value === String(value))) element.add(new Option(String(value), String(value))); element.value = String(value); if (window.jQuery) { try { jQuery(element).selectpicker('refresh'); } catch {} jQuery(element).trigger('change'); } else { element.dispatchEvent(new Event('change', {bubbles:true})); } return element.value; },
    menu(dropdown, selector) { const entry = document.querySelector(selector); if (!entry) throw new Error('missing ' + selector); if (window.jQuery && jQuery(entry).css('display') === 'none') { jQuery(entry).trigger('click'); return 'handler'; } this.click(dropdown); this.click(selector); return 'menu'; },
    close() { try { BootstrapDialog.closeAll(); } catch {} document.querySelectorAll('.modal').forEach((modal) => { try { jQuery(modal).modal('hide'); } catch {} }); return true; },
    probe() { const main = document.querySelector('#main-content-panel'); return { href: location.href, address: window.FW && FW.WALLET_ADDRESS, dialogs: [...document.querySelectorAll('.modal.in,.bootstrap-dialog')].filter(visible).map((dialog) => (dialog.innerText || '').replace(/\s+/g,' ').slice(0,160)), mainText: main ? (main.innerText || '').trim().slice(0,160) : '', status: [...document.querySelectorAll('#transaction-status')].filter(visible).map((node) => (node.innerText || '').trim()) }; }
  };
  return true;
})()`;

function owned(url, hosts) {
  try { return hosts.some((host) => new URL(url).hostname === host || new URL(url).hostname.endsWith(`.${host}`)); } catch { return false; }
}

async function prepareApp(app, runDir) {
  const destinationRoot = join(runDir, "ui-app");
  const copy = join(destinationRoot, basename(app));
  await mkdir(destinationRoot);
  const copied = await runCommand("ditto", ["--noqtn", app, copy], { timeoutMs: 10 * 60_000 });
  if (copied.status !== 0) throw new Error(`ditto failed: ${copied.stderr || copied.error}`);
  const plist = join(copy, "Contents", "Info.plist");
  const executable = await runCommand("plutil", ["-extract", "CFBundleExecutable", "raw", plist]);
  const name = executable.status === 0 ? executable.stdout.trim() : "nwjs";
  return { copy, binary: join(copy, "Contents", "MacOS", name) };
}

// Mark an error as shown in a check, so the final sweep can report any error that fell between steps.
function reported(item) {
  item.reported = true;
  return item.text;
}

function eventText(params) {
  return (params.args || []).map((arg) => arg.value ?? arg.description ?? arg.type).join(" ").slice(0, 800);
}

async function bootWatchOnly(cdp, watchAddress) {
  await evaluate(cdp, PAGE_HELPERS);
  await waitForValue(cdp, "typeof createWallet === 'function' && typeof addWalletAddress === 'function'", 30_000);
  return evaluate(cdp, `(() => {
    localStorage.setItem('licenseAgreementAccept', '1');
    localStorage.setItem('donateAgreementAccept', '1');
    try { BootstrapDialog.closeAll(); } catch {}
    if (!localStorage.getItem('wallet')) createWallet();
    if (!(FW.WALLET_ADDRESSES || []).some((item) => item.address === ${JSON.stringify(watchAddress)})) addWalletAddress(1, ${JSON.stringify(watchAddress)}, 'Release Check Watch Address', 3, null);
    setWalletNetwork(1, false);
    setWalletAddress(${JSON.stringify(watchAddress)}, true);
    FW.ADS_DISABLE = true;
    const normal = (FW.WALLET_ADDRESSES || []).find((item) => item.type !== 3);
    return { address: FW.WALLET_ADDRESS, network: FW.WALLET_NETWORK, normalAddress: normal ? normal.address : null };
  })()`);
}

// Wait for fee and block data from /api/network (dialogs read FW.NETWORK_INFO.fee_info and network_info).
async function waitForNetworkInfo(cdp, timeoutMs = 90_000) {
  const ready = "!!(FW.NETWORK_INFO && FW.NETWORK_INFO.fee_info && FW.NETWORK_INFO.network_info)";
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let lastAttempt = 0;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, ready)) return { ok: true, attempts };
    if (Date.now() - lastAttempt >= 15_000) { attempts += 1; lastAttempt = Date.now(); await evaluate(cdp, "updateNetworkInfo(true); true"); }
    await sleep(1_000);
  }
  return { ok: false, attempts };
}

// Wait until no app request is in flight for quietMs, so each step starts from an idle app.
async function settle(state, quietMs = 1_500, maxMs = 12_000) {
  const deadline = Date.now() + maxMs;
  let quietSince = Date.now();
  let busy = [];
  while (Date.now() < deadline) {
    busy = [...state.requests.values()].filter((request) => !request.done && Date.now() - request.started < 20_000);
    if (busy.length) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs) return true;
    await sleep(200);
  }
  state.settleTimeouts.push(`${state.step}: ${busy.map((request) => request.url).slice(0, 3).join(", ")}`);
  return false;
}

async function runPageSweep(cdp, state) {
  const checks = [];
  for (const page of PAGES) {
    await settle(state);
    state.step = `page:${page}`;
    let before = state.errors.length;
    try {
      const open = async () => {
        await evaluate(cdp, `__releaseCheck.click('#${page}')`);
        await sleep(1_000);
        await settle(state);
        return evaluate(cdp, "__releaseCheck.probe()");
      };
      let probe = await open();
      let errors = state.errors.slice(before);
      const notes = [];
      // Retry once after a cool-down when the only errors are API rate limits (HTTP 429 is the host throttling this machine, not the app).
      if (errors.length && errors.every((item) => /^HTTP 429 /.test(item.text))) {
        notes.push(`first attempt rate limited: ${errors.length} HTTP 429 response(s); retried after 45 s`);
        errors.forEach(reported);
        await evaluate(cdp, "__releaseCheck.click('#balances')");
        await sleep(45_000);
        await settle(state);
        state.step = `page:${page}:retry`;
        before = state.errors.length;
        probe = await open();
        errors = state.errors.slice(before);
      }
      const limited = errors.length && errors.every((item) => /^HTTP 429 /.test(item.text));
      checks.push({ name: `main navigation ${page}`, status: errors.length ? "FAIL" : "PASS", summary: limited ? `API rate limited the page on retry (${errors.length} HTTP 429): ${probe.mainText || ""}` : (probe.mainText || "page opened"), details: [...notes, ...errors.map(reported)] });
    } catch (error) {
      checks.push({ name: `main navigation ${page}`, status: "FAIL", summary: error.message, details: [] });
    }
  }
  for (const [menu, ids] of [["actions", ACTIONS], ["address", ADDRESS_ACTIONS]]) {
    for (const id of ids) {
      await settle(state);
      state.step = `${menu}:${id}`;
      const before = state.errors.length;
      try {
        const opened = await evaluate(cdp, `__releaseCheck.menu('#${menu === "actions" ? "actions-dropdown" : "address-dropdown"}', '#${id}')`);
        await sleep(1_000);
        await settle(state);
        const probe = await evaluate(cdp, "__releaseCheck.probe()");
        const errors = state.errors.slice(before);
        checks.push({ name: `${menu} menu ${id}`, status: errors.length ? "FAIL" : "PASS", summary: probe.dialogs[0] || "entry opened", details: [`opened via ${opened}`, ...errors.map(reported)] });
      } catch (error) {
        checks.push({ name: `${menu} menu ${id}`, status: "FAIL", summary: error.message, details: [] });
      } finally {
        try { await evaluate(cdp, "__releaseCheck.close()"); } catch {}
        await sleep(300);
      }
    }
  }
  await settle(state);
  state.step = "about";
  try {
    await evaluate(cdp, "__releaseCheck.click('#action-about')");
    await sleep(800);
    const probe = await evaluate(cdp, "__releaseCheck.probe()");
    checks.push({ name: "header About entry", status: "PASS", summary: probe.dialogs[0] || "About opened", details: [] });
  } catch (error) {
    checks.push({ name: "header About entry", status: "FAIL", summary: error.message, details: [] });
  } finally {
    try { await evaluate(cdp, "__releaseCheck.close()"); } catch {}
  }
  return checks;
}

const type = (selector, value) => `__releaseCheck.type(${JSON.stringify(selector)}, ${JSON.stringify(value)})`;
const select = (selector, value) => `__releaseCheck.select(${JSON.stringify(selector)}, ${JSON.stringify(value)})`;

function composePlans(config) {
  const c = config.compose;
  // Named assets are letters only, so encode the timestamp as letters.
  const letters = String(Date.now()).slice(-7).split("").map((digit) => "ABCDEFGHIJ"[Number(digit)]).join("");
  const generated = `${c.newAssetPrefix || "RCHK"}${letters}`.slice(0, 12).toUpperCase();
  return [
    { name: "send", watchOnlyRefusal: true, open: "__releaseCheck.menu('#actions-dropdown','#action-send')", fill: [type("#destination-address", c.destination), select("#token-name-select", c.token), type("#amount", c.amount)] },
    { name: "multi send (MPMA)", watchOnlyRefusal: true, open: "__releaseCheck.menu('#actions-dropdown','#action-send')", fill: ["__releaseCheck.click('#send-button-multiple a')", type("#send-list", `${c.destination},${c.token},${c.amount}\n${c.destination2 || c.destination},${c.token2 || c.token},${c.amount2 || c.amount}`)] },
    { name: "new token issuance", open: "__releaseCheck.menu('#actions-dropdown','#action-asset-create')", fill: [type("#token-name", generated), type("#token-amount", c.issuanceAmount), type("#token-description", "release check compose")] },
    { name: "issuance description change", open: "__releaseCheck.menu('#actions-dropdown','#action-asset-description')", fill: [type("#token-name", c.ownedToken), type("#token-description", "release check compose")] },
    { name: "issuance supply increase", open: "__releaseCheck.menu('#actions-dropdown','#action-asset-supply')", fill: [type("#token-name", c.ownedToken), type("#amount", c.amount)] },
    { name: "issuance lock", open: "__releaseCheck.menu('#actions-dropdown','#action-asset-lock')", fill: [type("#token-name", c.ownedToken)] },
    { name: "issuance transfer", open: "__releaseCheck.menu('#actions-dropdown','#action-asset-transfer')", fill: [type("#token-name", c.ownedToken), type("#destination-address", c.destination)] },
    { name: "broadcast", open: "__releaseCheck.menu('#actions-dropdown','#action-broadcast-message')", fill: [type("#broadcast-message", "release check compose"), type("#broadcast-value", "0"), type("#broadcast-fee", "0")] },
    { name: "dispenser create", open: "__releaseCheck.menu('#actions-dropdown','#action-dispenser')", fill: [select("#token-name-select", c.token), type("#escrow-amount", c.dispenserEscrow), type("#give-amount", c.dispenserGive), type("#btc-amount", c.dispenserBtc)] },
    { name: "destroy", open: "__releaseCheck.menu('#actions-dropdown','#action-asset-destroy')", fill: [select("#token-name-select", c.ownedToken), type("#amount", c.amount)] },
    { name: "dividend", open: "__releaseCheck.menu('#actions-dropdown','#action-dividend')", fill: [type("#token-name", c.ownedToken), select("#token-name-select", c.dividendToken), type("#amount", c.dividendAmount)] },
    { name: "DEX order", open: `(() => { FW.DIALOG_DATA = {type:'sell', get_asset:'XCP', give_asset:${JSON.stringify(c.orderGiveToken)}, get_amount:${JSON.stringify(c.orderGetAmount)}, give_amount:${JSON.stringify(c.orderGiveAmount)}}; dialogOrder(); return true; })()`, fill: [] },
  ];
}

async function runCompose(cdp, state, config) {
  const checks = [];
  const only429 = (errors) => errors.length > 0 && errors.every((item) => /^HTTP 429 /.test(item.text));
  for (const plan of composePlans(config)) {
    const notes = [];
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await composeOnce(cdp, state, config, plan, attempt);
      // Retry once after a cool-down when the step saw HTTP 429 and nothing else (the explorer throttling this machine, not the app).
      if (result.status === "FAIL" && attempt === 1 && only429(result.errors)) {
        notes.push(`first attempt rate limited: ${result.errors.length} HTTP 429 response(s); retried after 60 s`);
        result.errors.forEach(reported);
        await sleep(60_000);
        continue;
      }
      const limited = only429(result.errors);
      checks.push({ name: plan.name, status: result.status, summary: limited && result.status === "FAIL" ? `API rate limited the step on retry (${result.errors.length} HTTP 429): ${result.summary}` : result.summary, details: [...notes, ...result.details, ...result.errors.map(reported)] });
      break;
    }
  }
  return checks;
}

async function composeOnce(cdp, state, config, plan, attempt) {
  await settle(state);
  state.step = `compose:${plan.name}${attempt > 1 ? ":retry" : ""}`;
  const start = state.composes.length;
  const errorStart = state.errors.length;
  try {
    await evaluate(cdp, plan.open);
    await sleep(1_200);
    if (plan.watchOnlyRefusal) {
      // Watch-only addresses cannot open Send by design (js/freewallet-desktop.js dialogSend guard); full mode covers it on testnet4.
      const probe = await evaluate(cdp, "__releaseCheck.probe()");
      const refused = probe.dialogs.some((text) => /Watch-only addresses cannot send funds/i.test(text));
      const errors = state.errors.slice(errorStart);
      return { status: errors.length || !refused ? "FAIL" : "SKIP", summary: refused ? "watch-only address correctly refused Send; compose needs a signing address (covered by --full on testnet4)" : `Send opened for a watch-only address: ${probe.dialogs[0] || "no dialog"}`, details: [], errors };
    }
    for (const expression of plan.fill) {
      await evaluate(cdp, expression);
      await sleep(400);
    }
    await waitForValue(cdp, "typeof updateTransactionSize === 'function' && document.querySelector('#fee-amount')", 15_000);
    await evaluate(cdp, "updateTransactionSize(); true");
    const deadline = Date.now() + 25_000;
    while (state.composes.length === start && Date.now() < deadline) await sleep(250);
    const response = state.composes.slice(start).at(-1);
    const verdict = response ? classifyComposeResponse(response, config.compose.serverDefects || []) : { status: "FAIL", message: "no Counterparty compose response was observed" };
    const errors = state.errors.slice(errorStart);
    return { status: errors.length ? "FAIL" : verdict.status, summary: errors.length ? errors[0].text : verdict.message, details: [response?.method && `API method: ${response.method}`].filter(Boolean), errors };
  } catch (error) {
    // Record what was on screen so a failed step can be told apart from an app refusal.
    let screen = null;
    try { screen = await evaluate(cdp, "(() => { const p = __releaseCheck.probe(); p.unlocked = !!sessionStorage.getItem('wallet'); return p; })()"); } catch {}
    const errors = state.errors.slice(errorStart);
    return { status: "FAIL", summary: error.message, details: screen ? [`address ${screen.address}, session wallet present: ${screen.unlocked}`, ...screen.dialogs.map((text) => `dialog: ${text}`)] : [], errors };
  } finally {
    try { await evaluate(cdp, "__releaseCheck.close()"); } catch {}
    await sleep(300);
  }
}

export async function runUiStages({ app, runDir, config }) {
  const prepared = await prepareApp(app, runDir);
  const profile = join(runDir, "ui-profile");
  await mkdir(profile);
  const processInfo = await spawnRecorded(prepared.binary, [`--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-logging=stderr"], {
    logPath: join(runDir, "ui-app.log"),
    env: process.env,
    pipe: true,
  });
  const state = { step: "startup", errors: [], warnings: [], requests: new Map(), composes: [], rateLimited: [], settleTimeouts: [] };
  let cdp;
  try {
    cdp = await connectCdpPipe(processInfo, 45_000);
    cdp.on(async (message) => {
      const p = message.params || {};
      if (message.method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(p.type)) state.errors.push({ step: state.step, text: `console.${p.type}: ${eventText(p)}` });
      if (message.method === "Runtime.consoleAPICalled" && p.type === "warning") state.warnings.push({ step: state.step, text: eventText(p) });
      if (message.method === "Runtime.exceptionThrown") state.errors.push({ step: state.step, text: (p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "uncaught exception").slice(0, 800) });
      if (message.method === "Network.requestWillBeSent") state.requests.set(p.requestId, { step: state.step, url: p.request.url, method: p.request.method, postData: p.request.postData || "", started: Date.now(), done: false });
      if (message.method === "Network.responseReceived") {
        const request = state.requests.get(p.requestId);
        if (request) request.status = p.response.status;
        if (request && p.response.status === 429) state.rateLimited.push(`${request.step}: ${request.url}`);
        if (request && p.response.status >= 400 && owned(request.url, config.appOwnedHosts) && !/"method"\s*:\s*"create_/.test(request.postData)) state.errors.push({ step: request.step, text: `HTTP ${p.response.status} ${request.url}` });
      }
      if (message.method === "Network.loadingFailed") {
        const request = state.requests.get(p.requestId);
        if (request) request.done = true;
        if (request && owned(request.url, config.appOwnedHosts) && p.errorText !== "net::ERR_ABORTED" && !p.canceled) state.errors.push({ step: request.step, text: `${p.errorText || "request failed"} ${request.url}` });
      }
      if (message.method === "Network.loadingFinished") {
        const request = state.requests.get(p.requestId);
        if (request) request.done = true;
        if (!request || !/"method"\s*:\s*"create_/.test(request.postData)) return;
        let requestBody;
        let responseBody;
        try { requestBody = JSON.parse(request.postData); } catch { requestBody = {}; }
        try {
          const bodyResult = await cdp.send("Network.getResponseBody", { requestId: p.requestId });
          responseBody = JSON.parse(bodyResult.body);
        } catch (error) {
          responseBody = { error: error.message };
        }
        state.composes.push({ step: request.step, method: requestBody.method, request: requestBody, body: responseBody, status: request.status });
      }
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    const boot = await bootWatchOnly(cdp, config.watchAddress);
    const network = await waitForNetworkInfo(cdp);
    await settle(state, 3_000, 30_000);
    const startupErrors = state.errors.slice();
    const startup = {
      name: "startup and network data",
      status: network.ok && !startupErrors.length ? "PASS" : "FAIL",
      summary: network.ok ? `wallet booted and /api/network fee and block data loaded after ${network.attempts} refresh request(s)` : "FW.NETWORK_INFO fee_info and network_info never loaded from /api/network",
      details: startupErrors.map((item) => `${item.step}: ${reported(item)}`),
    };
    // Sweep pages as a signing user sees them (watch-only hides the send and issuance entries by design).
    if (boot.normalAddress) await evaluate(cdp, `setWalletAddress(${JSON.stringify(boot.normalAddress)}, true); true`);
    await settle(state, 3_000, 30_000);
    const pageChecks = [startup, ...await runPageSweep(cdp, state)];
    await evaluate(cdp, `setWalletAddress(${JSON.stringify(config.watchAddress)}, true); true`);
    await settle(state, 3_000, 30_000);
    const composeChecks = await runCompose(cdp, state, config);
    await settle(state, 3_000, 30_000);
    const stray = state.errors.filter((item) => !item.reported);
    pageChecks.push({
      name: "errors outside any step window",
      status: stray.length ? "FAIL" : "PASS",
      summary: stray.length ? `${stray.length} page error(s) were raised between steps (background refresh, address switch or dialog close)` : "no page errors were raised between steps",
      details: stray.map((item) => `${item.step}: ${reported(item)}`),
    });
    return { pid: processInfo.pid, appCopy: prepared.copy, sweepAddress: boot.normalAddress, pageChecks, composeChecks, warnings: state.warnings, errors: state.errors, rateLimited: state.rateLimited, settleTimeouts: state.settleTimeouts, composeRequests: state.composes.length };
  } finally {
    await stopRecorded(processInfo, () => cdp?.send("Browser.close", {}, 5_000));
    cdp?.close();
    await processInfo.closeLog();
  }
}
