import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { runCommand } from "./command.mjs";
import {
  assessAudit,
  checkDmgArchs,
  compareChecksums,
  compareSigningResults,
  compareVersions,
  extractDocumentVersion,
  extractIssDefaultVersion,
  extractNwVersion,
  latestStableNw,
  parseChecksums,
  parseTapSummary,
  selectDmgs,
} from "./pure.mjs";

const APP_NAME = "FreeWallet-Classic";

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function hashFile(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function filesBelow(root, directory = root) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    // Skip hidden entries (build staging folders and Finder metadata are not release assets).
    if (entry.name.startsWith(".")) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await filesBelow(root, path));
    else if (entry.isFile()) result.push({ path, name: relative(root, path).replaceAll("\\", "/") });
  }
  return result;
}

export async function runUnitStage(root) {
  const result = await runCommand("npm", ["test"], { cwd: root, timeoutMs: 15 * 60_000, maxBuffer: 40 * 1024 * 1024 });
  const summary = parseTapSummary(`${result.stdout}\n${result.stderr}`);
  return {
    status: result.status === 0 && summary.fail === 0 ? "PASS" : "FAIL",
    summary: summary.tests == null ? `npm test exited ${result.status}` : `${summary.pass} passed, ${summary.fail} failed, ${summary.skipped} skipped, ${summary.tests} total`,
    details: result.status === 0 ? [] : [`exit status ${result.status}`, ...result.stderr.split(/\r?\n/).filter(Boolean).slice(-20)],
    counts: summary,
  };
}

export async function runSigningStage({ root, runDir, app, previous, signingKeys, oldWalletProfile }) {
  if (!previous) return { status: "SKIP", summary: "--previous was not supplied", details: [] };
  const harness = join(root, "tests", "signing-harness", "harness.mjs");
  const work = join(runDir, "signing");
  await mkdir(work);
  const wallet = "freewallet-classic";
  const common = ["--wallet", wallet, "--keys", signingKeys, "--profile", oldWalletProfile, "--work", work];
  const beforeLabel = `previous-${process.pid}`;
  const afterLabel = `candidate-${process.pid}`;
  const before = await runCommand(process.execPath, [harness, "--app", previous, "--label", beforeLabel, ...common], { cwd: root, timeoutMs: 20 * 60_000, maxBuffer: 40 * 1024 * 1024 });
  if (before.status !== 0) return { status: "FAIL", summary: "previous build signing harness failed", details: [before.stderr || before.stdout].filter(Boolean) };
  const after = await runCommand(process.execPath, [harness, "--app", app, "--label", afterLabel, ...common], { cwd: root, timeoutMs: 20 * 60_000, maxBuffer: 40 * 1024 * 1024 });
  if (after.status !== 0) return { status: "FAIL", summary: "candidate build signing harness failed", details: [after.stderr || after.stdout].filter(Boolean) };
  const beforeFile = join(work, "results", `${wallet}-${beforeLabel}.json`);
  const afterFile = join(work, "results", `${wallet}-${afterLabel}.json`);
  const beforeJson = JSON.parse(await readFile(beforeFile, "utf8"));
  const afterJson = JSON.parse(await readFile(afterFile, "utf8"));
  const errors = compareSigningResults(beforeJson, afterJson);
  const compared = await runCommand(process.execPath, [join(root, "tests", "signing-harness", "compare.mjs"), "--files", beforeFile, afterFile], { cwd: root, timeoutMs: 120_000 });
  if (compared.status !== 0 && !errors.length) errors.push("signing harness comparison command reported a difference");
  const cases = Object.keys(afterJson.cases || {}).length;
  return {
    status: errors.length ? "FAIL" : "PASS",
    summary: errors.length ? `${errors.length} signing compatibility problem(s)` : `${cases} signing cases match and Bitcoin message signatures verify`,
    details: errors.length ? errors : ["deterministic transactions are byte-identical", "old-wallet profile unlocked with matching addresses", "message signatures verified under the Bitcoin message prefix"],
  };
}

async function commandCheck(command, args, success, timeoutMs = 120_000) {
  const result = await runCommand(command, args, { timeoutMs });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return { ok: result.status === 0 && (!success || success.test(output)), output, status: result.status };
}

