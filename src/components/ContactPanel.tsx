import { Paperclip } from 'lucide-react'
import { useMemo } from 'react'
import { findContact, useContacts } from '../contacts'
import { useStore } from '../store'
import type { Mail } from '../types'
import { Avatar } from './Sidebar'

const PANEL = 212
const RECENT = 5

/** 阅读区右侧：这个发件人是谁、最近往来、发过的附件。只用本机已有的数据 */
export function ContactPanel({ mail }: { mail: Mail }) {
  const mails = useStore((s) => s.mails)
  const openMail = useStore((s) => s.openMail)
  const accounts = useStore((s) => s.accounts)
  const contacts = useContacts((s) => s.contacts)

  const account = useMemo(() => accounts.find((a) => a.id === mail.accountId), [accounts, mail.accountId])
  const own = useMemo(() => new Set(accounts.map((a) => a.address.toLowerCase())), [accounts])

  // 自己发出的邮件，看的是对方
  const mine = own.has(mail.fromAddress.toLowerCase())
  const email = (mine ? (/[^\s<>,;"']+@[^\s<>,;"']+/.exec(mail.to)?.[0] ?? '') : mail.fromAddress).toLowerCase()
  const c = useMemo(() => findContact(contacts, email), [contacts, email])
  const name = c?.name || (mine ? email.split('@')[0] : mail.fromName)
  const { related, files } = useMemo(() => {
    if (!email) return { related: [] as Mail[], files: mail.attachments.map((a) => ({ id: mail.id, name: a.name })).slice(0, RECENT) }
    const rel = mails
      .filter((m) => m.id !== mail.id && (m.fromAddress.toLowerCase() === email || m.to.toLowerCase().includes(email)))
      .sort((a, b) => b.ts - a.ts)
    const f = [mail, ...rel].flatMap((m) => m.attachments.map((a) => ({ id: m.id, name: a.name }))).slice(0, RECENT)
    return { related: rel, files: f }
  }, [mails, mail, email])
  const title = 'mb-1 mt-5 text-xs text-muted'
  const item = 'no-press -mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-hover'

  return (
    <div aria-label="联系人" role="complementary" style={{ width: PANEL }} className="contact-panel fade-in shrink-0 overflow-y-auto border-l border-line p-4">
      <Avatar name={name} size={46} />
      <div className="selectable mt-3 truncate font-semibold" title={name}>{name}</div>
      <div className="selectable truncate text-xs text-muted" title={email}>{email}</div>
      {c && [c.company, c.title, c.phone].filter(Boolean).map((v) => (
        <div key={v} className="selectable mt-1 truncate" title={v}>{v}</div>
      ))}
      {account && (
        <>
          <div className={title}>收件账号</div>
          <div className="truncate">{account.name}</div>
        </>
      )}
      {related.length > 0 && (
        <>
          <div className={title}>最近往来</div>
          {related.slice(0, RECENT).map((m) => (
            <button key={m.id} onClick={() => openMail(m.id)} title={m.subject} className={item}>
              <span className="min-w-0 flex-1 truncate">{m.subject}</span>
              <span className="shrink-0 text-xs tabular-nums text-muted">{m.time}</span>
            </button>
          ))}
        </>
      )}
      {files.length > 0 && (
        <>
          <div className={title}>附件</div>
          {files.map((f, i) => (
            <button key={i} onClick={() => openMail(f.id)} title={f.name} className={item}>
              <Paperclip size={13} className="shrink-0 text-muted" />
              <span className="min-w-0 truncate">{f.name}</span>
            </button>
          ))}
        </>
      )}
    </div>
  )
}
