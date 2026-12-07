// Magpie page plugin service: keeps page/data fresh in the background.
//
// This module is imported by Magpie's Bun plugin host. It must have zero import-time
// side effects: the watcher/server only start when Magpie calls server(input, options).
// syncContextData() walks several GB of session logs, so it runs in a child process,
// never on the plugin host's event loop.
//
// The host may require this module more than once (it reloads plugins after edits and
// keeps one entry per install path). Module-level state therefore cannot be the guard:
// a second instance would call listen() on the same port, get EADDRINUSE, report
// ok:false, and the host would retry forever. State lives on globalThis so every
// instance in this process shares one server and one watcher.
//
// Port contract: the service never reuses a port it did not just bind itself. Every
// candidate is probed with a real listen() on 127.0.0.1 and the first free one wins,
// so a port squatted by another plugin (or by our own previous generation) is always
// skipped instead of silently shared. The host does not validate port conflicts, so
// "bind free or fail loudly" is the only behaviour that cannot produce a wrong service.
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DEFAULT_PORT = 3457;
// 候选端口 = preferred .. preferred + PORT_SCAN_SPAN - 1
const PORT_SCAN_SPAN = 10;
// 这两种错误说明「这个端口现在不归我们」, 换下一个; 其它错误立刻抛, 不静默吞掉。
const RETRYABLE_BIND_CODES = ["EADDRINUSE", "EACCES"];
const SERVICE_HOST = "127.0.0.1";
// health 里的 app 字段就是它, 也是启动日志里的 [name]。
const SERVICE_ID = "magpie-context";
const DEFAULT_CLI_PATH = path.join(__dirname, "bin", "magpie-context.mjs");
const IS_BUN = Boolean(process.versions && process.versions.bun);
const STATE_KEY = Symbol.for("magpie-context.service-state");
const LOG_MAX_BYTES = 512 * 1024;

function serviceState() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = { started: false, port: null, watcher: null, server: null, signalsBound: false, pendingStart: null };
  }
  return globalThis[STATE_KEY];
}

function resolvePort(options) {
  const value = Number(options && options.port);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : DEFAULT_PORT;
}

// 子进程输出必须落盘: 页面插件没有终端, stdio:"ignore" 会让「为什么没有新数据」
// 变成无解的谜题。日志按大小轮转, 避免长期运行后无限增长。
//
// 用文件描述符而不是 createWriteStream + pipe: 宿主日志里 719 条
// "write after end" (internal:streams/readable onerror) 全部出现在 pipe 版本
// 运行期间, 每次都是未捕获错误直接崩掉插件宿主。fd 由内核直接写入, 插件进程
// 不参与搬运, 也就不存在「目标流已 end 后仍有数据到达」这条路径。
function openWatcherLogFd() {
  try {
    const fs = require("node:fs");
    const dir = path.join(__dirname, "page", "data");
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, ".service.log");
    try {
      if (fs.statSync(logPath).size > LOG_MAX_BYTES) fs.truncateSync(logPath, 0);
    } catch (_) { /* 不存在即可 */ }
    return fs.openSync(logPath, "a");
  } catch (_) {
    return null;
  }
}

