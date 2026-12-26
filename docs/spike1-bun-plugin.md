# 实测 1：编译后的内建模块与端口释放

本报告覆盖技术设计「验证与实测计划 → 实测 1」的全部判据：Alma 用内置 Bun 编译插件后 `node:http` 等内建模块能否在 `await import` 下加载并监听 `127.0.0.1:23901`，`dispose` 能否在 5 秒内释放端口。全程没有调用任何外部付费接口，没有安装正式版插件，没有改全局设置，没有重启 Alma。

## 环境

| 项 | 值 |
| --- | --- |
| 测试时间 | 2026-12-26 23:40–23:45（Asia/Shanghai） |
| Alma 服务端 | 0.4.3077，`GET /api/health` 正常，端口 23001，进程 `D:\Alma\alma-server\runtime\alma-server.exe`（pid 1504） |
| 插件运行时 | Node v24.24.0，win32 x64，`globalThis.Bun` 为 `undefined` |
| 探针插件 | `~/.config/alma/plugins/voice-glossary-spike1-probe`，`type: "ui"`，`permissions: []` |
| 探针端口 | `127.0.0.1:23901` |
| 临时文件 | `%TEMP%\vg-spike1\`（插件日志、驱动脚本、探测记录） |

探针插件的 `manifest.json` 只声明了必需字段，权限数组为空：

```json
{
  "id": "voice-glossary-spike1-probe",
  "name": "Spike1 Probe",
  "version": "0.0.1",
  "description": "实测 1 临时探针：验证编译后 node 内建模块与 23901 端口释放",
  "author": "spike1",
  "main": "main.ts",
  "engines": { "alma": ">=0.4.3077" },
  "type": "ui",
  "permissions": [],
  "activationEvents": ["onStartup"]
}
```

## 结论一览

| 实测项 | 结论 | 关键证据 |
| --- | --- | --- |
| `node:http` 可用并能监听回环 | 通过 | `listen_ok` 地址 `{"address":"127.0.0.1","family":"IPv4","port":23901}`，netstat 显示 `127.0.0.1:23901 LISTENING` |
| `node:fs`、`node:crypto`、`node:path`、`node:os` 可用 | 通过 | 写盘并读回 `fs-probe.txt`（19 字节）、`randomBytes(16)` 得 32 位十六进制、`createHash` 与 `timingSafeEqual` 均为函数、`os.tmpdir()`/`homedir()`/`cpus()` 正常 |
| 是否需要声明 `network:localhost` 等权限 | 不需要 | `permissions: []` 下监听成功；插件内 `fetch` 打 Alma `/api/plugins-path` 与自身 `/healthz` 都是 200 |
| 是否需要改用 `Bun.serve` | 不需要 | 插件进程里没有 `Bun` 全局对象，`node:http` 是唯一可用路径 |
| 编译产物形态 | 通过 | `%APPDATA%\alma\plugin-cache\<16 位十六进制>.mjs`，`node:*` 保持外部 import |
| 场景 A：无连接时停用 | 通过 | dispose 2 毫秒，端口 33 毫秒后拒绝连接 |
| 场景 B：空闲 keep-alive 连接 | 通过 | dispose 2 毫秒，端口 30 毫秒后拒绝连接，客户端 socket 30 毫秒关闭 |
| 场景 C：在途请求 1500 毫秒 | 通过 | dispose 1214 毫秒（在途写完后才关），在途请求收到 200，端口 31 毫秒后拒绝连接 |
| 场景 C：在途请求 3000 毫秒 | 通过 | dispose 2009 毫秒（等满 2000 毫秒后强制关），在途请求收到 ECONNRESET，端口 33 毫秒后拒绝连接 |
| 是否需要 `closeAllConnections()` 先于 `close()` | 不需要 | 设计顺序三个场景都在 5 秒内完成；先强制关会立刻打断在途请求 |
| 停用后再启用、刷新后再激活 | 通过 | 端口重新 LISTENING，`/healthz` 正常，`/api/plugins` 仍为 `enabled: true` |

## 插件加载与编译产物

`POST /api/plugins/refresh` 返回 200（113 毫秒），`GET /api/plugins/voice-glossary-spike1-probe` 显示 `"status": "enabled"`、`"enabled": true`，没有 `error` 字段，`/api/plugins` 列表里能看到它。

编译产物落在 `C:\Users\17480\AppData\Roaming\alma\plugin-cache\`，文件名是 16 位十六进制哈希加 `.mjs`。首次编译是 `1f628446ed919127.mjs`（7832 字节），改过 `main.ts` 后重新编译成 `fb8d150e00707828.mjs`（8407 字节），源码变化会让缓存失效。产物首行是 bun 写下的源路径注释，五个内建模块的 import 原样保留为外部依赖：

```
// ../../C:/Users/17480/.config/alma/plugins/voice-glossary-spike1-probe/main.ts
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
```

Alma 源码里的编译命令是 `bun build <入口> --outfile <缓存>/<哈希>.mjs --target node --format esm --external electron --external zod`，超时 120 秒。源码里出现 `__filenam` 字样时 Alma 会额外生成包装文件，探针源码避开了这两个标识符。

## 内建模块与权限

插件在 `activate` 里对五个模块各做了一次实际操作，日志 `module_check` 全部通过：

```json
{"crypto":{"ok":true,"digestPrefix":"ba9c736f19e7f60b","timingSafeEqual":"function"},
 "fs":{"ok":true,"size":19,"file":"C:\\Users\\17480\\AppData\\Local\\Temp\\vg-spike1\\fs-probe.txt"},
 "path":{"ok":true,"joined":"...plugin-log.jsonl","basename":"plugin-log.jsonl"},
 "os":{"ok":true,"tmpdir":"C:\\Users\\17480\\AppData\\Local\\Temp","homedir":"C:\\Users\\17480","cpus":12}}
