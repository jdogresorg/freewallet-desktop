import { createHash } from "node:crypto";

const VALUE_FLAGS = new Set([
  "--app",
  "--assets",
  "--previous",
  "--signing-keys",
  "--old-wallet-profile",
  "--testnet-secret",
  "--testnet-password",
  "--config",
  "--timeout-minutes",
]);

export function parseArgs(argv) {
  const options = { full: false, timeoutMinutes: 90 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--full") {
      options.full = true;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      options.help = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new Error(`unknown option ${flag}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${flag}`);
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    options[key] = flag === "--timeout-minutes" ? Number(value) : value;
  }
  if (options.help) return options;
  if (!options.app) throw new Error("--app is required");
  if (!Number.isFinite(options.timeoutMinutes) || options.timeoutMinutes <= 0) {
    throw new Error("--timeout-minutes must be a positive number");
  }
  if (options.previous && (!options.signingKeys || !options.oldWalletProfile)) {
    throw new Error("--previous requires --signing-keys and --old-wallet-profile");
  }
  if (options.full && (!options.testnetSecret || !options.testnetPassword)) {
    throw new Error("--full requires --testnet-secret and --testnet-password");
  }
  return options;
}

export function parseTapSummary(output) {
  const number = (name) => {
    const matches = [...String(output).matchAll(new RegExp(`^# ${name} (\\d+)$`, "gm"))];
    return matches.length ? Number(matches.at(-1)[1]) : null;
  };
  return {
    tests: number("tests"),
    suites: number("suites"),
    pass: number("pass"),
    fail: number("fail"),
    cancelled: number("cancelled"),
    skipped: number("skipped"),
    todo: number("todo"),
  };
}

export function parseChecksums(contents) {
  const entries = new Map();
  const errors = [];
  for (const [index, raw] of String(contents).split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const gnu = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    const bsd = /^SHA256 \((.+)\) = ([0-9a-fA-F]{64})$/.exec(line);
    const name = gnu ? gnu[2].trim() : bsd ? bsd[1].trim() : null;
    const hash = gnu ? gnu[1] : bsd ? bsd[2] : null;
    if (!name || !hash) {
      errors.push(`line ${index + 1} is not a SHA-256 entry`);
    } else if (entries.has(name)) {
      errors.push(`duplicate checksum entry for ${name}`);
    } else {
      entries.set(name, hash.toLowerCase());
    }
  }
  return { entries, errors };
}

export function compareChecksums(expected, actual) {
  const errors = [];
  for (const [name, hash] of actual) {
    if (!expected.has(name)) errors.push(`${name} is missing from checksums.txt`);
    else if (expected.get(name).toLowerCase() !== hash.toLowerCase()) errors.push(`${name} checksum mismatch`);
  }
  for (const name of expected.keys()) {
    if (!actual.has(name)) errors.push(`${name} is listed but missing from the assets directory`);
  }
  return errors;
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function extractDocumentVersion(contents) {
  const head = String(contents).split(/\r?\n/).slice(0, 20).join("\n");
  return /(?:^|\n)\s*(?:#\s*)?(?:(?:Release\s+)?Version\s+|Release\s+)v?([0-9]+\.[0-9]+\.[0-9]+)\b/i.exec(head)?.[1] ||
    /(?:^|\n)\s*#\s*v?([0-9]+\.[0-9]+\.[0-9]+)\b/i.exec(head)?.[1] || null;
}

export function extractIssDefaultVersion(contents) {
  return /^\s*#define\s+AppVersion\s+"([^"]+)"/m.exec(String(contents))?.[1] || null;
}

export function compareVersions(sources) {
  const present = Object.entries(sources).filter(([, value]) => value != null);
  if (!present.length) return { version: null, errors: ["no version sources were found"] };
  const version = present[0][1];
  const errors = present.filter(([, value]) => value !== version).map(([name, value]) => `${name} has ${value}, expected ${version}`);
  return { version, errors };
}

export function extractNwVersion(contents) {
  return /const\s+DEFAULT_NW_VERSION\s*=\s*"([^"]+)"/.exec(String(contents))?.[1] || null;
}

function semverParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return match ? match.slice(1).map(Number) : null;
}