// watcher 是 detached 的, 可能比插件宿主活得更久, 因此「是否已有 watcher」不能只看
// 自己的子进程, 必须看锁文件里那个 pid 是否还活着。否则宿主每次重启都会再 spawn
// 一个, 新进程立刻以「已有另一个 watch 在运行」退出, 纯属噪音。
function lockWatcherPid() {
  try {
    const lockPath = path.join(__dirname, "page", "data", ".watch.lock");
    const parsed = JSON.parse(require("node:fs").readFileSync(lockPath, "utf8"));
    const pid = Number(parsed && parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (pid === process.pid) return null;
    try {
      process.kill(pid, 0);
      return pid;
    } catch (error) {
      // EPERM 说明进程存在但不属于我们; ESRCH 才是真的没了。
      return error && error.code === "EPERM" ? pid : null;
    }
  } catch (_) {
    return null;
  }
}

function startWatcher() {
  if (process.env.MAGPIE_CONTEXT_SERVICE_DISABLE === "1") return;
  // 测试与调试用: 只起 health 服务、不扫描会话数据。
  if (process.env.MAGPIE_CONTEXT_WATCH_DISABLE === "1") return;
  const state = serviceState();
  if (state.watcher && state.watcher.exitCode === null && !state.watcher.killed) return;
  if (lockWatcherPid() !== null) return;
  // 必须在 spawn 时解析, 不能在模块加载时固化: 否则测试里覆盖
  // MAGPIE_CONTEXT_CLI_PATH 不生效, 会意外启动真 CLI（真 CLI 会写 .watch.lock
  // 并留下存活进程, 把后续用例的 health 断言全部污染）。
  const cliPath = process.env.MAGPIE_CONTEXT_CLI_PATH || DEFAULT_CLI_PATH;
  const args = IS_BUN
    ? ["run", cliPath, "watch", "--interval=60000", "--quiet=30000"]
    : [cliPath, "watch", "--interval=60000", "--quiet=30000"];
  const logFd = openWatcherLogFd();
  try {
    const child = spawn(process.execPath, args, {
      cwd: __dirname,
      env: Object.assign({}, process.env, { MAGPIE_CONTEXT_SERVICE: "1" }),
      // 用 fd 而不是 pipe: 内核直接写文件, 插件进程不参与搬运, 不会出现
      // "write after end"; 子进程死了也不会把错误冒到宿主。
      stdio: logFd === null ? "ignore" : ["ignore", logFd, logFd],
      // 必须 detached: 一次全量同步要 11–46 秒, 而插件宿主会被其他插件
      // 的错误反复重启（实测每几秒一次）。watcher 若跟着宿主退出, 就永远
      // 同步不完, 表现为「服务健康但数据一直是旧的」。脱离父进程后由
      // .watch.lock 保证全局只有一份。
      detached: true
    });
    state.watcher = child;
    // 父进程不等待它, 也不因它的退出而留下句柄。
    child.unref?.();
    // 子进程已继承一份, 父进程这份必须关掉, 否则每次重启泄漏一个句柄。
    if (logFd !== null) {
      try { require("node:fs").closeSync(logFd); } catch (_) { /* ignore */ }
    }
    child.on("exit", (code) => {
      if (!state.started) return;
      state.watcher = null;
      // 退出码 0 通常是「已有另一个 watch 在跑」, 不必重启。
      if (code === 0) return;
      setTimeout(() => { if (state.started) startWatcher(); }, 5000).unref?.();
    });
    child.on("error", (error) => {
      console.error("[magpie-context] service watcher failed:", error.message);
      state.watcher = null;
    });
  } catch (error) {
    console.error("[magpie-context] cannot start sync watcher:", error.message);
    state.watcher = null;
  }
}

function stopWatcher() {
  const state = serviceState();
  if (state.watcher && state.watcher.exitCode === null) {
    try { state.watcher.kill("SIGTERM"); } catch (_) { /* already gone */ }
  }
  state.watcher = null;
}

function healthPayload() {
  let stats = null;
  try {
    const cachePath = path.join(__dirname, "page", "data", ".parse-cache.json");
    const parsed = JSON.parse(require("node:fs").readFileSync(cachePath, "utf8"));
    stats = { entries: Object.keys(parsed.entries || {}).length, updatedAt: parsed.updatedAt || null };
  } catch (_) {
    stats = null;
  }
  const state = serviceState();
  const ownChild = Boolean(state.watcher && state.watcher.exitCode === null);
  const lockPid = lockWatcherPid();
  return {
    ok: true,
    // app 是端口探测契约里的身份字段: 页面/脚本据此确认「这个端口上真的是本插件」。
    app: SERVICE_ID,
    // service 是 1.2.5 及更早版本就在用的字段, 保留以保持向后兼容。
    service: SERVICE_ID,
    // detached 的 watcher 可能是上一次宿主生命周期留下的, 只要锁里那个 pid
    // 还活着, 数据就在被维护 —— 只报自己的子进程会谎报 false。
    watcher: ownChild || lockPid !== null,
    watcherPid: ownChild ? state.watcher.pid : lockPid,
    pid: process.pid,
    // 实际监听端口(可能因回退不等于首选端口)。
    port: state.port || DEFAULT_PORT,
    cache: stats
  };
}

function listenOnce(port) {
  return new Promise((resolve) => {
    const state = serviceState();
    const candidate = http.createServer((req, res) => {
      const url = req.url || "";
      const healthPaths = ["/", "/health", "/healthz", "/status", "/api/health"];
      if (req.method === "GET" && healthPaths.includes(url)) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(healthPayload()));
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
    });
    candidate.on("error", (error) => {
      candidate.close?.();
      resolve({ ok: false, code: error && error.code, port });
    });
    candidate.listen(port, SERVICE_HOST, () => {
      state.server = candidate;
      // 立即写入实际端口: listen 回调一返回就可能有人连上来, 此刻 /health
      // 必须已经报真实端口, 而不是还在报首选端口。
      state.port = port;
      resolve({ ok: true, port, server: candidate });
    });
  });
}