```

`manifest.json` 的 `permissions` 是空数组，`node:http` 照样监听成功。插件内 `fetch` 打 `http://127.0.0.1:23001/api/plugins-path` 返回 200（1 毫秒、57 字节），打自身 `/healthz` 返回 200（1 毫秒、36 字节）。Alma 源码里检索不到 `network:localhost` 字符串，权限闸门只对 `tools:register` 抛错，其余权限位没有运行时拦截。

## 监听与端点

`curl http://127.0.0.1:23901/healthz` 的响应：

```
HTTP/1.1 200 OK
content-type: application/json
Connection: keep-alive
Keep-Alive: timeout=5
{"ok":true,"inflight":0,"sockets":1}
```

netstat 显示只绑回环，没有绑 `0.0.0.0`：

```
TCP    127.0.0.1:23901        0.0.0.0:0              LISTENING       1504
```

`POST /audio/transcriptions` 收到 222 字节的 multipart 请求体后返回 `200 {"text":"probe","language":"zh"}`。`activate` 从开始到监听成功用了 6–11 毫秒，`context.logger.info` 正常输出。

## dispose 与端口释放

计时口径：端口释放时间从发出 `POST /api/plugins/<id>/disable` 那一刻起算，用每 15 毫秒一次的 TCP 连接探测量到 `ECONNREFUSED` 为止，分辨率约 15–30 毫秒；dispose 耗时取插件自己的日志。Alma 源码里等待 `dispose` 的上限是 5000 毫秒，超时只打警告并继续，不会强杀插件。

