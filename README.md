# dsh-idea-opener

> 在 DeepSeek Harness（DSH）里点击对话中「修改的文件」或交付文件时，直接用 JetBrains IDEA 打开，而不是打开内置的代码查看器（侧边栏 diff / 预览）。

## 功能

- **点击即打开**：一轮对话末尾的「修改的文件」卡片（单文件标题行、多文件列表行、展开后的全部行）在点击时不再打开右侧的 changes-review 标签页，而是把该文件交给 IDEA。
- **行内文件提及同样适用**：对话正文里的 `File.java:218` 这类行内 code 链接（以及显式 Markdown 文件链接）点击后直接在 IDEA 打开；文本尾部带 `:行号` 时会定位到该行。
- **交付文件同样适用**：`present` 工具产生的交付文件卡片，点击预览区域即用 IDEA 打开。
- **失败可见**：找不到 IDEA、文件已不存在、宿主未加载 Host 半等失败会以提示条说明原因，不会静默吞掉点击。
- **可回退默认行为**：按住 Alt / Ctrl / Cmd / Shift 再点击，仍使用 DSH 内置的 diff 或预览，便于对照。

## 安装

在 DSH 会话里用 `plugin_manager` 安装本目录（绝对路径）：

```
plugin_manager action=install_bundle target="<本目录绝对路径>"
```

安装会写入当前 profile 的 package.json 并插入本包的 `cordis.patch.yml` 行。Host 行激活后注册两条路由；客户端 bundle 由 `/plugins` 提供，刷新页面后生效。

## IDEA 可执行文件的解析顺序

1. 插件行配置的 `executable` 字段；
2. 环境变量 `DSH_IDEA_EXE`；
3. 自动探测：
   - Windows：JetBrains Toolbox（`%LOCALAPPDATA%\JetBrains\Toolbox\apps\IDEA-*\...`，优先级最高）→ 独立安装器（`%ProgramFiles%\JetBrains\IntelliJ IDEA*\bin\idea64.exe`、`%LOCALAPPDATA%\Programs\IntelliJ IDEA*\bin\idea64.exe`）→ `PATH` 里的 `idea64.exe`；
   - macOS：`/Applications`、`~/Applications` 下的 `IntelliJ IDEA*.app/Contents/MacOS/idea` → `PATH` 里的 `idea`；
   - Linux：`/opt`、Toolbox 应用目录下的 `bin/idea.sh` → `PATH` 里的 `idea` / `idea.sh`。

`GET /idea-opener/status` 会返回实际解析到的可执行文件，便于排查。

## 工作原理

- **Host 半（`index.js`）**：注册
  - `POST /idea-opener/open`：请求体 `{ path, line?, cwd? }`，校验 `application/json`、64 KiB 上限、文件存在与类型，然后用 `idea64.exe [--line N] <file>` 分离启动（不等待 IDE 进程结束）；路由先经过组合的 `connection` 服务做 Host/Origin 与浏览器认证校验。
  - `GET /idea-opener/status`：报告平台与解析到的 IDEA 路径。
- **Client 半（`client.js`）**：在 `window` 的捕获阶段监听点击（早于 `document` 与 React 根容器的监听），识别三类入口：
  - `[data-changed-files]` 内按钮：通过 `aria-describedby` 关联的隐藏元素读完整路径；
  - `[data-presented-file]` 内预览按钮：读 `title`；
  - 对话正文的行内文件提及 / 显式文件链接：`button[title]`（类名含 `fileMention`，或文本形如 `File.java[:行号]`），`title` 为文件路径（可能是工作区相对路径，此时用当前 Session 的 `cwd` 补全）。行号从按钮可见文字解析：`File.java:218`、`File.java:83-92`、`L202`、`#L202`、`L202-L230` 均可，范围取起始行（DSH 渲染后的按钮不保留 `#L202` 锚点，只能读文字）。
  
  命中即 `preventDefault`/`stopPropagation`，再 POST 给 Host。工作区根来自 Client 的 `sessions` 服务（`sessions.list.getSnapshot().byId[id].cwd`，取主视图会话）；无法确定工作区时给出错误提示，而不是静默打开默认查看器。

## 已知限制

- 不接管侧边栏文件树与文档预览工具栏里的打开动作。
- 行内提及的行号来自界面文本（`File.java:218`）；显式 Markdown 文件链接的可见文本若不含 `:行号`，只打开文件、不定位行。
- 修改文件卡片只携带文件路径，不携带行号，因此打开时不跳转行。
- 会话记录的路径若为相对路径，会按当前会话的工作区根补全；工作区未知时给出提示，不打开默认查看器。
- Windows 上 `idea64.exe` 依赖 JetBrains launcher 把请求转发给已运行实例；首次启动可能较慢。

## 故障排查

### 插件导致 DSH 启动失败

如果启动日志出现：

```
web boot: 1 entry did not activate
dsh-idea-opener: failed
```

说明**客户端插件 apply 抛错**。cordis 4 中直接读取未注入的服务属性（例如 `ctx.sessions`）会抛 `cannot get property "sessions" without inject`。本插件因此只通过 `ctx.get('sessions')` 取服务，并把 `install(ctx)` 整体包在 try/catch 中：插件自身的任何异常都不会再阻断页面启动，最坏情况只是点击回退到 DSH 默认行为。

如果再次遇到该错误，可先停用插件恢复 DSH：

```
plugin_manager action=set_bundle target=dsh-idea-opener enabled=false
```

重启 DSH 后把渲染进程 console 里的 `[dsh-idea-opener] failed to install` 错误内容反馈出来。

### 点击后仍打开侧边栏预览

- 刷新页面（客户端 bundle 需重新加载）；
- 若提示「无法确定当前会话的工作区」，说明该会话没有 `cwd`（空白会话），此时无法补全相对路径。

## 验证

1. 安装后刷新 DSH 页面（客户端 bundle 也会经由 HMR 自动推送；未生效时刷新一次）。
2. 点击一轮对话末尾「修改的文件」卡片中的文件行：IDEA 被激活并打开该文件，页面底部出现「已在 IDEA 打开 …」提示，右侧不再打开 changes-review 标签页。
3. 点击回复正文里的行内文件提及（如 `EmailOptOutRuleHandlerTest.java:218`）：IDEA 打开该文件并定位到第 218 行。
4. 按住 Alt / Ctrl / Cmd / Shift 再点击同一行：仍然打开 DSH 内置的 diff/预览，便于对照。
5. 安装目录中的 `test/host.test.mjs` 覆盖了 Host 端的参数校验、文件校验与 IDEA 探测；设置 `DIO_REAL_LAUNCH=1` 会真实启动 IDEA 打开 README：

```powershell
node test/host.test.mjs
$env:DIO_REAL_LAUNCH='1'; node test/host.test.mjs
```

> 路由位于 DSH 的 Web 宿主上并受组合的 `connection` 认证栅栏保护，因此直接用 `Invoke-RestMethod http://127.0.0.1:49879/idea-opener/status` 会得到 401 —— 这是预期行为；认证后的页面内 `fetch` 才能访问。
