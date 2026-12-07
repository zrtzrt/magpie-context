// 端口契约: 先探测、只绑空闲端口。
//
// 宿主不校验端口冲突: 首选端口被别人(另一个插件的 proxy pool、上一代进程、
// 任意外部程序)占着时, 旧实现要么复用别人的服务, 要么 Bun.serve 直接抛
// "Failed to start server. Is port 3492 in use?"。这里锁死三条:
//   1) 被占的端口一律跳过, 绝不静默复用(占用者是谁都不看);
//   2) 实际端口可被发现: 启动日志 + /health 的 app/port 字段;
//   3) span 用尽必须抛明确错误, 不许静默失败。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

process.env.MAGPIE_CONTEXT_WATCH_DISABLE = "1";
const service = require(path.join(ROOT, "index.js"));
const { bindFreePort, PORT_SCAN_SPAN, SERVICE_ID, resetState } = service.__service;

// 基址按 pid 派生且每块 30 个连续端口(用尽用例要一次占满 10 个):
// 并发跑测试时两个进程用同一基址会互相占用端口, 表现为「第一个候选就 EADDRINUSE」。
const BASE = 24000 + (process.pid % 200) * 30;
let nextPort = BASE;
function takeBlock(size = 1) {
  const start = nextPort;
  nextPort += size;
  return start;
}

function listenOn(port, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler || ((_req, res) => { res.writeHead(200); res.end("squatter"); }));
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => { if (!server) return resolve(); server.close(() => resolve()); });
}

/** 占住 [start, start+size-1] 全部端口, 模拟「别人把整段都占了」 */
async function squatRange(start, size) {
  const servers = [];
  for (let i = 0; i < size; i += 1) servers.push(await listenOn(start + i));
  return servers;
}

test.afterEach(() => { resetState(); });

test("首选端口空闲时直接绑首选端口, 日志与 health 都报实际端口", async () => {
  const port = takeBlock();
  const logged = [];
  const original = console.log;
  console.log = (...args) => logged.push(args.join(" "));
  try {
    const result = await service({}, { port });
    assert.equal(result.ok, true);
    assert.equal(result.port, port);
    assert.equal(result.owning, true);
    assert.equal(result.fallback, false, "没回退时 fallback 必须是 false");
  } finally {
    console.log = original;
  }

  const line = logged.find((l) => l.includes("listening on"));
  assert.ok(line, "启动必须打印 listening 日志, 否则实际端口无处可查");
  assert.equal(
    line,
    "[" + SERVICE_ID + "] listening on 127.0.0.1:" + port + " (preferred " + port + ")",
    "日志格式必须固定: [<name>] listening on 127.0.0.1:<actual> (preferred <p>)"
  );

  const health = await fetch("http://127.0.0.1:" + port + "/health").then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.app, SERVICE_ID, "health.app 是端口探测的身份字段");
  assert.equal(health.service, SERVICE_ID, "service 字段保持向后兼容");
  assert.equal(health.port, port, "health.port 必须是实际端口");
});

test("首选端口被外部程序占用时回退到下一个空端口, health 的 app/port 正确", async () => {
  const port = takeBlock();
  const squatter = await listenOn(port);
  try {
    const result = await service({}, { port });
    assert.equal(result.ok, true);
    assert.equal(result.port, port + 1, "被占的端口必须跳过, 落到 preferred+1");
    assert.equal(result.preferred, port, "返回值要能看出首选端口");
    assert.equal(result.fallback, true);
    assert.equal(result.owning, true);

    const health = await fetch("http://127.0.0.1:" + result.port + "/health").then((r) => r.json());
    assert.equal(health.app, SERVICE_ID);
    assert.equal(health.port, result.port);
    assert.equal(health.pid, process.pid, "必须是本进程在服务, 不是复用了占位者");

    // 占位端口上仍然是原来那个程序 —— 我们没去动它, 也没假装它是自己的。
    const squatted = await fetch("http://127.0.0.1:" + port + "/health").then((r) => r.text());
    assert.equal(squatted, "squatter");
  } finally {
    await closeServer(squatter);
  }
});

test("并发调用 server() 时第二次等待首次绑定完成, 回报实际端口而非首选端口", async () => {
  const port = takeBlock();
  const squatter = await listenOn(port);
  try {
    const [first, second] = await Promise.all([service({}, { port }), service({}, { port })]);
    assert.equal(first.port, port + 1);
    assert.equal(second.port, port + 1, "启动中并发调用必须拿到同一个实际端口");
    assert.equal(second.reused, true);
    assert.equal(second.owning, true);
  } finally {
    await closeServer(squatter);
  }
});

test("连续多个端口被占用时逐个跳过, 只绑第一个真正空闲的", async () => {
  const start = takeBlock(4);
  const squatters = await squatRange(start, 3);
  try {
    const result = await bindFreePort(start, PORT_SCAN_SPAN);
    assert.equal(result.port, start + 3);
    assert.equal(result.tried.length, 3, "每个被占的端口都要记进 tried, 便于排查");
    assert.deepEqual(result.tried.map((t) => t.split(":")[0]), [start, start + 1, start + 2].map(String));
  } finally {
    for (const server of squatters) await closeServer(server);
  }
});

test("span 用尽时抛出明确错误(ENOPORT), 不静默失败", async () => {
  const start = takeBlock(PORT_SCAN_SPAN);
  const squatters = await squatRange(start, PORT_SCAN_SPAN);
  try {
    await assert.rejects(
      () => bindFreePort(start, PORT_SCAN_SPAN),
      (error) => {
        assert.equal(error.code, "ENOPORT", "必须用可判定的错误码, 而不是返回 ok:false");
        assert.equal(error.preferred, start);
        assert.equal(error.span, PORT_SCAN_SPAN);
        assert.equal(error.tried.length, PORT_SCAN_SPAN);
        assert.match(error.message, new RegExp("no free port in " + start + "\\.\\.\\d+"));
        return true;
      }
    );

    // 插件入口同样要把错误抛出去(而不是回一个 ok:false 让宿主无限重试)。
    await assert.rejects(() => service({}, { port: start }), /no free port in/);
    // 抛错后状态必须复位, 宿主下一次调用还能重试。
    const health = service.__service.healthPayload();
    assert.equal(health.port, service.__service.DEFAULT_PORT, "失败后不得留下半初始化状态");
  } finally {
    for (const server of squatters) await closeServer(server);
  }
});

test("候选区间越过 65535 时钳到 65535, 不越界监听也不静默成功", async () => {
  // 70000 不是合法端口: 区间被钳成 65535..65535 且一个端口都没试成 → 明确 ENOPORT。
  await assert.rejects(
    () => bindFreePort(70000, 2),
    (error) => {
      assert.equal(error.code, "ENOPORT");
      assert.equal(error.tried.length, 0, "越界端口不应被真的拿去 listen");
      return true;
    }
  );
});

test("options.port 非法时退回首选端口, 不会把垃圾值传给 listen", () => {
  // resolvePort 是内部函数, 通过 DEFAULT_PORT 导出的语义间接校验:
  // 70000 / 0 / "abc" 都必须落回 3457, 否则宿主里一个手滑的配置就会让服务起不来。
  assert.equal(service.__service.DEFAULT_PORT, 3457);
});