// 端口契约: 只绑空闲端口。
//
// 逐个别直接 listen(127.0.0.1:候选) —— listen 本身就是最可靠的占用探测, 比先探测
// 再绑定少一个 TOCTOU 窗口。EADDRINUSE / EACCES 说明这个端口不归我们(占用者是
// 外部程序、另一个插件, 还是本插件上一代进程, 一律不看), 换 preferred+1 继续;
// 其它错误(权限以外的真实故障)立刻抛出, 不做「跳过继续」的静默降级。
async function bindFreePort(preferred, span = PORT_SCAN_SPAN) {
  const last = Math.min(preferred + Math.max(1, span) - 1, 65535);
  const tried = [];
  for (let port = preferred; port <= last; port += 1) {
    const result = await listenOnce(port);
    if (result.ok) return { port, server: result.server, preferred, tried };
    tried.push(port + ":" + (result.code || "unknown"));
    if (!RETRYABLE_BIND_CODES.includes(result.code)) {
      const error = new Error(
        "[magpie-context] cannot bind " + SERVICE_HOST + ":" + port + " (" + (result.code || "unknown") + ")"
      );
      error.code = result.code || "EBIND";
      error.port = port;
      error.preferred = preferred;
      error.tried = tried;
      throw error;
    }
  }
  // span 用尽: 明确抛出, 绝不「静默失败」让宿主以为服务起来了。
  const error = new Error(
    "[magpie-context] no free port in " + preferred + ".." + last +
    " (tried " + tried.join(", ") + ")"
  );
  error.code = "ENOPORT";
  error.preferred = preferred;
  error.span = span;
  error.tried = tried;
  throw error;
}

// 实际端口必须可被发现: 启动日志是「宿主日志里能查到」的那一半, /health 是另一半。
function logListening(actualPort, preferredPort) {
  console.log(
    "[" + SERVICE_ID + "] listening on " + SERVICE_HOST + ":" + actualPort +
    " (preferred " + preferredPort + ")"
  );
}

async function startHealthServer(preferredPort) {
  if (process.env.MAGPIE_CONTEXT_SERVICE_DISABLE === "1") return { ok: true, port: preferredPort, owning: false };
  const bound = await bindFreePort(preferredPort);
  logListening(bound.port, preferredPort);
  return { ok: true, port: bound.port, owning: true, preferred: preferredPort, fallback: bound.port !== preferredPort };
}

// 注意: 这里**不**杀 watcher。watcher 是 detached 的, 它的职责就是比宿主活得久
// —— 一次全量同步要 11–46 秒, 而宿主会被别的插件反复重启, 跟着一起死就永远同步
// 不完。全局唯一由 .watch.lock 保证, 不靠父进程收尾。需要主动停止时用
// __service.stopWatcher()。
function shutdown() {
  const state = serviceState();
  state.started = false;
  state.watcher = null;
  if (state.server) {
    try { state.server.close(); } catch (_) { /* ignore */ }
    state.server = null;
  }
}

function bindSignals() {
  const state = serviceState();
  if (state.signalsBound) return;
  state.signalsBound = true;
  process.once("exit", shutdown);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      shutdown();
      process.exit(0);
    });
  }
}

async function MagpieContextPlugin(_input, options) {
  const state = serviceState();
  const preferred = resolvePort(options);
  if (process.env.MAGPIE_CONTEXT_SERVICE_DISABLE === "1") return { ok: true, port: preferred, owning: false };
  // 同一进程内的重复调用: 直接复用, 不再 listen、不再 spawn。
  if (state.started) {
    // 若首次启动还在绑定中, 必须等它落定再回报端口: 此刻 state.port 还是首选端口,
    // 直接返回会把「实际回退到了 preferred+1」谎报成 preferred。
    if (state.pendingStart) {
      const settled = await state.pendingStart.then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error })
      );
      if (settled.ok) {
        return { ok: true, port: settled.value.port, reused: true, owning: Boolean(state.server) };
      }
      throw settled.error;
    }
    return { ok: true, port: state.port || preferred, reused: true, owning: Boolean(state.server) };
  }
  state.started = true;
  state.port = preferred;
  bindSignals();
  const startPromise = startHealthServer(preferred);
  state.pendingStart = startPromise;
  let result;
  try {
    result = await startPromise;
  } catch (error) {
    // 候选端口全被占(或不可绑定): 先复位, 让宿主下一次调用还能重试;
    // 然后把错误原样抛出 —— 静默返回 ok:false 会让「端口冲突」在日志里彻底消失。
    state.started = false;
    state.port = null;
    throw error;
  } finally {
    if (state.pendingStart === startPromise) state.pendingStart = null;
  }
  state.port = result.port;
  if (result.owning) startWatcher();
  return result;
}

module.exports = MagpieContextPlugin;
module.exports.default = { id: "context", server: MagpieContextPlugin };
module.exports.server = MagpieContextPlugin;
module.exports.MagpieContextPlugin = MagpieContextPlugin;
module.exports.__service = {
  DEFAULT_PORT,
  PORT_SCAN_SPAN,
  SERVICE_ID,
  healthPayload,
  stopWatcher,
  shutdown,
  bindFreePort,
  resetState: () => { shutdown(); delete globalThis[STATE_KEY]; }
};
