import { basename, join } from "node:path";
import { mkdir, readFile, stat } from "node:fs/promises";
import { runCommand, spawnRecorded, stopRecorded } from "./command.mjs";
import { connectCdpPipe, evaluate, sleep } from "./cdp.mjs";
import { isTxid, validateSpendCap } from "./pure.mjs";

const HELPERS = String.raw`(() => {
  const visible = (element) => { if (!element) return false; const r=element.getBoundingClientRect(), s=getComputedStyle(element); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
  const all = (selector, root=document) => [...root.querySelectorAll(selector)].filter(visible);
  const one = (selector, root=document) => all(selector, root).at(-1) || null;
  const byText = (text, selector='button,a,.btn', root=document) => all(selector, root).find((element) => (element.innerText||'').replace(/\s+/g,' ').trim().includes(text)) || null;
  const clickElement = (element) => { if (!element) throw new Error('element not found'); element.scrollIntoView({block:'center'}); ['mousedown','mouseup','click'].forEach((name) => element.dispatchEvent(new MouseEvent(name,{bubbles:true,cancelable:true}))); };
  window.__fullCheck = {
    one, byText, visible,
    click(selector) { const element=one(selector); if(!element) throw new Error('missing '+selector); clickElement(element); return true; },
    clickText(text, selector, rootSelector) { const root=rootSelector ? one(rootSelector) : document; if(!root) throw new Error('missing '+rootSelector); const element=byText(text,selector||'button,a,.btn',root); if(!element) throw new Error('missing text '+text); clickElement(element); return true; },
    type(selector,value) { const element=one(selector)||document.querySelector(selector); if(!element) throw new Error('missing '+selector); const proto=element.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(element,String(value)); ['input','keyup','change'].forEach((name)=>element.dispatchEvent(new Event(name,{bubbles:true}))); if(window.jQuery) jQuery(element).trigger('keyup').trigger('change'); return true; },
    pick(selector,wanted) { const element=document.querySelector(selector); if(!element) throw new Error('missing '+selector); const option=[...element.options].find((item)=>item.value===String(wanted))||[...element.options].find((item)=>(item.textContent||'').includes(String(wanted))); if(!option) throw new Error('missing option '+wanted+' in '+selector); element.value=option.value; element.dispatchEvent(new Event('change',{bubbles:true})); if(window.jQuery){jQuery(element).val(option.value).trigger('change');try{jQuery(element).selectpicker('refresh')}catch{}} return element.value; },
    action(id) { this.click('#actions-dropdown'); this.click('#'+id); return true; },
    close() { try{BootstrapDialog.closeAll()}catch{} return true; },
    dialogText() { return all('.modal.in,.bootstrap-dialog').map((dialog)=>(dialog.innerText||'').replace(/\s+/g,' ').slice(0,500)); },
    status() { return all('#transaction-status').map((node)=>(node.innerText||'').replace(/\s+/g,' ').trim()).join(' '); },
    message() { const dialog=one('#dialog-message'); if(!dialog) return null; const title=(dialog.querySelector('.bootstrap-dialog-title,.modal-title')||{}).innerText||''; const body=(dialog.querySelector('.bootstrap-dialog-message,.modal-body')||dialog).innerText||''; const links=[...dialog.querySelectorAll('a[href]')].map((a)=>a.getAttribute('href')); return {title:title.replace(/\s+/g,' ').trim(),text:body.replace(/\s+/g,' ').trim().slice(0,600),links}; },
    closeMessage() { try{ const d=BootstrapDialog.dialogs&&Object.values(BootstrapDialog.dialogs).find((x)=>x.getId&&x.getId()==='dialog-message'); if(d){d.close();return true;} }catch{} const m=one('#dialog-message'); if(m&&window.jQuery) jQuery(m).modal('hide'); return !!m; },
  };
  return true;
})()`;

const ENSURE = `(() => { if (!window.__fullCheck) ${HELPERS}; return true; })()`;

// Re-inject the helpers before each call (a restore or network switch can reload the page).
async function ev(cdp, expression, timeoutMs) {
  await evaluate(cdp, ENSURE);
  return evaluate(cdp, expression, timeoutMs);
}

