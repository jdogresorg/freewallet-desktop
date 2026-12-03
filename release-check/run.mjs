#!/usr/bin/env node

import process from "node:process";
import { readFile, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib/pure.mjs";
import { check, writeReport } from "./lib/report.mjs";
import { runLibrariesStage, runReleaseFilesStage, runSigningStage, runUnitStage } from "./lib/stages.mjs";
import { runUiStages } from "./lib/ui.mjs";
import { runTestnetStage } from "./lib/testnet.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return `Usage: npm run release-check -- --app <built .app> [options]

Options:
  --assets <dir>                 Release artifact directory containing the DMG and checksums.txt
  --previous <app>               Previous release app for signing compatibility
  --signing-keys <file>          Local uncommitted signing harness test-keys.json
  --old-wallet-profile <dir>     Local old-wallet profile used by the signing harness
  --full                         Add live Bitcoin testnet4 signing and broadcast checks
  --testnet-secret <file>        Mode 0600 wallet passphrase file for --full
  --testnet-password <file>      Mode 0600 wallet password file for --full
  --timeout-minutes <number>     Confirmation timeout for --full, default 90
  --config <file>                Configuration file, default release-check/config.json
  --help                         Show this help`;
}

async function directory(path, label) {
  const info = await stat(path);
  if (!info.isDirectory()) throw new Error(`${label} is not a directory: ${path}`);
}

function add(checks, stage, item) {
  checks.push(check(stage, item.name || stage, item.status, item.summary, item.details || []));
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(`Error: ${error.message}\n\n${usage()}`); process.exitCode = 2; return; }
  if (options.help) { console.log(usage()); return; }
  options.app = resolve(options.app);
  if (options.assets) options.assets = resolve(options.assets);
  if (options.previous) options.previous = resolve(options.previous);
  if (options.signingKeys) options.signingKeys = resolve(options.signingKeys);
  if (options.oldWalletProfile) options.oldWalletProfile = resolve(options.oldWalletProfile);
  if (options.testnetSecret) options.testnetSecret = resolve(options.testnetSecret);
  if (options.testnetPassword) options.testnetPassword = resolve(options.testnetPassword);
  options.config = resolve(options.config || join(ROOT, "release-check", "config.json"));
  await directory(options.app, "--app");
  if (!options.app.endsWith(".app")) throw new Error("--app must name a macOS .app bundle");
  if (options.assets) await directory(options.assets, "--assets");
  if (options.previous) await directory(options.previous, "--previous");
  const config = JSON.parse(await readFile(options.config, "utf8"));
  const startedAt = new Date().toISOString();
  const stamp = startedAt.replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
  const runDir = join(ROOT, "tmp", "release-check", stamp);
  await mkdir(runDir, { recursive: true });
  const checks = [];
  const reportPath = join(runDir, "REPORT.md");

  try {
    add(checks, "unit", { name: "repository unit tests", ...await runUnitStage(ROOT) });

    add(checks, "signing", { name: "signing compatibility", ...await runSigningStage({
      root: ROOT,
      runDir,
      app: options.app,
      previous: options.previous,
      signingKeys: options.signingKeys,
      oldWalletProfile: options.oldWalletProfile,
    }) });

    try {
      const ui = await runUiStages({ app: options.app, runDir, config });
      for (const item of ui.pageChecks) add(checks, "pages", item);
      add(checks, "pages", {
        name: "app process lifecycle",
        status: "PASS",
        summary: `started and stopped recorded pid ${ui.pid} over the DevTools pipe`,
        details: [`warnings recorded: ${ui.warnings.length}`, `HTTP 429 responses: ${ui.rateLimited.length}`, `page sweep address: ${ui.sweepAddress || "watch-only"}`, `steps that never went idle: ${ui.settleTimeouts.length}`, ...ui.settleTimeouts.slice(0, 10).map((item) => `busy ${item}`), `app copy: ${ui.appCopy}`, ...ui.rateLimited.slice(0, 20).map((item) => `429 ${item}`), ...ui.warnings.map((item) => `${item.step}: ${item.text}`)],
      });
      for (const item of ui.composeChecks) add(checks, "compose", item);
    } catch (error) {
      add(checks, "pages", { name: "page sweep", status: "FAIL", summary: error.message, details: [] });
      add(checks, "compose", { name: "unsigned transaction forms", status: "FAIL", summary: "compose checks could not run because the app UI stage failed", details: [] });
    }

    for (const item of await runReleaseFilesStage({ root: ROOT, runDir, app: options.app, assets: options.assets })) add(checks, "release-files", item);
    for (const item of await runLibrariesStage(ROOT)) add(checks, "libraries", item);

    if (options.full) {
      const testnetChecks = await runTestnetStage({
        app: options.app,
        runDir,
        config,
        secretFile: options.testnetSecret,
        passwordFile: options.testnetPassword,
        timeoutMinutes: options.timeoutMinutes,
      });
      for (const item of testnetChecks) add(checks, "testnet", item);
    } else {
      add(checks, "testnet", { name: "Bitcoin testnet4 signed transactions", status: "SKIP", summary: "quick mode does not broadcast; pass --full to enable", details: [] });
    }
  } catch (error) {
    add(checks, "runner", { name: "unexpected runner error", status: "FAIL", summary: error.stack || error.message, details: [] });
  }

  const finishedAt = new Date().toISOString();
  await writeReport(reportPath, { startedAt, finishedAt, options, checks });
  console.log(`Release check report: ${reportPath}`);
  const failures = checks.filter((item) => item.status === "FAIL").length;
  console.log(`${checks.length - failures} non-failing checks, ${failures} failing checks`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
