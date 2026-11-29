# Gopeed 2.0 适配说明（gopeed-extension-quark 1.0.4 → 2.0.0）

目标宿主：Gopeed **v2.0.0**（2026-11-25 发布，扩展运行时重写）。基线仓库：
[GopeedLab/gopeed](https://github.com/GopeedLab/gopeed)、[muyan556/gopeed-extension-quark](https://github.com/muyan556/gopeed-extension-quark)。

下表的每条结论都对照了 gopeed v2.0.0 源码，不是靠版本号猜的。

## 1. 宿主的实际接口面（v2.0.0）

| 位置 | 事实 |
| --- | --- |
| `pkg/download/extension.go:373 doTrigger` | 每个事件新建一个 goja 引擎，注入 `gopeed`，然后执行 manifest 指定的 `entry` 脚本，再调用注册的回调 |
| `pkg/download/extension_runtime_webview.go:13 injectGopeed` | `gopeed` 只有 `events / host / info / logger / settings / storage / runtime`；**没有 `util`** |
| `pkg/download/extension.go:762 OnResolveContext` | 上下文是 `{ req, res }` —— 结果写 **`ctx.res`**，`ctx.done()` 已不存在 |
| `pkg/download/extension.go:790 ExtensionTaskMeta` | `onStart` 的 `ctx.task.meta.req` 是 `ExtensionTaskRequest`（`extension_task_request.go`），改链走 `setUrl/setHeaders/putHeader/setLabels/putLabel/delLabel`，`setMethod/setBody/setTrackers` 需 `http`/`bt` 协议 |
| `pkg/download/engine/engine.go:229` | `SetFieldNameMapper(goja.TagFieldNameMapper("json", true))` —— 结构体字段按 **json tag、大小写不敏感** 暴露，所以 `req.url`、`extra.header` 仍可读 |
| `pkg/download/extension.go:604 Script.match` | `match.labels` 只看键是否存在，**不再有宿主自动注入的扩展身份标签** |
| `pkg/download/engine/inject/fetch/fetch.js:163` | 内置 fetch 明确不套用浏览器 forbidden-header 规则，**允许自定义 `Cookie` 头**；并提供 `headers.getSetCookie()` |
| `pkg/download/engine/engine.go:279` | `xhr.Enable` 仍存在，但既然有 fetch，XHR/superagent 属于可去掉的中间层 |
| `pkg/download/extension.go:455` | 只有 `MessageError` 会作为用户可见错误回抛给宿主 |

## 2. 逐条改动

### 2.1 onStart 的请求改写（必须改）
1.x 里写 `req.url = 新直链`；2.0 的 `task.meta.req` 是包装对象，官方路径是 `setUrl()`。

```js
// 1.x
req.url = result[0].download_url;
// 2.0
await req.setUrl(result[0].download_url);
if (typeof req.putHeader === 'function') await req.putHeader('Cookie', freshCookie);
```

代码里保留了 `typeof req.setUrl === 'function'` 判断与 `req.url =` 兜底（`setTaskUrl()`），在 2.0 上永远走 `setUrl`。

### 2.2 onStart 的事件匹配（必须改）
1.x 由宿主在解析结果的每个文件请求上打扩展身份标签，manifest 才能用
`"labels": ["muyan556@gopeed-extension-quark"]` 匹配到。2.0 的 `doTrigger` 只解析 manifest、
不再注入身份标签，所以那条规则永远不会命中。

改法：扩展自己给文件请求打标签，manifest 改为匹配这个标签。

```js
labels: { type: 'quark', fid: item.fid, 'gopeed-extension-quark': '1' }
```
```json
{ "event": "onStart", "match": { "labels": ["gopeed-extension-quark"] } }
```

### 2.3 HTTP 层：superagent → 内置 fetch（建议改）
- 2.0 的 fetch 是引擎自带实现，明确允许 `Cookie` 头（`fetch.js:163` 注释），并提供
  `getSetCookie()`；`__puus` 轮换可以直接读，不再依赖 XHR 暴露的 `set-cookie`。
- 于是 `superagent`、`gopeed-polyfill-webpack-plugin`、`core-js` 全部移除，产物从 87 KB 降到 14 KB，
  运行期少一层 XHR 适配。
- `requestApi` 保持原有的「非 2xx 抛错 / 4xx 重试 3 次 / 40001|10000 视为 Cookie 失效」语义。

### 2.4 存储与设置（保持兼容，做了防御）
`ContextStorage` 在 2.0 仍是同步 Go 方法，返回值直接给到 JS；但测试用例全部写成
`await gopeed.storage.get(...)`。适配版用 `storageGet/storageSet` 包一层：

```js
const value = gopeed.storage.get(key);
return (value && typeof value.then === 'function') ? await value : value;
```

同步实现照旧工作，宿主哪天改成异步也不用再改一次。

`gopeed.settings` 仍由 `parseSettings` 按 manifest 的 `type` 转换：`number` 会变成浮点数，
因此 `max_file_count` 用 `parseInt()` 读取（对 number/string 都成立）。

### 2.5 分享链接解析（增强）
2.0 的 `base.Request` 同时有 `url` 与 `rawUrl`，`rawUrl` 保留 `#/list/share/<fid>` 片段。
原版只读 `ctx.req.url`，带目录的分享会丢 `pdir_fid`。适配版：

```js
const shareUrl = (ctx.req && (ctx.req.rawUrl || ctx.req.url)) || '';
```

### 2.6 未改动的部分
分页扫描、按可用空间切批轮转、边存边删、直链与文件匹配、容量探测、`23018` 风控提示、
`MessageError` 的用户可见报错、`file.req.extra.header`（`pkg/protocol/http/model.go` 的
`ReqExtra{method,header,body}` 未变）全部保持原行为。

### 2.7 漏文件的两个来源（本轮修复）

1. **分页被截断**：原逻辑只看 `metadata._count < PAGE_SIZE` 就收尾，某一页被网络截断时既不重试也不报警，后面的页直接丢失。
   现在每扫完一个目录会用 `metadata._total` 对账，条目数不足就整目录补扫一次（只补一次，避免死循环），
   补扫仍不足则打 warn 说明可能被服务端截断。
2. **转存批次失败静默跳过**：原逻辑 `catch` 后只打一行 warn，整批文件从结果里消失，用户完全无感。
   现在每批最多重试 `CHUNK_RETRY = 2` 次（间隔 1.5s）；"边存边删"模式下即使只丢了部分直链也会整批重试
   （重试前上一轮副本已被清理，不会在网盘里堆积）。
   最终仍失败的文件会计入 `failedFiles`：资源名追加「(N 个文件未取到直链，可重试)」，日志逐个列出文件名——
   不再悄悄消失。

对应验证：mock 注入「首次转存返回业务错误码」与「首扫只返回 2/3 条目但 `_total=3`」，
用例 T7、T8 均通过（重试次数、补齐条目数均可观测）。

## 3. manifest 变更

| 字段 | 1.0.4 | 2.0.0 | 原因 |
| --- | --- | --- | --- |
| `version` | 1.0.4 | 2.0.0 | 指向适配的宿主大版本 |
| `description` | 原文 | 追加「（适配 Gopeed 2.0）」 | 便于商店区分 |
| `scripts[onStart].match.labels` | `["muyan556@gopeed-extension-quark"]` | `["gopeed-extension-quark"]` | 2.0 不再自动打身份标签 |

`onResolve` 的 `match.urls`、设置项（`cookie` / `delete_file` / `max_file_count`）、`icon`、
`repository` 均未改动，设置项 `name` 不变，升级后用户已填的 Cookie 保留。

## 4. 验证方式

见 `test/RESULTS.md`：用官方 `cmd/extmock`（v2.0.0 源码自带）加载本扩展，配合本地 mock 夸克服务，
在真实 2.0 goja 引擎里跑通 onResolve 与 onStart。