// Poll a page expression, treating evaluation errors during reloads as not ready yet.
async function waitFor(cdp, expression, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await ev(cdp, expression, Math.min(5_000, timeoutMs));
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`page condition timed out: ${expression.slice(0, 120)}${lastError ? ` (last error: ${String(lastError.message).slice(0, 160)})` : ""}`);
}

async function secureSecret(path, label) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`${label} is not a regular file`);
  if ((info.mode & 0o077) !== 0) throw new Error(`${label} must have mode 0600 or stricter`);
  const value = (await readFile(path, "utf8")).trim();
  if (!value) throw new Error(`${label} is empty`);
  return value;
}

async function prepare(app, runDir) {
  const root = join(runDir, "testnet-app");
  const copy = join(root, basename(app));
  await mkdir(root);
  const copied = await runCommand("ditto", ["--noqtn", app, copy], { timeoutMs: 10 * 60_000 });
  if (copied.status !== 0) throw new Error(`could not copy app: ${copied.stderr}`);
  const plist = join(copy, "Contents", "Info.plist");
  const executable = await runCommand("plutil", ["-extract", "CFBundleExecutable", "raw", plist]);
  return { copy, binary: join(copy, "Contents", "MacOS", executable.status === 0 ? executable.stdout.trim() : "nwjs") };
}

async function restoreAndSwitch(cdp, passphrase, password) {
  await waitFor(cdp, "typeof dialogManualPassphrase === 'function'", 30_000);
  await ev(cdp, `(() => { const cb=document.querySelector('#dialog-license-agreement-checkbox'); if(cb){cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));} const ok=[...document.querySelectorAll('.dialog-license-agreement button')].find((b)=>/Ok/i.test(b.innerText)); if(ok)ok.click(); return true; })()`);
  await sleep(500);
  await ev(cdp, `(() => { const dialog=[...document.querySelectorAll('.modal.in')].find((m)=>/Automatic Donation/i.test(m.innerText)); if(dialog){const cb=dialog.querySelector('input[type=checkbox]');if(cb){cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));}const ok=[...dialog.querySelectorAll('button')].find((b)=>/Ok/i.test(b.innerText));if(ok)ok.click();} return true; })()`);
  await sleep(500);
  await waitFor(cdp, "!!__fullCheck.byText('Login to Existing Wallet','button')", 15_000);
  await ev(cdp, "__fullCheck.clickText('Login to Existing Wallet','button')");
  await waitFor(cdp, "!!document.querySelector('#manualPassphrase')", 10_000);
  await ev(cdp, `(() => { __fullCheck.pick('#format-select','BIP39'); __fullCheck.type('#manualPassphrase',${JSON.stringify(passphrase)}); __fullCheck.clickText('Ok','.btn','#existing-passphrase'); return true; })()`);
  await sleep(2_000);
  await waitFor(cdp, "Array.isArray(FW.WALLET_ADDRESSES) && FW.WALLET_ADDRESSES.length > 0", 30_000);
  await ev(cdp, "__fullCheck.close()");
  await sleep(500);
  await ev(cdp, "__fullCheck.click('#lock')");
  await waitFor(cdp, "!!document.querySelector('[name=wallet_confirm_password]')", 10_000);
  await ev(cdp, `(() => { __fullCheck.type('[name=wallet_password]',${JSON.stringify(password)}); __fullCheck.type('[name=wallet_confirm_password]',${JSON.stringify(password)}); __fullCheck.clickText('Ok','button','.btc-wallet-password'); return true; })()`);
  await sleep(1_500);
  // Enabling a password encrypts and locks the wallet (dialogPassword), so unlock it through the same lock icon.
  await ev(cdp, "__fullCheck.close()");
  await sleep(500);
  if (!(await ev(cdp, "!!sessionStorage.getItem('wallet')"))) {
    await ev(cdp, "__fullCheck.click('#lock')");
    await waitFor(cdp, "!!document.querySelector('.btc-wallet-password [name=wallet_password]')", 10_000);
    await ev(cdp, `(() => { __fullCheck.type('[name=wallet_password]',${JSON.stringify(password)}); __fullCheck.clickText('Ok','button','.btc-wallet-password'); return true; })()`);
    await waitFor(cdp, "!!sessionStorage.getItem('wallet')", 15_000);
    await sleep(1_000);
  }
  await ev(cdp, "(() => { __fullCheck.close(); __fullCheck.click('#settings'); return true; })()");
  await waitFor(cdp, "!!document.querySelector('#settings-network')", 10_000);
  await ev(cdp, "__fullCheck.pick('#settings-network','Testnet')");
  await waitFor(cdp, "Number(FW.WALLET_NETWORK) === 2", 20_000);
  await sleep(1_500);
  const state = await ev(cdp, "({network:FW.WALLET_NETWORK,address:FW.WALLET_ADDRESS,encrypted:!!FW.WALLET_ENCRYPTED,testnetAddresses:(FW.WALLET_ADDRESSES||[]).filter((a)=>a.network==2).map((a)=>a.address)})");
  if (Number(state.network) !== 2 || !state.testnetAddresses.length) throw new Error("wallet did not switch to testnet through Settings");
  return state;
}

