import { ArrowLeft, ChevronDown, ChevronUp, Download, ExternalLink, Eye, FolderDown, Forward, Inbox, Info, Loader2, MailOpen, MailPlus, Maximize2, PanelRight, Paperclip, Pencil, RefreshCw, Reply, ReplyAll, ShieldAlert, Sparkles, Trash2, UserPlus, Wand2, X } from 'lucide-react'
import { useEffect, useMemo, useState, type ComponentType } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { draftAiReplyHtml, loadCachedSummary, summarizeMail, toggleSummaryOpen, useAiSummary, type ReplyTone } from '../ai'
import * as api from '../api'
import { buildCompose, fullDate, restoreDraft, type ComposeMode } from '../compose'
import { findContact, useContacts } from '../contacts'
import { isAutomated, readSignature } from '../extract'
import { openLink, splitLinks } from '../links'
import { useSettings } from '../settings'
import { deletesForever, findMail, hydrateMail, position, threadMails, useStore } from '../store'
import { useTranslation } from '../translate'
import type { FolderKind, Mail } from '../types'
import { ContactPanel } from './ContactPanel'
import { HtmlBody } from './HtmlBody'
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
function TextLine({ text }: { text: string }) {
  return (
    <p>
      {splitLinks(text).map((part, i) =>
        i % 2 ? (
          <a key={i} href={part} className="break-all text-link hover:underline" onClick={(e) => { e.preventDefault(); void openLink(part, part) }}>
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
  const nav = 'rounded-lg p-2 text-muted hover:bg-hover disabled:opacity-30 disabled:hover:bg-transparent'
  return (
    <div className="fade-in flex h-12 shrink-0 items-center gap-1 border-b border-line px-3">
      <button onClick={back} title="返回列表（Esc）" className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium hover:bg-hover">
        <ArrowLeft size={16} /> {query.trim() ? '搜索结果' : folderName[folder]}
      </button>
      <span className="ml-auto mr-2 text-xs tabular-nums text-muted">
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

/** 工具栏图标按钮，名称和快捷键在悬停提示里 */
function Tool({ icon: Icon, label, hint, onClick, danger }: { icon: ComponentType<{ size?: number }>; label: string; hint?: string; onClick: () => void; danger?: boolean }) {
  return (
    <button onClick={onClick} title={hint ? `${label}（${hint}）` : label} aria-label={label} className={`icon-btn ${danger ? 'danger' : ''}`}>
      <Icon size={17} />
    </button>
  )
}

/** 阅读区能分出多少宽度给联系人栏：阅读区本身至少要剩下这么宽 */
const PANEL_ROOM = 600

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
  const icon = 'rounded-md p-2 text-muted hover:bg-panel hover:text-ink'

  return (
    <div className="mt-6 rounded-xl border border-line p-3">
      <div className="mb-2 flex items-center gap-1 text-xs text-muted">
        <Paperclip size={13} /> {mail.attachments.length} 个附件
      </div>
      <div className="flex flex-wrap gap-2">
        {mail.attachments.map((a, i) => {
          const canPreview = PREVIEWABLE.test(a.name)
          return (
            <div key={i} className="flex min-w-0 max-w-full items-center rounded-lg bg-hover pr-1">
              <button
                onClick={() => void (canPreview ? openPreview(i, a.name) : run(i, () => api.openAttachment(mail, i)))}
                title={canPreview ? `预览 ${a.name}` : `打开 ${a.name}`}
                className="no-press flex min-w-0 items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:text-accent"
              >
                {busy === i ? <Loader2 size={16} className="shrink-0 animate-spin text-muted" /> : <Paperclip size={16} className="shrink-0 text-muted" />}
                <span className="min-w-0">
                  <span className="block max-w-52 truncate text-sm">{a.name}</span>
                  <span className="block text-xs text-muted">{a.size}</span>
                </span>
              </button>
              {canPreview && (
                <button onClick={() => void openPreview(i, a.name)} title="应用内快速预览" aria-label={`预览 ${a.name}`} className={icon}>
                  <Eye size={15} />
                </button>
              )}
              <button onClick={() => void save(i, false)} title="保存到“下载”文件夹" aria-label={`下载 ${a.name}`} className={icon}>
                <Download size={15} />
              </button>
              <button onClick={() => void save(i, true)} title="另存为…" aria-label={`另存为 ${a.name}`} className={icon}>
                <FolderDown size={15} />
              </button>
            </div>
          )
        })}
      </div>

      {preview && (
        <div
          onClick={() => setPreview(null)}
          className="fade fixed inset-0 z-30 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs sm:p-8"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`预览 ${preview.name}`}
            onClick={(e) => e.stopPropagation()}
            className="pop flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
          >
            <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <span className="min-w-0 flex-1 truncate font-medium">{preview.name}</span>
              <button
                onClick={() => void run(preview.index, () => api.openAttachment(mail, preview.index))}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-muted hover:bg-hover hover:text-ink"
              >
                <ExternalLink size={13} /> 系统打开
              </button>
              <button
                onClick={() => void save(preview.index, false)}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-muted hover:bg-hover hover:text-ink"
              >
                <Download size={13} /> 下载
              </button>
              <button onClick={() => setPreview(null)} aria-label="关闭预览" className="rounded-lg p-1 text-muted hover:bg-hover hover:text-ink">
                <X size={16} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-bg p-4">
              {preview.data.kind === 'image' ? (
                <img
                  src={`data:${preview.data.mime};base64,${preview.data.data}`}
                  alt={preview.name}
                  className="mx-auto max-h-[74vh] rounded-lg object-contain shadow-sm"
                />
              ) : (
                <pre className="selectable whitespace-pre-wrap break-words rounded-xl bg-panel p-4 font-mono text-xs leading-6 text-ink">
                  {preview.data.data}
                  {preview.data.truncated && '\n\n……（文件较大，仅展示前 256 KB，可点击上方下载查看完整内容）'}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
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

  if (!loaded && api.isTauri) {
    return (
      <div className="mt-6 space-y-3 animate-pulse">
        <div className="h-3.5 w-3/4 rounded bg-hover" />
        <div className="h-3.5 w-full rounded bg-hover" />
        <div className="h-3.5 w-5/6 rounded bg-hover" />
      </div>
    )
  }

  return (
    <>
      <TranslateBar mail={hydrated} />
      {hydrated.html ? (
        <div className="selectable mt-5">
          <HtmlBody html={(on && t.html) || hydrated.html} mailId={mail.id} own={server && `${server}/attachments/`} />
        </div>
      ) : body.length ? (
        <article className="selectable mt-5 max-w-3xl space-y-3 leading-7 [overflow-wrap:anywhere]">
          {body.map((p, i) => (
            <TextLine key={i} text={p} />
          ))}
        </article>
      ) : (
        <div className="mt-6 text-muted">（这封邮件没有正文）</div>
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
    <button onClick={() => void open()} title="加入通讯录" aria-label="加入通讯录" className="shrink-0 rounded-md p-1 text-muted hover:bg-hover hover:text-accent">
      <UserPlus size={15} />
    </button>
  )
}

function Sender({ mail, size = 40 }: { mail: Mail; size?: number }) {
  const [expanded, setExpanded] = useState(false)
  const hasMany = (mail.to + mail.cc).length > 48
  return (
    <>
      <Avatar name={mail.fromName} size={size} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <div className="flex min-w-0 flex-1 basis-40 items-center gap-1">
            <div className="selectable truncate font-semibold">
              {mail.fromName} <span className="font-normal text-muted">&lt;{mail.fromAddress}&gt;</span>
            </div>
            <AddContact mail={mail} />
          </div>
          <div className="text-xs tabular-nums text-muted">{fullDate(mail)}</div>
        </div>
        <div
          onClick={() => hasMany && setExpanded((v) => !v)}
          title={hasMany ? (expanded ? '点击收起收件人' : '点击展开完整收件人列表') : undefined}
          className={`selectable text-xs text-muted ${expanded ? 'whitespace-normal [overflow-wrap:anywhere]' : 'truncate'} ${hasMany ? 'cursor-pointer hover:text-ink' : ''}`}
        >
          收件人：{mail.to || '（无）'}
          {mail.cc && `${expanded ? '\n' : '　'}抄送：${mail.cc}`}
        </div>
      </div>
    </>
  )
}

/** 会话里的一封：收起时一行，展开后看全文，可单独回复或删除 */
function ThreadItem({ mail, open, onToggle, onCompose }: { mail: Mail; open: boolean; onToggle: () => void; onCompose: (mode: ComposeMode) => void }) {
  const remove = useStore((s) => s.remove)
  const small = 'rounded-md p-1.5 text-muted hover:bg-hover hover:text-ink'
  if (!open) {
    return (
      <button onClick={onToggle} aria-expanded={false} className="thread-item no-press flex w-full items-center gap-3 border-b border-line py-2.5 text-left hover:bg-hover">
        <Avatar name={mail.fromName} size={28} />
        <span className={`w-24 shrink-0 truncate ${mail.unread ? 'font-bold' : 'font-medium'}`}>{mail.fromName}</span>
        <span className="min-w-0 flex-1 truncate text-muted">{mail.preview}</span>
        {mail.attachments.length > 0 && <Paperclip size={13} className="shrink-0 text-muted" />}
        <span className="shrink-0 text-xs text-muted">{mail.time}</span>
      </button>
    )
  }
  return (
    <section className="thread-item border-b border-line py-4">
      <div className="flex items-start gap-3">
        <Sender mail={mail} size={36} />
      </div>
      <div className="mt-1 flex justify-end gap-0.5">
        <button onClick={() => onCompose('reply')} title="回复这一封" aria-label="回复这一封" className={small}><Reply size={15} /></button>
        <button onClick={() => onCompose('forward')} title="转发这一封" aria-label="转发这一封" className={small}><Forward size={15} /></button>
        <button onClick={() => remove(mail.id, true)} title="只删除这一封" aria-label="只删除这一封" className={`${small} hover:text-danger`}><Trash2 size={15} /></button>
        <button onClick={onToggle} title="收起" aria-label="收起" aria-expanded className={small}><ChevronUp size={15} /></button>
      </div>
      <Body mail={mail} />
    </section>
  )
}

function Thread({ mails, onCompose }: { mails: Mail[]; onCompose: (mode: ComposeMode, mail: Mail) => void }) {
  const fresh = useStore((s) => s.fresh)
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  return (
    <div className="mt-4 border-t border-line">
      {mails.map((m, i) => {
        const open = toggled[m.id] ?? (i === 0 || fresh.has(m.id))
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
    <div className="fade-in mt-4 rounded-xl border border-accent/25 bg-accent-soft/45 px-4 py-3 text-sm">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-accent">
        <Sparkles size={14} />
        <span>AI 邮件摘要{thread.length > 1 ? `（综合 ${thread.length} 封往来）` : ''}</span>
        <span className="flex-1" />
        {item.status !== 'busy' && (
          <button
            onClick={() => void summarizeMail(mail, thread, true)}
            title="重新生成摘要"
            className="rounded p-1 text-muted hover:bg-hover hover:text-ink"
          >
            <RefreshCw size={13} />
          </button>
        )}
        <button
          onClick={() => toggleSummaryOpen(mail.id)}
          title="收起摘要"
          className="rounded p-1 text-muted hover:bg-hover hover:text-ink"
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
  const remove = useStore((s) => s.remove)
  const move = useStore((s) => s.move)
  const markUnread = useStore((s) => s.markUnread)
  const openCompose = useStore((s) => s.openCompose)
  const setFocused = useStore((s) => s.setFocused)
  const showToast = useStore((s) => s.showToast)
  const signatures = useSettings((v) => v.signatures)
  const threaded = useSettings((v) => v.threads)
  const panelOn = useSettings((v) => v.contactPanel)
  const [box, wide] = useRoom()
  const [showMeta, setShowMeta] = useState(false)
  const [aiReplyOpen, setAiReplyOpen] = useState(false)
  const [aiDrafting, setAiDrafting] = useState(false)
  const [customPrompt, setCustomPrompt] = useState('')

  const picked = useMemo(() => findMail({ mails, searchResults }, selectedId), [mails, searchResults, selectedId])

  const thread = useMemo(() => {
    if (!picked) return []
    return threaded ? threadMails(useStore.getState(), picked.id) : [picked]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, threaded, mails, deleting])

  if (!picked) {
    return (
      <main className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-panel text-muted">
        <MailOpen size={48} strokeWidth={1.2} />
        <div>选择一封邮件开始阅读</div>
        <div className="text-xs opacity-70">按 Ctrl+K 快速切换命令与搜索</div>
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
  const cloud = !!accounts.find((a) => a.id === picked.accountId)?.cloud
  const isDraft = mail.folder === 'drafts'
  const panel = wide && panelOn && !reading

  const runAiReply = async (tone: ReplyTone, custom?: string) => {
    if (aiDrafting) return
    const account = accounts.find((a) => a.id === mail.accountId) ?? accounts[0]
    if (!account) return
    setAiReplyOpen(false)
    setAiDrafting(true)
    showToast('AI 正在起草回复…')
    try {
      const draftHtml = await draftAiReplyHtml(mail, thread, tone, custom, account.name)
      if (!draftHtml) return
      await useStore.getState().ensureBodies([mail])
      const full = hydrateMail(useStore.getState(), mail)
      const init = buildCompose('reply', account, signatures[account.id] ?? '', full)
      openCompose({ ...init, html: `${draftHtml}${init.html}` })
      setCustomPrompt('')
    } catch (e) {
      showToast(`AI 起草失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setAiDrafting(false)
    }
  }

  return (
    <main ref={box} className="flex min-w-0 flex-1 bg-panel">
      <div className="flex min-w-0 flex-1 flex-col">
        {reading && <FocusBar />}
        <div role="toolbar" aria-label="邮件操作" className="relative flex h-12 shrink-0 items-center gap-0.5 border-b border-line px-3">
          {isDraft ? (
            <Tool icon={Pencil} label="继续编辑" onClick={() => void compose('draft')} />
          ) : (
            <>
              <Tool icon={Reply} label="回复" hint="R" onClick={() => void compose('reply')} />
              <Tool icon={ReplyAll} label="全部回复" hint="Shift+R" onClick={() => void compose('replyAll')} />
              <Tool icon={Forward} label="转发" hint="F" onClick={() => void compose('forward')} />
            </>
          )}
          <span className="mx-1 h-4 w-px bg-line" />
          <Tool icon={Trash2} label={many ? '删除会话' : deletesForever({ accounts }, picked) ? '永久删除' : '删除'} hint="Delete" danger onClick={() => remove(picked.id)} />
          {!isDraft && <Tool icon={MailPlus} label="标为未读" hint="U" onClick={() => markUnread(picked.id)} />}
          {picked.folder === 'inbox' && !cloud && <Tool icon={ShieldAlert} label="移到垃圾邮件" onClick={() => move(picked.id, 'junk')} />}
          {(picked.folder === 'junk' || picked.folder === 'trash') && (
            <Tool icon={Inbox} label={picked.folder === 'junk' ? '不是垃圾邮件' : '恢复到收件箱'} onClick={() => move(picked.id, 'inbox')} />
          )}
          {!isDraft && (
            <>
              <span className="mx-1 h-4 w-px bg-line" />
              <Tool icon={Sparkles} label="AI 总结要点与待办" onClick={() => void summarizeMail(mail, thread)} />
              <div className="relative">
                <button
                  onClick={() => setAiReplyOpen((v) => !v)}
                  disabled={aiDrafting}
                  title="AI 帮写回复"
                  aria-label="AI 帮写回复"
                  className="icon-btn disabled:opacity-40"
                >
                  {aiDrafting ? <Loader2 size={17} className="animate-spin text-accent" /> : <Wand2 size={17} />}
                </button>
                {aiReplyOpen && (
                  <div className="float-in absolute right-0 top-full z-20 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-panel p-2 shadow-2xl">
                    <div className="px-2 py-1 text-[11px] font-medium text-muted">AI 根据上下文起草回复</div>
                    {(
                      [
                        ['concise', '简洁确认', '2~4 句话礼貌确认收到并回复'],
                        ['detailed', '专业详尽', '逐点回应邮件中的事项与安排'],
                        ['decline', '礼貌婉拒', '得体说明暂不便配合并留有余地'],
                      ] as const
                    ).map(([tone, title, sub]) => (
                      <button
                        key={tone}
                        onClick={() => void runAiReply(tone)}
                        className="block w-full rounded-lg px-2 py-1.5 text-left hover:bg-hover"
                      >
                        <div className="text-xs font-medium">{title}</div>
                        <div className="text-[11px] text-muted">{sub}</div>
                      </button>
                    ))}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (customPrompt.trim()) void runAiReply('custom', customPrompt)
                      }}
                      className="mt-1.5 flex items-center gap-1 border-t border-line pt-2"
                    >
                      <input
                        value={customPrompt}
                        onChange={(e) => setCustomPrompt(e.target.value)}
                        placeholder="或写一句要求，如：改约周四下午"
                        className="selectable min-w-0 flex-1 rounded-md border border-line bg-transparent px-2 py-1 text-xs outline-none focus:border-accent"
                      />
                      <button
                        type="submit"
                        disabled={!customPrompt.trim()}
                        className="shrink-0 rounded-md bg-primary px-2 py-1 text-xs text-on-primary disabled:opacity-40"
                      >
                        生成
                      </button>
                    </form>
                  </div>
                )}
              </div>
            </>
          )}
          <span className="flex-1" />
          <Tool icon={Info} label={showMeta ? '隐藏技术信息' : '查看邮件头与技术信息'} onClick={() => setShowMeta((v) => !v)} />
          {!reading && !single && <Tool icon={Maximize2} label="专注阅读" hint="Ctrl+Shift+B，或在列表里双击邮件" onClick={() => setFocused(true)} />}
          {wide && !reading && <Tool icon={PanelRight} label={panelOn ? '收起联系人栏' : '显示联系人栏'} onClick={() => useSettings.getState().set({ contactPanel: !panelOn })} />}
        </div>
        {showMeta && (
          <div className="selectable border-b border-line bg-hover/60 px-4 py-2 font-mono text-[11px] leading-5 text-muted">
            <div>UID: {mail.uid} · 文件夹: {mail.folder} · 账号: {mail.accountId}</div>
            {mail.messageId && <div className="truncate">Message-ID: {mail.messageId}</div>}
            {mail.deliveredTo && <div className="truncate">Delivered-To: {mail.deliveredTo}</div>}
            {mail.references.length > 0 && <div className="truncate">References: {mail.references.join(' ')}</div>}
          </div>
        )}
        {/* key：换一封邮件时回到顶部 */}
        <div key={picked.id} className="fade-in @container min-h-0 flex-1 overflow-y-auto">
          <div className={`px-4 py-5 @xl:px-8 @xl:py-6 ${reading ? 'mx-auto max-w-4xl' : 'max-w-5xl'}`}>
            <h1 title={mail.subject} className="selectable text-xl font-bold tracking-tight [overflow-wrap:anywhere] @xl:text-2xl">
              {mail.subject}
              {many && <span className="ml-2 align-middle text-sm font-normal text-muted">{thread.length} 封往来</span>}
            </h1>

            {!many && (
              <div className="mt-4 flex items-center gap-3">
                <Sender mail={mail} size={40} />
              </div>
            )}

            {!isDraft && <AiSummaryCard mail={mail} thread={thread} />}

            {many ? <Thread mails={thread} onCompose={(mode, m) => void compose(mode, m)} /> : <Body mail={mail} />}

            {!isDraft && (
              <button onClick={() => void compose('reply')} className="reply-bar no-press mt-6 w-full truncate rounded-xl bg-hover px-4 py-3 text-left text-muted hover:text-ink">
                回复 {mail.fromName}…
              </button>
            )}
          </div>
        </div>
      </div>
      {panel && <ContactPanel mail={mail} />}
    </main>
  )
}
