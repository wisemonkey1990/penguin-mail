import { ImageOff, Moon, Sun } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openLink } from '../links'
import { useDark, useSettings } from '../settings'
import { useStore } from '../store'

/** 去掉邮件 HTML 里的 meta refresh，防止定时跳转 */
const stripMetaRefresh = (raw: string) => raw.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '')

/**
 * 邮件自己有没有排版底色。没有底色的（多半是人写的信）直接印在信纸上；
 * 有底色的、以及深色界面里自己指定了文字颜色的，垫一张白纸才看得清
 */
function needsPaper(html: string, dark: boolean) {
  if (/\sbgcolor\s*=/i.test(html)) return true
  for (const m of html.matchAll(/background(?:-color|-image)?\s*:\s*([^;"'}]+)/gi)) {
    if (!/^(transparent|none|inherit|initial|unset|0(?:px|%)?\b)/i.test(m[1].trim())) return true
  }
  return dark && /(?:^|[\s;"'{])color\s*[:=]\s*["']?\s*(?!inherit|initial|unset|currentcolor)/i.test(html)
}

/** 当前配色里的几种颜色，交给 iframe 用（它读不到外层的变量） */
function inkColors() {
  const probe = document.createElement('span')
  document.body.append(probe)
  const read = (v: string) => {
    probe.style.color = `var(${v})`
    return getComputedStyle(probe).color
  }
  const out = { ink: read('--ink'), link: read('--at'), quote: read('--ink2') }
  probe.remove()
  return out
}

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
  const isDarkApp = useDark()
  const palette = useSettings((s) => (isDarkApp ? s.paletteDark : s.palette))
  const fontSize = useSettings((s) => s.fontSize)
  const paper = useMemo(() => needsPaper(html, isDarkApp), [html, isDarkApp])
  const darkRender = isDarkApp && paper && invertDark
  const remote = autoLoad || allowedFor === mailId
  const setRemote = (on: boolean) => setAllowedFor(on ? mailId : null)

  const hasRemote = useMemo(() => {
    const rest = own ? html.replaceAll(own, '') : html
    return /<(?:img|source)\b[^>]+(?:src|srcset)=["']?(?:https?:|\/\/)/i.test(rest) || /url\(\s*["']?(?:https?:|\/\/)/i.test(rest)
  }, [html, own])

  const doc = useMemo(() => {
    const img = remote ? 'data: cid: https: http:' : `data: cid: ${own}`
    const safeHtml = stripMetaRefresh(html)
    const { ink, link, quote } = inkColors()
    const face = '"Geist","Noto Sans SC","Microsoft YaHei UI",sans-serif'
    const base = paper ? `font:14px/1.7 ${face};color:#1f2329` : `font:${fontSize + 2}px/1.85 ${face};color:${ink};background:transparent`
    const darkCss = darkRender
      ? 'html{filter:invert(0.9) hue-rotate(180deg);background:#fff} img,picture,video,svg{filter:invert(1) hue-rotate(180deg)}'
      : paper
        ? 'a{color:#9c3d07}'
        : `a{color:${link}} blockquote{color:${quote}!important;border-color:currentColor!important}`
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:;">
<base target="_blank">
<style>
  html,body{margin:0;padding:0;${base};word-break:break-word}
  img{max-width:100%;height:auto} table{max-width:100%}
  ${darkCss}
</style></head><body>${safeHtml}</body></html>`
    // palette 不直接用到，但换配色后 inkColors 会变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, remote, own, darkRender, paper, palette, isDarkApp, fontSize])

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
      {(hasRemote && !remote) || (isDarkApp && paper) ? (
        <div className="mb-4 flex flex-wrap items-center gap-2.5">
          {hasRemote && !remote && (
            <div className="dent flex min-w-0 flex-1 items-center gap-2.5 rounded-full py-2 pl-4 pr-4 text-[13px]">
              <ImageOff size={15} className="shrink-0 text-accent" />
              <span className="min-w-0 flex-1 truncate">为保护隐私，已拦截邮件中的远程图片</span>
              <button onClick={() => setRemote(true)} className="shrink-0 font-medium text-accent hover:underline">
                加载图片
              </button>
            </div>
          )}
          {isDarkApp && paper && (
            <button
              onClick={() => setInvertDark((v) => !v)}
              title={darkRender ? '还原发件人原始浅色底' : '深色护眼适配（仅调整正文底色）'}
              className="btn btn-sm ml-auto"
            >
              {darkRender ? <Sun size={13} /> : <Moon size={13} />}
              {darkRender ? '原色显示' : '深色阅读'}
            </button>
          )}
        </div>
      ) : null}
      <div className={paper ? `paper ${darkRender ? '!bg-[#1a1d24]' : ''}` : 'max-w-[720px]'}>
      <iframe
        ref={frame}
        title="邮件正文"
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        srcDoc={doc}
        onLoad={onLoad}
        // 深色界面里透明的 iframe 会被浏览器垫上白底，除非两边的 color-scheme 一致
        style={{ height, colorScheme: 'normal' }}
        className="block w-full border-0 bg-transparent"
      />
      </div>
      {/^(https?:|mailto:|\/\/)/i.test(hover) && (
        <div className="float pointer-events-none fixed bottom-2 right-3 z-10 max-w-[60vw] truncate rounded-full px-3.5 py-1 text-xs text-muted">
          {hover}
        </div>
      )}
    </div>
  )
}
