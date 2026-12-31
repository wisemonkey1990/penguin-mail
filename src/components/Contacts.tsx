import { ArrowLeft, Building2, Check, EyeOff, Mail as MailIcon, Pencil, Phone, Plus, RotateCcw, Search, StickyNote, Trash2, UserPlus, X } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import * as api from '../api'
import { buildCompose } from '../compose'
import { findContact, toDraft, useContacts, type Contact, type Draft } from '../contacts'
import { collect, type Candidate } from '../extract'
import { usePresence } from '../presence'
import { useSettings } from '../settings'
import { useStore } from '../store'
import { Avatar } from './Sidebar'

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const blank: Draft = { name: '', emails: [], phone: '', company: '', title: '', note: '' }
const primary = 'flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-4 font-medium text-on-primary hover:opacity-90 disabled:opacity-40'
const plain = 'flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-hover px-4 hover:bg-accent-soft'

const useCandidates = () => {
  const mails = useStore((s) => s.mails)
  const accounts = useStore((s) => s.accounts)
  const [tails, setTails] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!api.isTauri) return
    let alive = true
    void api.contactBodyTails().then((res) => alive && setTails(res)).catch(() => {})
    return () => {
      alive = false
    }
  }, [mails.length])
  return useMemo(() => {
    const own = new Set(accounts.map((a) => a.address.toLowerCase()))
    const withTails = api.isTauri
      ? mails.map((m) => {
          const tail = tails[m.id]
          return tail ? { ...m, body: tail.split('\n') } : m
        })
      : mails
    return collect(withTails, own)
  }, [mails, accounts, tails])
}

function writeTo(email: string) {
  const s = useStore.getState()
  const account = s.accounts.find((a) => a.id === s.accountId) ?? s.accounts[0]
  if (account) s.openCompose({ ...buildCompose('new', account, useSettings.getState().signatures[account.id] ?? ''), to: email })
}

/** 新建、编辑、确认候选都用这一张表单。保存前什么都不会写入通讯录 */
function ContactForm({ draft, submit, onDone, onCancel }: { draft: Draft; submit: string; onDone: (c: Contact) => void; onCancel: () => void }) {
  const { contacts, save } = useContacts()
  const [d, setD] = useState(draft)
  const [emails, setEmails] = useState(draft.emails.join('\n'))
  const [error, setError] = useState('')
  const field = 'selectable w-full rounded-lg border border-line bg-transparent px-3 py-2 outline-none focus:border-accent'
  const input = (key: 'name' | 'phone' | 'company' | 'title', label: string, hint = '') => (
    <label className="block">
      <span className="mb-1 block text-xs text-muted">{label}</span>
      <input className={field} value={d[key]} placeholder={hint} aria-label={label} onChange={(e) => setD({ ...d, [key]: e.target.value })} />
    </label>
  )
  const list = emails.split(/[\s,;，；]+/).filter(Boolean)
  const same = !d.id && d.name.trim() ? contacts.find((c) => c.name === d.name.trim() && !c.emails.some((e) => list.includes(e))) : undefined

  const finish = async (value: Draft) => {
    const bad = value.emails.find((e) => !EMAIL.test(e))
    if (bad) return setError(`邮箱格式不正确：${bad}`)
    if (!value.emails.length && !value.phone.trim()) return setError('请至少填写邮箱或电话')
    const taken = value.id && contacts.find((c) => c.id !== value.id && c.emails.some((e) => value.emails.map((x) => x.toLowerCase()).includes(e)))
    if (taken) return setError(`这个邮箱已属于联系人“${taken.name}”`)
    const c = await save(value)
    if (c) onDone(c)
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        void finish({ ...d, emails: list })
      }}
    >
      {input('name', '姓名')}
      <label className="block">
        <span className="mb-1 block text-xs text-muted">邮箱（多个时每行一个）</span>
        <textarea className={`${field} resize-none`} rows={Math.max(1, Math.min(4, list.length))} value={emails} aria-label="邮箱" onChange={(e) => setEmails(e.target.value)} />
      </label>
      {input('phone', '电话')}
      <div className="grid grid-cols-1 gap-3 @md:grid-cols-2">
        {input('company', '公司 / 单位')}
        {input('title', '职位')}
      </div>
      <label className="block">
        <span className="mb-1 block text-xs text-muted">备注</span>
        <textarea className={`${field} h-20 resize-none`} value={d.note} aria-label="备注" onChange={(e) => setD({ ...d, note: e.target.value })} />
      </label>
      {same && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-sm">
          <span className="min-w-0 flex-1">通讯录里已有“{same.name}”（{same.emails[0] ?? same.phone}）</span>
          <button
            type="button"
            className="font-medium text-accent hover:underline"
            onClick={() =>
              void finish({
                ...same,
                emails: [...same.emails, ...list],
                phone: same.phone || d.phone,
                company: same.company || d.company,
                title: same.title || d.title,
                note: same.note || d.note,
              })
            }
          >
            是同一个人，并入
          </button>
        </div>
      )}
      {error && <div className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">{error}</div>}
      <div className="flex gap-2 pt-1">
        <button type="submit" className={primary}><Check size={15} /> {submit}</button>
        <button type="button" onClick={onCancel} className={plain}>取消</button>
      </div>
    </form>
  )
}

