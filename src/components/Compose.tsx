import { Bold, CalendarClock, Clock, FileText, Italic, Link2, List, Image as ImageIcon, Paperclip, Send, Underline, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as api from '../api'
import { textToHtml } from '../compose'
import { useContacts } from '../contacts'
import { enqueue } from '../pending'
import { usePresence } from '../presence'
import { playScene } from '../scene'
import { useSettings, useSettingsTab } from '../settings'
import { useStore } from '../store'
import { renderTemplate, useTemplates, type MailTemplate } from '../templates'
import type { ComposeInit } from '../types'

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const MAX_TOTAL = 25 * 1024 * 1024

interface Att {
  name: string
  size: number
  data: string
}

const parseList = (s: string) => s.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean)

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.onerror = () => reject(new Error(`读取 ${file.name} 失败`))
    r.readAsDataURL(file)
  })
}

/** 粘贴大截图（>600KB PNG）时自动用 canvas 压成高清晰 JPEG/WebP，防止单封邮件动辄十几 MB */
async function compressPastedImage(file: File): Promise<string> {
  if (file.size <= 600 * 1024 || file.type === 'image/gif') {
    const b64 = await readBase64(file)
    return `data:${file.type || 'image/png'};base64,${b64}`
  }
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = reject
      el.src = url
    })
    const scale = Math.min(1, 1920 / Math.max(img.naturalWidth || 1, img.naturalHeight || 1))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return `data:${file.type};base64,${await readBase64(file)}`
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const compressed = canvas.toDataURL('image/jpeg', 0.86)
    return compressed.length < file.size * 1.35 ? compressed : `data:${file.type};base64,${await readBase64(file)}`
  } finally {
    URL.revokeObjectURL(url)
  }
}

const fmt = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

interface Hint {
  email: string
  /** 通讯录里的姓名；没加入通讯录的历史地址为空 */
  name: string
  /** 可供搜索的全部文字 */
  text: string
}

