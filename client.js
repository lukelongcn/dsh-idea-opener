/**
 * dsh-idea-opener — Client 半（Web）。
 *
 * 在 window 的捕获阶段接管三类文件入口的点击：
 *  - 一轮对话末尾「修改的文件」卡片（changed-files card，`[data-changed-files]`）；
 *  - `present` 交付文件卡片（`[data-presented-file]`）；
 *  - 对话正文里的行内文件提及 / 显式文件链接（`button[title]`，文本可带 `:行号`）。
 *
 * 命中后阻止 DSH 内置代码查看器打开，转而 POST 到 Host 半的 /idea-opener/open，
 * 由 Host 用 JetBrains IDEA 打开该文件（行内提及带行号时定位到行）。
 * 拿不到绝对路径时保持默认行为。
 *
 * 约束：本文件是宿主直接装载的零构建产物（window.__ModuleLoader__.load），
 * 不 require 任何 Harness Client 包；样式只用 --dsw-alias-* token。
 */

window.__ModuleLoader__.load({
  id: 'dsh-idea-opener',
  factory() {
    /** Host 半的打开文件路由。 */
    const OPEN_ENDPOINT = '/idea-opener/open'
    /** 样式标签 id。 */
    const STYLE_ID = 'dsh-idea-opener-style'
    /** 提示条元素 id。 */
    const TOAST_ID = 'dsh-idea-opener-toast'
    /** 提示停留时长（成功）。 */
    const SUCCESS_MS = 2200
    /** 提示停留时长（失败）。 */
    const ERROR_MS = 4200
    /** 中文界面判断。 */
    const IS_ZH = /^zh/i.test(typeof navigator === 'undefined' ? '' : navigator.language ?? '')

    const COPY = {
      opened: IS_ZH ? '已在 IDEA 打开' : 'Opened in IDEA',
      failed: IS_ZH ? 'IDEA 打开失败' : 'Could not open in IDEA',
      unreachable: IS_ZH ? '无法连接宿主' : 'Host unreachable',
      noHost: IS_ZH ? '宿主未加载插件 Host 半，请重启 DSH' : 'Host half is not loaded; restart DSH',
      noWorkspace: IS_ZH ? '无法确定当前会话的工作区，请改用绝对路径' : 'The current session workspace is unknown; use an absolute path',
    }

    /** 提示条样式：只引用宿主的 --dsw-alias-* token。 */
    const CSS = [
      '.dio-toast{position:fixed;z-index:2147483647;left:50%;bottom:32px;transform:translate(-50%,12px);display:flex;align-items:center;gap:8px;max-width:min(560px,86vw);padding:10px 16px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,#2b2b2b);color:var(--dsw-alias-label-primary,#fff);box-shadow:0 10px 30px rgba(0,0,0,.25);font-family:var(--dsw-font-family-base,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);font-size:13px;line-height:20px;opacity:0;pointer-events:none;transition:opacity .18s ease,transform .18s ease;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dio-toast[data-visible="true"]{opacity:1;transform:translate(-50%,0)}',
      '.dio-toast[data-tone="error"]{box-shadow:0 10px 30px rgba(0,0,0,.25),inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff6b6b) 55%,transparent)}',
      '.dio-toast::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#4cc38a);flex:none}',
      '.dio-toast[data-tone="error"]::before{background:var(--dsw-alias-state-error-primary,#ff6b6b)}',
    ].join('')

    let toastTimer = null
    /** Client 的 Session 目录服务：用来取当前会话的工作区根，补全相对路径。 */
    let sessionsService = null

    /** 注入提示条样式（幂等；失败不抛出，避免拖垮插件激活）。 */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      try {
        if (document.querySelector('style[data-plugin-css="' + STYLE_ID + '"]') !== null) return
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-idea-opener'
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        ;(document.head ?? document.documentElement).appendChild(tag)
      } catch {
        // 样式失败只影响提示条观感，点击接管继续工作。
      }
    }

    /** 取或创建提示条元素。 */
    function toastElement() {
      let element = document.getElementById(TOAST_ID)
      if (element !== null) return element
      element = document.createElement('div')
      element.id = TOAST_ID
      element.className = 'dio-toast'
      element.setAttribute('role', 'status')
      element.setAttribute('aria-live', 'polite')
      element.dataset.visible = 'false'
      document.body.appendChild(element)
      return element
    }

    /**
     * 显示一条提示。
     * @param {string} text - 提示文本。
     * @param {'success' | 'error'} [tone] - 视觉语气。
     */
    function showToast(text, tone = 'success') {
      if (typeof document === 'undefined' || document.body === null) return
      const element = toastElement()
      element.textContent = text
      element.dataset.tone = tone
      // 先隐藏再显示，保证连续提示也有过渡。
      element.dataset.visible = 'false'
      void element.offsetWidth
      element.dataset.visible = 'true'
      clearTimeout(toastTimer)
      toastTimer = setTimeout(() => {
        element.dataset.visible = 'false'
      }, tone === 'error' ? ERROR_MS : SUCCESS_MS)
    }

    /** 判断一个字符串是否像本地绝对路径（Windows 盘符/UNC 或 POSIX）。 */
    function isAbsoluteLocalPath(value) {
      if (typeof value !== 'string') return false
      const text = value.trim()
      if (text.length === 0 || text.includes('://')) return false
      return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') || (text.startsWith('/') && !text.startsWith('//'))
    }

    /**
     * 当前主视图会话的工作区根目录（来自 Client 的 Session 目录服务）。
     * 行内文件提及的 title 常是工作区相对路径，需要它补全。
     * @returns {string | undefined} 绝对目录路径。
     */
    function workspaceCwd() {
      try {
        const service = sessionsService
        if (service === null || typeof service.list?.getSnapshot !== 'function') return undefined
        const snapshot = service.list.getSnapshot()
        const rows = snapshot !== null && typeof snapshot === 'object' ? snapshot.byId : undefined
        if (rows === undefined || rows === null) return undefined
        const current = Object.values(rows).find((row) => (row?.retainedBy?.mainView ?? 0) > 0)
        const cwd = current === undefined ? undefined : current.cwd
        return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
      } catch {
        return undefined
      }
    }

    /**
     * 把命中路径解析为绝对路径：绝对路径原样返回，相对路径用会话工作区补全。
     * @param {string} path - 文件入口携带的路径。
     * @returns {string | undefined} 绝对路径；无法补全时为 undefined。
     */
    function resolveHitPath(path) {
      if (isAbsoluteLocalPath(path)) return path
      const cwd = workspaceCwd()
      if (cwd === undefined) return undefined
      const separator = cwd.includes('\\') ? '\\' : '/'
      return `${cwd.replace(/[\\/]+$/, '')}${separator}${path.replace(/^(?:\.?[\\/])+/, '')}`
    }

    /** 去掉目录，只留文件名。 */
    function fileName(path) {
      const parts = String(path).split(/[\\/]/)
      return parts[parts.length - 1] || path
    }

    /**
     * 判断按钮是否是对话正文里的文件入口：MarkdownText 把 inline-code
     * 文件提及与显式文件链接都渲染成
     * `<button class="…fileMention" title="绝对路径">`。
     * 类名后缀可跨构建保留；文本兜底形如 `File.java` 或 `File.java:218`。
     * @param {Element} button - 候选按钮。
     * @returns {boolean} 是否按文件入口处理。
     */
    function looksLikeFileMention(button) {
      const className = typeof button.className === 'string' ? button.className : ''
      if (className.includes('fileMention')) return true
      const text = button.textContent.trim()
      return /^[^\\/\s]+\.\w+(?::\d+)?$/.test(text)
    }

    /**
     * 从文件提及按钮的文字提取行号。
     * DSH 渲染的行内提及/文件链接只把可见文字带进 DOM（`title` 只有路径，
     * 锚点 `#L202` 不保留），因此行号必须从文字解析。支持：
     * `File.java:218`、`File.java:83-92`、`L218`、`#L218`、`L218-L230`；
     * 范围内的行号取起始行。
     * @param {Element} button - 文件提及按钮。
     * @returns {number | undefined} 行号。
     */
    function fileMentionLine(button) {
      const text = button.textContent.trim()
      if (text === '') return undefined
      const patterns = [
        /:(\d+)(?::\d+)?(?:-\d+)?$/, // File.java:83、File.java:83-92、File.java:83:5
        /#L(\d+)(?:-L?\d+)?$/i, // #L83、#L83-L92
        /(?:^|[^\w])L(\d+)(?:-L?\d+)?$/i, // L83、L83-L92
      ]
      for (const pattern of patterns) {
        const match = pattern.exec(text)
        if (match === null) continue
        const line = Number.parseInt(match[1], 10)
        if (Number.isInteger(line) && line > 0) return line
      }
      return undefined
    }

    /**
     * 识别被点击的元素是否属于需要接管的文件入口。
     * @param {EventTarget | null} target - 点击目标。
     * @returns {{ path: string } | null} 绝对路径，或 null 表示交回默认行为。
     */
    function describeTarget(target) {
      const element = target instanceof Element ? target : target?.parentElement
      if (!element) return null

      // 1. 「修改的文件」卡片：按钮通过 aria-describedby 关联一个隐藏 span，
      //    其中是完整路径（resolveWorkspacePath(cwd, path) 的结果）。
      const changes = element.closest('[data-changed-files]')
      if (changes !== null) {
        const button = element.closest('button')
        if (button === null || !changes.contains(button)) return null
        // 折叠/展开按钮不是文件入口。
        if (button.hasAttribute('aria-expanded')) return null

        const describedBy = button.getAttribute('aria-describedby')
        if (describedBy) {
          const description = document.getElementById(describedBy)
          const text = description === null ? '' : description.textContent.trim()
          if (isAbsoluteLocalPath(text)) return { path: text }
        }
        const title = button.getAttribute('title')
        if (isAbsoluteLocalPath(title)) return { path: title.trim() }
        return null
      }

      // 2. `present` 交付文件卡片：预览按钮的 title 就是解析后的绝对路径。
      const presented = element.closest('[data-presented-file]')
      if (presented !== null) {
        const button = element.closest('button')
        const title = button === null ? '' : button.getAttribute('title') ?? ''
        if (isAbsoluteLocalPath(title)) return { path: title.trim() }
        return null
      }

      // 3. 对话正文里的行内文件提及 / 显式文件链接：
      //    `<button class="…fileMention" title="路径或工作区相对路径">File.java:218</button>`。
      //    title 可能是工作区相对路径，交给 resolveHitPath 用会话工作区补全。
      const mention = element.closest('button[title]')
      if (mention !== null && looksLikeFileMention(mention)) {
        const title = mention.getAttribute('title')?.trim() ?? ''
        if (title !== '' && !title.includes('://')) {
          const line = fileMentionLine(mention)
          return line === undefined ? { path: title } : { path: title, line }
        }
      }

      return null
    }

    /**
     * 请求 Host 用 IDEA 打开文件。
     * @param {{ path: string, line?: number }} hit - 命中的文件入口。
     */
    async function openInIdea(hit) {
      const path = resolveHitPath(hit.path)
      if (path === undefined) {
        showToast(`${COPY.failed}：${COPY.noWorkspace}`, 'error')
        return
      }

      let response
      try {
        response = await fetch(OPEN_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(hit.line === undefined ? { path } : { path, line: hit.line }),
          credentials: 'same-origin',
        })
      } catch (error) {
        showToast(`${COPY.failed}：${error instanceof Error ? error.message : COPY.unreachable}`, 'error')
        return
      }

      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }

      if (response.status === 404 && payload === null) {
        showToast(COPY.noHost, 'error')
        return
      }
      if (!response.ok || payload === null || payload.ok === false) {
        const reason = payload !== null && typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`
        showToast(`${COPY.failed}：${reason}`, 'error')
        return
      }

      const label = hit.line === undefined ? fileName(path) : `${fileName(path)}:${hit.line}`
      showToast(`${COPY.opened} ${label}`)
    }

    /**
     * 捕获阶段的点击处理：命中文件入口时阻止 DSH 默认查看器。
     * 按住修饰键（Alt/Ctrl/Cmd/Shift）时保留默认行为，便于查看 diff。
     * @param {MouseEvent} event - 点击事件。
     */
    function handleClick(event) {
      if (event.defaultPrevented) return
      if (event.button !== 0) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const hit = describeTarget(event.target)
      if (hit === null) return
      event.preventDefault()
      event.stopPropagation()
      void openInIdea(hit)
    }

    /**
     * 安全地取 Client 的 Session 目录服务。
     * 未注入的服务直接读 `ctx.sessions` 在部分 cordis 版本会抛错，
     * 因此只经 `ctx.get()` 读取，并把异常收敛为 null。
     * @param {object | null | undefined} context - cordis 插件上下文。
     * @returns {object | null} Session 目录服务。
     */
    function resolveSessionsService(context) {
      if (context === null || context === undefined) return null
      try {
        if (typeof context.get === 'function') return context.get('sessions') ?? null
      } catch {
        return null
      }
      return null
    }

    /**
     * 安装点击接管。任何异常都只记录到 console，不向外抛出，
     * 以免客户端插件激活失败阻断 DSH 页面启动。
     * @param {object} ctx - cordis 插件上下文。
     */
    function install(ctx) {
      ensureStyles()

      sessionsService = resolveSessionsService(ctx)
      if (sessionsService === null && typeof ctx?.inject === 'function') {
        try {
          ctx.inject(['sessions'], (sessionCtx) => {
            sessionsService = resolveSessionsService(sessionCtx)
          })
        } catch (error) {
          console.warn('[dsh-idea-opener] sessions service unavailable', error)
        }
      }

      // 在 window 捕获阶段监听：早于 document 与 React 根容器的任何监听，
      // stopPropagation 后 DSH 内置查看器不会再收到这次点击。
      window.addEventListener('click', handleClick, true)

      const dispose = () => {
        window.removeEventListener('click', handleClick, true)
        clearTimeout(toastTimer)
        sessionsService = null
        document.getElementById(TOAST_ID)?.remove()
        document.querySelector('style[data-plugin-css="' + STYLE_ID + '"]')?.remove()
      }

      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => dispose)
      } else if (typeof ctx?.on === 'function') {
        ctx.on('dispose', dispose)
      }
    }

    return {
      apply(ctx) {
        if (typeof document === 'undefined') return
        try {
          install(ctx)
        } catch (error) {
          // 插件自身的问题不应阻断 DSH 启动；此时点击回退默认行为。
          console.warn('[dsh-idea-opener] failed to install', error)
        }
      },
    }
  },
})
