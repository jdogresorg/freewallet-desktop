const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const useOriginal = process.env.FW_TEST_ORIGINAL === '1';
const originalDir = path.join(root, 'tmp', 'fix-out');
const sourceCache = new Map();

function loadSource(relativePath) {
  if (sourceCache.has(relativePath))
    return sourceCache.get(relativePath);
  if (!useOriginal) {
    const contents = fs.readFileSync(path.join(root, relativePath), 'utf8');
    sourceCache.set(relativePath, contents);
    return contents;
  }
  fs.mkdirSync(originalDir, { recursive: true });
  const contents = execFileSync('git', ['show', `HEAD:${relativePath}`], {
    cwd: root,
    encoding: 'utf8'
  });
  const copy = path.join(
    originalDir,
    `original-${relativePath.replaceAll('/', '-')}-${process.pid}`
  );
  fs.writeFileSync(copy, contents, { flag: 'wx' });
  const loaded = fs.readFileSync(copy, 'utf8');
  sourceCache.set(relativePath, loaded);
  return loaded;
}

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://wallet.invalid/'
});
const $ = require('jquery')(dom.window);
const context = vm.createContext({
  $,
  URL,
  document: dom.window.document,
  window: dom.window,
  Storage: dom.window.Storage,
  FW: { EXPLORER_API: 'https://explorer.example/api' }
});
vm.runInContext(loadSource('js/util.generic.js'), context, {
  filename: 'js/util.generic.js'
});

const markupPayload = '<img src=x onerror=alert(1)>';
const attributePayload = '\"><script>alert(1)</script>';

test('HTML escaping makes text and attribute payloads inert', () => {
  assert.equal(context.escapeHtml(markupPayload), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(
    context.escapeHtmlAttribute(attributePayload),
    '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'
  );
});

test('remote URL policy permits only HTTP and HTTPS', () => {
  assert.equal(context.safeHttpUrl('javascript:alert(1)', '#'), '#');
  assert.equal(context.safeHttpUrl('data:text/html,<script>alert(1)</script>', '#'), '#');
  assert.equal(context.safeHttpUrl('file:///tmp/key', '#'), '#');
  assert.match(context.safeHttpUrl('https://example.test/a'), /^https:\/\/example\.test\/a$/);
  assert.equal(context.safeMediaUrl('data:image/svg+xml,<svg onload=alert(1)>', '#'), '#');
  assert.equal(context.safeMediaUrl('data:image/png;base64,aGVsbG8='), 'data:image/png;base64,aGVsbG8=');
});

test('external links render hostile labels as text', () => {
  const link = context.createExternalLink('javascript:alert(1)', markupPayload);
  assert.equal(link.attr('href'), '#');
  assert.equal(link.text(), markupPayload);
  assert.equal(link.find('img,script').length, 0);
  assert.equal(link.attr('rel'), 'noopener noreferrer');
});

test('asset and quantity renderers do not parse remote asset names', () => {
  const asset = $('<div>');
  context.setAssetWithIcon(asset, markupPayload, attributePayload, 'asset-icon');
  assert.equal(asset.find('img').length, 1);
  assert.equal(asset.find('script').length, 0);
  assert.equal(asset.text(), markupPayload);
  assert.doesNotMatch(asset.find('img').attr('src'), /[\"<>]/);

  const quantity = $('<div>');
  context.setQuantityWithAsset(quantity, attributePayload, markupPayload);
  assert.equal(quantity.find('script').length, 0);
  assert.equal(quantity.text(), attributePayload + '\u00a0' + markupPayload);
});

test('transaction links encode hostile transaction identifiers', () => {
  const message = context.transactionSuccessMessage('Broadcast complete', attributePayload);
  assert.equal(message.find('script,img').length, 0);
  assert.equal(message.find('a').length, 1);
  assert.match(message.find('a').attr('href'), /%22%3E%3Cscript%3Ealert\(1\)%3C%2Fscript%3E/);
});

test('livestamp and highlighted text cannot create attributes or nodes', () => {
  const stamp = context.createLivestamp(attributePayload);
  assert.equal(stamp.attr('data-livestamp'), '0');
  assert.equal(stamp.get(0).attributes.length, 2);

  const highlighted = context.highlightEscapedText(markupPayload, 'img');
  const wrapper = $('<div>').html(highlighted);
  assert.equal(wrapper.find('img,script').length, 0);
  assert.equal(wrapper.text(), markupPayload);
});

test('DataTables display renderer escapes API row data', () => {
  assert.equal(
    context.dataTableTextRender(markupPayload, 'display'),
    '&lt;img src=x onerror=alert(1)&gt;'
  );
  assert.equal(context.dataTableTextRender(markupPayload, 'sort'), markupPayload);
});

test('callback and decoded transaction paths use text nodes', () => {
  const callback = loadSource('html/callback.html');
  const transaction = loadSource('html/sign/transaction.html');
  assert.ok(/fw-callback-hostname'\)\.text\(/.test(callback));
  assert.ok(/safeHttpUrl\(data\.icon\)/.test(callback));
  assert.ok(!/fw-callback-hostname'\)\.html\(/.test(callback));
  assert.ok(/\.text\(JSON\.stringify\(tx\.xcp/.test(transaction));
  assert.ok(!/JSON\.stringify\(tx\.xcp[^\n]+<\/code>/.test(transaction));
});

test('metadata renderers use safe DOM helpers and URL validation', () => {
  const source = loadSource('js/freewallet-desktop.js');
  assert.ok(/appendMetadataRow\(table, item\.type, item\.data/.test(source));
  assert.ok(/image = image \? safeMediaUrl\(image\) : ''/.test(source));
  assert.ok(/video = video \? safeHttpUrl\(video\) : ''/.test(source));
  assert.ok(/audio = audio \? safeHttpUrl\(audio\) : ''/.test(source));
  assert.ok(!/table\.append\('<tr><th>' \+ item\.type/.test(source));
  assert.ok(!/attr\('src', image\)[\s\S]{0,200}el\.html\(html\)/.test(source));
});

test('all DataTables apply a display-time escaping renderer', () => {
  const files = [
    'html/betting/index.html',
    'html/dispensers/index.html',
    'html/exchange/markets-small.html',
    'html/exchange/markets.html',
    'js/freewallet-desktop.js'
  ];
  const source = files.map(loadSource).join('\n');
  assert.equal((source.match(/columns:\s*\[/g) || []).length, 6);
  assert.ok((source.match(/render:\s*dataTableTextRender/g) || []).length >= 33);
});
