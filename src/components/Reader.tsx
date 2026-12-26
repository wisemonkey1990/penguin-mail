import { AlarmClock, ArrowLeft, Ban, Check, ChevronDown, ChevronUp, Copy, Download, ExternalLink, FolderDown, Forward, Loader2, MailOpen, Paperclip, Pencil, RefreshCw, Reply, ShieldAlert, Sparkles, Trash2, UserPlus, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { loadCachedSummary, summarizeMail, toggleSummaryOpen, useAiSummary } from '../ai'
import * as api from '../api'
import { buildCompose, restoreDraft, type ComposeMode } from '../compose'
import { findContact, useContacts } from '../contacts'
import { isAutomated, readSignature } from '../extract'
import { openLink, splitLinks } from '../links'
import { extractOtp } from '../otp'
import { useSettings } from '../settings'
import { findMail, hydrateMail, position, threadMails, useStore } from '../store'
import { useTranslation } from '../translate'
import type { FolderKind, Mail } from '../types'
import { ContactPanel } from './ContactPanel'
import { HtmlBody } from './HtmlBody'
import { MailTools } from './MailTools'
import { QuickReply } from './QuickReply'
import { Avatar } from './Sidebar'
import { TranslateBar } from './Translate'

const folderName: Record<FolderKind, string> = {
  inbox: '收件箱',
  starred: '星标邮件',
  drafts: '草稿箱',
  sent: '已发送',
  junk: '垃圾邮件',
  trash: '已删除',
}

/** 纯文本正文：网址变成可以点的链接 */
function TextLine({ text, risky }: { text: string; risky: boolean }) {
  return (
    <p>
      {splitLinks(text).map((part, i) =>
        i % 2 ? (
          <a key={i} href={part} className="break-all text-link underline decoration-1 underline-offset-4 hover:decoration-2" onClick={(e) => { e.preventDefault(); void openLink(part, part, risky) }}>
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </p>
  )
}

/** 列表隐藏时（专注阅读、窄窗口）的顶部栏：返回列表、上一封、下一封 */
function FocusBar() {
  const folder = useStore((s) => s.folder)
  const query = useStore((s) => s.query)
  const back = useStore((s) => s.back)
  const step = useStore((s) => s.step)
  const { total, index } = useStore(
    useShallow((s) => {
      const p = position(s)
      return { total: p.list.length, index: p.index }
    }),
  )
  const nav = 'flat !p-2'
  return (
    <div className="fade-in flex shrink-0 items-center gap-1 px-4 pb-1 pt-3.5">
      <button onClick={back} title="返回列表（Esc）" className="btn btn-sm">
        <ArrowLeft size={15} /> {query.trim() ? '搜索结果' : folderName[folder]}
      </button>
      <span className="mo ml-auto mr-2 text-xs text-muted">
        {index + 1} / {total}
      </span>
      <button onClick={() => step(-1)} disabled={index <= 0} title="上一封（K）" aria-label="上一封" className={nav}>
        <ChevronUp size={18} />
      </button>
      <button onClick={() => step(1)} disabled={index >= total - 1} title="下一封（J）" aria-label="下一封" className={nav}>
        <ChevronDown size={18} />
      </button>
    </div>
  )
}

/** 阅读区能分出多少宽度给联系人栏：阅读区本身至少要剩下这么宽 */
const PANEL_ROOM = 640

function useRoom() {
  const [el, setEl] = useState<HTMLElement | null>(null)
  const [wide, setWide] = useState(false)
  useEffect(() => {
    if (!el) return
    const watch = new ResizeObserver(([e]) => setWide(e.contentRect.width >= PANEL_ROOM))
    watch.observe(el)
    return () => watch.disconnect()
  }, [el])
  return [setEl, wide] as const
}

const PREVIEWABLE = /\.(png|jpe?g|gif|webp|bmp|txt|md|log|json|csv|xml|ya?ml|toml|ini|tsx?|jsx?|rs|py|go|sql)$/i

function Attachments({ mail }: { mail: Mail }) {
  const showToast = useStore((s) => s.showToast)
  const [busy, setBusy] = useState<number | null>(null)
  const [preview, setPreview] = useState<{ index: number; name: string; data: api.AttachmentPreview } | null>(null)

  useEffect(() => {
    if (!preview) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPreview(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview])

  const run = async (index: number, job: () => Promise<void>) => {
    if (!api.isTauri) return showToast('浏览器预览中无法打开附件')
    if (busy !== null) return
    setBusy(index)
    try {
      await job()
    } catch (e) {
      showToast(String(e))
    } finally {
      setBusy(null)
    }
  }
  const save = (i: number, as: boolean) =>
    run(i, async () => {
      const path = await api.downloadAttachment(mail, i, as)
      if (path) showToast(`已保存到 ${path}`)
    })
  const openPreview = (i: number, name: string) =>
    run(i, async () => {
      const data = await api.readAttachmentPreview(mail, i)
      setPreview({ index: i, name, data })
    })

  return (
    <>
      <div aria-label={`${mail.attachments.length} 个附件`} className="mt-6 flex flex-wrap gap-3.5">
        {mail.attachments.map((a, i) => {
          const canPreview = PREVIEWABLE.test(a.name)
          const ext = /\.([a-z0-9]{1,4})$/i.exec(a.name)?.[1].toUpperCase()
          return (
            <div key={i} className="fi">
              <button
                onClick={() => void (canPreview ? openPreview(i, a.name) : run(i, () => api.openAttachment(mail, i)))}
                title={`${canPreview ? '预览' : '打开'} ${a.name}`}
                aria-label={`${canPreview ? '预览' : '打开'} ${a.name}`}
                className="flex min-w-0 items-center gap-[11px] pr-2 text-left"
              >
                <span className="ext mo">{busy === i ? <Loader2 size={15} className="animate-spin" /> : (ext ?? <Paperclip size={15} />)}</span>
                <span className="min-w-0">
                  <span className="block max-w-52 truncate text-[13.5px] font-medium leading-5">{a.name}</span>
                  <span className="block text-xs leading-4 text-muted">{a.size}</span>
                </span>
              </button>
              <button onClick={() => void save(i, false)} title="保存到“下载”文件夹" aria-label={`下载 ${a.name}`} className="flat !p-1.5">
                <Download size={15} />
              </button>
              <button onClick={() => void save(i, true)} title="另存为…" aria-label={`另存为 ${a.name}`} className="flat !p-1.5">
                <FolderDown size={15} />
              </button>
            </div>
          )
        })}
      </div>

      {preview && (
        <div
          onClick={() => setPreview(null)}
          className="fade fixed inset-0 z-30 flex items-center justify-center p-4 pt-[72px] sm:px-8"
        >
          <div className="scrim absolute inset-0" />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`预览 ${preview.name}`}
            onClick={(e) => e.stopPropagation()}
            className="pop float relative flex max-h-full w-full max-w-4xl flex-col rounded-[28px] p-4"
          >
            <div className="flex items-center gap-2 pb-3.5 pl-3">
              <span className="min-w-0 flex-1 truncate font-semibold">{preview.name}</span>
              <button
                onClick={() => void run(preview.index, () => api.openAttachment(mail, preview.index))}
                className="btn btn-sm"
              >
                <ExternalLink size={13} /> 系统打开
              </button>
              <button
                onClick={() => void save(preview.index, false)}
                className="btn btn-sm"
              >
                <Download size={13} /> 下载
              </button>
              <button onClick={() => setPreview(null)} aria-label="关闭预览" className="rb sm">
                <X size={16} />
              </button>
            </div>
            <div className="well min-h-0 flex-1 overflow-auto rounded-[20px] p-4">
              {preview.data.kind === 'image' ? (
                <img
                  src={`data:${preview.data.mime};base64,${preview.data.data}`}
                  alt={preview.name}
                  className="mx-auto max-h-[70vh] rounded-xl object-contain"
                />
              ) : (
                <pre className="selectable whitespace-pre-wrap break-words px-2 font-mono text-xs leading-6 text-ink">
                  {preview.data.data}
                  {preview.data.truncated && '\n\n……（文件较大，仅展示前 256 KB，可点击上方下载查看完整内容）'}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/** 分级克制的离线安全警示横幅：safe 邮件完全隐藏，仅 suspicious/dangerous 出现 */
function SecurityBanner({ mail }: { mail: Mail }) {
  const sec = mail.security
  if (!sec || sec.verdict === 'safe') return null
  const dangerous = sec.verdict === 'dangerous'
  return (
    <div
      role="alert"
      className={`well mb-6 rounded-[20px] px-5 py-4 text-sm ${dangerous ? 'text-danger' : 'text-accent'}`}
    >
      <div className="flex items-center gap-2 font-semibold">
        <ShieldAlert size={16} className="shrink-0" />
        <span>{dangerous ? '高风险钓鱼或伪造警告' : '这封邮件存在可疑安全信号'}</span>
      </div>
      {sec.reasons && sec.reasons.length > 0 && (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs leading-5">
          {sec.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}
      <div className="mt-1.5 text-[11px] opacity-80">请勿轻易透露密码或转账；点击邮件内任何链接前都会再次核对目标域名。</div>
    </div>
  )
}

/** 离线零延迟验证码胶囊：命中登录/安全验证码时一键复制 */
function OtpPill({ mail }: { mail: Mail }) {
  const showToast = useStore((s) => s.showToast)
  const [copied, setCopied] = useState(false)
  const code = useMemo(() => extractOtp(mail.subject, mail.body), [mail.subject, mail.body])
  if (!code) return null
  const copy = () => {
    void navigator.clipboard.writeText(code).then(
      () => {
        setCopied(true)
        showToast(`已复制验证码 ${code}`)
        setTimeout(() => setCopied(false), 2000)
      },
      () => showToast('复制失败，请手动选择验证码'),
    )
  }
  return (
    <div className="otp mb-5">
      <div className="text-[13px] text-muted">识别到验证码</div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <b className="selectable">{code}</b>
        <button onClick={copy} className="btn btn-go">
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
    </div>
  )
}

/** RFC 2369 / RFC 8058 一键退订按钮（放在发件人行右侧，退订后原地变成已退订标记） */
function UnsubscribeBtn({ mail }: { mail: Mail }) {
  const unsub = mail.unsubscribe
  const done = useStore((s) => !!s.unsubscribedIds[mail.id])
  const markUnsubscribed = useStore((s) => s.markUnsubscribed)
  const showToast = useStore((s) => s.showToast)
  const [busy, setBusy] = useState(false)

  if (!unsub || (!unsub.http && !unsub.mailto)) return null
  if (done) {
    return (
      <span className="chip">
        <Check size={11} /> 已退订
      </span>
    )
  }

  const run = async () => {
    if (busy) return
    if (unsub.one_click && unsub.http) {
      let host = ''
      try {
        host = new URL(unsub.http).hostname
      } catch {
        /* ignore */
      }
      if (!window.confirm(`退订来自「${mail.fromName}」的订阅邮件？\n\n将按 RFC 8058 标准直接向 ${host} 发送一键退订请求，无需打开对方网站。`)) return
      if (!api.isTauri) {
        markUnsubscribed(mail.id)
        return showToast('已标记退订（浏览器预览模式）')
      }
      setBusy(true)
      try {
        const msg = await api.unsubscribeOneClick(unsub.http)
        markUnsubscribed(mail.id)
        showToast(msg)
      } catch (e) {
        showToast(String(e))
      } finally {
        setBusy(false)
      }
      return
    }
    if (unsub.http) {
      let host = unsub.http
      try {
        host = new URL(unsub.http).hostname
      } catch {
        /* ignore */
      }
      if (!window.confirm(`将用系统浏览器打开 ${host} 的退订页面，确认继续吗？`)) return
      await api.openUrl(unsub.http)
      markUnsubscribed(mail.id)
      return
    }
    if (unsub.mailto) {
      await openLink(unsub.mailto, unsub.mailto)
    }
  }

  return (
    <button
      onClick={() => void run()}
      disabled={busy}
      title={unsub.one_click ? '支持 RFC 8058 后台一键退订，无需打开网页' : '退订此发件人的订阅邮件'}
      className="raise inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium text-muted hover:text-ink disabled:opacity-40"
    >
      {busy ? <Loader2 size={11} className="animate-spin" /> : <Ban size={11} />}
      {unsub.one_click ? '一键退订' : '退订'}
    </button>
  )
}

function Body({ mail }: { mail: Mail }) {
  const cached = useStore((s) => s.bodies[mail.id])
  const ensureBodies = useStore((s) => s.ensureBodies)
  const loaded = mail.bodyLoaded || cached !== undefined
  useEffect(() => {
    if (!loaded) void ensureBodies([mail])
  }, [loaded, mail, ensureBodies])

  const hydrated = useMemo(
    () => (cached ? { ...mail, body: cached.body, html: cached.html, bodyLoaded: true } : mail),
    [mail, cached],
  )
  const t = useTranslation((s) => s.items[mail.id])
  const on = t?.status === 'done' && t.show
  const body = (on && t.body) || hydrated.body
  const server = useStore((s) => s.accounts.find((a) => a.id === mail.accountId)?.cloud)
  const risky = mail.security?.verdict === 'suspicious' || mail.security?.verdict === 'dangerous'

  if (!loaded && api.isTauri) {
    return (
      <div className="animate-pulse space-y-3.5 pt-1">
        <div className="h-3 w-3/4 rounded-full bg-hover" />
        <div className="h-3 w-full rounded-full bg-hover" />
        <div className="h-3 w-5/6 rounded-full bg-hover" />
      </div>
    )
  }

  return (
    <>
      <SecurityBanner mail={mail} />
      <OtpPill mail={hydrated} />
      <TranslateBar mail={hydrated} />
      {hydrated.html ? (
        <div className="selectable">
          <HtmlBody html={(on && t.html) || hydrated.html} mailId={mail.id} own={server && `${server}/attachments/`} risky={risky} />
        </div>
      ) : body.length ? (
        <article className="prose selectable">
          {body.map((p, i) => (
            <TextLine key={i} text={p} risky={risky} />
          ))}
        </article>
      ) : (
        <div className="text-muted">（这封邮件没有正文）</div>
      )}
      {mail.attachments.length > 0 && <Attachments mail={mail} />}
    </>
  )
}

/** 发件人还不在通讯录里时出现；点开先核对，直接从当前邮件正文识别落款，不再全量扫描 */
function AddContact({ mail }: { mail: Mail }) {
  const known = useContacts((s) => !!findContact(s.contacts, mail.fromAddress))
  const own = useStore((s) => s.accounts.some((a) => a.address.toLowerCase() === mail.fromAddress.toLowerCase()))
  if (known || own || !mail.fromAddress || isAutomated(mail.fromAddress)) return null
  const open = async () => {
    const email = mail.fromAddress.toLowerCase()
    await useStore.getState().ensureBodies([mail])
    const full = hydrateMail(useStore.getState(), mail)
    const sig = readSignature(full.body)
    useContacts.setState({
      dialog: {
        name: mail.fromName || email.split('@')[0],
        emails: [email],
        phone: sig?.phone ?? '',
        company: sig?.company ?? '',
        title: sig?.title ?? '',
        note: '',
      },
    })
  }
  return (
    <button onClick={() => void open()} title="加入通讯录" aria-label="加入通讯录" className="flat !p-1 hover:!text-accent">
      <UserPlus size={15} />
    </button>
  )
}

function Sender({ mail, size = 46 }: { mail: Mail; size?: number }) {
  const [expanded, setExpanded] = useState(false)
  const hasMany = (mail.to + mail.cc).length > 48
  return (
    <>
      <Avatar name={mail.fromName} size={size} deep={size > 40} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <b className="selectable truncate text-[15px] font-semibold">{mail.fromName}</b>
          <AddContact mail={mail} />
          <UnsubscribeBtn mail={mail} />
        </div>
        <div
          onClick={() => hasMany && setExpanded((v) => !v)}
          title={hasMany ? (expanded ? '点击收起收件人' : '点击展开完整收件人列表') : undefined}
          className={`selectable text-[13px] leading-5 text-muted ${expanded ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate'} ${hasMany ? 'cursor-pointer hover:text-ink' : ''}`}
        >
          <span className="mr-3">{mail.fromAddress}</span>
          收件人：{mail.to || '（无）'}
          {mail.cc && `${expanded ? '\n' : '　'}抄送：${mail.cc}`}
        </div>
      </div>
    </>
  )
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六']

/** 主题右边的时间：时刻大，日期小；不是今年的带上年份 */
function When({ mail }: { mail: Mail }) {
  const d = new Date(mail.ts)
  if (!mail.ts || Number.isNaN(d.getTime())) return <div className="when"><span>{mail.date}</span></div>
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}年`
  return (
    <time dateTime={d.toISOString()} className="when">
      <b>{d.toTimeString().slice(0, 5)}</b>
      <span>{`${year}${d.getMonth() + 1}月${d.getDate()}日 周${WEEK[d.getDay()]}`}</span>
    </time>
  )
}

/** 会话里较早的一封：收起时一行，展开后看全文，可单独回复或删除 */
function ThreadItem({ mail, open, onToggle, onCompose }: { mail: Mail; open: boolean; onToggle: () => void; onCompose: (mode: ComposeMode) => void }) {
  if (!open) {
    return (
      <button onClick={onToggle} aria-expanded={false} className={`thread-item h ${mail.unread ? 'unread' : ''}`}>
        <time className="mo">{mail.time}</time>
        <b className="max-w-28 truncate">{mail.fromName}</b>
        <span>{mail.preview}</span>
        {mail.attachments.length > 0 && <Paperclip size={13} className="text-muted" />}
      </button>
    )
  }
  return (
    <section className="thread-item raise my-1.5 rounded-[17px] px-4 pb-4 pt-3.5 first:mt-0 last:mb-0">
      <div className="mb-3.5 flex items-center gap-3">
        <Sender mail={mail} size={36} />
        <time className="mo hidden shrink-0 text-xs text-muted @md:block">{mail.time}</time>
        <MailActions mail={mail} onCompose={onCompose} onToggle={onToggle} />
      </div>
      <Body mail={mail} />
    </section>
  )
}

/** 对会话里单独一封的操作 */
function MailActions({ mail, onCompose, onToggle }: { mail: Mail; onCompose: (mode: ComposeMode) => void; onToggle?: () => void }) {
  const remove = useStore((s) => s.remove)
  return (
    <div className="flex shrink-0">
      <button onClick={() => onCompose('reply')} title="回复这一封" aria-label="回复这一封" className="flat"><Reply size={15} /></button>
      <button onClick={() => onCompose('forward')} title="转发这一封" aria-label="转发这一封" className="flat"><Forward size={15} /></button>
      <button onClick={() => remove(mail.id, true)} title="只删除这一封" aria-label="只删除这一封" className="flat warn"><Trash2 size={15} /></button>
      {onToggle && <button onClick={onToggle} title="收起" aria-label="收起" aria-expanded className="flat"><ChevronUp size={15} /></button>}
    </div>
  )
}

/** 最新一封在上面正文的位置，之前的往来收在下面的槽里 */
function Thread({ mails, onCompose }: { mails: Mail[]; onCompose: (mode: ComposeMode, mail: Mail) => void }) {
  const fresh = useStore((s) => s.fresh)
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  return (
    <div aria-label="之前的往来" className="well hs">
      {mails.map((m) => {
        const open = toggled[m.id] ?? fresh.has(m.id)
        return (
          <ThreadItem
            key={m.id}
            mail={m}
            open={open}
            onToggle={() => setToggled((t) => ({ ...t, [m.id]: !open }))}
            onCompose={(mode) => onCompose(mode, m)}
          />
        )
      })}
    </div>
  )
}

/** AI 摘要卡片：命中本地 SQLite 缓存时毫秒直显；支持折叠与重新生成 */
function AiSummaryCard({ mail, thread }: { mail: Mail; thread: Mail[] }) {
  const item = useAiSummary((s) => s.items[mail.id])
  useEffect(() => {
    void loadCachedSummary(mail)
  }, [mail])

  if (!item || !item.open) return null

  return (
    <div className="well fade-in mb-6 rounded-[20px] py-3.5 pl-5 pr-3.5 text-sm">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-accent">
        <Sparkles size={14} />
        <span>AI 邮件摘要{thread.length > 1 ? `（综合 ${thread.length} 封往来）` : ''}</span>
        <span className="flex-1" />
        {item.status !== 'busy' && (
          <button
            onClick={() => void summarizeMail(mail, thread, true)}
            title="重新生成摘要"
            className="flat"
          >
            <RefreshCw size={13} />
          </button>
        )}
        <button
          onClick={() => toggleSummaryOpen(mail.id)}
          title="收起摘要"
          className="flat"
        >
          <X size={14} />
        </button>
      </div>
      {item.status === 'busy' && (
        <div className="mt-2 flex items-center gap-2 text-xs text-muted">
          <Loader2 size={14} className="animate-spin text-accent" /> 正在提炼核心结论与待办…
        </div>
      )}
      {item.status === 'error' && (
        <div className="mt-2 flex items-center gap-2 text-xs text-danger">
          <span className="flex-1">{item.error}</span>
          <button onClick={() => void summarizeMail(mail, thread, true)} className="underline">
            重试
          </button>
        </div>
      )}
      {item.status === 'done' && item.text && (
        <div className="selectable mt-2 whitespace-pre-wrap text-[13px] leading-6 text-ink/90">{item.text}</div>
      )}
    </div>
  )
}

export function Reader({ reading, single }: { reading: boolean; single: boolean }) {
  const accounts = useStore((s) => s.accounts)
  const selectedId = useStore((s) => s.selectedId)
  const mails = useStore((s) => s.mails)
  const searchResults = useStore((s) => s.searchResults)
  const deleting = useStore((s) => s.deleting)
  const labels = useStore((s) => s.labels)
  const followUps = useStore((s) => s.followUps)
  const toggleMailLabel = useStore((s) => s.toggleMailLabel)
  const updateFollowUpStatus = useStore((s) => s.updateFollowUpStatus)
  const openCompose = useStore((s) => s.openCompose)
  const showToast = useStore((s) => s.showToast)
  const signatures = useSettings((v) => v.signatures)
  const threaded = useSettings((v) => v.threads)
  const panelOn = useSettings((v) => v.contactPanel)
  const [box, wide] = useRoom()
  const [showMeta, setShowMeta] = useState(false)

  const picked = useMemo(() => findMail({ mails, searchResults }, selectedId), [mails, searchResults, selectedId])

  const thread = useMemo(() => {
    if (!picked) return []
    return threaded ? threadMails(useStore.getState(), picked.id) : [picked]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, threaded, mails, deleting])

  if (!picked) {
    return (
      <main className="flex min-w-0 flex-1">
        <div className="desk slab items-center justify-center gap-1.5 text-muted">
          <span className="mk deep mb-3 h-24 w-24"><MailOpen size={34} strokeWidth={1.3} /></span>
          <div className="text-ink">选择一封邮件开始阅读</div>
          <div className="text-xs">按 Ctrl+K 打开命令面板</div>
        </div>
      </main>
    )
  }

  const mail = thread[0] ?? picked
  const many = thread.length > 1
  const compose = async (mode: ComposeMode, m: Mail = mail) => {
    const account = accounts.find((a) => a.id === m.accountId) ?? accounts[0]
    if (!account) return
    await useStore.getState().ensureBodies([m])
    const full = hydrateMail(useStore.getState(), m)
    const init = buildCompose(mode, account, signatures[account.id] ?? '', full)
    if (mode !== 'draft' || !account.cloud || !api.isTauri) return openCompose(init)
    api.loadDraft(account.id, init.draftId).then(
      (out) => openCompose(out ? restoreDraft(init, out) : init),
      (e) => showToast(`打开草稿失败：${e}`),
    )
  }
  const isDraft = mail.folder === 'drafts'
  const panel = wide && panelOn && !reading
  const followKey = mail.messageId || `uid:${mail.folder}:${mail.uid}`
  const activeFollowUp = followUps.find((f) => f.account_id === mail.accountId && f.message_id === followKey)
  const mailLabels = (mail.labels ?? []).map((id) => labels.find((l) => l.id === id)).filter((x): x is api.LabelItem => !!x)

  return (
    <main ref={box} className={`flex min-w-0 flex-1 ${panel ? 'with-who' : ''}`}>
      <MailTools
        mail={mail}
        picked={picked}
        thread={thread}
        compose={(mode) => void compose(mode)}
        reading={reading}
        single={single}
        wide={wide}
        followUp={activeFollowUp}
        meta={showMeta}
        onMeta={() => setShowMeta((v) => !v)}
      />
      <div className={`desk slab ${reading ? 'solo' : ''} ${single ? '!ml-1.5 !mr-3' : ''}`}>
        {reading && <FocusBar />}
        {showMeta && (
          <div className="dent selectable mx-5 mt-4 shrink-0 rounded-2xl px-4 py-2.5 font-mono text-[11px] leading-5 text-muted">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>UID: {mail.uid} · 文件夹: {mail.folder} · 账号: {mail.accountId}</span>
              {mail.security && (mail.security.spf || mail.security.dkim || mail.security.dmarc) && (
                <span className="inline-flex items-center gap-1.5">
                  {(['spf', 'dkim', 'dmarc'] as const).map((k) => {
                    const val = mail.security?.[k]
                    if (!val) return null
                    const ok = val === 'pass'
                    const bad = val === 'fail' || val === 'softfail'
                    return (
                      <span
                        key={k}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                          ok
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : bad
                              ? 'bg-danger/15 text-danger'
                              : 'bg-hover text-muted'
                        }`}
                      >
                        {k}: {val}
                      </span>
                    )
                  })}
                </span>
              )}
            </div>
            {mail.messageId && <div className="truncate">Message-ID: {mail.messageId}</div>}
            {mail.deliveredTo && <div className="truncate">Delivered-To: {mail.deliveredTo}</div>}
            {mail.references.length > 0 && <div className="truncate">References: {mail.references.join(' ')}</div>}
          </div>
        )}
        {/* key：换一封邮件时回到顶部 */}
        <div key={picked.id} className="rd @container">
          <div className={`letter ${reading ? 'wide mx-auto' : ''}`}>
            <div className="hd">
              <h1 title={mail.subject} className="selectable">
                {mail.subject}
                {many && <span className="ml-2.5 align-middle text-sm font-normal text-muted">{thread.length} 封往来</span>}
              </h1>
              <When mail={mail} />
            </div>

            {(mailLabels.length > 0 || activeFollowUp) && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {mailLabels.map((l) => (
                  <span
                    key={l.id}
                    className="chip !text-xs !text-ink"
                  >
                    <span className="bead" style={{ background: l.color }} />
                    {l.name}
                    <button onClick={() => void toggleMailLabel(mail, l.id)} aria-label={`移除标签 ${l.name}`} className="text-muted hover:text-ink">
                      <X size={11} />
                    </button>
                  </span>
                ))}
                {activeFollowUp && (
                  <span
                    className={`chip !text-xs ${activeFollowUp.status === 'due' ? '!text-danger' : activeFollowUp.status === 'replied' ? '' : '!text-accent'}`}
                  >
                    <AlarmClock size={12} />
                    {activeFollowUp.status === 'due'
                      ? '跟进提醒已到期'
                      : activeFollowUp.status === 'replied'
                        ? '对方已回复'
                        : activeFollowUp.status === 'done'
                          ? '已处理'
                          : `跟进提醒：${new Date(activeFollowUp.due_at).getMonth() + 1}/${new Date(activeFollowUp.due_at).getDate()} ${new Date(activeFollowUp.due_at).toTimeString().slice(0, 5)}`}
                    {(activeFollowUp.status === 'due' || activeFollowUp.status === 'open') && (
                      <button
                        onClick={() => void updateFollowUpStatus(activeFollowUp.account_id, activeFollowUp.message_id, 'done')}
                        className="ml-1 underline"
                      >
                        标为已处理
                      </button>
                    )}
                  </span>
                )}
              </div>
            )}

            <div className="mb-6 mt-5 flex items-center gap-3">
              <Sender mail={mail} />
              {many && <MailActions mail={mail} onCompose={(mode) => void compose(mode)} />}
            </div>

            {!isDraft && <AiSummaryCard mail={mail} thread={thread} />}
            <Body mail={mail} />
            {many && <Thread mails={thread.slice(1)} onCompose={(mode, m) => void compose(mode, m)} />}
          </div>
        </div>
        {isDraft ? (
          <div className="ft">
            <button onClick={() => void compose('draft')} className="btn btn-go !h-11 !rounded-[22px]">
              <Pencil size={16} /> 继续编辑
            </button>
          </div>
        ) : (
          <QuickReply key={`reply-${mail.id}`} mail={mail} thread={thread} />
        )}
      </div>
      {panel && <ContactPanel mail={mail} />}
    </main>
  )
}
