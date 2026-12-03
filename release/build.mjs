#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import process from "node:process";

const DEFAULT_NW_VERSION = "0.121.0";
const SUPPORTED_PLATFORMS = new Set([
  "osx-arm64",
  "osx-x64",
  "win-x64",
  "win-ia32",
  "linux-x64",
]);
// Community FFmpeg builds with the proprietary codecs (AAC, H.264) that stock NW.js leaves out
// (published SHA-256 values from https://github.com/nwjs-ffmpeg-prebuilt/nwjs-ffmpeg-prebuilt/releases)
const FFMPEG_PREBUILT = {
  "0.121.0": {
    "osx-arm64": "2b2a0d9eed6a23e39f243296ca336450c8483cc097f438236c0d8a93c60440b5",
    "osx-x64": "bd6896eff8b4d95939b4934d2d71a8529ec65b65800bbd8ead1da61334ecb05b",
    "win-x64": "7d6fdb469cc4361b6e250810e03ab51da28440ca6db3d498c613114b232fbd36",
    "win-ia32": "279d0b44ce8e6b0324ead22a8b73a898f3e3b3b202a36097d3eb0dc25dad1fe1",
    "linux-x64": "38fc9c42f528da48cec2b20dc73fc109a0095ead15e23d62ad47e20f75ad0ab6",
  },
};
const FFMPEG_LIBRARY = { osx: "libffmpeg.dylib", win: "ffmpeg.dll", linux: "libffmpeg.so" };

const STAGE_ENTRIES = ["css", "html", "images", "js", "index.html", "package.json"];

function usage(message) {
  if (message) {
    console.error(`Error: ${message}`);
  }
  console.error(
    "Usage: node release/build.mjs --app-dir <absolute repo path> --out <absolute dir> " +
      "[--nw 0.121.0] [--flavor normal|sdk] " +
      "[--platforms osx-arm64,osx-x64,win-x64,win-ia32,linux-x64]",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    nw: DEFAULT_NW_VERSION,
    flavor: "normal",
    platforms: [...SUPPORTED_PLATFORMS],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!["--app-dir", "--out", "--nw", "--flavor", "--platforms"].includes(flag)) {
      usage(`unknown option ${flag}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      usage(`missing value for ${flag}`);
    }
    index += 1;
    if (flag === "--platforms") {
      options.platforms = value.split(",").filter(Boolean);
    } else {
      options[flag.slice(2).replace("-", "")] = value;
    }
  }

  if (!options.appdir || !options.out) {
    usage("--app-dir and --out are required");
  }
  if (!isAbsolute(options.appdir) || !isAbsolute(options.out)) {
    usage("--app-dir and --out must be absolute paths");
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(options.nw)) {
    usage("--nw must be a version such as 0.121.0");
  }
  if (!["normal", "sdk"].includes(options.flavor)) {
    usage("--flavor must be normal or sdk");
  }
  if (options.platforms.length === 0) {
    usage("--platforms must contain at least one platform");
  }
  for (const platform of options.platforms) {
    if (!SUPPORTED_PLATFORMS.has(platform)) {
      usage(`unsupported platform ${platform}`);
    }
  }
  options.platforms = [...new Set(options.platforms)];
  return options;
}

function commandText(command, args) {
  return [command, ...args]
    .map((part) => (/^[A-Za-z0-9_./:=+-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

function run(command, args, options = {}) {
  console.log(`$ ${commandText(command, args)}`);
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowFailure) {
    if (options.capture && result.stderr) {
      process.stderr.write(result.stderr);
    }
    throw new Error(`${command} exited with status ${result.status}`);
  }
  return result;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function configPath(root, value, label) {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) {
    throw new Error(`${label} must be a non-empty relative path`);
  }
  const result = resolve(root, value);
  const rel = relative(root, result);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${label} must stay inside the app directory`);
  }
  return result;
}