export function latestStableNw(payload) {
  const list = Array.isArray(payload) ? payload : payload?.versions;
  if (!Array.isArray(list)) throw new Error("NW.js versions response has no versions array");
  const stable = list.map((item) => typeof item === "string" ? item : item?.version)
    .map((value) => typeof value === "string" ? value.replace(/^v/, "") : value)
    .filter((value) => typeof value === "string" && semverParts(value));
  stable.sort((a, b) => {
    const aa = semverParts(a);
    const bb = semverParts(b);
    return bb[0] - aa[0] || bb[1] - aa[1] || bb[2] - aa[2];
  });
  if (!stable.length) throw new Error("NW.js versions response has no stable semantic version");
  return stable[0];
}

export function assessAudit(payload) {
  const rows = Object.entries(payload?.vulnerabilities || {}).map(([name, item]) => ({
    name,
    severity: item.severity || "unknown",
    fixAvailable: item.fixAvailable !== false && item.fixAvailable != null,
    via: (item.via || []).map((entry) => typeof entry === "string" ? entry : entry.title || entry.name).filter(Boolean),
  }));
  const blocking = rows.filter((row) => ["high", "critical"].includes(row.severity) && row.fixAvailable);
  return { rows, blocking, metadata: payload?.metadata || null };
}

const DATA_REFUSALS = [
  /insufficient/i,
  /no (?:unspent|utxo|balance)/i,
  /not enough/i,
  /does not own/i,
  /issued by another address/i,
  /not the owner/i,
  /asset .* (?:missing|unknown|not found)/i,
  /zero dividend/i,
  /cannot pay.*itself/i,
  /address.*(?:data|history)/i,
];

export function classifyComposeResponse(response, serverDefects = []) {
  const body = response?.body ?? response;
  if (response?.networkError) return { status: "FAIL", message: response.networkError };
  if (body && typeof body.result === "string" && /^[0-9a-f]+$/i.test(body.result) && body.result.length % 2 === 0) {
    return { status: "PASS", message: `unsigned transaction composed (${body.result.length / 2} bytes)` };
  }
  const error = body?.error?.data?.message || body?.error?.message || body?.error || body?.message || body;
  const message = typeof error === "string" ? error : JSON.stringify(error || "no compose response");
  if (DATA_REFUSALS.some((pattern) => pattern.test(message))) return { status: "SKIP", message };
  // Report a listed server-side defect (one the API raises for every well-formed request) as SKIP, labelled as such.
  if (serverDefects.some((text) => text && message.includes(text))) return { status: "SKIP", message: `server defect, not wallet code: ${message}` };
  return { status: "FAIL", message };
}

export function compareSigningResults(before, after) {
  const errors = [];
  const ids = new Set([...Object.keys(before?.cases || {}), ...Object.keys(after?.cases || {})]);
  for (const id of ids) {
    const a = before?.cases?.[id];
    const b = after?.cases?.[id];
    if (!a || !b) errors.push(`${id} is missing from one result`);
    else if (a.status !== b.status) errors.push(`${id} status differs`);
    else if (a.status === "ok" && a.deterministic && a.sha256 !== b.sha256) errors.push(`${id} deterministic bytes differ`);
    else if (a.status === "ok" && (!a.verify?.ok || !b.verify?.ok)) errors.push(`${id} signature verification failed`);
    else if (a.status === "ok" && !a.deterministic && a.skeleton !== b.skeleton) errors.push(`${id} transaction skeleton differs`);
  }
  if (!before?.profile?.ok || !after?.profile?.ok) errors.push("old-wallet profile check did not pass in both builds");
  return errors;
}

function readVarInt(buffer, state) {
  if (state.offset >= buffer.length) throw new Error("truncated varint");
  const first = buffer[state.offset++];
  if (first < 0xfd) return first;
  const bytes = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
  if (state.offset + bytes > buffer.length) throw new Error("truncated varint");
  const value = bytes === 8 ? Number(buffer.readBigUInt64LE(state.offset)) : bytes === 4 ? buffer.readUInt32LE(state.offset) : buffer.readUInt16LE(state.offset);
  state.offset += bytes;
  if (!Number.isSafeInteger(value)) throw new Error("varint exceeds safe integer range");
  return value;
}

function take(buffer, state, bytes) {
  if (bytes < 0 || state.offset + bytes > buffer.length) throw new Error("truncated transaction");
  const value = buffer.subarray(state.offset, state.offset + bytes);
  state.offset += bytes;
  return value;
}

