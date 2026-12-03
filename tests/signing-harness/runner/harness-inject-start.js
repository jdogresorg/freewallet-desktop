// EOL harness: inject_js_start hook. Runs before any app script; captures Node handles and console/error events.
(function () {
  var job = null, fs = null;
  try {
    fs = require('fs');
    var p = process.env.HARNESS_JOB;
    if (p) job = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { /* not a harness launch */ }
  if (!job) return;
  // Keep harness windows off the operator screen
  try { nw.Window.get().minimize(); } catch (e) { /* window not ready */ }
  var H = window.__HARNESS = { job: job, fs: fs, nw: (typeof nw !== 'undefined') ? nw : null, console: [], t0: Date.now(), versions: Object.assign({}, process.versions), arch: process.arch };
  var secrets = job.redact || [];
  function clean(s) {
    s = String(s);
    for (var i = 0; i < secrets.length; i++) if (secrets[i]) s = s.split(secrets[i]).join('[REDACTED]');
    return s.length > 600 ? s.slice(0, 600) + '...' : s;
  }
  H.clean = clean;
  function fmt(args) {
    var out = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a && a.stack) out.push(String(a.stack));
      else if (typeof a === 'object') { try { out.push(JSON.stringify(a)); } catch (e) { out.push(String(a)); } }
      else out.push(String(a));
    }
    return clean(out.join(' '));
  }
  ['error', 'warn', 'log', 'info'].forEach(function (lvl) {
    var orig = console[lvl];
    console[lvl] = function () {
      try { H.console.push({ t: Date.now() - H.t0, level: lvl, text: fmt(arguments), phase: H.phase || 'load' }); } catch (e) {}
      return orig.apply(console, arguments);
    };
  });
  window.addEventListener('error', function (ev) {
    if (ev.target && ev.target !== window) {
      H.console.push({ t: Date.now() - H.t0, level: 'resource-error', text: clean((ev.target.tagName || '') + ' ' + (ev.target.src || ev.target.href || '')), phase: H.phase || 'load' });
      return;
    }
    H.console.push({ t: Date.now() - H.t0, level: 'uncaught', text: clean((ev.error && ev.error.stack) || ev.message) + ' @' + clean(ev.filename || '') + ':' + ev.lineno, phase: H.phase || 'load' });
  }, true);
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev.reason;
    H.console.push({ t: Date.now() - H.t0, level: 'unhandledrejection', text: clean((r && r.stack) || r), phase: H.phase || 'load' });
  });
})();
