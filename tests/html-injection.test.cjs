const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseline = process.env.HTML_INJECTION_BASELINE === '1';

function source(file) {
  const text = baseline
    ? execFileSync('git', ['show', `HEAD:${file}`], { cwd: root, encoding: 'utf8' })
    : fs.readFileSync(path.join(root, file), 'utf8');
  if (baseline) {
    const output = path.join(root, 'tmp', 'fix-out', 'original-' + file.replaceAll('/', '-'));
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, text);
  }
  return text;
}

function loadHelpers() {
  const context = {
    URL,
    Storage: function Storage() {},
    document: {},
    window: {},
    console
  };
  context.Storage.prototype = {};
  vm.createContext(context);
  vm.runInContext(source('js/util.generic.js'), context, { filename: 'util.generic.js' });
  return context;
}

test('HTML helpers make markup payloads inert', () => {
  const helpers = loadHelpers();
  assert.equal(
    helpers.escapeHtml('<img src=x onerror=alert(1)>'),
    '&lt;img src=x onerror=alert(1)&gt;'
  );
  assert.equal(
    helpers.escapeHtml('\"><script>'),
    '&quot;&gt;&lt;script&gt;'
  );
});

test('URL helper permits only absolute HTTP and HTTPS URLs', () => {
  const { safeHttpUrl } = loadHelpers();
  assert.equal(safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(safeHttpUrl('file:///tmp/keys'), '');
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeHttpUrl('https://example.test/a').startsWith('https://example.test/'), true);
  assert.equal(safeHttpUrl('example.test/a', true), 'https://example.test/a');
});

test('transaction JSON and callback data do not reach raw HTML sinks', () => {
  const sign = source('html/sign/transaction.html');
  const callback = source('html/callback.html');
  assert.match(sign, /escapeHtml\(JSON\.stringify\(tx\.xcp/);
  assert.match(callback, /fw-callback-hostname'\)\.text/);
  assert.match(callback, /safeHttpUrl\(data\.icon\)/);
  assert.match(callback, /url: safeHttpUrl\(data\.callback\)/);
});

test('API history fields use text nodes and safe structured helpers', () => {
  const files = [
    'html/history/bet.html', 'html/history/broadcast.html', 'html/history/btcpay.html',
    'html/history/burn.html', 'html/history/cancel.html', 'html/history/destruction.html',
    'html/history/dividend.html', 'html/history/issuance.html', 'html/history/order.html',
    'html/history/send.html', 'html/history/sweep.html'
  ];
  for (const file of files) {
    const text = source(file);
    assert.doesNotMatch(text, /\.html\(o\.[a-z_]+\)/, file);
    assert.doesNotMatch(text, /data-livestamp=['"]?\s*['"]?\s*\+\s*o\./, file);
  }
});

test('CIP25 metadata is escaped and media URLs are validated', () => {
  const desktop = source('js/freewallet-desktop.js');
  assert.match(desktop, /escapeHtml\(item\.type\)/);
  assert.match(desktop, /escapeHtml\(item\.data\)/);
  assert.match(desktop, /image = .*safeHttpUrl\(image\)/);
  assert.match(desktop, /audio = safeHttpUrl\(audio\)/);
  assert.match(desktop, /video = safeHttpUrl\(video\)/);
});

test('remote transaction types cannot choose a local history page', () => {
  const desktop = source('js/freewallet-desktop.js');
  assert.match(desktop, /var allowed = \['bet', 'broadcast'/);
  assert.match(desktop, /allowed\.indexOf\(data\.type\) !== -1/);
});

test('DataTables encode remote row data before createdRow callbacks', () => {
  const files = [
    'html/betting/index.html', 'html/dispensers/index.html',
    'html/exchange/markets-small.html', 'html/exchange/markets.html',
    'js/freewallet-desktop.js'
  ];
  for (const file of files)
    assert.match(source(file), /render: \$\.fn\.dataTable\.render\.text\(\)/, file);
});

