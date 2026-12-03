const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

const purePromise = import("../release-check/lib/pure.mjs");
const reportPromise = import("../release-check/lib/report.mjs");
const btcPromise = import("./signing-harness/lib/btc.mjs");

test("release-check argument parser accepts quick and full modes", async () => {
  const { parseArgs } = await purePromise;
  assert.deepEqual(parseArgs(["--app", "Build.app"]), { app: "Build.app", full: false, timeoutMinutes: 90 });
  assert.deepEqual(parseArgs([
    "--app", "Build.app", "--previous", "Old.app", "--signing-keys", "keys.json",
    "--old-wallet-profile", "profile", "--full", "--testnet-secret", "secret",
    "--testnet-password", "password", "--timeout-minutes", "12.5",
  ]), {
    app: "Build.app", previous: "Old.app", signingKeys: "keys.json", oldWalletProfile: "profile",
    full: true, testnetSecret: "secret", testnetPassword: "password", timeoutMinutes: 12.5,
  });
});

test("release-check argument parser rejects incomplete and unknown options", async () => {
  const { parseArgs } = await purePromise;
  assert.throws(() => parseArgs([]), /--app is required/);
  assert.throws(() => parseArgs(["--app", "a", "--wat"]), /unknown option/);
  assert.throws(() => parseArgs(["--app", "a", "--previous", "b"]), /requires --signing-keys/);
  assert.throws(() => parseArgs(["--app", "a", "--full"]), /requires --testnet-secret/);
  assert.throws(() => parseArgs(["--app", "a", "--timeout-minutes", "0"]), /positive number/);
});

test("TAP summary uses the final Node test counters", async () => {
  const { parseTapSummary } = await purePromise;
  assert.deepEqual(parseTapSummary("# tests 1\n# pass 1\n# fail 0\n# tests 9\n# suites 2\n# pass 7\n# fail 1\n# skipped 1\n# cancelled 0\n# todo 0\n"), {
    tests: 9, suites: 2, pass: 7, fail: 1, cancelled: 0, skipped: 1, todo: 0,
  });
});

test("checksum parser accepts GNU and BSD formats and compares every file", async () => {
  const { parseChecksums, compareChecksums } = await purePromise;
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const parsed = parseChecksums(`${a}  one.dmg\nSHA256 (nested/two.zip) = ${b}\n`);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual([...parsed.entries], [["one.dmg", a], ["nested/two.zip", b]]);
  assert.deepEqual(compareChecksums(parsed.entries, new Map([["one.dmg", a], ["nested/two.zip", b]])), []);
  assert.deepEqual(compareChecksums(parsed.entries, new Map([["one.dmg", b], ["extra.txt", a]])).sort(), [
    "extra.txt is missing from checksums.txt",
    "nested/two.zip is listed but missing from the assets directory",
    "one.dmg checksum mismatch",
  ]);
});

test("checksum parser rejects malformed and duplicate lines", async () => {
  const { parseChecksums } = await purePromise;
  const hash = "c".repeat(64);
  const parsed = parseChecksums(`bad line\n${hash} file\n${hash} file\n`);
  assert.deepEqual(parsed.errors, ["line 1 is not a SHA-256 entry", "duplicate checksum entry for file"]);
});

test("version helpers compare package, plist, installer, changelog and notes", async () => {
  const { extractDocumentVersion, extractIssDefaultVersion, compareVersions, extractNwVersion, latestStableNw } = await purePromise;
  assert.equal(extractDocumentVersion("Version 0.10.0 - date\nnotes"), "0.10.0");
  assert.equal(extractDocumentVersion("# Release v0.10.0\nnotes"), "0.10.0");
  assert.equal(extractIssDefaultVersion('#define AppVersion "0.10.0"'), "0.10.0");
  assert.equal(extractIssDefaultVersion("#ifndef AppVersion\n#error supplied externally\n#endif"), null);
  assert.deepEqual(compareVersions({ package: "0.10.0", plist: "0.10.0", iss: null }), { version: "0.10.0", errors: [] });
  assert.deepEqual(compareVersions({ package: "0.10.0", plist: "0.9.9" }).errors, ["plist has 0.9.9, expected 0.10.0"]);
  assert.equal(extractNwVersion('const DEFAULT_NW_VERSION = "0.121.0";'), "0.121.0");
  assert.equal(latestStableNw({ versions: [{ version: "0.120.1" }, { version: "v0.121.0" }, { version: "0.122.0-beta1" }] }), "0.121.0");
});