export function validateTransactionHex(hex) {
  const problems = [];
  if (typeof hex !== "string" || !/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return { ok: false, problems: ["transaction is not even-length hexadecimal"] };
  try {
    const buffer = Buffer.from(hex, "hex");
    const state = { offset: 0 };
    if (buffer.length < 10) throw new Error("transaction is too short");
    const version = take(buffer, state, 4).readInt32LE(0);
    let segwit = false;
    if (buffer[state.offset] === 0 && buffer[state.offset + 1] !== 0) {
      segwit = true;
      state.offset += 2;
    }
    const inputs = readVarInt(buffer, state);
    if (inputs < 1) problems.push("transaction has no inputs");
    for (let index = 0; index < inputs; index += 1) {
      take(buffer, state, 36);
      take(buffer, state, readVarInt(buffer, state));
      take(buffer, state, 4);
    }
    const outputs = readVarInt(buffer, state);
    if (outputs < 1) problems.push("transaction has no outputs");
    let outputValue = 0n;
    for (let index = 0; index < outputs; index += 1) {
      const value = take(buffer, state, 8).readBigUInt64LE(0);
      outputValue += value;
      take(buffer, state, readVarInt(buffer, state));
    }
    if (segwit) {
      for (let index = 0; index < inputs; index += 1) {
        const items = readVarInt(buffer, state);
        for (let item = 0; item < items; item += 1) take(buffer, state, readVarInt(buffer, state));
      }
    }
    take(buffer, state, 4);
    if (state.offset !== buffer.length) problems.push(`${buffer.length - state.offset} trailing bytes`);
    if (version < 1 || version > 2) problems.push(`unexpected transaction version ${version}`);
    if (outputValue > 2_100_000_000_000_000n) problems.push("outputs exceed Bitcoin maximum supply");
    return { ok: problems.length === 0, problems, bytes: buffer.length, version, segwit, inputs, outputs, outputValue };
  } catch (error) {
    return { ok: false, problems: [error.message] };
  }
}

export function transactionId(hex) {
  const first = createHash("sha256").update(Buffer.from(hex, "hex")).digest();
  return Buffer.from(createHash("sha256").update(first).digest()).reverse().toString("hex");
}

export function validateSpendCap(amounts, cap) {
  const values = amounts.map(Number);
  const total = values.reduce((sum, value) => sum + value, 0);
  const units = (value) => BigInt(Math.round(Number(value) * 100_000_000));
  const valid = values.every((value) => Number.isFinite(value) && value >= 0) && Number.isFinite(Number(cap)) && Number(cap) >= 0;
  return { ok: valid && values.reduce((sum, value) => sum + units(value), 0n) <= units(cap), total, cap: Number(cap) };
}

export function isTxid(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export function collectTxids(value) {
  const found = new Set();
  const visit = (item, key = "") => {
    if (typeof item === "string" && isTxid(item) && /^(?:txid|tx_id|tx_hash|hash|result)$/i.test(key)) found.add(item.toLowerCase());
    else if (Array.isArray(item)) item.forEach((entry) => visit(entry, key));
    else if (item && typeof item === "object") Object.entries(item).forEach(([childKey, entry]) => visit(entry, childKey));
  };
  visit(value);
  return [...found];
}

export const DMG_KINDS = Object.freeze(["osx64", "osxarm64"]);

export function expectedDmgNames(appName) {
  return { osx64: `${appName}.osx64.dmg`, osxarm64: `${appName}.osxarm64.dmg` };
}

// Select the two release DMGs by exact name; any missing or other .dmg is a problem.
export function selectDmgs(files, appName) {
  const wanted = expectedDmgNames(appName);
  const dmgs = files.filter((name) => name.toLowerCase().endsWith(".dmg"));
  const selected = [];
  const problems = [];
  for (const kind of DMG_KINDS) {
    if (dmgs.includes(wanted[kind])) selected.push({ kind, name: wanted[kind] });
    else problems.push(`missing ${wanted[kind]}`);
  }
  for (const name of dmgs) if (!Object.values(wanted).includes(name)) problems.push(`unexpected DMG ${name}`);
  return { ok: !problems.length, selected, problems };
}

export function parseLipoArchs(output) {
  return String(output || "").trim().split(/\s+/).filter(Boolean);
}

// Require x86_64 + arm64 for the universal DMG and exactly arm64 for the Apple Silicon DMG.
export function checkDmgArchs(kind, archs) {
  const list = Array.isArray(archs) ? archs : parseLipoArchs(archs);
  const got = [...list].sort().join(" ");
  const want = kind === "osx64" ? "arm64 x86_64" : "arm64";
  return { ok: got === want, got: list.join(" ") || "none", expected: kind === "osx64" ? "x86_64 arm64" : "arm64" };
}
