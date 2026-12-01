# Gopeed 夸克网盘下载扩展（Gopeed 2.0 适配版）

Gopeed 扩展，用于解析夸克网盘分享链接并下载文件。本版面向 **Gopeed 2.0**（v2.0.0 扩展运行时），
与 1.0.4 的差异见 [MIGRATION.md](./MIGRATION.md)。

## 项目结构

```
gopeed-extension-quark/
├── src/index.js        # 源码
├── dist/index.js       # 打包产物（扩展 entry）
├── manifest.json       # 扩展配置
├── package.json        # 构建依赖
├── webpack.config.js   # 打包配置
├── icon.png
├── README.md
└── MIGRATION.md        # 2.0 适配说明（改了哪些 API、为什么）
```

## 打包

```bash
npm install
npm run build
```

运行期不依赖任何第三方库：HTTP 走 Gopeed 2.0 引擎内置的 `fetch`。构建只需要 webpack + babel。

## 安装

### 方法 1：扩展商店

Gopeed →「扩展」页 → 搜索「夸克网盘」或粘贴仓库地址。

### 方法 2：本地安装

1. 下载本扩展的全部文件到一个文件夹（`manifest.json` 与 `dist/` 同级）。
2. Gopeed →「扩展」页 →「安装本地扩展」（连点下载图标 5 次）。
3. 选择包含 `manifest.json` 的文件夹。

> 2.0 的本地安装走 `InstallExtensionByFolder`：非 dev 模式会把目录复制到
> `<storage>/extensions/<identity>/`，dev 模式直接引用原路径。

### 方法 3：命令行验证（开发用）

Gopeed 2.0 源码自带 `cmd/extmock`，可以不开界面直接跑扩展：

```bash
go build -o extmock ./cmd/extmock
./extmock resolve ./extension-dir https://pan.quark.cn/s/xxxxxxxx -setting cookie=xxx
./extmock download ./extension-dir https://pan.quark.cn/s/xxxxxxxx ./out -setting cookie=xxx
```

## 配置

### 夸克 Cookie

1. 浏览器访问 https://pan.quark.cn/ 并登录。
2. F12 → Network → 找 `list` 请求 → 复制 Request Headers 里的 `Cookie` 整行。
3. 粘贴到扩展设置的「夸克 Cookie」。

### 其他设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 解析完毕后释放网盘空间 | 开启 | 取到直链后删除转存文件，配合「边存边删」处理超大分享 |
| 目录扫描并发数 | 3 | 同时扫描几个子目录，1 为串行，最高 6。建议 2–4：调高能加快大分享解析，但更容易触发风控 |
| 最大解析文件数量 | 500 | 0 表示不限制 |

## 支持的链接

- `https://pan.quark.cn/s/xxxxxxxxx`
- `https://pan.quark.cn/s/xxxxxxxxx?pwd=1234`
- `https://pan.quark.cn/s/xxxxxxxxx#/list/share/folderid`（2.0 下用 `rawUrl` 读取，目录片段不再丢失）

## 功能

- **onResolve**：解析分享 → 分页递归扫描 → 按可用空间切批转存 → 取直链 → 写入 `ctx.res`。
- **onStart**：下载开始前检查直链是否过期，过期则用 `task.meta.req.setUrl()` 换成新直链，并同步刷新 Cookie 头。
- **`__puus` 自动续期**：每次请求后读 `set-cookie`（2.0 用 `headers.getSetCookie()`），命中 `__puus` 就写回扩展存储。
- **智能分块**：按网盘可用空间分批，支持「边存边删」，跳过单个超大文件。

## 更新记录

### 2.1.2（2026-12-01）

收紧了 Cookie 的保存与发送范围：