function validateConfig(config, appDir) {
  if (!config || typeof config !== "object") {
    throw new Error("release/app.config.json must contain an object");
  }
  if (typeof config.bundleIdentifier !== "string" || !config.bundleIdentifier.includes(".")) {
    throw new Error("bundleIdentifier is required");
  }
  configPath(appDir, config.macIcon, "macIcon");
  if (!Array.isArray(config.urlSchemes) || config.urlSchemes.length === 0) {
    throw new Error("urlSchemes must be a non-empty array");
  }
  for (const entry of config.urlSchemes) {
    if (
      !entry ||
      typeof entry.name !== "string" ||
      typeof entry.scheme !== "string" ||
      !/^[A-Za-z][A-Za-z0-9+.-]*$/.test(entry.scheme)
    ) {
      throw new Error("each URL scheme needs a name and valid scheme");
    }
  }
  if (!config.linux || typeof config.linux !== "object") {
    throw new Error("linux configuration is required");
  }
  for (const key of ["icon", "installer", "desktop"]) {
    configPath(appDir, config.linux[key], `linux.${key}`);
  }
  if (!config.windows || typeof config.windows !== "object") {
    throw new Error("windows configuration is required");
  }
  configPath(appDir, config.windows.icon, "windows.icon");
  for (const key of ["productName", "companyName", "companyShortName", "productShortName", "internalName", "copyright"]) {
    if (typeof config.windows[key] !== "string" || config.windows[key] === "") {
      throw new Error(`windows.${key} is required`);
    }
  }
}

function archiveName(version, flavor, platform) {
  const prefix = flavor === "sdk" ? "nwjs-sdk" : "nwjs";
  const extension = platform === "linux-x64" ? "tar.gz" : "zip";
  return `${prefix}-v${version}-${platform}.${extension}`;
}

async function download(url, destination) {
  const temporary = `${destination}.download-${process.pid}-${Date.now()}`;
  console.log(`Downloading ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`download failed with HTTP ${response.status}: ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: "wx" }));
  await rename(temporary, destination);
}

async function sha256(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

function expectedHash(contents, filename) {
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === filename) {
      return match[1].toLowerCase();
    }
  }
  throw new Error(`${filename} is not listed in SHASUMS256.txt`);
}

async function ensureArchive(cacheDir, version, flavor, platform) {
  const versionDir = join(cacheDir, `v${version}`);
  await mkdir(versionDir, { recursive: true });
  const baseUrl = `https://dl.nwjs.io/v${version}`;
  const sumsPath = join(versionDir, "SHASUMS256.txt");
  if (!(await exists(sumsPath))) {
    await download(`${baseUrl}/SHASUMS256.txt`, sumsPath);
  }

  const filename = archiveName(version, flavor, platform);
  const archivePath = join(versionDir, filename);
  const wanted = expectedHash(await readFile(sumsPath, "utf8"), filename);
  if (!(await exists(archivePath))) {
    await download(`${baseUrl}/${filename}`, archivePath);
  }
  const actual = await sha256(archivePath);
  if (actual !== wanted) {
    throw new Error(`SHA-256 mismatch for ${archivePath}: expected ${wanted}, got ${actual}`);
  }
  console.log(`Verified ${filename}`);
  return { archivePath, filename };
}

// Download, verify and extract the community FFmpeg library for one platform, returning its path
async function ensureFfmpeg(cacheDir, version, platform) {
  const wanted = FFMPEG_PREBUILT[version] && FFMPEG_PREBUILT[version][platform];
  if (!wanted) {
    throw new Error(`no pinned community FFmpeg build for NW.js ${version} ${platform}; add its SHA-256 to FFMPEG_PREBUILT`);
  }
  const dir = join(cacheDir, "ffmpeg", version);
  await mkdir(dir, { recursive: true });
  const filename = `${version}-${platform}.zip`;
  const zipPath = join(dir, filename);
  if (!(await exists(zipPath))) {
    await download(`https://github.com/nwjs-ffmpeg-prebuilt/nwjs-ffmpeg-prebuilt/releases/download/${version}/${filename}`, zipPath);
  }
  const actual = await sha256(zipPath);
  if (actual !== wanted) {
    throw new Error(`SHA-256 mismatch for ${zipPath}: expected ${wanted}, got ${actual}`);
  }
  console.log(`Verified ${filename}`);
  const root = await ensureExtracted(join(cacheDir, "ffmpeg"), { archivePath: zipPath, filename });
  const library = FFMPEG_LIBRARY[platform.split("-")[0]];
  const found = await findFiles(root, library);
  if (found.length !== 1) {
    throw new Error(`expected one ${library} in ${filename}, found ${found.length}`);
  }
  return found[0];
}

// List regular files with a given name below a directory (symlinks are skipped)
async function findFiles(root, name) {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await findFiles(path, name)));
    else if (entry.isFile() && entry.name === name) out.push(path);
  }
  return out;
}

