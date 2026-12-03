import { execFile, spawn } from "node:child_process";
import { open } from "node:fs/promises";

export function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
      timeout: options.timeoutMs || 120_000,
    }, (error, stdout, stderr) => {
      resolve({
        command,
        args,
        status: error?.code === undefined ? 0 : Number(error.code) || 1,
        signal: error?.signal || null,
        timedOut: Boolean(error?.killed),
        stdout: stdout || "",
        stderr: stderr || "",
        error: error?.message || null,
      });
    });
  });
}

export async function spawnRecorded(command, args, { cwd, env, logPath, pipe = false }) {
  const log = await open(logPath, "wx", 0o600);
  // Open fds 3 and 4 for --remote-debugging-pipe (the shipped NW.js flavor ignores --remote-debugging-port).
  const stdio = pipe ? ["ignore", log.fd, log.fd, "pipe", "pipe"] : ["ignore", log.fd, log.fd];
  const child = spawn(command, args, { cwd, env, detached: false, stdio });
  let exited = false;
  let exitCode = null;
  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code ?? signal;
  });
  return {
    child,
    pid: child.pid,
    pipeOut: pipe ? child.stdio[3] : null,
    pipeIn: pipe ? child.stdio[4] : null,
    get exited() { return exited; },
    get exitCode() { return exitCode; },
    async closeLog() { await log.close(); },
  };
}

export async function stopRecorded(processInfo, closeBrowser) {
  if (!processInfo || processInfo.exited) return;
  try { await closeBrowser?.(); } catch {}
  for (let index = 0; index < 20 && !processInfo.exited; index += 1) await new Promise((resolve) => setTimeout(resolve, 250));
  if (!processInfo.exited) {
    try { process.kill(processInfo.pid, "SIGTERM"); } catch {}
  }
  for (let index = 0; index < 20 && !processInfo.exited; index += 1) await new Promise((resolve) => setTimeout(resolve, 250));
  if (!processInfo.exited) {
    try { process.kill(processInfo.pid, "SIGKILL"); } catch {}
  }
}