/** 收件人输入：回车/逗号/分号/失焦时生成 chip，格式错误的标红，输入时给出历史联系人补全 */
function ChipInput({
  label,
  chips,
  setChips,
  contacts,
}: {
  label: string
  chips: string[]
  setChips: (c: string[]) => void
  contacts: Hint[]
}) {
  const [text, setText] = useState('')
  const commit = (raw = text) => {
    const add = parseList(raw).filter((a) => !chips.includes(a))
    if (add.length) setChips([...chips, ...add])
    setText('')
  }
  const hints = useMemo(() => {
    const q = text.trim().toLowerCase()
    if (!q) return []
    return contacts.filter((c) => c.text.includes(q) && !chips.includes(c.email)).slice(0, 6)
  }, [text, contacts, chips])

  return (
    <div className="relative flex flex-wrap items-center gap-1.5 border-b border-line px-4 py-2">
      <span className="w-12 text-muted">{label}</span>
      {chips.map((c) => (
        <span
          key={c}
          className={`flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs ${
            EMAIL.test(c) ? 'bg-accent-soft text-accent' : 'bg-danger/10 text-danger'
          }`}
        >
          {c}
          <button onClick={() => setChips(chips.filter((x) => x !== c))}>
            <X size={12} />
          </button>
        </span>
      ))}
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (['Enter', ',', ';', ' '].includes(e.key) && text.trim()) {
            e.preventDefault()
            commit()
          } else if (e.key === 'Backspace' && !text && chips.length) {
            setChips(chips.slice(0, -1))
          }
        }}
        onBlur={() => commit()}
        className="selectable min-w-32 flex-1 bg-transparent py-0.5 outline-none"
      />
      {hints.length > 0 && (
        <div className="float-in absolute left-16 top-full z-10 w-72 rounded-lg border border-line bg-panel py-1 shadow-lg">
          {hints.map((h) => (
            <button key={h.email} onMouseDown={(e) => { e.preventDefault(); commit(h.email) }} className="block w-full truncate px-3 py-1.5 text-left hover:bg-hover">
              {h.name && <span className="mr-2 font-medium">{h.name}</span>}
              <span className={h.name ? 'text-muted' : ''}>{h.email}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function Compose() {
  const init = useStore((s) => s.compose)
  const { mounted, closing } = usePresence(!!init)
  // 退场期间 store 里已经清空，保留最后一次的内容给动画用
  const [last, setLast] = useState(init)
  if (init && init !== last) setLast(init)
  const shown = init ?? last
  return mounted && shown ? <ComposeWindow key={shown.draftId} init={shown} closing={closing} /> : null
}

/** 窄于此宽度时写信窗铺满整个窗口 */
const SMALL = 640
function dockSize() {
  const { innerWidth: w, innerHeight: h } = window
  return w < SMALL ? { w, h } : { w: Math.min(720, w - 32), h: Math.min(Math.max(Math.round(h * 0.78), 380), h - 32) }
}
function dockPos() {
  if (window.innerWidth < SMALL) return { x: 0, y: 0 }
  const s = dockSize()
  return { x: Math.max(16, window.innerWidth - s.w - 24), y: Math.max(16, window.innerHeight - s.h - 24) }
}

function ComposeWindow({ init, closing }: { init: ComposeInit; closing: boolean }) {
  const accounts = useStore((s) => s.accounts)
  const mails = useStore((s) => s.mails)
  const closeCompose = useStore((s) => s.closeCompose)
  const showToast = useStore((s) => s.showToast)
  const account = accounts.find((a) => a.id === init.accountId)
  const [to, setTo] = useState(() => parseList(init.to))
  const [cc, setCc] = useState(() => parseList(init.cc))
  const [bcc, setBcc] = useState(() => parseList(init.bcc ?? ''))
  const [showCc, setShowCc] = useState(() => parseList(`${init.cc},${init.bcc ?? ''}`).length > 0)
  const [subject, setSubject] = useState(init.subject)
  const [from, setFrom] = useState(init.from ?? account?.address ?? '')
  /** Cloud Mail 一个账号可以有多个发件地址 */
  const [senders, setSenders] = useState<string[]>([])
  const cloud = !!account?.cloud
  useEffect(() => {
    if (!cloud || !api.isTauri) return
    let alive = true
    api.listSenders(init.accountId).then(
      (list) => {
        if (!alive) return
        setSenders(list)
        // 用 name+tag@ 这类地址收到的信，用去掉标签后的地址回复；都对不上就用主地址
        const same = (x: string) => list.find((a) => a.toLowerCase() === x.toLowerCase())
        setFrom((f) => same(f) ?? same(f.replace(/\+[^@]*@/, '@')) ?? list[0] ?? f)
      },
      () => {}, // 读不到就用当前地址，发信时服务器会再检查
    )
    return () => {
      alive = false
    }
  }, [cloud, init.accountId])
  const [plain, setPlain] = useState(init.plainText !== undefined)
  const [plainText, setPlainText] = useState(init.plainText ?? '')
  /** 编辑区的初始/回填内容：纯文本切回富文本时由它重新灌入 */
  const [richHtml, setRichHtml] = useState(init.html)
  const [atts, setAtts] = useState<Att[]>(init.attachments ?? [])
  const [error, setError] = useState(init.error ?? '')
  const [savedAt, setSavedAt] = useState('')
  const [dirty, setDirty] = useState(0) // 每次编辑 +1，用来触发自动保存
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState('https://')
  const [tplOpen, setTplOpen] = useState(false)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [customTime, setCustomTime] = useState('')
  const templates = useTemplates((s) => s.templates)
  // 窗口初始停靠在右下角，之后可以自由拖动、缩放
  const [{ size, pos }, setBox] = useState(() => ({ size: dockSize(), pos: dockPos() }))
  const setPos = (p: { x: number; y: number }) => setBox((b) => ({ ...b, pos: p }))
  const box = useRef<HTMLDivElement>(null)
  /** 用户拖动过就不再自动停靠，只保证不跑出窗口 */
  const moved = useRef(false)
  useEffect(() => {
    const onResize = () => {
      const el = box.current
      if (!el) return
      const small = window.innerWidth < SMALL
      setBox((b) => {
        const resized = el.offsetWidth !== Math.round(b.size.w) || el.offsetHeight !== Math.round(b.size.h)
        if (small || (!moved.current && !resized)) return { size: dockSize(), pos: dockPos() }
        const fit = (v: number, len: number, max: number) => Math.max(0, Math.min(v, max - len))
        const dock = dockPos()
        const w = Math.min(el.offsetWidth, window.innerWidth)
        const h = Math.min(el.offsetHeight, window.innerHeight)
        const want = moved.current ? b.pos : { x: dock.x, y: dock.y }
        return { size: { w, h }, pos: { x: fit(want.x, w, window.innerWidth), y: fit(want.y, h, window.innerHeight) } }
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null)
  const editor = useRef<HTMLDivElement>(null)
  const range = useRef<Range | null>(null)
  const saved = useRef(0)

  useEffect(() => {
    if (editor.current) editor.current.innerHTML = richHtml || '<br>'
    editor.current?.focus()
    // 光标放在最前面，方便直接在引用上方写回复
    const sel = window.getSelection()
    if (sel && editor.current) {
      sel.collapse(editor.current, 0)
    }
  }, [richHtml, plain])

  const book = useContacts((s) => s.contacts)
  const contacts = useMemo(() => {
    const map = new Map<string, Hint>()
    for (const c of book) {
      for (const email of c.emails) map.set(email, { email, name: c.name, text: `${c.name} ${c.company} ${email}`.toLowerCase() })
    }
    const seen = (a: string) => {
      const email = a.trim().toLowerCase()
      if (email && !map.has(email)) map.set(email, { email, name: '', text: email })
    }
    for (const m of mails) {
      seen(m.fromAddress)
      m.to.split(',').forEach(seen)
    }
    if (account) map.delete(account.address.toLowerCase())
    return [...map.values()]
  }, [mails, account, book])

  const mark = () => setDirty((d) => d + 1)

  const currentText = () => (plain ? plainText : (editor.current?.innerText ?? ''))
  const currentHtml = () => (plain ? null : (editor.current?.innerHTML ?? ''))

  const buildOut = (): api.OutMail => ({
    to: to.join(','),
    cc: cc.join(','),
    bcc: bcc.join(','),
    subject,
    text: currentText(),
    html: currentHtml(),
    attachments: atts.map((a) => ({ name: a.name, data: a.data })),
    in_reply_to: init.inReplyTo ?? null,
    references: init.references ?? null,
    forward: init.forward ?? null,
    draft_id: init.draftId,
    from: cloud ? from : null,
  })

  const isEmpty = () => !to.length && !cc.length && !subject.trim() && !currentText().trim() && !atts.length

  // 停止输入后自动保存到草稿箱：带 >2MB 大附件时延长至 10 秒防抖，避免频繁大包上传
  useEffect(() => {
    if (!dirty || !api.isTauri) return
    const totalAttBytes = atts.reduce((n, a) => n + a.size, 0)
    const waitMs = totalAttBytes > 2 * 1024 * 1024 ? 10_000 : 3000
    const t = setTimeout(async () => {
      if (isEmpty()) return
      try {
        await api.saveDraft(init.accountId, init.draftId, buildOut())
        saved.current = dirty
        setSavedAt(new Date().toTimeString().slice(0, 5))
      } catch (e) {
        setError(`草稿保存失败：${e}`)
      }
    }, waitMs)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty])

  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files)
    const total = atts.reduce((n, a) => n + a.size, 0) + list.reduce((n, f) => n + f.size, 0)
    if (total > MAX_TOTAL) {
      setError(`附件总大小不能超过 ${fmt(MAX_TOTAL)}`)
      return
    }
    try {
      const added = await Promise.all(list.map(async (f) => ({ name: f.name, size: f.size, data: await readBase64(f) })))
      setAtts((a) => [...a, ...added])
      setError('')
      mark()
    } catch (e) {
      setError(String(e))
    }
  }

  const exec = (cmd: string, value?: string) => {
    editor.current?.focus()
    document.execCommand(cmd, false, value)
    mark()
  }

  const insertImage = async (file: File) => {
    const dataUrl = await compressPastedImage(file)
    exec('insertImage', dataUrl)
  }

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (!files.length) return
    const images = files.filter((f) => f.type.startsWith('image/'))
    const others = files.filter((f) => !f.type.startsWith('image/'))
    if (images.length && !plain) {
      e.preventDefault()
      for (const img of images) void insertImage(img)
    } else if (images.length && plain) {
      e.preventDefault()
      void addFiles(images)
    }
    if (others.length) {
      e.preventDefault()
      void addFiles(others)
    }
  }

  const togglePlain = () => {
    if (plain) {
      // 纯文本 → 富文本
      setRichHtml(textToHtml(plainText))
    } else {
      setPlainText(editor.current?.innerText ?? '')
    }
    setPlain(!plain)
  }

  const applyTemplate = (tpl: MailTemplate) => {
    const vars = { me: account?.name || from.split('@')[0], to: to[0] ?? '' }
    const text = renderTemplate(tpl.body, vars)
    if (!subject.trim() && tpl.subject) {
      setSubject(renderTemplate(tpl.subject, vars))
    }
    if (plain) {
      setPlainText((cur) => (cur.trim() ? `${text}\n\n${cur}` : text))
    } else if (editor.current) {
      editor.current.focus()
      const html = `${textToHtml(text)}<div><br></div>`
      if (!document.execCommand('insertHTML', false, html)) {
        editor.current.innerHTML = html + editor.current.innerHTML
      }
    }
    setTplOpen(false)
    mark()
  }

  const validateRecipients = (): boolean => {
    const all = [...to, ...cc, ...bcc]
    if (!all.length) {
      setError('请填写收件人')
      return false
    }
    const bad = all.find((a) => !EMAIL.test(a))
    if (bad) {
      setError(`收件人地址格式不正确：${bad}`)
      return false
    }
    if (cloud && !to.length) {
      setError('Cloud Mail 不支持只填抄送或密送，请填写收件人')
      return false
    }
    if (cloud && atts.length > 10) {
      setError('Cloud Mail 一封邮件最多带 10 个附件')
      return false
    }
    setError('')
    return true
  }

  const scheduleSendAt = async (ts: number) => {
    if (!validateRecipients()) return
    if (!api.isTauri) {
      setScheduleOpen(false)
      showToast('浏览器预览中无法定时发送')
      return
    }
    if (ts <= Date.now() + 30_000) {
      setError('定时发送时间请至少晚于当前时间 1 分钟')
      return
    }
    setScheduleOpen(false)
    await useStore.getState().saveToOutbox(init.draftId, init.accountId, buildOut(), '', ts)
    closeCompose()
  }

  const schedulePresets = () => {
    const now = new Date()
    const in1h = new Date(now.getTime() + 60 * 60 * 1000)
    const todayEvening = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() < 18 ? 18 : 21, 0, 0)
    const tomorrowMorning = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0)
    const out: { label: string; sub: string; ts: number }[] = [
      { label: '1 小时后', sub: in1h.toTimeString().slice(0, 5), ts: in1h.getTime() },
    ]
    if (todayEvening.getTime() > now.getTime() + 10 * 60_000) {
      out.push({ label: `今天 ${todayEvening.getHours()}:00`, sub: `${todayEvening.getMonth() + 1}/${todayEvening.getDate()}`, ts: todayEvening.getTime() })
    }
    out.push({ label: '明早 09:00', sub: `${tomorrowMorning.getMonth() + 1}/${tomorrowMorning.getDate()}`, ts: tomorrowMorning.getTime() })
    return out
  }

  const close = async () => {
    if (api.isTauri && dirty > saved.current && !isEmpty()) {
      try {
        await api.saveDraft(init.accountId, init.draftId, buildOut())
        showToast('已存入草稿箱')
      } catch {
        /* 保存失败也允许关闭 */
      }
    }
    closeCompose()
  }

  const send = () => {
    if (!validateRecipients()) return

    const out = buildOut()
    // 撤销或发送失败时，用这份内容原样重新打开
    const again: ComposeInit = {
      ...init,
      to: out.to,
      cc: out.cc,
      bcc: out.bcc,
      subject,
      html: out.html ?? textToHtml(plainText),
      plainText: plain ? plainText : undefined,
      attachments: atts,
      from,
      error: undefined,
    }
    const delay = useSettings.getState().sendDelay
    closeCompose()
    enqueue('正在发送…', delay * 1000, {
      undo: () => useStore.getState().openCompose(again),
      commit: async () => {
        const s = useStore.getState()
        try {
          if (api.isTauri) await api.sendMail(init.accountId, out)
        } catch (e) {
          s.showToast('发送失败，邮件已重新打开')
          s.openCompose({ ...again, error: String(e) })
          return false
        }
        s.showToast('邮件已发送')
        playScene('send')
        setTimeout(() => void useStore.getState().sync(), 3000)
        return true
      },
    })
  }

  const tool = 'rounded p-1.5 text-muted hover:bg-hover hover:text-ink'
  const keep = (e: React.MouseEvent) => e.preventDefault() // 点工具栏时不要让编辑区失焦

  return (
    // 外层不拦截鼠标：写信时仍可点击下面的邮件列表和阅读区，方便对照原文
    <div inert={closing} className={`pointer-events-none fixed inset-0 z-10 ${closing ? 'closing' : ''}`}>
      <div
        ref={box}
        style={{ left: pos.x, top: pos.y, width: size.w, height: size.h }}
        className="pop origin-bottom-right pointer-events-auto absolute flex min-h-[min(380px,100%)] min-w-[min(480px,100%)] max-h-full max-w-full resize flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl"
        onKeyDown={(e) => {
          if (e.ctrlKey && e.key === 'Enter' && !e.defaultPrevented) {
            e.preventDefault()
            send()
          }
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files)
        }}
      >
        <div
          className="flex cursor-move touch-none select-none items-center justify-between border-b border-line px-4 py-3"
          title="拖动标题栏移动窗口，拖动右下角调整大小"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('button')) return
            e.currentTarget.setPointerCapture(e.pointerId)
            drag.current = { px: e.clientX, py: e.clientY, x: pos.x, y: pos.y }
          }}
          onPointerMove={(e) => {
            const d = drag.current
            if (!d) return
            // 限制在窗口内，且标题栏始终留在可见区域，保证能再拖回来
            const x = Math.min(Math.max(d.x + e.clientX - d.px, 120 - size.w), window.innerWidth - 120)
            const y = Math.min(Math.max(d.y + e.clientY - d.py, 0), window.innerHeight - 48)
            moved.current = true
            setPos({ x, y })
          }}
          onPointerUp={(e) => {
            drag.current = null
            e.currentTarget.releasePointerCapture(e.pointerId)
          }}
        >
          <span className="flex min-w-0 items-center font-semibold">
            <span className="shrink-0">写邮件</span>
            <span className="ml-3 shrink-0 text-xs font-normal text-muted">发件人：</span>
            {senders.length > 1 ? (
              <select
                aria-label="发件地址"
                value={from}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => { setFrom(e.target.value); mark() }}
                className="min-w-0 cursor-pointer truncate rounded bg-transparent py-0.5 text-xs font-normal text-muted outline-none hover:bg-hover"
              >
                {senders.map((a) => <option key={a} value={a} className="bg-panel text-ink">{a}</option>)}
              </select>
            ) : (
              <span className="truncate text-xs font-normal text-muted">{cloud ? from : account?.address}</span>
            )}
          </span>
          <button onClick={() => void close()} className="rounded p-1 hover:bg-hover" title="关闭（自动存为草稿）">
            <X size={18} />
          </button>
        </div>

        <div className="selectable text-sm">
          <div className="relative">
            <ChipInput label="收件人" chips={to} setChips={(c) => { setTo(c); mark() }} contacts={contacts} />
            {!showCc && (
              <button onClick={() => setShowCc(true)} className="absolute right-4 top-2.5 text-xs text-accent">
                抄送/密送
              </button>
            )}
          </div>
          {showCc && (
            <>
              <ChipInput label="抄送" chips={cc} setChips={(c) => { setCc(c); mark() }} contacts={contacts} />
              <ChipInput label="密送" chips={bcc} setChips={(c) => { setBcc(c); mark() }} contacts={contacts} />
            </>
          )}
          <div className="flex items-center gap-1.5 border-b border-line px-4 py-2">
            <span className="w-12 text-muted">主题</span>
            <input
              value={subject}
              onChange={(e) => { setSubject(e.target.value); mark() }}
              className="flex-1 bg-transparent py-0.5 outline-none"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-0.5 border-b border-line px-3 py-1.5">
          {!plain && (
            <>
              <button className={tool} onMouseDown={keep} onClick={() => exec('bold')} title="加粗"><Bold size={16} /></button>
              <button className={tool} onMouseDown={keep} onClick={() => exec('italic')} title="斜体"><Italic size={16} /></button>
              <button className={tool} onMouseDown={keep} onClick={() => exec('underline')} title="下划线"><Underline size={16} /></button>
              <button className={tool} onMouseDown={keep} onClick={() => exec('insertUnorderedList')} title="列表"><List size={16} /></button>
              <button
                className={tool}
                onMouseDown={keep}
                onClick={() => {
                  const sel = window.getSelection()
                  range.current = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null
                  setLinkOpen(!linkOpen)
                }}
                title="链接"
              >
                <Link2 size={16} />
              </button>
              <label className={`${tool} cursor-pointer`} title="插入图片" onMouseDown={keep}>
                <ImageIcon size={16} />
                <input type="file" accept="image/*" hidden onChange={(e) => e.target.files?.[0] && void insertImage(e.target.files[0])} />
              </label>
              <select
                className="ml-1 rounded bg-transparent px-1 py-1 text-xs text-muted outline-none hover:bg-hover"
                defaultValue="3"
                onChange={(e) => exec('fontSize', e.target.value)}
              >
                <option value="2">小</option>
                <option value="3">中</option>
                <option value="5">大</option>
              </select>
            </>
          )}
          <div className="relative ml-auto flex items-center gap-0.5">
            <button
              type="button"
              onMouseDown={keep}
              onClick={() => setTplOpen((v) => !v)}
              title="插入常用写信模板"
              className={`flex items-center gap-1 rounded px-2 py-1 text-xs ${tplOpen ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-hover hover:text-ink'}`}
            >
              <FileText size={14} /> 模板
            </button>
            {tplOpen && (
              <div className="float-in absolute right-0 top-full z-20 mt-1 w-60 rounded-xl border border-line bg-panel py-1 shadow-xl">
                {templates.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-muted">还没有模板</div>
                ) : (
                  templates.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onMouseDown={keep}
                      onClick={() => applyTemplate(t)}
                      className="block w-full px-3 py-1.5 text-left hover:bg-hover"
                    >
                      <div className="truncate text-xs font-medium">{t.name}</div>
                      <div className="truncate text-[11px] text-muted">{t.body.replace(/\s+/g, ' ')}</div>
                    </button>
                  ))
                )}
                <div className="mt-1 border-t border-line pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setTplOpen(false)
                      useSettingsTab.setState({ tab: 'signature' })
                      useStore.getState().setSettings(true)
                    }}
                    className="block w-full px-3 py-1.5 text-left text-xs text-accent hover:bg-hover"
                  >
                    管理写信模板…
                  </button>
                </div>
              </div>
            )}
            <label className={`${tool} cursor-pointer`} title="添加附件">
              <Paperclip size={16} />
              <input type="file" multiple hidden onChange={(e) => e.target.files && void addFiles(e.target.files)} />
            </label>
            <button onClick={togglePlain} className="rounded px-2 py-1 text-xs text-muted hover:bg-hover">
              {plain ? '切换为富文本' : '切换为纯文本'}
            </button>
          </div>
        </div>

        {linkOpen && (
          <div className="float-in flex items-center gap-2 border-b border-line px-4 py-2 text-sm">
            <input
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              className="selectable flex-1 rounded border border-line bg-transparent px-2 py-1 outline-none"
            />
            <button
              className="rounded bg-primary px-3 py-1 text-on-primary"
              onClick={() => {
                const sel = window.getSelection()
                if (range.current && sel) {
                  sel.removeAllRanges()
                  sel.addRange(range.current)
                }
                if (/^(https?:|mailto:)/i.test(linkUrl)) exec('createLink', linkUrl)
                setLinkOpen(false)
              }}
            >
              插入
            </button>
          </div>
        )}

        {plain ? (
          <textarea
            value={plainText}
            onPaste={handlePaste}
            onChange={(e) => { setPlainText(e.target.value); mark() }}
            className="selectable flex-1 resize-none bg-transparent p-4 text-sm leading-7 outline-none"
          />
        ) : (
          <div
            ref={editor}
            contentEditable
            suppressContentEditableWarning
            onPaste={handlePaste}
            onInput={mark}
            className="selectable flex-1 overflow-y-auto p-4 text-sm leading-7 outline-none"
          />
        )}

        {atts.length > 0 && (
          <div className="flex flex-wrap gap-2 border-t border-line px-4 py-2">
            {atts.map((a, i) => (
              <span key={i} className="flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1 text-xs">
                <Paperclip size={12} /> {a.name} <span className="text-muted">{fmt(a.size)}</span>
                <button onClick={() => { setAtts(atts.filter((_, j) => j !== i)); mark() }}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}

        {error && (
          <div className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-danger/10 p-2 text-xs text-danger">
            <span className="min-w-0 flex-1">{error}</span>
            {api.isTauri && to.length > 0 && (
              <button
                onClick={async () => {
                  await useStore.getState().saveToOutbox(init.draftId, init.accountId, buildOut(), error)
                  closeCompose()
                }}
                className="shrink-0 rounded-md bg-panel px-2.5 py-1 font-medium text-ink shadow-xs hover:bg-hover"
              >
                存入待发箱（联网自动发）
              </button>
            )}
          </div>
        )}

        <div className="relative flex items-center gap-2 border-t border-line p-3">
          <div className="flex items-stretch">
            <button
              onClick={send}
              title="发送（Ctrl+Enter）"
              className="flex items-center gap-1.5 rounded-l-lg bg-primary px-4 py-2 font-medium text-on-primary"
            >
              <Send size={15} /> 发送
            </button>
            <button
              type="button"
              onClick={() => {
                if (!scheduleOpen && !customTime) {
                  const def = new Date(Date.now() + 2 * 60 * 60 * 1000)
                  const pad = (n: number) => String(n).padStart(2, '0')
                  setCustomTime(`${def.getFullYear()}-${pad(def.getMonth() + 1)}-${pad(def.getDate())}T${pad(def.getHours())}:${pad(def.getMinutes())}`)
                }
                setScheduleOpen((v) => !v)
              }}
              title="定时发送"
              aria-label="定时发送"
              className="flex items-center rounded-r-lg border-l border-on-primary/20 bg-primary px-2.5 text-on-primary hover:brightness-110"
            >
              <Clock size={15} />
            </button>
          </div>

          {scheduleOpen && (
            <div className="float-in absolute bottom-full left-3 z-20 mb-2 w-72 rounded-xl border border-line bg-panel p-3 shadow-2xl">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold">
                <CalendarClock size={14} className="text-accent" /> 定时发送
                <button onClick={() => setScheduleOpen(false)} className="ml-auto rounded p-0.5 text-muted hover:bg-hover">
                  <X size={13} />
                </button>
              </div>
              <div className="space-y-1">
                {schedulePresets().map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => void scheduleSendAt(p.ts)}
                    className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-hover"
                  >
                    <span className="font-medium">{p.label}</span>
                    <span className="tabular-nums text-muted">{p.sub}</span>
                  </button>
                ))}
              </div>
              <div className="mt-2 border-t border-line pt-2">
                <label className="mb-1 block text-[11px] text-muted">自定义时间</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="datetime-local"
                    value={customTime}
                    onChange={(e) => setCustomTime(e.target.value)}
                    className="selectable min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 py-1 text-xs outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const ts = new Date(customTime).getTime()
                      if (Number.isNaN(ts)) return setError('请选择有效的定时发送时间')
                      void scheduleSendAt(ts)
                    }}
                    className="shrink-0 rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-on-primary"
                  >
                    排程
                  </button>
                </div>
              </div>
            </div>
          )}

          <span className="ml-1 truncate text-xs text-muted">{savedAt ? `草稿已自动保存 ${savedAt}` : '停止输入 3 秒后自动保存草稿'}{cloud && '（仅本机）'}</span>
        </div>
      </div>
    </div>
  )
}