// Read the source address balance in satoshis (confirmed plus mempool) from mempool.space testnet4.
async function chainBalance(address) {
  const response = await fetch(`https://mempool.space/testnet4/api/address/${address}`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`mempool.space address lookup HTTP ${response.status}`);
  const o = await response.json();
  return o.chain_stats.funded_txo_sum - o.chain_stats.spent_txo_sum + o.mempool_stats.funded_txo_sum - o.mempool_stats.spent_txo_sum;
}

const toSats = (text) => {
  const clean = String(text ?? "").replace(/[^0-9.]/g, "");
  if (!clean) return null;
  const [whole, fraction = ""] = clean.split(".");
  return Number(whole || 0) * 100_000_000 + Number((fraction + "00000000").slice(0, 8));
};

// Confirm the Balances page and the Send form show the source's testnet4 BTC balance.
async function checkBalanceDisplay(cdp, source) {
  const expected = await chainBalance(source);
  // Let the app refresh on its own after the address switch; poll the rendered row until it matches or time runs out.
  await ev(cdp, "(() => { __fullCheck.close(); __fullCheck.click('#balances'); return true; })()");
  const readRow = `(() => { const li=[...document.querySelectorAll('.balances-list-assets li[data-asset="BTC"]')].find((n)=>__fullCheck.visible(n)); const amount=li&&li.querySelector('.balances-list-amount'); return amount ? (amount.innerText||'').trim() : ''; })()`;
  let pageText = "";
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    try { pageText = await ev(cdp, readRow); } catch {}
    if (toSats(pageText) === expected) break;
    await sleep(2_000);
  }
  await ev(cdp, "__fullCheck.action('action-send')");
  await waitFor(cdp, "!!document.querySelector('#token-name-select') && [...document.querySelector('#token-name-select').options].some((o)=>o.value==='BTC')", 30_000);
  await ev(cdp, "__fullCheck.pick('#token-name-select','BTC')");
  await sleep(1_000);
  const sendText = await ev(cdp, "(document.querySelector('#available')||{}).value || ''");
  await ev(cdp, "__fullCheck.close()");
  const page = toSats(pageText);
  const send = toSats(sendText);
  const ok = expected > 0 && page === expected && send === expected;
  return {
    name: "testnet4 BTC balance on Balances page and Send form",
    status: ok ? "PASS" : "FAIL",
    summary: ok ? `both show ${(expected / 1e8).toFixed(8)} BTC for ${source}, matching testnet4` : `testnet4 holds ${(expected / 1e8).toFixed(8)} BTC for ${source}, Balances shows ${pageText || "nothing"}, Send Available shows ${sendText || "nothing"}`,
    details: [`mempool.space testnet4 balance: ${expected} sats`, `Balances page BTC row: ${pageText}`, `Send form Available (BTC): ${sendText}`],
  };
}

async function setFee(cdp, rate) {
  await waitFor(cdp, "document.querySelector('#tx-size') && !/Calculating/.test(__fullCheck.status())", 30_000);
  await sleep(1_000);
  // Switch to Custom first and let its debounced handler run (it resets the fee to the minimum, html/fields/tx-fee.html:64-67).
  await ev(cdp, "__fullCheck.pick('#fee-priority','Custom')");
  await sleep(800);
  // Respect the app minimum fee so the form does not raise its minimum-fee alert.
  const fee = await ev(cdp, `(() => { const size=Number(document.querySelector('#tx-size').value); const min=Number(FW.MINIMUM_TX_FEE)||1000; const sats=Math.max(min,Math.ceil(size*${Number(rate)})); __fullCheck.type('#fee-amount',(sats/1e8).toFixed(8)); return {size,sats,btc:sats/1e8,rate:Math.round(sats/size*100)/100,minimum:min}; })()`);
  await sleep(800);
  const shown = await ev(cdp, "(document.querySelector('#fee-amount')||{}).value || ''");
  if (toSats(shown) !== fee.sats) throw new Error(`fee field shows ${shown} after typing ${fee.sats} sats`);
  return fee;
}