/** 告诉用户信息是从哪里来的，方便核对 */
function Evidence({ c }: { c: Candidate }) {
  return (
    <div className="mb-5 rounded-lg bg-hover px-3 py-2.5 text-xs leading-5 text-muted">
      <div>
        {c.received > 0 && `来信 ${c.received} 封`}
        {c.received > 0 && c.sent > 0 && ' · '}
        {c.sent > 0 && `你写过 ${c.sent} 封`}
      </div>
      {c.source && (
        <>
          <div className="mt-1">以下落款出自 {c.source.date}《{c.source.subject}》，请核对：</div>
          <div className="selectable mt-1 border-l-2 border-line pl-2 text-ink">
            {c.source.lines.map((l, i) => <div key={i}>{l}</div>)}
          </div>
        </>
      )}
    </div>
  )
}

function Info({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 border-b border-line py-3">
      <span className="mt-0.5 text-muted">{icon}</span>
      <div className="selectable min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div>
    </div>
  )
}

/** 已有联系人的资料里还空着、而邮件里能找到的部分 */
function missing(c: Contact, found: Candidate[]) {
  const from = found.filter((f) => c.emails.includes(f.email))
  const pick = (k: 'phone' | 'company' | 'title') => (c[k] ? '' : (from.find((f) => f[k])?.[k] ?? ''))
  const add = { phone: pick('phone'), company: pick('company'), title: pick('title') }
  return add.phone || add.company || add.title ? add : null
}

function Detail({ c, found, onEdit }: { c: Contact; found: Candidate[]; onEdit: (d: Draft) => void }) {
  const { remove } = useContacts()
  const more = missing(c, found)
  return (
    <>
      <div className="flex items-center gap-4">
        <Avatar name={c.name} size={60} />
        <div className="min-w-0">
          <h1 className="selectable truncate text-2xl font-bold">{c.name}</h1>
          <div className="truncate text-muted">{[c.title, c.company].filter(Boolean).join(' · ')}</div>
        </div>
      </div>
      <div className="mt-5 flex flex-wrap gap-2">
        {c.emails[0] && <button onClick={() => writeTo(c.emails[0])} className={primary}><MailIcon size={15} /> 写邮件</button>}
        <button onClick={() => onEdit(c)} className={plain}><Pencil size={15} /> 编辑</button>
        <button onClick={() => void remove(c.id)} className={`${plain} hover:!bg-danger/10 hover:text-danger`}><Trash2 size={15} /> 删除</button>
      </div>
      {more && (
        <div className="mt-5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-accent-soft px-3 py-2.5 text-sm">
          <span className="min-w-0 flex-1">邮件里发现了新信息：{[more.phone, more.company, more.title].filter(Boolean).join('、')}</span>
          <button onClick={() => onEdit({ ...c, phone: c.phone || more.phone, company: c.company || more.company, title: c.title || more.title })} className="font-medium text-accent hover:underline">
            查看并补充
          </button>
        </div>
      )}
      <div className="mt-5 border-t border-line">
        {c.emails.map((e) => (
          <Info key={e} icon={<MailIcon size={16} />}><button onClick={() => writeTo(e)} className="text-left text-accent hover:underline">{e}</button></Info>
        ))}
        {c.phone && <Info icon={<Phone size={16} />}>{c.phone}</Info>}
        {(c.company || c.title) && <Info icon={<Building2 size={16} />}>{[c.company, c.title].filter(Boolean).join(' · ')}</Info>}
        {c.note && <Info icon={<StickyNote size={16} />}><span className="whitespace-pre-wrap">{c.note}</span></Info>}
      </div>
    </>
  )
}

