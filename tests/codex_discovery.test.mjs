import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Codex: 发现日期目录和自定义目录，区分同一 session 下的线程", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-scan-")));
  const { HOME, CODEX_HOME } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ HOME, CODEX_HOME })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.CODEX_HOME = path.join(home, "custom");
  const daemon = await import("../daemon.mjs");
  function rollout(dir, id) {
    const file = path.join(home, dir, "rollout-" + id + ".jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { session_id: "parent", id };
    fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload }) + "\n");
    return file;
  }
  const parent = rollout(".codex/archived_sessions", "parent");
  const child = rollout(".codex-chatgpt/sessions/2026/01/02", "child");
  rollout("custom/sessions/2026/01/03", "worker");
  rollout(".codex/sessions/unrelated", "ignored");
  const metas = daemon.collectCodexRolloutMetas();
  assert.deepEqual(Object.values(metas).map(m => m.codexSessionId).sort(), ["child", "parent", "worker"]);
  assert.equal(daemon.parseCodexSession(child, metas[child]).codexSessionId, "child");
  // fork 子线程会重放父线程的 session_meta，后出现的父 id 不得覆盖子线程身份。
  fs.appendFileSync(child, JSON.stringify({ type: "session_meta", payload: { session_id: "parent", id: "parent" } }) + "\n");
  const forked = daemon.parseCodexSession(child, metas[child]);
  assert.equal(forked.id, "codex-child");
  assert.equal(forked.codexSessionId, "child");
  // 不同线程的 id 来自 payload.id，不随文件 mtime 排序变化。
  fs.utimesSync(parent, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
  fs.utimesSync(child, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
  const reordered = daemon.collectCodexRolloutMetas();
  assert.equal(reordered[parent].id, "codex-parent");
  assert.equal(reordered[child].id, "codex-child");
  const before = daemon.getDataSourceSignature();
  fs.appendFileSync(child, "{}\n");
  assert.notEqual(daemon.getDataSourceSignature(), before);
  process.env.CODEX_HOME = path.join(home, ".codex-chatgpt");
  assert.equal(Object.keys(daemon.collectCodexRolloutMetas()).length, 2);
});
