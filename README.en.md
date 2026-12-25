# Magpie Context Lens

[![GitHub](https://img.shields.io/badge/GitHub-zrtzrt%2Fmagpie--context-blue?logo=github)](https://github.com/zrtzrt/magpie-context)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)

A cross-agent session content inspector and context evolution monitor **page plugin** designed for [Magpie](https://github.com/yetone/magpie) (inspired by and expanding upon `dsh-context`). It has no gateway middleware and no provider-list permission; the built-in `page.service` is only a background data refresher.

Real-time tracking of context window growth curves, token composition (System / Tools / Messages / Tool Outputs), compaction events (`✂`), and turn-by-turn payload inspection.

---

## 🌟 Key Features

* **Context Evolution & Growth Chart**: Interactive stacked area visualization tracking tokens across System, Tools, History, and Tool Results.
* **Lifecycle Events (✂ Compaction & ⚡ Bloat)**: Visual markers on timeline indicating when context compaction/pruning occurred or when large file injections caused a spike.
* **Turn-by-turn Message Inspector**: Inspect exact payloads sent to models per turn with token badges, search, formatting, and clipboard copy.
* **Diagnostics & Headroom**: Top token consumers table and contextual health advice against model context window limits.
* **Three agents with real log parsers**: DeepSeek Harness (DSH), Google Antigravity, and OpenAI Codex. Other sources (Claude Code, OpenCode, Cursor, Cline) are **not** parsed yet, so they produce no drill-down data.

---

## 📦 Installation

```bash
magpie plugin add magpie-context      # from npm
# or: magpie plugin add github:zrtzrt/magpie-context

# The page runs in a sandbox with `connect-src 'none'`, so the plugin's local
# page.service generates the index in the background automatically. The page waits
# in a "building index" state and polls until data is ready, then redraws itself;
# once ready it also re-checks every 30s. No manual command is required.
# These CLIs are for troubleshooting or forcing an immediate refresh only:
npx magpie-context sync     # generate/refresh immediately (optional)
npx magpie-context watch    # optional foreground watcher: poll changes and refresh after a quiet period
```

See [Magpie plugin docs](https://usemagpie.ai/docs/zh/plugins) for the page-plugin contract this follows.

> **Service lifecycle** (check here first when data looks stale)
> - The background sync process is **detached** on purpose: it outlives the plugin host. A full sync
>   takes 11–46 s, and the Magpie host restarts whenever another plugin throws — a child that dies
>   with the host never finishes, which looks like "the service is healthy but the data is old".
> - Single-instance is enforced by `page/data/.watch.lock`, not by parent shutdown, so host restarts
>   never spawn a doomed duplicate.
> - Ports are **bound only when free**: starting at the preferred port (`magpie.page.service.port`, default
>   3457) the service really `listen(127.0.0.1)`s on each candidate in `3457..3466` and moves on when it gets
>   `EADDRINUSE`/`EACCES`. **A port that is already taken is never reused** — not even by our own previous
>   generation — because otherwise there is no way to tell who is actually serving.
> - The actual port is discoverable: startup logs `[magpie-context] listening on 127.0.0.1:<actual> (preferred <p>)`;
>   `curl 127.0.0.1:<actual>/health` returns `app`/`port` (plus `service` kept for backward compatibility) and
>   `watcher`/`watcherPid` based on the real process in the lock file. When all 10 candidates are taken the
>   service throws an explicit `ENOPORT` error instead of failing silently.
> - Reloading the plugin in the same process never double-binds the port: state lives on `globalThis` and the
>   same server is reused; across processes / previous generations the service always moves to a new port.
> - Diagnostics: `page/data/.service.log` (truncated past 512 KB).

---

## 📄 License

MIT License (c) 2026 zrtzrt