const collator = new Intl.Collator('zh-Hans-CN')

export function Contacts({ listWidth, single }: { listWidth: number; single: boolean }) {
  const { contacts, ignored, addMany, ignore, broken } = useContacts()
  const showToast = useStore((s) => s.showToast)
  const all = useCandidates()
  const [tab, setTab] = useState<'mine' | 'found'>('mine')
  const [query, setQuery] = useState('')
  /** 联系人 id 或候选邮箱 */
  const [current, setCurrent] = useState<string | null>(null)
  const [editing, setEditing] = useState<Draft | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  /** 默认只列真人；自动发信的和忽略过的点开才看 */
  const [hidden, setHidden] = useState(false)

  const q = query.trim().toLowerCase()
  const hit = (...v: string[]) => !q || v.some((x) => x.toLowerCase().includes(q))
  const mine = contacts
    .filter((c) => hit(c.name, c.phone, c.phone.replace(/\D/g, ''), c.company, c.title, c.note, ...c.emails))
    .sort((a, b) => collator.compare(a.name, b.name))
  const fresh = all.filter((c) => !findContact(contacts, c.email))
  const off = (c: Candidate) => ignored.includes(c.email) || (c.automated && !c.sent)
  const people = fresh.filter((c) => !off(c))
  const others = fresh.filter(off)
  const found = (hidden ? others : people).filter((c) => hit(c.name, c.email, c.phone, c.company, c.title))

  const contact = tab === 'mine' ? contacts.find((c) => c.id === current) : undefined
  const candidate = tab === 'found' ? fresh.find((c) => c.email === current) : undefined
  const showing = !!(editing || contact || candidate)
  const go = (t: 'mine' | 'found') => {
    setTab(t)
    setCurrent(null)
    setEditing(null)
    setPicked(new Set())
    setHidden(false)
  }
  const pick = (email: string) =>
    setPicked((p) => {
      const n = new Set(p)
      if (!n.delete(email)) n.add(email)
      return n
    })
  const add = async (list: Candidate[]) => {
    if (!(await addMany(list.map(toDraft)))) return
    showToast(list.length > 1 ? `已添加 ${list.length} 位联系人` : `已将 ${toDraft(list[0]).name} 加入通讯录`)
    setPicked(new Set())
    setCurrent(null)
  }
  const chosen = found.filter((c) => picked.has(c.email))
  const row = (on: boolean) => `flex w-full items-center gap-3 border-b border-line px-4 py-2.5 text-left ${on ? 'bg-accent-soft' : 'hover:bg-hover'}`

  return (
    <>
      {(!single || !showing) && (
        <section aria-label="通讯录" style={{ width: listWidth }} className="flex shrink-0 flex-col border-r border-line bg-panel">
          <div className="flex items-center gap-1 p-3">
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-hover px-3 py-2 text-muted">
              <Search size={16} />
              <input id="search-box" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索姓名、邮箱、电话、公司" className="selectable w-full min-w-0 bg-transparent text-ink outline-none placeholder:text-muted" />
            </label>
            <button onClick={() => { go('mine'); setEditing(blank) }} title="新建联系人" aria-label="新建联系人" className="rounded-lg p-2 text-muted hover:bg-hover"><Plus size={18} /></button>
          </div>
          <div className="flex h-8 items-center gap-4 whitespace-nowrap border-b border-line px-4">
            {([['mine', '联系人', contacts.length], ['found', '从邮件中发现', people.length]] as const).map(([k, label, n]) => (
              <button key={k} onClick={() => go(k)} className={`h-8 border-b-2 ${tab === k ? 'border-accent font-medium text-accent' : 'border-transparent text-muted'}`}>
                {label} <span className="tabular-nums">{n}</span>
              </button>
            ))}
          </div>

          {tab === 'found' && (
            <div className="flex min-h-10 items-center gap-2 border-b border-line px-4 py-1 text-xs text-muted">
              {chosen.length > 0 ? (
                <>
                  <span className="text-sm font-medium text-ink">已选 {chosen.length} 位</span>
                  <span className="flex-1" />
                  <button onClick={() => { void ignore(chosen.map((c) => c.email), !hidden); setPicked(new Set()) }} className="rounded-md px-2 py-1 text-sm hover:bg-hover">{hidden ? '取消忽略' : '忽略'}</button>
                  <button onClick={() => void add(chosen)} className="rounded-md bg-primary px-3 py-1 text-sm font-medium text-on-primary">添加所选</button>
                </>
              ) : hidden ? (
                <>
                  <span className="flex-1">自动发信的地址和你忽略过的</span>
                  <button onClick={() => setHidden(false)} className="text-accent hover:underline">返回</button>
                </>
              ) : (
                <span>由你决定要不要加，不会自动加入通讯录</span>
              )}
            </div>
          )}

          <div className="flex-1 overflow-y-auto">
            {tab === 'mine' &&
              mine.map((c) => (
                <button key={c.id} onClick={() => { setCurrent(c.id); setEditing(null) }} className={`no-press ${row(c.id === current)}`}>
                  <Avatar name={c.name} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{c.name}</span>
                    <span className="block truncate text-xs text-muted">{[c.company, c.emails[0] ?? c.phone].filter(Boolean).join(' · ')}</span>
                  </span>
                </button>
              ))}
            {tab === 'found' &&
              found.map((c) => (
                <div key={c.email} className={`group cursor-pointer ${row(c.email === current)}`} onClick={() => { setCurrent(c.email); setEditing(null) }}>
                  <button
                    role="checkbox"
                    aria-checked={picked.has(c.email)}
                    aria-label={`选择 ${c.email}`}
                    onClick={(e) => { e.stopPropagation(); pick(c.email) }}
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border-2 ${picked.has(c.email) ? 'border-primary bg-primary text-on-primary' : 'border-muted/50 text-transparent'}`}
                  >
                    <Check size={13} strokeWidth={3.5} />
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{c.name || c.email.split('@')[0]}</div>
                    <div className="truncate text-xs text-muted">{c.email}</div>
                    {(c.phone || c.company || c.title) && <div className="truncate text-xs text-accent">{[c.phone, c.company, c.title].filter(Boolean).join(' · ')}</div>}
                  </div>
                  {ignored.includes(c.email) ? (
                    <button onClick={(e) => { e.stopPropagation(); void ignore([c.email], false) }} title="取消忽略" aria-label={`取消忽略 ${c.email}`} className="rounded-md p-1.5 text-muted hover:bg-panel hover:text-ink"><RotateCcw size={15} /></button>
                  ) : (
                    <button onClick={(e) => { e.stopPropagation(); void ignore([c.email], true) }} title="忽略，不再列出" aria-label={`忽略 ${c.email}`} className="rounded-md p-1.5 text-muted hover:bg-panel hover:text-ink"><EyeOff size={15} /></button>
                  )}
                  <button onClick={(e) => { e.stopPropagation(); void add([c]) }} title="加入通讯录" aria-label={`添加 ${c.email}`} className="rounded-md p-1.5 text-accent hover:bg-panel"><UserPlus size={16} /></button>
                </div>
              ))}
            {(tab === 'mine' ? mine : found).length === 0 && (
              <div className="mt-20 px-6 text-center text-muted">
                <div className="font-medium text-ink">{q ? '没有匹配的结果' : tab !== 'mine' ? '没有新的联系人' : broken ? '通讯录读取失败' : '通讯录还是空的'}</div>
                {!q && tab === 'mine' && broken && <div className="selectable mt-2 text-xs leading-5">{broken}<br />原文件没有被改动，修好后重新打开应用即可。</div>}
                {!q && tab === 'mine' && !broken && people.length > 0 && (
                  <button onClick={() => go('found')} className="mt-2 text-accent hover:underline">看看从邮件中发现的 {people.length} 位</button>
                )}
              </div>
            )}
            {tab === 'found' && !hidden && others.length > 0 && !q && (
              <button onClick={() => { setHidden(true); setCurrent(null); setPicked(new Set()) }} className="no-press w-full py-4 text-xs text-muted hover:text-accent">
                另有 {others.length} 个自动发信或已忽略的地址
              </button>
            )}
          </div>
        </section>
      )}

      {(!single || showing) && (
        <main className="@container min-w-0 flex-1 overflow-y-auto bg-panel">
          {single && (
            <div className="flex h-12 items-center border-b border-line px-3">
              <button onClick={() => { setCurrent(null); setEditing(null) }} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium hover:bg-hover"><ArrowLeft size={16} /> 通讯录</button>
            </div>
          )}
          {!showing && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-muted">
              <UserPlus size={44} strokeWidth={1.2} />
              {tab === 'found' ? '点一位查看提取到的信息，核对后再添加' : '选择一位联系人'}
            </div>
          )}
          {showing && (
            <div key={editing ? `edit-${editing.id ?? 'new'}` : (current ?? '')} className="fade-in max-w-xl px-4 py-5 @xl:p-8">
              {editing ? (
                <>
                  <h1 className="mb-5 text-xl font-bold">{editing.id ? '编辑联系人' : '新建联系人'}</h1>
                  <ContactForm draft={editing} submit="保存" onCancel={() => setEditing(null)} onDone={(c) => { setEditing(null); setCurrent(c.id) }} />
                </>
              ) : contact ? (
                <Detail c={contact} found={all} onEdit={setEditing} />
              ) : candidate ? (
                <>
                  <h1 className="mb-4 text-xl font-bold">核对后加入通讯录</h1>
                  <Evidence c={candidate} />
                  <ContactForm
                    draft={toDraft(candidate)}
                    submit="加入通讯录"
                    onCancel={() => setCurrent(null)}
                    onDone={(c) => { showToast(`已将 ${c.name} 加入通讯录`); setCurrent(null) }}
                  />
                </>
              ) : null}
            </div>
          )}
        </main>
      )}
    </>
  )
}

function ContactDialogInner({ draft, closing, onClose }: { draft: Draft; closing: boolean; onClose: () => void }) {
  const found = useCandidates()
  const source = found.find((c) => c.email === draft.emails[0])
  return (
    <div className={`fade fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-3 backdrop-blur-sm sm:p-6 ${closing ? 'closing' : ''}`}>
      <div role="dialog" aria-modal="true" aria-label="加入通讯录" className="pop @container max-h-full w-[480px] max-w-full overflow-y-auto rounded-2xl border border-line bg-panel p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-xl font-bold">加入通讯录</h2>
          <button onClick={onClose} aria-label="取消" className="rounded p-1 hover:bg-hover"><X size={18} /></button>
        </div>
        {source && <Evidence c={source} />}
        <ContactForm key={draft.emails[0]} draft={draft} submit="加入通讯录" onCancel={onClose} onDone={(c) => { useStore.getState().showToast(`已将 ${c.name} 加入通讯录`); onClose() }} />
      </div>
    </div>
  )
}

/** 阅读邮件时点发件人旁的“加入通讯录”（未打开时不触发候选扫描） */
export function ContactDialog() {
  const dialog = useContacts((s) => s.dialog)
  const box = usePresence(!!dialog)
  const [last, setLast] = useState(dialog)
  if (dialog && dialog !== last) setLast(dialog)
  if (!box.mounted || !last) return null
  return <ContactDialogInner draft={last} closing={box.closing} onClose={() => useContacts.setState({ dialog: null })} />
}
