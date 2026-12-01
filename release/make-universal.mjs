// Merge an osx-arm64 and an osx-x64 NW.js app bundle into one universal app.
// Usage: node release/make-universal.mjs <arm64 .app> <x64 .app> <output .app>
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { cp, mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

const MACHO_MAGICS = new Set([0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xbebafeca]);

// List every file and symlink under a root, keyed by relative path
function walk(root, rel = "", out = new Map()) {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = join(rel, entry.name);
    if (entry.isSymbolicLink()) out.set(path, { kind: "link", target: readlinkSync(join(root, path)) });
    else if (entry.isDirectory()) walk(root, path, out);
    else out.set(path, { kind: "file" });
  }
  return out;
}

function isMachO(file) {
  const head = readFileSync(file).subarray(0, 4);
  return head.length === 4 && MACHO_MAGICS.has(head.readUInt32BE(0));
}

async function main() {
  const [armApp, x64App, outApp] = process.argv.slice(2);
  if (!armApp || !x64App || !outApp) {
    console.error("usage: node release/make-universal.mjs <arm64 .app> <x64 .app> <output .app>");
    process.exit(2);
  }
  if (existsSync(outApp)) throw new Error(`refusing to overwrite ${outApp}`);
  const arm = walk(armApp);
  const x64 = walk(x64App);

  // Start from the arm64 bundle, keeping symlinks exactly as they are
  await cp(armApp, outApp, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });

  let merged = 0;
  let addedX64 = 0;
  for (const [path, info] of arm) {
    const other = x64.get(path);
    if (!other) continue;
    if (info.kind !== other.kind || (info.kind === "link" && info.target !== other.target)) {
      throw new Error(`bundle layouts differ at ${path}`);
    }
    if (info.kind !== "file") continue;
    const a = readFileSync(join(armApp, path));
    const b = readFileSync(join(x64App, path));
    if (a.equals(b)) continue;
    if (!isMachO(join(armApp, path)) || !isMachO(join(x64App, path))) {
      throw new Error(`non-binary file differs between architectures: ${path}`);
    }
    execFileSync("lipo", ["-create", join(armApp, path), join(x64App, path), "-output", join(outApp, path)]);
    merged += 1;
  }
  // Add files that exist only in the x64 bundle (per-architecture V8 snapshots and code caches)
  for (const [path, info] of x64) {
    if (arm.has(path)) continue;
    const dest = join(outApp, path);
    await mkdir(dirname(dest), { recursive: true });
    if (info.kind === "link") await symlink(info.target, dest);
    else await cp(join(x64App, path), dest, { errorOnExist: true, force: false });
    addedX64 += 1;
  }
  // Ad hoc sign so the merged binaries launch before the Developer ID signing step
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", outApp]);
  const main = join(outApp, "Contents", "MacOS", "nwjs");
  const archs = execFileSync("lipo", ["-archs", main], { encoding: "utf8" }).trim();
  console.log(`Universal app: ${outApp}`);
  console.log(`Merged ${merged} binaries, added ${addedX64} x64-only files; main binary archs: ${archs}`);
  if (!/arm64/.test(archs) || !/x86_64/.test(archs)) throw new Error("main binary is not universal");
  console.log("Next: release/mac-sign-notarize.sh <output .app> <dmg path> <identity> --notarize <env file>");
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
