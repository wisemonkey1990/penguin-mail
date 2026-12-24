import { ImageOff, Moon, Sun } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openLink } from '../links'
import { useSettings } from '../settings'
import { useStore } from '../store'

/** 去掉邮件 HTML 里的 meta refresh，防止定时跳转 */
const stripMetaRefresh = (raw: string) => raw.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '')

/**
 * 在沙箱 iframe 中渲染 HTML 邮件：
 * - sandbox 不带 allow-scripts：邮件里的脚本一律不执行
 * - 点击链接由外层接管，交给系统浏览器打开；邮件自己不能跳转或提交表单
 * - CSP 默认只允许内嵌/data 图片，远程图片（含追踪像素）被拦截，用户点击后才加载
 * - 内部 ResizeObserver + 图片 load 监听：加载远程图片或折叠内容展开后自动撑开高度，不再截断
 */
export function HtmlBody({
  html,
  mailId,
  own = '',
  risky = false,
}: {
  html: string
  mailId: string
  /** 自己邮件服务器上存放内嵌图片的地址，直接显示不算远程图片 */
  own?: string
  /** 邮件命中钓鱼或安全风险时，点击任意外链前强制确认真实域名 */
  risky?: boolean
}) {
  // 只记录“用户对哪一封邮件点过加载图片”，切换邮件后自然恢复为拦截
  const [allowedFor, setAllowedFor] = useState<string | null>(null)
  const [height, setHeight] = useState(240)
  const [invertDark, setInvertDark] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const bodyObserver = useRef<ResizeObserver | null>(null)
  const fitRaf = useRef<number>(0)
  /** 鼠标停在链接上时显示真实地址 */
  const [hover, setHover] = useState('')
  const autoLoad = useSettings((s) => s.loadRemoteImages)
  const theme = useSettings((s) => s.theme)
  const isDarkApp = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const darkRender = isDarkApp && invertDark
  const remote = autoLoad || allowedFor === mailId
  const setRemote = (on: boolean) => setAllowedFor(on ? mailId : null)

  const hasRemote = useMemo(() => {
    const rest = own ? html.replaceAll(own, '') : html
    return /<(?:img|source)\b[^>]+(?:src|srcset)=["']?(?:https?:|\/\/)/i.test(rest) || /url\(\s*["']?(?:https?:|\/\/)/i.test(rest)
  }, [html, own])

  const doc = useMemo(() => {
    const img = remote ? 'data: cid: https: http:' : `data: cid: ${own}`
    const safeHtml = stripMetaRefresh(html)
    const darkCss = darkRender
      ? 'html{filter:invert(0.9) hue-rotate(180deg);background:#fff} img,picture,video,svg{filter:invert(1) hue-rotate(180deg)}'
      : ''
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:;">
<base target="_blank">
<style>
  html,body{margin:0;padding:0;font:14px/1.7 "Segoe UI","Microsoft YaHei UI",sans-serif;color:#1b2430;word-break:break-word}
  img{max-width:100%;height:auto} table{max-width:100%} a{color:#1e6fff}
  ${darkCss}
</style></head><body>${safeHtml}</body></html>`
  }, [html, remote, own, darkRender])

  const fit = useCallback(() => {
    const d = frame.current?.contentDocument
    if (!d?.body) return
    const page = d.documentElement
    let box = d.getElementById('pm-fit')
    if (box) box.style.zoom = '1'
    // 很多通知邮件按固定宽度排版，窗口窄时整体缩小，不用左右拖动；最多缩到一半，再小就看不清了
    const zoom = page.scrollWidth > 0 ? Math.max(0.5, Math.min(1, page.clientWidth / page.scrollWidth)) : 1
    if (zoom < 1 && !box) {
      box = d.createElement('div')
      box.id = 'pm-fit'
      box.append(...d.body.childNodes)
      d.body.append(box)
    }
    if (box) box.style.zoom = String(zoom)
    // 量 body 而不是 documentElement：后者不小于 iframe 自身高度，重复测量时只增不减
    const overflow = page.scrollWidth > page.clientWidth ? 16 : 0 // 仍超宽时给横向滚动条留位置
    const next = Math.max(120, Math.ceil(d.body.scrollHeight) + 8 + overflow)
    setHeight((prev) => (Math.abs(prev - next) > 1 ? next : prev))
  }, [])

  const scheduleFit = useCallback(() => {
    cancelAnimationFrame(fitRaf.current)
    fitRaf.current = requestAnimationFrame(fit)
  }, [fit])

  const onLoad = () => {
    bodyObserver.current?.disconnect()
    fit()
    setHover('')
    const d = frame.current?.contentDocument
    if (!d) return
    if (d.body) {
      const bo = new ResizeObserver(scheduleFit)
      bo.observe(d.body)
      bodyObserver.current = bo
    }
    // 远程图片异步加载完成时重新量高度，避免邮件底部被裁切
    d.addEventListener('load', scheduleFit, true)
    d.addEventListener('error', scheduleFit, true)
    // 阻止邮件内嵌表单提交，防钓鱼
    d.addEventListener('submit', (e) => {
      e.preventDefault()
      useStore.getState().showToast('为保护安全，已阻止邮件内表单提交')
    })
    const linkOf = (e: Event) => (e.target as Element | null)?.closest?.('a[href], area[href]') ?? null
    const click = (e: Event) => {
      const a = linkOf(e)
      if (!a) return
      e.preventDefault()
      const href = a.getAttribute('href')?.trim() ?? ''
      if (href.startsWith('#')) {
        if (href.length > 1) d.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ block: 'start' })
        return
      }
      void openLink(href.startsWith('//') ? `https:${href}` : href, a.textContent ?? '', risky)
    }
    d.addEventListener('click', click)
    // 中键点击
    d.addEventListener('auxclick', (e) => (e as MouseEvent).button === 1 && click(e))
    d.addEventListener('mouseover', (e) => setHover(linkOf(e)?.getAttribute('href') ?? ''))
    d.addEventListener('mouseleave', () => setHover(''))
    // 点过正文后焦点在 iframe 里，把按键转给外层，快捷键才不会失灵
    d.addEventListener('keydown', (e) => {
      const { key, ctrlKey, shiftKey, altKey, metaKey } = e
      const copy = new KeyboardEvent('keydown', { key, ctrlKey, shiftKey, altKey, metaKey, cancelable: true })
      if (!window.dispatchEvent(copy)) e.preventDefault()
    })
  }

  // 拖动分栏或缩放窗口后正文会重新换行，宽度变了就重新量高度
  useEffect(() => {
    const el = frame.current
    if (!el) return
    let width = el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      width = el.clientWidth
      scheduleFit()
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      bodyObserver.current?.disconnect()
      cancelAnimationFrame(fitRaf.current)
    }
  }, [scheduleFit])

  return (
    <div>
      {(hasRemote && !remote) || isDarkApp ? (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {hasRemote && !remote && (
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-sm">
              <ImageOff size={15} className="shrink-0 text-accent" />
              <span className="min-w-0 flex-1 truncate">为保护隐私，已拦截邮件中的远程图片</span>
              <button onClick={() => setRemote(true)} className="shrink-0 font-medium text-accent hover:underline">
                加载图片
              </button>
            </div>
          )}
          {isDarkApp && (
            <button
              onClick={() => setInvertDark((v) => !v)}
              title={darkRender ? '还原发件人原始浅色底' : '深色护眼适配（仅调整正文底色）'}
              className="ml-auto flex shrink-0 items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-xs text-muted hover:text-ink"
            >
              {darkRender ? <Sun size={13} /> : <Moon size={13} />}
              {darkRender ? '原色显示' : '深色阅读'}
            </button>
          )}
        </div>
      ) : null}
      <iframe
        ref={frame}
        title="邮件正文"
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        srcDoc={doc}
        onLoad={onLoad}
        style={{ height }}
        className={`w-full rounded-lg border-0 ${darkRender ? 'bg-[#1a1d24]' : 'bg-white'}`}
      />
      {/^(https?:|mailto:|\/\/)/i.test(hover) && (
        <div className="pointer-events-none fixed bottom-2 right-3 z-10 max-w-[60vw] truncate rounded-md border border-line bg-panel px-2.5 py-1 text-xs text-muted shadow-sm">
          {hover}
        </div>
      )}
    </div>
  )
}