test("audit assessment blocks only fixable high and critical findings", async () => {
  const { assessAudit } = await purePromise;
  const result = assessAudit({ vulnerabilities: {
    lowpkg: { severity: "low", fixAvailable: true, via: ["advisory"] },
    highfixed: { severity: "high", fixAvailable: { name: "highfixed", version: "2" }, via: [{ title: "bad" }] },
    highunfixed: { severity: "high", fixAvailable: false, via: [] },
  } });
  assert.deepEqual(result.blocking.map((row) => row.name), ["highfixed"]);
  assert.equal(result.rows.length, 3);
});

test("compose response comparison distinguishes success, address data refusal and code failure", async () => {
  const { classifyComposeResponse } = await purePromise;
  assert.equal(classifyComposeResponse({ body: { result: "00ff" } }).status, "PASS");
  assert.equal(classifyComposeResponse({ body: { error: { message: "insufficient funds at source" } } }).status, "SKIP");
  assert.equal(classifyComposeResponse({ body: { error: { message: "unsupported operand type int and str" } } }).status, "FAIL");
  assert.equal(classifyComposeResponse({ networkError: "connection refused" }).status, "FAIL");
  const defect = { body: { error: { message: "Error composing destroy transaction via API: validate() missing 1 required positional argument: 'tag'" } } };
  assert.equal(classifyComposeResponse(defect).status, "FAIL");
  assert.equal(classifyComposeResponse(defect, ["validate() missing 1 required positional argument: 'tag'"]).status, "SKIP");
  assert.match(classifyComposeResponse(defect, ["validate() missing"]).message, /^server defect, not wallet code/);
});

test("signing result comparison catches deterministic, verification and profile changes", async () => {
  const { compareSigningResults } = await purePromise;
  const base = { profile: { ok: true }, cases: { deterministic: { status: "ok", deterministic: true, sha256: "a", verify: { ok: true } }, randomized: { status: "ok", deterministic: false, skeleton: "s", verify: { ok: true } } } };
  assert.deepEqual(compareSigningResults(base, structuredClone(base)), []);
  const bytes = structuredClone(base); bytes.cases.deterministic.sha256 = "b";
  assert.match(compareSigningResults(base, bytes).join(" "), /bytes differ/);
  const invalid = structuredClone(base); invalid.cases.randomized.verify.ok = false;
  assert.match(compareSigningResults(base, invalid).join(" "), /verification failed/);
  const profile = structuredClone(base); profile.profile.ok = false;
  assert.match(compareSigningResults(base, profile).join(" "), /old-wallet profile/);
});

test("signing harness hashes messages with the Bitcoin message prefix", async () => {
  const { bitcoinMessageDigestOnce } = await btcPromise;
  assert.equal(bitcoinMessageDigestOnce("release check").toString("hex"), "8b21972153a2634382d8ed3855d6dabffa6c82f3d466b0f418b015fbf132dde9");
});

test("transaction helpers parse legacy and segwit shapes, compute txids and enforce spend caps", async () => {
  const { validateTransactionHex, transactionId, validateSpendCap, isTxid, collectTxids } = await purePromise;
  const legacy = "01000000" + "01" + "00".repeat(32) + "ffffffff" + "00" + "ffffffff" + "01" + "e803000000000000" + "01" + "51" + "00000000";
  const parsed = validateTransactionHex(legacy);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.inputs, 1);
  assert.equal(parsed.outputs, 1);
  assert.equal(parsed.outputValue, 1000n);
  const segwit = "02000000" + "0001" + "01" + "00".repeat(32) + "ffffffff" + "00" + "ffffffff" + "01" + "e803000000000000" + "01" + "51" + "01" + "01" + "00" + "00000000";
  assert.equal(validateTransactionHex(segwit).segwit, true);
  const txid = transactionId(legacy);
  assert.equal(txid, "cdb9f8dfefadc40b90a8eb090bcadc4d9a83ad5fbe38645e3e9b2fa234f032de");
  assert.equal(isTxid(txid), true);
  assert.deepEqual(collectTxids({ tx_hash: txid, signature: "f".repeat(64), nested: { txid } }), [txid]);
  assert.deepEqual(validateSpendCap([0.1, 0.2], 0.3), { ok: true, total: 0.30000000000000004, cap: 0.3 });
  assert.equal(validateSpendCap([0.1, 0.1], 0.3).ok, true);
  assert.equal(validateTransactionHex(`${legacy}00`).ok, false);
  assert.equal(validateTransactionHex("xyz").ok, false);
});