| 场景 | 前置状态 | dispose 耗时 | disable 响应 | 端口拒绝新连接 | 在途请求结果 |
| --- | --- | --- | --- | --- | --- |
| A 无连接 | `sockets: 0`、`inflight: 0` | 2 毫秒 | 20 毫秒 | 33 毫秒 | — |
| B 空闲 keep-alive | 2 条空闲连接已保持 15 秒 | 2 毫秒 | 11 毫秒 | 30 毫秒 | 客户端 socket 30 毫秒关闭，无错误 |
| C 在途 1500 毫秒 | `inflight: 1` | 1214 毫秒 | 1221 毫秒 | 31 毫秒 | 收到 200 `{"text":"probe","language":"zh"}` |
| C 在途 3000 毫秒 | `inflight: 1` | 2009 毫秒 | 2017 毫秒 | 33 毫秒 | 收到 `ECONNRESET`（socket hang up） |

场景 A 的插件日志：

```json
{"event":"dispose_start","mode":"design","inflight":0,"sockets":0,"keepAliveTimeout":5000}
{"event":"dispose_close_called","ms":0,"sockets":0,"inflight":0}
{"event":"dispose_idle_closed","hasIdle":true,"ms":1,"sockets":0,"inflight":0}
{"event":"dispose_inflight_result","result":"none","ms":1,"inflight":0}
{"event":"dispose_all_closed","hasAll":true,"ms":1,"sockets":0}
{"event":"dispose_end","elapsedMs":2,"closeResult":"closed","socketsLeft":0,"inflight":0,"listening":false}
```

场景 B 里服务端 `keepAliveTimeout` 临时设成 60000 毫秒，否则 Node 默认的 5000 毫秒会在 15 秒空闲期内由服务端自己把连接关掉，测不到「停用时还有空闲连接」。停用瞬间 `dispose_start` 记录 `sockets: 2`，`dispose_end` 之后两条 `conn_close` 立刻跟上，客户端侧的 `socket-close` 事件落在 30 毫秒，`hadErr: false`。

场景 C 两种时长走了两条不同分支。在途 1500 毫秒时 `dispose_inflight_result` 是 `drained`，响应写完后 `close` 回调才触发，客户端拿到完整 200。在途 3000 毫秒时 `dispose_inflight_result` 是 `timeout`（2008 毫秒），随后 `closeAllConnections()` 把连接销毁，客户端在请求开始后 2319 毫秒收到 `ECONNRESET`。

端口在四个场景里都是 30 毫秒左右就拒绝新连接，与 dispose 本身耗时无关。`server.close()` 一调用，监听套接字立即释放，在途连接继续写响应。

### 对照：只调 `server.close()`

同一份插件改成不调 `closeIdleConnections()` 与 `closeAllConnections()`，只等 `close` 回调（自设 3000 毫秒兜底）：

| 场景 | dispose 耗时 | close 回调 | 连接归宿 |
| --- | --- | --- | --- |
| 空闲 keep-alive | 1 毫秒 | `closed` | 两条连接立即关闭 |
| 在途 3000 毫秒 | 3013 毫秒 | `close-timeout` | 在途请求正常返回 200，连接保持 ESTABLISHED 直到客户端退出 |

Node 24 的 `server.close()` 自带关闭空闲连接的行为，所以 `closeIdleConnections()` 在这个版本上是冗余的，保留无害。在途连接不一样：没有 `closeAllConnections()` 时 `close` 回调一直不触发，dispose 时长变成「等对端关连接或等 keepAliveTimeout」，没有上界。

## 与技术设计假设的对照

| 设计里的假设 | 实测结果 |
| --- | --- |
| 编译后的插件能加载 `node:http` 等内建模块 | 成立，五个模块全部可用 |
| `node:http` 不可用时改用 `Bun.serve` | 不需要改。插件进程里 `Bun` 未定义，`node:http` 是唯一路径 |
| `dispose` 能在 5 秒内释放端口 | 成立。三种场景 dispose 耗时 2 毫秒、2 毫秒、1214 毫秒、2009 毫秒 |
| 端口 5 秒内不释放时改成先 `closeAllConnections()` 再 `close()` | 这条回退判据不需要启用，设计顺序本身正确 |
| 关闭顺序 `close()` → `closeIdleConnections()` → 等在途 2000 毫秒 → `closeAllConnections()` | 成立。在途 1500 毫秒能写完响应，在途 3000 毫秒在 2000 毫秒处被强制关闭 |
| 插件监听与 `fetch` 不需要 `network:localhost` 权限位 | 成立，`permissions: []` 下监听与回环 `fetch` 都正常 |
| `keepAliveTimeout` 设 5000 毫秒 | 成立。空闲连接 5 秒后由服务端自己关，停用时基本遇不到空闲连接 |