const MIN_FEE_NOTICE = /adjusted to minimum transaction fee/i;

// Close the app's minimum-fee notice (it shares #dialog-message with results) and return any other message.
async function realMessage(cdp, notes) {
  const message = await ev(cdp, "__fullCheck.message()");
  if (message && MIN_FEE_NOTICE.test(message.text)) {
    notes.push("closed the app's minimum-fee notice");
    await ev(cdp, "__fullCheck.closeMessage()");
    await sleep(500);
    return null;
  }
  return message;
}

async function submitAndWait(cdp, submit, timeoutMs, notes) {
  const early = await realMessage(cdp, notes);
  if (early) throw new Error(`a message dialog was open before submit: ${early.title} ${early.text}`);
  await ev(cdp, `__fullCheck.click(${JSON.stringify(submit)})`);
  // Either the confirm dialog (Yes) or a validation message appears.
  const firstDeadline = Date.now() + 20_000;
  let confirm = false;
  while (Date.now() < firstDeadline) {
    const message = await realMessage(cdp, notes);
    if (message) return message;
    if (await ev(cdp, "!!__fullCheck.byText('Yes','button',document)")) { confirm = true; break; }
    await sleep(300);
  }
  if (!confirm) throw new Error("neither a confirm dialog nor a message appeared after submit");
  await ev(cdp, "__fullCheck.clickText('Yes','button','.modal.in')");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const message = await realMessage(cdp, notes);
    if (message && /Successful|Error/i.test(message.title)) return message;
    await sleep(500);
  }
  throw new Error(`no result message within ${Math.round(timeoutMs / 1000)} s; status: ${await ev(cdp, "__fullCheck.status()")}`);
}

// Read the broadcast transaction from testnet4 and prove every input came from the source address.
async function inspectTx(txid, source) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const response = await fetch(`https://mempool.space/testnet4/api/tx/${txid}`, { signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        const tx = await response.json();
        const inputs = tx.vin.map((input) => input.prevout?.scriptpubkey_address);
        return { onlySource: inputs.every((address) => address === source), inputs, fee: tx.fee, vsize: Math.ceil(tx.weight / 4) };
      }
    } catch {}
    await sleep(3_000);
  }
  return null;
}

function txidFromLinks(links) {
  for (const link of links || []) {
    const match = /\/tx\/([0-9a-f]{64})/i.exec(link);
    if (match) return match[1].toLowerCase();
  }
  return null;
}