test("report rendering includes every status and writeReport creates the Markdown file", async () => {
  const { check, renderReport, writeReport } = await reportPromise;
  const checks = [
    check("unit", "tests", "PASS", "all good"),
    check("assets", "DMG", "FAIL", "bad signature", ["codesign failed"]),
    check("testnet", "broadcast", "SKIP", "quick mode"),
  ];
  const data = { startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:01:00.000Z", options: { full: false, app: "/Build.app" }, checks };
  const markdown = renderReport(data);
  assert.match(markdown, /Overall: \*\*FAIL\*\*/);
  assert.match(markdown, /1 PASS, 1 FAIL, 1 SKIP/);
  assert.match(markdown, /### FAIL: DMG/);
  const directory = await mkdtemp(join(tmpdir(), "freewallet-release-check-test-"));
  const path = join(directory, "REPORT.md");
  assert.equal(await writeReport(path, data), markdown);
  assert.equal(await readFile(path, "utf8"), markdown);
  await assert.rejects(writeReport(path, data), /EEXIST/);
});

test("DMG selection expects exactly the osx64 and osxarm64 DMGs", async () => {
  const lib = await purePromise;
  const ok = lib.selectDmgs(['FreeWallet-Classic.osx64.dmg', 'FreeWallet-Classic.osxarm64.dmg', 'checksums.txt'], 'FreeWallet-Classic');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.selected.map((d) => d.kind), ['osx64', 'osxarm64']);
  assert.deepEqual(ok.selected.map((d) => d.name), ['FreeWallet-Classic.osx64.dmg', 'FreeWallet-Classic.osxarm64.dmg']);
});

test("DMG selection fails and names a missing osxarm64 DMG", async () => {
  const lib = await purePromise;
  const only = lib.selectDmgs(['FreeWallet-Classic.osx64.dmg'], 'FreeWallet-Classic');
  assert.equal(only.ok, false);
  assert.deepEqual(only.problems, ['missing FreeWallet-Classic.osxarm64.dmg']);
  assert.deepEqual(lib.selectDmgs(['FreeWallet-Classic.osxarm64.dmg'], 'FreeWallet-Classic').problems, ['missing FreeWallet-Classic.osx64.dmg']);
  assert.equal(lib.selectDmgs([], 'FreeWallet-Classic').problems.length, 2);
});

test("DMG selection fails on an extra or misnamed DMG", async () => {
  const lib = await purePromise;
  const extra = lib.selectDmgs(['FreeWallet-Classic.osx64.dmg', 'FreeWallet-Classic.osxarm64.dmg', 'Other.dmg'], 'FreeWallet-Classic');
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.problems, ['unexpected DMG Other.dmg']);
  assert.equal(lib.selectDmgs(['FreeWallet-Classic.dmg', 'FreeWallet-Classic.osxarm64.dmg'], 'FreeWallet-Classic').ok, false);
});

test("DMG architecture rule wants universal for osx64 and arm64 only for osxarm64", async () => {
  const lib = await purePromise;
  assert.equal(lib.checkDmgArchs('osx64', 'x86_64 arm64\n').ok, true);
  assert.equal(lib.checkDmgArchs('osx64', 'arm64 x86_64').ok, true);
  assert.equal(lib.checkDmgArchs('osx64', 'arm64').ok, false);
  assert.equal(lib.checkDmgArchs('osx64', 'x86_64').ok, false);
  assert.equal(lib.checkDmgArchs('osxarm64', 'arm64\n').ok, true);
  assert.equal(lib.checkDmgArchs('osxarm64', 'x86_64 arm64').ok, false);
  assert.equal(lib.checkDmgArchs('osxarm64', '').ok, false);
  assert.deepEqual(lib.parseLipoArchs('x86_64 arm64\n'), ['x86_64', 'arm64']);
});