- **任务记录里不再有 Cookie**。以前解析时会把 Cookie 写进每个文件的下载请求头，跟着任务一起明文存进 `gopeed.db`，一个分享能留下好几份副本；现在改由 `onStart` 在下载开始前动态注入，库里不再有第二份。
- **变化检测只存指纹**。原来的 `last_settings_cookie` 是 Cookie 原文的又一份拷贝，现在改存 SHA-256 指纹（纯 JS 实现，沙箱里没有 crypto），存储里少一份明文。
- **清空设置即清空存储**。在设置里把 Cookie 清掉后，扩展存储里的 `quark_cookie` 与指纹会同步清零，不再出现「设置是空的、后台还留着旧会话」的情况。
- **发送前校验目标域名**。Cookie 只发给 `*.quark.cn` 与回环地址（本地 mock/自建代理），直链将来换域名时不会把会话凭证带出去。

升级说明：从旧版本升上来的数据库中仍留有历史任务里的 Cookie 副本，删掉对应任务即可清除；如需彻底清理，可在退出 Gopeed 后重建 `gopeed.db`。
### 2.1.1（2026-11-30）

在「边存边删 + 网络波动」场景下把漏文件的口子收窄：

- **只重试没拿到直链的那几个文件**。以前一批里只要有文件失败就整批重转，已成功的几十个随手作废；现在已拿到的直链立即保留，重试只覆盖剩余子集。
- **不再猜测配对**。删掉了「大小相同就配」「随便找个没用过的就配」两级兜底，改成严格「大小一致 + 文件名相等或名称互相包含」。配不上就算未完成去重试——宁可少一个，也不给你一个名字对、内容错的文件。
- **修正 fid 回填**。转存返回的 fid 数量与提交数量不一致时不再回填，避免下载链接过期后按错误的 fid 换到别的文件的链接。
- **取链失败会回收云端副本**。转存成功但取直链失败时，那批副本会被主动删除，不再无声地占着网盘空间。
- 日志新增「未完成」「匹配」「清理」几类提示，失败原因可以直接定位。

### 2.1（2026-11-30）

- **转存不会重复执行**：网络层失败不再自动重试；连接超时/断流这类「无法确定服务端是否已执行」的情况会立刻停止批次重试，避免云端留下重复副本。服务端明确拒绝（返回业务错误码）的仍会重试。
- **直链过期改本地判断**：解析时把直链自带的 `Expires` 写进文件标签，下载开始前不再逐个文件发探测请求；没过期直接开下，过期了才换新链。
- **新增「目录扫描并发数」设置**：默认 3，上限 6，大分享解析更快。
- **其他**：Cookie 每次解析只读一次存储；错误日志带上接口名（如 `save 请求失败: HTTP 500`）；转存轮询改为时间预算 + 1.5× 退避（上限 5 秒）；云端清理失败会汇总提示「网盘里可能残留 N 个副本」。

### 2.0（2026-11-25）

- 适配 Gopeed 2.0 扩展运行时：解析结果写入 `ctx.res`，`onStart` 改用 `setUrl`/`putHeader`，HTTP 层换成引擎内置 `fetch`，移除 superagent 依赖。
- 2.0 不再自动注入扩展身份标签，改由解析结果自己打 `gopeed-extension-quark` 标签供 `onStart` 匹配。
- 分页扫描按 `metadata._total` 对账，条目不足自动补扫一次。
- 转存批次失败改为整批重试（最多 2 次）；仍失败的文件写进资源名并逐个记录，不再静默丢文件。

## 常见问题

1. **提示「未配置 Cookie」**：设置里没填，或填的是空串。
2. **提示「Cookie 已失效」**：重新登录后复制新的 Cookie。
3. **提示「触发 23018 限制」**：夸克风控，已用 PC 端 UA 规避，仍触发需换时间再试。
4. **下载慢**：取决于账号类型与夸克限速，建议连接数 256。
5. **`onStart` 不生效**：2.0 不再自动注入扩展身份标签，本版由解析结果自己打
   `gopeed-extension-quark` 标签并在 manifest 里匹配，不要删掉这块。

## 致谢

- [foxxorcat](https://github.com/foxxorcat) — onStart 链接刷新与 `__puus` 刷新机制
- 原扩展作者 muyan556

## 免责声明

本扩展仅供学习交流，接口均来自夸克官方，需要自己的网盘账号。代码开源，请勿商用。

## 开源协议

MIT License