// Replace the stock FFmpeg library in a built runtime with the community build
async function replaceFfmpeg(root, source) {
  const name = source.split("/").at(-1);
  const targets = await findFiles(root, name);
  if (targets.length !== 1) {
    throw new Error(`expected one ${name} under ${root}, found ${targets.length}`);
  }
  await cp(source, targets[0], { force: true });
  console.log(`Replaced ${relative(root, targets[0])} with the community FFmpeg build`);
}

async function ensureExtracted(cacheDir, archive) {
  const extractionRoot = join(cacheDir, "extracted", archive.filename);
  const marker = join(extractionRoot, ".complete");
  if (await exists(marker)) {
    return extractionRoot;
  }
  if (await exists(extractionRoot)) {
    throw new Error(`incomplete extraction cache exists: ${extractionRoot}`);
  }
  await mkdir(extractionRoot, { recursive: true });
  if (archive.filename.endsWith(".zip")) {
    run("unzip", ["-q", archive.archivePath, "-d", extractionRoot]);
  } else {
    run("tar", ["-xzf", archive.archivePath, "-C", extractionRoot]);
  }
  await writeFile(marker, `${archive.filename}\n`, { flag: "wx" });
  return extractionRoot;
}

async function runtimeRoot(extractionRoot, markerName) {
  if (await exists(join(extractionRoot, markerName))) {
    return extractionRoot;
  }
  const entries = await readdir(extractionRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && (await exists(join(extractionRoot, entry.name, markerName)))) {
      return join(extractionRoot, entry.name);
    }
  }
  throw new Error(`could not find ${markerName} in ${extractionRoot}`);
}