## 对技术设计的影响

**监听方式保持 `node:http`。** 五个内建模块都能加载，插件进程里没有 `Bun` 全局对象，`Bun.serve` 这条备选路径可以删掉。

**关闭顺序保持不变，补两句实现约束。** `closeIdleConnections()` 在 Node 24 上不是必需，保留无害；`closeAllConnections()` 必须留在 2000 毫秒在途等待之后，提前调用会立刻打断在途请求。dispose 的耗时上界是「在途等待 2000 毫秒加关闭开销」，实测 2009 毫秒，设计里的 `DISPOSE_BUDGET_MS = 4000` 扣掉恢复设置的 1500 毫秒后仍有 500 毫秒余量。

**端口释放要分两层写清楚。** `server.close()` 之后新连接立刻被拒（实测 30 毫秒左右），在途连接还能继续写响应。设计的「停用时不再接受新连接、在途请求写完响应」成立。

**停用瞬间的在途转写会被重置。** 在途超过 2000 毫秒的请求收到 `ECONNRESET`。实测 2 已经确认 Alma 的 `networkFetch` 会重试 3 次，设计里 dispose 先恢复设置再关端口，正好让重试打到恢复后的通道，这个顺序有实测支持，不要调换。

**权限清单不用加网络与文件系统权限。** 实测证明空权限数组下 `node:http` 监听、`node:fs` 写盘、`fetch` 打回环都正常，清单保持 `notifications` 与 `settings:write` 即可。

**插件内 `fetch` 调 Alma 自身接口成立。** `/api/plugins-path` 返回 200，设计里用 `fetch` 读写 `/api/settings` 的前提在本机成立；百炼方向没有测，零花费边界内不测。

## 清理与结束状态

- 探针插件先 `POST /api/plugins/<id>/disable`（200），`/healthz` 随即连不上。
- 再走 Alma 自己的卸载接口 `DELETE /api/plugins/voice-glossary-spike1-probe`（204），Alma 删掉插件目录并清掉数据库里的插件状态。
- `POST /api/plugins/refresh` 返回 `{"plugins":[]}`，`GET /api/plugins` 是空数组。
- `~/.config/alma/plugins` 目录存在且为空，探针目录已不存在。
- 23901 没有 LISTENING，只剩测试留下的 TIME_WAIT 连接。
- `GET /api/health` 正常，Alma 0.4.3077 全程没有重启或退出。
- 残留两处 Alma 自己管理的数据：`%APPDATA%\alma\plugin-cache` 下两个按哈希命名的编译产物，`%APPDATA%\alma\plugin-storage\voice-glossary-spike1-probe` 目录。卸载接口不删它们，本机安全策略只允许可恢复删除，这两处没有动，它们不影响插件列表与端口。
- 探针源码与全部日志留在 `%TEMP%\vg-spike1\`，仓库只新增本报告。

## 未测项

- 真实 multipart 解析、25MB 体积上限、并发槽位与超时预算，本轮探针只回固定 JSON。
- 上游百炼调用与真实音频转写，零花费边界内不测。
- 端口被占用时的 `EADDRINUSE` 分支，本轮 23901 全程空闲，`listen_error` 没有触发。
- Alma 启动时的插件激活顺序与启动竞态。
- 桌面客户端正常退出 Alma 时是否调用 `dispose`。