async function runForm(cdp, capture, spec, t, spend, source, refusals) {
  const base = { name: spec.name, txids: [] };
  // Stop sending when the source cannot cover this transaction (amount, dust and the fee ceiling).
  const balance = await chainBalance(source);
  const needed = Math.round((spec.btcAmount || 0) * 1e8) + Math.round(Number(t.maxFeeBtc) * 1e8) + 2 * 546;
  if (balance < needed) return { ...base, status: "SKIP", summary: `not run for lack of funds: ${source} holds ${balance} sats, this transaction needs up to ${needed} sats`, details: [] };
  capture.broadcasts.length = 0;
  await ev(cdp, "__fullCheck.close()");
  await sleep(500);
  await ev(cdp, `(() => { const item=(FW.WALLET_ADDRESSES||[]).find((a)=>a.address===${JSON.stringify(source)}); if(!item) throw new Error('configured source is not in wallet'); setWalletAddress(item.address,true); return FW.WALLET_ADDRESS; })()`);
  await sleep(1_500);
  await ev(cdp, spec.open);
  await sleep(2_000);
  for (const expression of spec.fill) {
    await ev(cdp, expression);
    await sleep(600);
  }
  if (spec.ready) await waitFor(cdp, spec.ready, 30_000, 500);
  const fee = await setFee(cdp, t.feeRateSatVb);
  if (fee.btc > Number(t.maxFeeBtc)) return { ...base, status: "FAIL", summary: `fee ${fee.sats} sats is above the configured maxFeeBtc`, details: [] };
  const transactionSpend = fee.btc + (spec.btcAmount || 0);
  if (spend.total + transactionSpend > t.totalSpendCapBtc) return { ...base, status: "SKIP", summary: "not run: it would exceed the configured total spend cap", details: [] };
  await sleep(800);
  // Never submit unless both the wallet and the form's Source field are the configured source.
  const where = await ev(cdp, "({wallet:FW.WALLET_ADDRESS,form:(document.querySelector('#source-address')||{}).value||''})");
  if (where.wallet !== source || (where.form && where.form !== source)) return { ...base, status: "FAIL", summary: `source mismatch before submit: wallet ${where.wallet}, form ${where.form}`, details: [] };
  const notes = [];
  if (t.dryRun) {
    const form = await ev(cdp, "({status:__fullCheck.status(),fee:(document.querySelector('#fee-amount')||{}).value,message:__fullCheck.message()})");
    await ev(cdp, "__fullCheck.close()");
    return { ...base, status: "SKIP", summary: `dry run, not submitted: source ${where.form || where.wallet}, fee field ${form.fee}, typed ${fee.sats} sats for ${fee.size} vB`, details: [JSON.stringify(form).slice(0, 400)] };
  }
  const message = await submitAndWait(cdp, spec.submit, spec.timeoutMs || 150_000, notes);
  await sleep(1_500);
  const txids = [...new Set([...capture.broadcasts, txidFromLinks(message.links)].filter(Boolean))];
  if (txids.length) spend.total += transactionSpend;
  const result = `${message.title}: ${message.text}`;
  await ev(cdp, "__fullCheck.closeMessage()");
  const refusal = refusals.find((pattern) => result.toLowerCase().includes(pattern.toLowerCase()));
  if (!/Successful/i.test(message.title)) {
    if (refusal && !txids.length) return { ...base, status: "SKIP", summary: `the testnet4 Counterparty server refused it: ${message.text.slice(0, 300)}`, details: ["nothing was broadcast", ...notes] };
    return { ...base, txids, status: "FAIL", summary: `app result: ${result.slice(0, 400)}`, details: [...txids.map((txid) => `broadcast before the failure: ${txid}`), ...notes] };
  }
  if (!txids.length) return { ...base, status: "FAIL", summary: "the app reported success but no txid was captured", details: [result.slice(0, 300), ...notes] };
  const details = [...notes];
  for (const txid of txids) {
    const onChain = await inspectTx(txid, source);
    if (!onChain) { details.push(`${txid}: not yet visible on mempool.space testnet4`); continue; }
    details.push(`${txid}: inputs ${[...new Set(onChain.inputs)].join(", ")}, on-chain fee ${onChain.fee} sats for ${onChain.vsize} vB (${(onChain.fee / onChain.vsize).toFixed(2)} sat/vB)`);
    if (!onChain.onlySource) return { ...base, txids, status: "FAIL", summary: `${txid} spent inputs not owned by the configured source`, details };
  }
  return { ...base, status: "PASS", txids, fee, spend: transactionSpend, summary: result.slice(0, 200), details };
}

