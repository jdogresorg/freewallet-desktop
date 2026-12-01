// EOL harness: inject_js_end hook. Drives the wallet's own functions with frozen fixtures, writes results, quits.
(function () {
  var H = window.__HARNESS;
  if (!H || H.started) return;
  H.started = true;
  var job = H.job;

  function start() { setTimeout(function () { run().catch(function (e) { finish({ fatal: H.clean(e && e.stack || e) }); }); }, job.settleMs || 4000); }
  if (document.readyState === 'complete') start(); else window.addEventListener('load', start);

  function finish(res) {
    res.console = H.console;
    res.finishedAtMs = Date.now() - H.t0;
    try { H.fs.writeFileSync(job.out + '.tmp', JSON.stringify(res, null, 1)); H.fs.renameSync(job.out + '.tmp', job.out); } catch (e) {}
    setTimeout(function () { try { H.nw.App.quit(); } catch (e) { window.close(); } }, job.quitDelayMs || 1500);
  }

  function withTimeout(ms, fn) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve({ status: 'timeout' }); } }, ms);
      try {
        fn(function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } });
      } catch (e) {
        if (!done) { done = true; clearTimeout(timer); resolve({ status: 'error', error: H.clean(e && e.stack || e) }); }
      }
    });
  }

  async function run() {
    H.phase = 'setup';
    var isFW = typeof window.FW !== 'undefined';
    var NS = isFW ? window.FW : window.DW;
    var ls = localStorage, ss = sessionStorage;
    var v = H.versions || {};
    var res = {
      mode: job.mode,
      meta: {
        origin: location.origin,
        href: location.href,
        nw: v.nw, nwFlavor: v['nw-flavor'], node: v.node, chromium: v.chromium, v8: v.v8, arch: H.arch,
        userAgent: navigator.userAgent,
        manifestVersion: (H.nw && H.nw.App && H.nw.App.manifest) ? H.nw.App.manifest.version : null,
        libs: {
          bitcore: (typeof bitcore !== 'undefined') ? bitcore.version : null,
          jquery: (window.jQuery && jQuery.fn) ? jQuery.fn.jquery : null,
          bitcoinjsKeys: (typeof bitcoinjs !== 'undefined') ? Object.keys(bitcoinjs).sort().join(',') : null,
          cryptoJsPBKDF2Hasher: (typeof CryptoJS !== 'undefined' && CryptoJS.algo && CryptoJS.algo.PBKDF2) ? String(CryptoJS.algo.PBKDF2.cfg && CryptoJS.algo.PBKDF2.cfg.hasher && CryptoJS.algo.PBKDF2.cfg.hasher === CryptoJS.algo.SHA256 ? 'SHA256' : 'SHA1-or-other') : null,
          asyncHasForEachOf: (typeof async !== 'undefined') ? typeof async.forEachOf : null,
          asyncHasNextTick: (typeof async !== 'undefined') ? typeof async.nextTick : null,
        },
        functions: ['createWallet', 'encryptWallet', 'decryptWallet', 'lockWallet', 'isValidWalletPassword', 'addWalletPrivkey', 'getWalletAddress', 'signTransaction', 'signP2SHTransaction', 'signMessage', 'getPrivateKey', 'resetWallet'].reduce(function (o, f) { o[f] = typeof window[f]; return o; }, {}),
        storageBefore: Object.keys(ls).sort(),
      },
    };
    if (job.serverPort) {
      // Point the wallet's own server setting at the local fixture server (in memory only; not persisted).
      var srv = { host: '127.0.0.1', port: job.serverPort, user: 'rpc', pass: 'rpc', ssl: false, api_host: '127.0.0.1:' + job.serverPort, api_ssl: false };
      NS.WALLET_SERVER_INFO = { mainnet: Object.assign({}, srv), testnet: Object.assign({}, srv) };
      if (typeof setExplorerAPI === 'function') setExplorerAPI(1);
    }
    NS.ADS_DISABLE = true;

    if (job.mode === 'fresh' || job.mode === 'make-profile') {
      resetWallet();
      ls.setItem('licenseAgreementAccept', 1);
      ls.setItem('donateAgreementAccept', 1);
      NS.WALLET_NETWORK = 1;
      createWallet(job.keys.mnemonic, false);
      res.imported = { c: addWalletPrivkey(job.keys.wif.c), u: addWalletPrivkey(job.keys.wif.u) };
      if (isFW) res.imported.w = addWalletPrivkey('p2wpkh:' + job.keys.wif.w);
    }
    if (job.mode === 'make-profile') {
      // Mirror dialogPassword(enable=true): encryptWallet(pass); lockWallet(); updateWalletOptions().
      encryptWallet(job.password);
      lockWallet();
      try { updateWalletOptions(); } catch (e) {}
      res.profile = {
        walletEncrypted: ls.getItem('walletEncrypted'),
        hasWallet: !!ls.getItem('wallet'), hasWalletKeys: !!ls.getItem('walletKeys'),
        lockedAfter: !ss.getItem('wallet'),
        passwordValidates: isValidWalletPassword(job.password),
        wrongPasswordRejected: !isValidWalletPassword('wrong-pass-9'),
        storageKeys: Object.keys(ls).sort(),
      };
      H.phase = 'done';
      return finish(res);
    }
    if (job.mode === 'profile') {
      res.unlock = {
        storageKeys: Object.keys(ls).sort(),
        walletEncrypted: ls.getItem('walletEncrypted'),
        lockedAtStart: !ss.getItem('wallet'),
        wrongPasswordRejected: null, passwordValidates: null, decryptError: null,
      };
      try { res.unlock.wrongPasswordRejected = !isValidWalletPassword('wrong-pass-9'); } catch (e) { res.unlock.wrongPasswordRejected = 'threw: ' + H.clean(e.message); }
      try { res.unlock.passwordValidates = isValidWalletPassword(job.password); } catch (e) { res.unlock.passwordValidates = 'threw: ' + H.clean(e.message); }
      // Mirror dialogPassword(): isValidWalletPassword(pass) then decryptWallet(pass).
      if (res.unlock.passwordValidates === true) {
        try { decryptWallet(job.password); NS.WALLET_LAST_UNLOCKED = Date.now(); } catch (e) { res.unlock.decryptError = H.clean(e && e.stack || e); }
      }
      res.unlock.unlocked = !!ss.getItem('wallet');
      res.unlock.importedKeyCount = Object.keys(NS.WALLET_KEYS || {}).length;
      if (!res.unlock.unlocked) { H.phase = 'done'; return finish(res); }
      NS.WALLET_NETWORK = 1;
    }

    // Addresses re-derived from the decrypted seed plus the stored address book.
    res.addresses = {
      hdP2pkhMainnet: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (i) { return getWalletAddress(i); }),
      book: (NS.WALLET_ADDRESSES || []).map(function (a) { return [a.network, a.type, a.index, a.address].join('|'); }).sort(),
      importedKeyAddresses: Object.keys(NS.WALLET_KEYS || {}).sort(),
    };

    H.phase = 'signing';
    var passes = [];
    for (var pass = 1; pass <= 2; pass++) {
      var out = {};
      for (var i = 0; i < job.cases.length; i++) {
        var c = job.cases[i];
        var before = H.console.length;
        H.phase = 'case:' + c.id + ':pass' + pass;
        var r = await runCase(c, NS);
        r.console = H.console.slice(before).filter(function (m) { return m.level !== 'log' || /error|fail/i.test(m.text); });
        out[c.id] = r;
      }
      passes.push(out);
    }
    res.passes = passes;
    H.phase = 'done';
    finish(res);
  }

  function runCase(c, NS) {
    var t0 = Date.now();
    return withTimeout(job.caseTimeoutMs || 20000, function (resolve) {
      var done = function (signed) {
        NS.ADS_DISABLE = true;
        if (signed && typeof signed === 'string') resolve({ status: 'ok', hex: signed, ms: Date.now() - t0 });
        else resolve({ status: 'error', error: 'callback returned ' + JSON.stringify(signed), ms: Date.now() - t0 });
      };
      if (c.donation) {
        NS.ADS_DISABLE = false;
        NS.DONATE_STATUS = 1;
        NS.DONATE_COUNT = 0;
        NS.DONATE_TOTAL = NS.DONATE_TRIGGER;
      }
      if (c.fn === 'signTransaction') signTransaction(c.network, c.source, c.destination, c.unsignedHex, done);
      else if (c.fn === 'signP2SHTransaction') signP2SHTransaction(c.network, c.source, c.destination, c.unsignedHex, done);
      else if (c.fn === 'signMessage') {
        var sig = signMessage(c.network, c.source, c.message);
        resolve(sig ? { status: 'ok', signature: String(sig), ms: Date.now() - t0 } : { status: 'error', error: 'no signature' });
      } else resolve({ status: 'error', error: 'unknown fn ' + c.fn });
    });
  }
})();
