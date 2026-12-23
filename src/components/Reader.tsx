import { ArrowLeft, ChevronDown, ChevronUp, Download, FolderDown, Forward, Inbox, Loader2, MailOpen, MailPlus, Maximize2, PanelRight, Paperclip, Pencil, Reply, ReplyAll, ShieldAlert, Trash2, UserPlus } from 'lucide-react'
import { useEffect, useState, type ComponentType } from 'react'
import * as api from '../api'
import { buildCompose, fullDate, restoreDraft, type ComposeMode } from '../compose'
import { findContact, toDraft, useContacts } from '../contacts'
import { collect, isAutomated } from '../extract'
import { openLink, splitLinks } from '../links'
import { useSettings } from '../settings'
import { deletesForever, position, threadMails, useStore } from '../store'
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
  const s = useStore()
  const { list, index } = position(s)
  const nav = 'rounded-lg p-2 text-muted hover:bg-hover disabled:opacity-30 disabled:hover:bg-transparent'
  return (
    <div className="fade-in flex h-12 shrink-0 items-center gap-1 border-b border-line px-3">
      <button onClick={s.back} title="返回列表（Esc）" className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium hover:bg-hover">
        <ArrowLeft size={16} /> {s.query.trim() ? '搜索结果' : folderName[s.folder]}
      </button>
      <span className="ml-auto mr-2 text-xs tabular-nums text-muted">
        {index + 1} / {list.length}
      </span>
      <button onClick={() => s.step(-1)} disabled={index <= 0} title="上一封（K）" aria-label="上一封" className={nav}>
        <ChevronUp size={18} />
      </button>
      <button onClick={() => s.step(1)} disabled={index >= list.length - 1} title="下一封（J）" aria-label="下一封" className={nav}>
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

function Attachments({ mail }: { mail: Mail }) {
  const showToast = useStore((s) => s.showToast)
  const [busy, setBusy] = useState<number | null>(null)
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
  const icon = 'rounded-md p-2 text-muted hover:bg-panel hover:text-ink'

  return (
    <div className="mt-6 rounded-xl border border-line p-3">
      <div className="mb-2 flex items-center gap-1 text-xs text-muted">
        <Paperclip size={13} /> {mail.attachments.length} 个附件
      </div>
      <div className="flex flex-wrap gap-2">
        {mail.attachments.map((a, i) => (
          <div key={i} className="flex min-w-0 max-w-full items-center rounded-lg bg-hover pr-1">
            <button
              onClick={() => void run(i, () => api.openAttachment(mail, i))}
              title={`打开 ${a.name}`}
              className="no-press flex min-w-0 items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:text-accent"
            >
              {busy === i ? <Loader2 size={16} className="shrink-0 animate-spin text-muted" /> : <Paperclip size={16} className="shrink-0 text-muted" />}
              <span className="min-w-0">
                <span className="block max-w-52 truncate text-sm">{a.name}</span>
                <span className="block text-xs text-muted">{a.size}</span>
              </span>
            </button>
            <button onClick={() => void save(i, false)} title="保存到“下载”文件夹" aria-label={`下载 ${a.name}`} className={icon}>
              <Download size={15} />
            </button>
            <button onClick={() => void save(i, true)} title="另存为…" aria-label={`另存为 ${a.name}`} className={icon}>
              <FolderDown size={15} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

function Body({ mail }: { mail: Mail }) {
  const t = useTranslation((s) => s.items[mail.id])
  const on = t?.status === 'done' && t.show
  const body = (on && t.body) || mail.body
  const server = useStore((s) => s.accounts.find((a) => a.id === mail.accountId)?.cloud)
  return (
    <>
      <TranslateBar mail={mail} />
      {mail.html ? (
        <div className="selectable mt-5">
          <HtmlBody html={(on && t.html) || mail.html} mailId={mail.id} own={server && `${server}/attachments/`} />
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

/** 发件人还不在通讯录里时出现；点开先核对，不直接加入 */
function AddContact({ mail }: { mail: Mail }) {
  const known = useContacts((s) => !!findContact(s.contacts, mail.fromAddress))
  const own = useStore((s) => s.accounts.some((a) => a.address.toLowerCase() === mail.fromAddress.toLowerCase()))
  if (known || own || !mail.fromAddress || isAutomated(mail.fromAddress)) return null
  const open = () => {
    const email = mail.fromAddress.toLowerCase()
    const c = collect(useStore.getState().mails, new Set()).find((x) => x.email === email)
    useContacts.setState({ dialog: c ? toDraft(c) : { name: mail.fromName, emails: [email], phone: '', company: '', title: '', note: '' } })
  }
  return (
    <button onClick={open} title="加入通讯录" aria-label="加入通讯录" className="shrink-0 rounded-md p-1 text-muted hover:bg-hover hover:text-accent">
      <UserPlus size={15} />
    </button>
  )
}

function Sender({ mail, size = 40 }: { mail: Mail; size?: number }) {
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
        <div className="selectable truncate text-xs text-muted">
          收件人：{mail.to || '（无）'}
          {mail.cc && `　抄送：${mail.cc}`}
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
  // 默认展开最新一封和打开时还未读的；用户手动开合过的以用户为准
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

export function Reader({ reading, single }: { reading: boolean; single: boolean }) {
  const s = useStore()
  const { accounts, selectedId, remove, move, markUnread, openCompose, setFocused } = s
  const signatures = useSettings((v) => v.signatures)
  const threaded = useSettings((v) => v.threads)
  const picked = s.mails.find((m) => m.id === selectedId) ?? s.searchResults?.find((m) => m.id === selectedId)
  const panelOn = useSettings((v) => v.contactPanel)
  const [box, wide] = useRoom()

  if (!picked) {
    return (
      <main className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-panel text-muted">
        <MailOpen size={48} strokeWidth={1.2} />
        <div>选择一封邮件开始阅读</div>
      </main>
    )
  }

  const thread = threaded ? threadMails(s, picked.id) : [picked]
  // 顶部的回复、转发针对会话里最新的一封
  const mail = thread[0] ?? picked
  const many = thread.length > 1
  const compose = (mode: ComposeMode, m: Mail = mail) => {
    const account = accounts.find((a) => a.id === m.accountId) ?? accounts[0]
    if (!account) return
    const init = buildCompose(mode, account, signatures[account.id] ?? '', m)
    if (mode !== 'draft' || !account.cloud || !api.isTauri) return openCompose(init)
    api.loadDraft(account.id, init.draftId).then(
      (out) => openCompose(out ? restoreDraft(init, out) : init),
      (e) => s.showToast(`打开草稿失败：${e}`),
    )
  }
  const cloud = !!accounts.find((a) => a.id === picked.accountId)?.cloud
  const isDraft = mail.folder === 'drafts'

  const panel = wide && panelOn && !reading

  return (
    <main ref={box} className="flex min-w-0 flex-1 bg-panel">
      <div className="flex min-w-0 flex-1 flex-col">
        {reading && <FocusBar />}
        <div role="toolbar" aria-label="邮件操作" className="flex h-12 shrink-0 items-center gap-0.5 border-b border-line px-3">
          {isDraft ? (
            <Tool icon={Pencil} label="继续编辑" onClick={() => compose('draft')} />
          ) : (
            <>
              <Tool icon={Reply} label="回复" hint="R" onClick={() => compose('reply')} />
              <Tool icon={ReplyAll} label="全部回复" hint="Shift+R" onClick={() => compose('replyAll')} />
              <Tool icon={Forward} label="转发" hint="F" onClick={() => compose('forward')} />
            </>
          )}
          <span className="mx-1 h-4 w-px bg-line" />
          <Tool icon={Trash2} label={many ? '删除会话' : deletesForever(s, picked) ? '永久删除' : '删除'} hint="Delete" danger onClick={() => remove(picked.id)} />
          {!isDraft && <Tool icon={MailPlus} label="标为未读" hint="U" onClick={() => markUnread(picked.id)} />}
          {picked.folder === 'inbox' && !cloud && <Tool icon={ShieldAlert} label="移到垃圾邮件" onClick={() => move(picked.id, 'junk')} />}
          {(picked.folder === 'junk' || picked.folder === 'trash') && (
            <Tool icon={Inbox} label={picked.folder === 'junk' ? '不是垃圾邮件' : '恢复到收件箱'} onClick={() => move(picked.id, 'inbox')} />
          )}
          <span className="flex-1" />
          {!reading && !single && <Tool icon={Maximize2} label="专注阅读" hint="Ctrl+Shift+B，或在列表里双击邮件" onClick={() => setFocused(true)} />}
          {wide && !reading && <Tool icon={PanelRight} label={panelOn ? '收起联系人栏' : '显示联系人栏'} onClick={() => useSettings.getState().set({ contactPanel: !panelOn })} />}
        </div>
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

            {many ? <Thread mails={thread} onCompose={compose} /> : <Body mail={mail} />}

            {!isDraft && (
              <button onClick={() => compose('reply')} className="reply-bar no-press mt-6 w-full truncate rounded-xl bg-hover px-4 py-3 text-left text-muted hover:text-ink">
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