function forms(t, source) {
  const dest1 = t.destination;
  const dest2 = t.destination2 || dest1;
  const type = (selector, value) => `__fullCheck.type(${JSON.stringify(selector)},${JSON.stringify(value)})`;
  const pick = (selector, value) => `__fullCheck.pick(${JSON.stringify(selector)},${JSON.stringify(value)})`;
  const tokenReady = (token) => `!!document.querySelector('#token-name-select') && [...document.querySelector('#token-name-select').options].some((o)=>o.value===${JSON.stringify(token)})`;
  const sendOpen = "__fullCheck.action('action-send')";
  return [
    { name: "BTC send", btcAmount: Number(t.btcAmount), open: sendOpen, fill: [`(() => new Promise((r) => { const end=Date.now()+30000; const tick=()=>{ if((${tokenReady("BTC")})||Date.now()>end) r(true); else setTimeout(tick,250); }; tick(); }))()`, type("#destination-address", dest1), pick("#token-name-select", "BTC"), type("#amount", t.btcAmount)], submit: "#send-form #btn-submit" },
    { name: "token send", open: sendOpen, fill: [`(() => new Promise((r) => { const end=Date.now()+30000; const tick=()=>{ if((${tokenReady(t.token)})||Date.now()>end) r(true); else setTimeout(tick,250); }; tick(); }))()`, type("#destination-address", dest1), pick("#token-name-select", t.token), type("#amount", t.tokenAmount)], submit: "#send-form #btn-submit" },
    { name: "multi send", open: sendOpen, fill: ["__fullCheck.click('#send-button-multiple a')", type("#send-list", `${dest1},${t.token},${t.multiAmount}\n${dest2},${t.token},${t.multiAmount}`)], ready: "FW.MPMA_VALID === true", submit: "#send-form #btn-submit", timeoutMs: 300_000 },
    // Numeric names are free on Counterparty, so the issuance needs no XCP (the form generates the name).
    { name: "issuance", open: "__fullCheck.action('action-asset-create')", fill: [pick("#token-type", "Numeric"), type("#token-amount", t.issuanceAmount), type("#token-description", "release check testnet4")], submit: "#create-token-form #btn-submit" },
    { name: "broadcast", open: "__fullCheck.action('action-broadcast-message')", fill: [type("#broadcast-message", `release check ${new Date().toISOString()}`), type("#broadcast-value", "0"), type("#broadcast-fee", "0")], submit: "#broadcast-message-form #btn-submit" },
  ].map((spec) => ({ ...spec, source }));
}

async function pollConfirmations(txids, timeoutMinutes) {
  const pending = new Set(txids);
  const confirmed = new Map();
  const deadline = Date.now() + timeoutMinutes * 60_000;
  while (pending.size && Date.now() < deadline) {
    for (const txid of [...pending]) {
      try {
        const response = await fetch(`https://mempool.space/testnet4/api/tx/${txid}/status`, { signal: AbortSignal.timeout(15_000) });
        const status = await response.json();
        if (status.confirmed) { pending.delete(txid); confirmed.set(txid, status.block_height); }
      } catch {}
    }
    if (pending.size) await sleep(30_000);
  }
  return { confirmed, pending: [...pending] };
}