async function copyChildren(source, destination) {
  for (const entry of await readdir(source)) {
    await cp(join(source, entry), join(destination, entry), {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
  }
}

const RUNTIME_EXCLUDE = /(\.d\.ts|\.map|\.src\.js|\.d\.mts|\.d\.cts)$|[\\/](es-modules|esm)([\\/]|$)/;

async function createStage(appDir, outDir) {
  const stage = join(outDir, "stage");
  const npmCache = join(outDir, "cache", "npm");
  await mkdir(stage);
  await mkdir(npmCache, { recursive: true });
  for (const entry of STAGE_ENTRIES) {
    const source = join(appDir, entry);
    if (!(await exists(source))) {
      throw new Error(`required app entry is missing: ${source}`);
    }
    await cp(source, join(stage, entry), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  }

  // Install into a side directory, then copy only runtime files into the stage
  // (type declarations, source maps and ES module mirrors are never loaded by index.html)
  const install = join(outDir, "npm-install");
  await mkdir(install);
  await cp(join(appDir, "package.json"), join(install, "package.json"), { errorOnExist: true, force: false });
  const lockfile = join(appDir, "package-lock.json");
  if (await exists(lockfile)) {
    await cp(lockfile, join(install, "package-lock.json"), { errorOnExist: true, force: false });
    run("npm", ["ci", "--omit=dev", "--prefix", install, "--cache", npmCache]);
  } else {
    console.log("No package-lock.json found; falling back to npm install --omit=dev.");
    run("npm", ["install", "--omit=dev", "--prefix", install, "--cache", npmCache]);
  }
  await cp(join(install, "node_modules"), join(stage, "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
    filter: (source) => !RUNTIME_EXCLUDE.test(source),
  });
  return stage;
}

function plistBuddy(args, options = {}) {
  return run("/usr/libexec/PlistBuddy", args, options);
}

function setPlistString(plist, key, value) {
  const quoted = `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const result = plistBuddy(["-c", `Set :${key} ${quoted}`, plist], {
    allowFailure: true,
    capture: true,
  });
  if (result.status !== 0) {
    plistBuddy(["-c", `Add :${key} string ${quoted}`, plist]);
  }
}

function addUrlSchemes(plist, schemes) {
  const existing = plistBuddy(["-c", "Print :CFBundleURLTypes", plist], {
    allowFailure: true,
    capture: true,
  });
  if (existing.status !== 0) {
    plistBuddy(["-c", "Add :CFBundleURLTypes array", plist]);
  }
  let index = 0;
  while (
    plistBuddy(["-c", `Print :CFBundleURLTypes:${index}`, plist], {
      allowFailure: true,
      capture: true,
    }).status === 0
  ) {
    index += 1;
  }
  for (const entry of schemes) {
    const urlName = `"${entry.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    plistBuddy(["-c", `Add :CFBundleURLTypes:${index} dict`, plist]);
    plistBuddy(["-c", `Add :CFBundleURLTypes:${index}:CFBundleURLName string ${urlName}`, plist]);
    plistBuddy(["-c", `Add :CFBundleURLTypes:${index}:CFBundleURLSchemes array`, plist]);
    plistBuddy([
      "-c",
      `Add :CFBundleURLTypes:${index}:CFBundleURLSchemes:0 string ${entry.scheme}`,
      plist,
    ]);
    index += 1;
  }
}

async function buildMac({ appDir, config, name, version, platformDir, extractionRoot, stage, ffmpeg }) {
  if (process.platform !== "darwin") {
    throw new Error("macOS builds require macOS because PlistBuddy updates Info.plist");
  }
  const root = await runtimeRoot(extractionRoot, "nwjs.app");
  const appPath = join(platformDir, `${name}.app`);
  await cp(join(root, "nwjs.app"), appPath, {
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
  });
  const appNw = join(appPath, "Contents", "Resources", "app.nw");
  await mkdir(appNw);
  await copyChildren(stage, appNw);
  await replaceFfmpeg(join(appPath, "Contents", "Frameworks"), ffmpeg);
  await cp(configPath(appDir, config.macIcon, "macIcon"), join(appPath, "Contents", "Resources", "app.icns"), {
    force: true,
  });

  const plist = join(appPath, "Contents", "Info.plist");
  setPlistString(plist, "CFBundleName", name);
  setPlistString(plist, "CFBundleDisplayName", name);
  setPlistString(plist, "CFBundleShortVersionString", version);
  setPlistString(plist, "CFBundleVersion", version);
  setPlistString(plist, "CFBundleIdentifier", config.bundleIdentifier);
  setPlistString(plist, "CFBundleIconFile", "app.icns");
  addUrlSchemes(plist, config.urlSchemes);
  return appPath;
}

// Brand the Windows exe with the wallet icon and version strings, as releases before 2.1.0 / 0.10.0 were
async function brandWindowsExe(exePath, { appDir, config, name, version }) {
  const PE = await import("pe-library");
  const ResEdit = await import("resedit");
  const win = config.windows;
  const exe = PE.NtExecutable.from(await readFile(exePath), { ignoreCert: true });
  const res = PE.NtExecutableResource.from(exe);
  const ico = ResEdit.Data.IconFile.from(await readFile(configPath(appDir, win.icon, "windows.icon")));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const main = groups.find((group) => group.id === "IDR_MAINFRAME") ?? groups[0];
  if (!main) {
    throw new Error(`no icon group found in ${exePath}`);
  }
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, main.id, main.lang, ico.icons.map((icon) => icon.data));
  const info = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  if (!info) {
    throw new Error(`no version info found in ${exePath}`);
  }
  const [major, minor, patch] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  info.setFileVersion(major, minor, patch, 0);
  info.setProductVersion(major, minor, patch, 0);
  for (const language of info.getAllLanguagesForStringValues()) {
    for (const key of ["LastChange"]) {
      info.removeStringValue(language, key);
    }
    info.setStringValues(language, {
      CompanyName: win.companyName,
      CompanyShortName: win.companyShortName,
      ProductName: win.productName,
      ProductShortName: win.productShortName,
      ProductVersion: version,
      FileDescription: win.productName,
      FileVersion: version,
      LegalCopyright: win.copyright,
      InternalName: win.internalName,
      OriginalFilename: `${name}.exe`,
    });
  }
  info.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  await writeFile(exePath, Buffer.from(exe.generate()));

  // Re-read the written exe so a silent resource write failure stops the build
  const check = PE.NtExecutableResource.from(PE.NtExecutable.from(await readFile(exePath), { ignoreCert: true }));
  const written = ResEdit.Resource.IconGroupEntry.fromEntries(check.entries).find((group) => group.id === main.id);
  const strings = ResEdit.Resource.VersionInfo.fromEntries(check.entries)[0].getStringValues(info.getAllLanguagesForStringValues()[0]);
  if (!written || written.icons.length !== ico.icons.length || strings.ProductName !== win.productName || strings.ProductVersion !== version) {
    throw new Error(`branding ${exePath} did not take effect`);
  }
}

async function buildWindows({ appDir, config, name, version, platformDir, extractionRoot, stage, ffmpeg }) {
  const root = await runtimeRoot(extractionRoot, "nw.exe");
  await copyChildren(root, platformDir);
  await replaceFfmpeg(platformDir, ffmpeg);
  await rename(join(platformDir, "nw.exe"), join(platformDir, `${name}.exe`));
  await brandWindowsExe(join(platformDir, `${name}.exe`), { appDir, config, name, version });
  await copyChildren(stage, platformDir);
  return platformDir;
}

function escapedRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function validateLinuxMetadata(appDir, config, name) {
  const installer = configPath(appDir, config.linux.installer, "linux.installer");
  const desktop = configPath(appDir, config.linux.desktop, "linux.desktop");
  const installerText = await readFile(installer, "utf8");
  if (!installerText.includes(`/${name}`)) {
    throw new Error(`${installer} does not refer to the ${name} install directory`);
  }
  const desktopText = await readFile(desktop, "utf8");
  const binary = escapedRegex(name);
  if (!new RegExp(`^Exec=.*\\/${binary}\\/${binary}(?:\\s|$)`, "m").test(desktopText)) {
    throw new Error(`${desktop} does not launch the ${name} binary`);
  }
}

async function buildLinux({ appDir, config, name, platformDir, extractionRoot, stage, ffmpeg }) {
  await validateLinuxMetadata(appDir, config, name);
  const root = await runtimeRoot(extractionRoot, "nw");
  const bundle = join(platformDir, name);
  await mkdir(bundle);
  await copyChildren(root, bundle);
  await replaceFfmpeg(bundle, ffmpeg);
  await rename(join(bundle, "nw"), join(bundle, name));
  await chmod(join(bundle, name), 0o755);
  await copyChildren(stage, bundle);
  for (const key of ["icon", "installer", "desktop"]) {
    const source = configPath(appDir, config.linux[key], `linux.${key}`);
    await cp(source, join(bundle, source.split("/").at(-1)), { errorOnExist: true, force: false });
  }
  const archive = join(platformDir, `${name}.linux64.tgz`);
  run("tar", ["-czf", archive, "-C", platformDir, name]);
  return archive;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const appDir = resolve(options.appdir);
  const outDir = resolve(options.out);
  const packageJson = JSON.parse(await readFile(join(appDir, "package.json"), "utf8"));
  if (typeof packageJson.name !== "string" || typeof packageJson.version !== "string") {
    throw new Error("package.json must contain string name and version fields");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(packageJson.name)) {
    throw new Error("package.json name contains characters that are unsafe in release paths");
  }
  const config = JSON.parse(await readFile(join(appDir, "release", "app.config.json"), "utf8"));
  validateConfig(config, appDir);

  await mkdir(outDir, { recursive: true });
  const stage = await createStage(appDir, outDir);
  const appOut = join(outDir, packageJson.name);
  await mkdir(appOut);
  const cacheDir = join(outDir, "cache", "nwjs");
  const built = [];

  for (const platform of options.platforms) {
    console.log(`\nBuilding ${packageJson.name} ${packageJson.version} for ${platform}`);
    const archive = await ensureArchive(cacheDir, options.nw, options.flavor, platform);
    const extractionRoot = await ensureExtracted(cacheDir, archive);
    const ffmpeg = await ensureFfmpeg(cacheDir, options.nw, platform);
    const platformDir = join(appOut, platform);
    await mkdir(platformDir);
    const common = {
      appDir,
      config,
      name: packageJson.name,
      version: packageJson.version,
      platformDir,
      extractionRoot,
      stage,
      ffmpeg,
    };
    if (platform.startsWith("osx-")) {
      built.push(await buildMac(common));
    } else if (platform.startsWith("win-")) {
      built.push(await buildWindows(common));
    } else {
      built.push(await buildLinux(common));
    }
  }

  console.log("\nBuild summary:");
  for (const artifact of built) {
    console.log(`  ${artifact}`);
  }
  console.log(`Next: ${join(appDir, "release", "checksums.sh")} <release-asset-dir>`);
}

main().catch((error) => {
  console.error(`Build failed: ${error.message}`);
  process.exitCode = 1;
});
