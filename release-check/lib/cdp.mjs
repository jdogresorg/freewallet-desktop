const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function connectCdp(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let targets;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2_000) });
      targets = await response.json();
      if (Array.isArray(targets) && targets.some((target) => target.type === "page")) break;
    } catch {}
    await sleep(250);
  }
  const page = targets?.find((target) => target.type === "page" && !/devtools/.test(target.url)) || targets?.find((target) => target.type === "page");
  if (!page) throw new Error(`no page target appeared on CDP port ${port}`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  const send = (method, params = {}, callTimeoutMs = 30_000) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${method} timed out`));
    }, callTimeoutMs);
    pending.set(requestId, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
  return {
    page,
    send,
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() { socket.close(); },
  };
}

// Connect over --remote-debugging-pipe (fd 3 out, fd 4 in, NUL-framed JSON) and attach to the index.html page.
export async function connectCdpPipe(processInfo, timeoutMs = 45_000) {
  let id = 0;
  let sessionId = null;
  let buffer = "";
  const pending = new Map();
  const listeners = new Set();
  const failAll = (reason) => {
    for (const [, waiter] of pending) waiter.reject(new Error(reason));
    pending.clear();
  };
  processInfo.pipeIn.setEncoding("utf8");
  processInfo.pipeIn.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\0")) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message;
      try { message = JSON.parse(raw); } catch { continue; }
      if (message.id && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
        else waiter.resolve(message.result);
      } else if (message.method && (!sessionId || !message.sessionId || message.sessionId === sessionId)) {
        for (const listener of listeners) listener(message);
      }
    }
  });
  processInfo.child.once("exit", () => failAll("app exited"));
  processInfo.pipeOut.on("error", () => {});
  const send = (method, params = {}, callTimeoutMs = 30_000) => new Promise((resolve, reject) => {
    if (processInfo.exited) { reject(new Error("app exited")); return; }
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${method} timed out`));
    }, callTimeoutMs);
    pending.set(requestId, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    const frame = { id: requestId, method, params };
    if (sessionId && !method.startsWith("Target.") && !method.startsWith("Browser.")) frame.sessionId = sessionId;
    processInfo.pipeOut.write(`${JSON.stringify(frame)}\0`);
  });
  const deadline = Date.now() + timeoutMs;
  let page = null;
  while (!page && Date.now() < deadline) {
    if (processInfo.exited) throw new Error(`app exited with ${processInfo.exitCode} before a page target appeared`);
    try {
      const result = await send("Target.getTargets", {}, 5_000);
      page = (result.targetInfos || []).find((target) => target.type === "page" && /index\.html/.test(target.url)) || null;
    } catch {}
    if (!page) await sleep(500);
  }
  if (!page) throw new Error("no index.html page target appeared over the debugging pipe");
  sessionId = (await send("Target.attachToTarget", { targetId: page.targetId, flatten: true })).sessionId;
  return {
    page,
    send,
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() { listeners.clear(); },
  };
}

export async function evaluate(cdp, expression, timeoutMs = 30_000) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "page evaluation failed");
  }
  return result.result?.value;
}

export async function waitForValue(cdp, expression, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(cdp, expression, Math.min(5_000, timeoutMs));
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`page condition timed out: ${expression.slice(0, 120)}`);
}

export { sleep };