// Ask the Classic testnet4 Counterparty explorer (the app's own server) for the transaction's status.
async function counterpartyStatus(txid, apiBase, timeoutMs = 10 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${apiBase.replace(/\/$/, "")}/${txid}`, { signal: AbortSignal.timeout(30_000) });
      const payload = await response.json();
      if (payload && payload.status) return { valid: payload.status === "valid", detail: `${payload.tx_type || "transaction"} ${payload.status}, tx_index ${payload.tx_index}, block ${payload.block_index}` };
      last = payload?.error || `HTTP ${response.status}`;
    } catch (error) { last = error.message; }
    await sleep(30_000);
  }
  return { valid: false, detail: last };
}

export async function runTestnetStage({ app, runDir, config, secretFile, passwordFile, timeoutMinutes }) {
  const name = "Bitcoin testnet4 signed transactions";
  const t = config.testnet;
  let passphrase = await secureSecret(secretFile, "testnet secret file");
  let password = await secureSecret(passwordFile, "testnet password file");
  const secrets = [passphrase, password];
  const redact = (value) => secrets.reduce((text, secret) => String(text).replaceAll(secret, "[REDACTED]"), String(value));
  if (!t.sourceAddress || !t.destination) return [{ name, status: "FAIL", summary: "config.testnet.sourceAddress and destination are required (never spend from an index guess)", details: [] }];
  const configured = validateSpendCap([Number(t.btcAmount), 5 * Number(t.maxFeeBtc)], t.totalSpendCapBtc);
  if (!configured.ok) return [{ name, status: "FAIL", summary: "configured testnet amounts and maximum fees exceed totalSpendCapBtc", details: [] }];
  const refusals = t.serverRefusals || [];
  const apiBase = t.counterpartyTxApi || "https://classic-testnet.tokenscan.io/api/tx";
  const prepared = await prepare(app, runDir);
  const profile = join(runDir, "testnet-profile");
  await mkdir(profile);
  const processInfo = await spawnRecorded(prepared.binary, [`--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-logging=stderr"], { logPath: join(runDir, "testnet-app.log"), env: process.env, pipe: true });
  const capture = { broadcasts: [], requests: new Map() };
  const checks = [];
  let cdp;
  try {
    cdp = await connectCdpPipe(processInfo, 45_000);
    cdp.on(async (message) => {
      const p = message.params || {};
      if (message.method === "Network.requestWillBeSent") capture.requests.set(p.requestId, { url: p.request.url, method: p.request.method });
      if (message.method !== "Network.loadingFinished") return;
      const request = capture.requests.get(p.requestId);
      // Record only broadcast responses: the explorer's send_tx and the mempool.space testnet4 fallback.
      if (!request || request.method !== "POST" || !/\/api\/send_tx$|mempool\.space\/testnet4\/api\/tx$/.test(request.url)) return;
      try {
        const response = await cdp.send("Network.getResponseBody", { requestId: p.requestId }, 5_000);
        const body = String(response.body || "").trim();
        let txid = isTxid(body) ? body : null;
        if (!txid) { try { const parsed = JSON.parse(body); if (isTxid(parsed.tx_hash)) txid = parsed.tx_hash; } catch {} }
        if (txid) capture.broadcasts.push(txid.toLowerCase());
      } catch {}
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    const wallet = await restoreAndSwitch(cdp, passphrase, password);
    passphrase = "";
    password = "";
    const source = t.sourceAddress;
    if (!wallet.testnetAddresses.includes(source)) throw new Error(`configured source ${source} is not among the wallet's testnet addresses`);
    checks.push({ name: "testnet wallet restore and network switch", status: "PASS", summary: `restored through Login to Existing Wallet, set a password through the lock dialog and switched to Testnet in Settings; source ${source} is in the wallet`, details: [`testnet addresses in wallet: ${wallet.testnetAddresses.length}`, `wallet encrypted: ${wallet.encrypted}`] });
    await ev(cdp, `(() => { setWalletAddress(${JSON.stringify(source)}, true); return true; })()`);
    await sleep(2_000);
    try { checks.push(await checkBalanceDisplay(cdp, source)); }
    catch (error) { checks.push({ name: "testnet4 BTC balance on Balances page and Send form", status: "FAIL", summary: redact(error.message), details: [] }); }
    const spend = { total: 0 };
    const results = [];
    for (const spec of forms(t, source)) {
      let result;
      try { result = await runForm(cdp, capture, spec, t, spend, source, refusals); }
      catch (error) { result = { name: spec.name, txids: [...new Set(capture.broadcasts)], status: "FAIL", summary: redact(error.message), details: [] }; }
      results.push(result);
      // Wait out the app's five-second broadcast lock before the next form.
      await sleep(6_000);
    }
    const txids = [...new Set(results.flatMap((item) => item.txids))];
    const confirmations = await pollConfirmations(txids, timeoutMinutes);
    for (const result of results) {
      const details = [...result.details];
      let status = result.status;
      let summary = result.summary;
      for (const txid of result.txids) {
        const block = confirmations.confirmed.get(txid);
        let line = `${txid}: ${block ? `block ${block}` : "not confirmed before the timeout"}`;
        if (!block && status === "PASS") { status = "FAIL"; summary = `confirmation timeout for ${txid}`; }
        if (result.name !== "BTC send" && block) {
          const cp = await counterpartyStatus(txid, apiBase);
          line += `, Counterparty: ${cp.detail}`;
          if (!cp.valid && status === "PASS") { status = "FAIL"; summary = `Counterparty did not mark ${txid} valid: ${cp.detail}`; }
        }
        details.push(line);
      }
      if (result.fee) details.push(`fee typed by the driver: ${result.fee.sats} sats for an app-estimated ${result.fee.size} vB (app minimum ${result.fee.minimum} sats)`);
      if (status === "PASS") summary = `${result.txids.length} transaction(s) confirmed${result.name === "BTC send" ? "" : " and valid on Counterparty"}`;
      checks.push({ name: result.name, status, summary, details });
    }
    checks.push({ name: "testnet spend", status: "PASS", summary: `driver recorded ${spend.total.toFixed(8)} BTC of configured spend against a cap of ${t.totalSpendCapBtc} BTC`, details: [`source ${source}`] });
    return checks;
  } catch (error) {
    checks.push({ name, status: "FAIL", summary: redact(error.message), details: [] });
    return checks;
  } finally {
    passphrase = "";
    password = "";
    await stopRecorded(processInfo, () => cdp?.send("Browser.close", {}, 5_000));
    cdp?.close();
    await processInfo.closeLog();
  }
}