export async function runReleaseFilesStage({ root, runDir, app, assets }) {
  if (!assets) return [{ name: "release artifacts", status: "SKIP", summary: "--assets was not supplied", details: [] }];
  const checks = [];
  const files = await filesBelow(assets);
  const selection = selectDmgs(files.map((file) => file.name), APP_NAME);
  for (const problem of selection.problems) checks.push({ name: "DMG selection", status: "FAIL", summary: problem, details: [] });
  if (selection.ok) checks.push({ name: "DMG selection", status: "PASS", summary: selection.selected.map((item) => item.name).join(", "), details: [] });
  for (const { kind, name: dmgName } of selection.selected) {
    const dmg = files.find((file) => file.name === dmgName).path;
    const signature = await commandCheck("codesign", ["--verify", "--deep", "--strict", dmg]);
    checks.push({ name: `DMG code signature (${kind})`, status: signature.ok ? "PASS" : "FAIL", summary: signature.ok ? "codesign verification passed" : "codesign verification failed", details: signature.ok ? [] : [signature.output] });
    const policy = await commandCheck("spctl", ["-a", "-vv", "-t", "open", "--context", "context:primary-signature", dmg], /Notarized Developer ID/i);
    checks.push({ name: `DMG notarization policy (${kind})`, status: policy.ok ? "PASS" : "FAIL", summary: policy.ok ? "Notarized Developer ID accepted" : "spctl did not report Notarized Developer ID", details: [policy.output].filter(Boolean) });
    const staple = await commandCheck("xcrun", ["stapler", "validate", dmg], /validate action worked|ticket.*valid/i);
    checks.push({ name: `DMG stapled ticket (${kind})`, status: staple.ok ? "PASS" : "FAIL", summary: staple.ok ? "stapler validation passed" : "stapler validation failed", details: [staple.output].filter(Boolean) });
    const mount = join(runDir, `dmg-mount-${kind}-${process.pid}`);
    await mkdir(mount);
    const attached = await runCommand("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg], { timeoutMs: 120_000 });
    if (attached.status !== 0) {
      checks.push({ name: `DMG contents (${kind})`, status: "FAIL", summary: "read-only mount failed", details: [attached.stderr] });
    } else {
      try {
        const background = await exists(join(mount, ".background", "mac-installer-bg.png"));
        const info = await runCommand("diskutil", ["info", mount]);
        const volumeName = /^\s*Volume Name:\s*(.+)$/m.exec(info.stdout)?.[1]?.trim() || null;
        const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
        // Match release/make-dmg.sh, which names the volume "<app bundle name> <CFBundleShortVersionString>".
        const expected = `${basename(app, ".app")} ${packageJson.version}`;
        const problems = [];
        if (!background) problems.push(".background/mac-installer-bg.png is missing");
        if (volumeName !== expected) problems.push(`volume name is ${volumeName || "unknown"}, expected ${expected}`);
        checks.push({ name: `DMG contents (${kind})`, status: problems.length ? "FAIL" : "PASS", summary: problems.length ? "mounted DMG content check failed" : `background and volume name ${expected} are correct`, details: problems });
        const innerApp = (await readdir(mount)).find((entry) => entry.endsWith(".app"));
        const exec = innerApp ? await runCommand("plutil", ["-extract", "CFBundleExecutable", "raw", join(mount, innerApp, "Contents", "Info.plist")]) : null;
        if (!exec || exec.status !== 0) {
          checks.push({ name: `DMG architectures (${kind})`, status: "FAIL", summary: innerApp ? "CFBundleExecutable unreadable" : "no .app in the DMG", details: exec ? [exec.stderr] : [] });
        } else {
          const lipo = await runCommand("lipo", ["-archs", join(mount, innerApp, "Contents", "MacOS", exec.stdout.trim())]);
          const arch = lipo.status === 0 ? checkDmgArchs(kind, lipo.stdout) : { ok: false, got: lipo.stderr.trim() || "lipo failed", expected: "" };
          checks.push({ name: `DMG architectures (${kind})`, status: arch.ok ? "PASS" : "FAIL", summary: `${arch.got}; expected ${arch.expected}`, details: [] });
        }
      } finally {
        await runCommand("hdiutil", ["detach", mount], { timeoutMs: 120_000 });
      }
    }
  }

  const checksumsPath = join(assets, "checksums.txt");
  if (!(await exists(checksumsPath))) {
    checks.push({ name: "artifact checksums", status: "FAIL", summary: "checksums.txt is missing", details: [] });
  } else {
    const parsed = parseChecksums(await readFile(checksumsPath, "utf8"));
    const actual = new Map();
    // Hash every downloadable asset (RELEASE-NOTES.md is release body text, not a download).
    const unhashed = new Set(["checksums.txt", "RELEASE-NOTES.md"]);
    for (const file of files.filter((item) => !unhashed.has(item.name))) actual.set(file.name, await hashFile(file.path));
    const errors = [...parsed.errors, ...compareChecksums(parsed.entries, actual)];
    checks.push({ name: "artifact checksums", status: errors.length ? "FAIL" : "PASS", summary: errors.length ? `${errors.length} checksum problem(s)` : `${actual.size} artifact checksum(s) match`, details: [...errors, ...[...actual.keys()].map((name) => `hashed: ${name}`), ...files.filter((item) => item.name === "RELEASE-NOTES.md").map(() => "not hashed: RELEASE-NOTES.md (release text, not a download)")] });
  }

  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const plist = await runCommand("plutil", ["-extract", "CFBundleShortVersionString", "raw", join(app, "Contents", "Info.plist")]);
  const issPath = join(root, "misc", "FreeWallet-Classic.iss");
  const changelog = join(root, "CHANGELOG.md");
  const releaseNotes = await exists(join(assets, "RELEASE-NOTES.md")) ? join(assets, "RELEASE-NOTES.md") : join(root, "RELEASE-NOTES.md");
  const versions = {
    "package.json": packageJson.version,
    "Info.plist": plist.status === 0 ? plist.stdout.trim() : null,
    "Inno Setup default": await exists(issPath) ? extractIssDefaultVersion(await readFile(issPath, "utf8")) : null,
    "CHANGELOG.md": await exists(changelog) ? extractDocumentVersion(await readFile(changelog, "utf8")) : null,
    "RELEASE-NOTES.md": await exists(releaseNotes) ? extractDocumentVersion(await readFile(releaseNotes, "utf8")) : null,
  };
  const compared = compareVersions(versions);
  checks.push({ name: "release version agreement", status: compared.errors.length ? "FAIL" : "PASS", summary: compared.errors.length ? "release versions disagree" : `all present version sources agree on ${compared.version}`, details: [...Object.entries(versions).map(([name, value]) => `${name}: ${value ?? "not present or no default"}`), ...compared.errors] });
  return checks;
}

export async function runLibrariesStage(root) {
  const checks = [];
  const audit = await runCommand("npm", ["audit", "--omit=dev", "--json"], { cwd: root, timeoutMs: 10 * 60_000, maxBuffer: 40 * 1024 * 1024 });
  try {
    const assessed = assessAudit(JSON.parse(audit.stdout));
    checks.push({
      name: "production dependency audit",
      status: assessed.blocking.length ? "FAIL" : "PASS",
      summary: assessed.blocking.length ? `${assessed.blocking.length} fixable high or critical vulnerability(ies)` : `${assessed.rows.length} production vulnerability record(s), none are fixable high or critical`,
      details: assessed.rows.map((row) => `${row.severity} ${row.name}, fix available: ${row.fixAvailable ? "yes" : "no"}${row.via.length ? `, ${row.via.join("; ")}` : ""}`),
    });
  } catch (error) {
    checks.push({ name: "production dependency audit", status: "FAIL", summary: `npm audit output could not be assessed: ${error.message}`, details: [audit.stderr] });
  }

  try {
    const response = await fetch("https://nwjs.io/versions.json", { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const latest = latestStableNw(await response.json());
    const current = extractNwVersion(await readFile(join(root, "release", "build.mjs"), "utf8"));
    checks.push({ name: "NW.js release", status: current === latest ? "PASS" : "FAIL", summary: current === latest ? `build uses latest stable NW.js ${current}` : `build uses NW.js ${current || "unknown"}, latest stable is ${latest}`, details: [] });
  } catch (error) {
    checks.push({ name: "NW.js release", status: "FAIL", summary: `could not compare NW.js versions: ${error.message}`, details: [] });
  }

  const alerts = await runCommand("gh", ["api", "-H", "Accept: application/vnd.github+json", "repos/jdogresorg/freewallet-desktop/dependabot/alerts?state=open&per_page=100"], { cwd: root, timeoutMs: 60_000 });
  if (alerts.status !== 0) {
    checks.push({ name: "Dependabot alerts", status: "SKIP", summary: "gh could not access Dependabot alerts", details: [alerts.stderr || alerts.error].filter(Boolean) });
  } else {
    try {
      const rows = JSON.parse(alerts.stdout);
      checks.push({ name: "Dependabot alerts", status: "PASS", summary: `${rows.length} open alert(s) reported for the repository`, details: rows.map((row) => `${row.security_advisory?.severity || "unknown"} ${row.dependency?.package?.name || "unknown package"}: ${row.security_advisory?.summary || "no summary"}`) });
    } catch (error) {
      checks.push({ name: "Dependabot alerts", status: "SKIP", summary: `gh response was not JSON: ${error.message}`, details: [] });
    }
  }
  return checks;
}
