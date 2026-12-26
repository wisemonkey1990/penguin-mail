import { AlarmClock, Clock, FileText, Inbox, Layers, Moon, PenSquare, Plus, Send, Settings, ShieldAlert, Star, Sun, Trash2, Users, X } from 'lucide-react'
import { useMemo, useState, type ComponentType, type CSSProperties } from 'react'
import { buildCompose } from '../compose'
import { useContacts } from '../contacts'
import { SIDEBAR, useDrawer } from '../layout'
import { playScene } from '../scene'
import { useDark, useSettings } from '../settings'
import { usePresence } from '../presence'
import { selectHasTrash, useStore } from '../store'
import { Morph } from './Morph'
import { SidebarScene } from './Scene'
import { ALL_ACCOUNTS, type FolderKind } from '../types'

const allFolders: { kind: FolderKind; label: string; icon: ComponentType<{ size?: number }> }[] = [
  { kind: 'inbox', label: '收件箱', icon: Inbox },
  { kind: 'starred', label: '星标邮件', icon: Star },
  { kind: 'drafts', label: '草稿箱', icon: FileText },
  { kind: 'sent', label: '已发送', icon: Send },
  { kind: 'junk', label: '垃圾邮件', icon: ShieldAlert },
  { kind: 'trash', label: '已删除', icon: Trash2 },
]

export function Avatar({ name, size = 36, deep = false }: { name: string; size?: number; deep?: boolean }) {
  return (
    <div className={`mk ${deep ? 'deep' : ''}`} style={{ width: size, height: size, fontSize: Math.round(size * 0.38) }}>
      {name.trim().slice(0, 1).toUpperCase() || '?'}
    </div>
  )
}

const short = (n: number) => (n > 99 ? '99+' : String(n))

/** 账号右侧的未读数 */
function Count({ count }: { count: number }) {
  if (!count) return null
  return (
    <span aria-label={`${count} 封未读`} className="unread-badge ml-auto shrink-0 text-xs font-medium tabular-nums">
      {short(count)}
    </span>
  )
}

/** 窄窗口里点 ☰ 临时浮出的完整导航栏，点任何一项或空白处收回 */
export function SidebarDrawer() {
  const { open } = useDrawer()
  const box = usePresence(open)
  if (!box.mounted) return null
  const close = () => useDrawer.setState({ open: false })
  return (
    <div className={`fade absolute inset-0 z-[15] ${box.closing ? 'closing' : ''}`} onClick={close}>
      <div className="absolute inset-0 bg-bg/55 backdrop-blur-[3px]" />
      <div className="drawer float relative mb-5 ml-2 flex h-[calc(100%-1.25rem)] w-fit max-w-full rounded-[26px]">
        <Sidebar width={SIDEBAR.default} collapsed={false} />
      </div>
    </div>
  )
}

export function Sidebar({ width, collapsed }: { width: number; collapsed: boolean }) {
  const accounts = useStore((s) => s.accounts)
  const accountId = useStore((s) => s.accountId)
  const folder = useStore((s) => s.folder)
  const mails = useStore((s) => s.mails)
  const deleting = useStore((s) => s.deleting)
  const setAccount = useStore((s) => s.setAccount)
  const setFolder = useStore((s) => s.setFolder)
  const openCompose = useStore((s) => s.openCompose)
  const setAddAccount = useStore((s) => s.setAddAccount)
  const setSettings = useStore((s) => s.setSettings)
  const outboxCount = useStore((s) => s.outbox.length)
  const setOutboxOpen = useStore((s) => s.setOutboxOpen)
  const labels = useStore((s) => s.labels)
  const activeLabelId = useStore((s) => s.activeLabelId)
  const setActiveLabel = useStore((s) => s.setActiveLabel)
  const saveLabel = useStore((s) => s.saveLabel)
  const deleteLabel = useStore((s) => s.deleteLabel)
  const followUps = useStore((s) => s.followUps)
  const setFollowUpsOpen = useStore((s) => s.setFollowUpsOpen)
  const [addingLabel, setAddingLabel] = useState(false)
  const [newLabelName, setNewLabelName] = useState('')
  const [newLabelColor, setNewLabelColor] = useState('#1e6fff')
  const dueFollowUps = followUps.filter((f) => f.status === 'due').length
  const openFollowUps = followUps.filter((f) => f.status === 'open' || f.status === 'due').length
  const labelColors = ['#1e6fff', '#16a34a', '#ea580c', '#9333ea', '#d9363e', '#0891b2']
  const dark = useDark()
  const set = useSettings((s) => s.set)
  const signatures = useSettings((s) => s.signatures)
  const hasTrash = useStore(selectHasTrash)
  const folders = hasTrash ? allFolders : allFolders.filter((f) => f.kind !== 'junk' && f.kind !== 'trash')
  const book = useContacts((s) => s.open)
  const openBook = () => useContacts.setState({ open: true })
  // 单次遍历按账号汇总未读数，避免渲染期对每个账号重复 filter 全量邮件
  const unreadCounts = useMemo(() => {
    let total = 0
    const byAccount = new Map<string, number>()
    for (const m of mails) {
      if (m.folder === 'inbox' && m.unread && !deleting.has(m.id)) {
        total++
        byAccount.set(m.accountId, (byAccount.get(m.accountId) ?? 0) + 1)
      }
    }
    return { total, byAccount }
  }, [mails, deleting])
  const unreadOf = (id: string) => (id === ALL_ACCOUNTS ? unreadCounts.total : (unreadCounts.byAccount.get(id) ?? 0))
  const unread = unreadOf(accountId)
  const tip = (label: string, id: string) => (unreadOf(id) ? `${label}（${unreadOf(id)} 封未读）` : label)
  const sender = accounts.find((a) => a.id === accountId) ?? accounts[0]

  const switchTheme = () => {
    set({ theme: dark ? 'light' : 'dark' })
    playScene('theme')
  }
  const write = () => sender && openCompose(buildCompose('new', sender, signatures[sender.id] ?? ''))

  const wide = !collapsed
  /** 名字相同的账号要靠地址区分 */
  const twins = new Set(accounts.map((a) => a.name).filter((n, i, all) => all.indexOf(n) !== i))
  const rows: { key: string; label: string; icon: ComponentType<{ size?: number; className?: string }>; run: () => void; count?: number; warn?: boolean; tip?: string }[] = [
    ...folders.map((f) => ({ key: f.kind, label: f.label, icon: f.icon, run: () => setFolder(f.kind), count: f.kind === 'inbox' ? unread : 0 })),
    { key: 'book', label: '通讯录', icon: Users, run: openBook },
    { key: 'follow', label: '待跟进', icon: AlarmClock, run: () => setFollowUpsOpen(true), count: openFollowUps, warn: dueFollowUps > 0, tip: openFollowUps ? `待跟进（${openFollowUps} 项）` : undefined },
    ...(outboxCount ? [{ key: 'outbox', label: '待发箱', icon: Clock, run: () => setOutboxOpen(true), count: outboxCount, tip: `待发箱与定时发送（${outboxCount} 封）` }] : []),
  ]
  const current = rows.findIndex((x) => (book ? x.key === 'book' : !activeLabelId && x.key === folder))
  const accountRows = [...(accounts.length > 1 ? [{ id: ALL_ACCOUNTS, name: '全部账号', address: '统一收件箱' }] : []), ...accounts]

  return (
    <aside style={{ width, '--n': rows.length, '--m': accountRows.length } as CSSProperties} data-wide={wide} className="side col-anim transition-[width] duration-200">
      {/* 写邮件固定在顶部，窗口再矮也不会被滚走 */}
      <div className="side-top">
        <button onClick={write} disabled={!sender} title="写邮件（C）" aria-label="写邮件" className="new">
          <PenSquare size={18} /> {wide && '写邮件'}
        </button>
      </div>

      <div className="side-scroll">
        <nav className="track">
          <i aria-hidden="true" style={{ '--i': Math.max(0, current), opacity: current < 0 ? 0 : 1 } as CSSProperties} />
          {rows.map(({ key, label, icon: Icon, run, count, warn, tip: hint }, i) => (
            <button key={key} onClick={run} title={wide ? undefined : (hint ?? label)} aria-label={label} aria-current={i === current ? 'page' : undefined} className="nav">
              <span className={i === current ? `nav-icon nav-${key}` : 'inline-flex'}>
                <Icon size={17} className={warn ? 'text-danger' : undefined} />
              </span>
              {wide && <span>{label}</span>}
              {!!count && (wide ? <em className={warn ? '!text-danger' : ''}><Morph text={short(count)} /></em> : <span className="pt" />)}
            </button>
          ))}
        </nav>

        {wide && (
          <>
            <div className="side-lab">
              标签
              <button onClick={() => setAddingLabel((v) => !v)} title="新建标签" aria-label="新建标签" className="flat">
                <Plus size={13} />
              </button>
            </div>
            {addingLabel && (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!newLabelName.trim()) return
                  void saveLabel(newLabelName, newLabelColor).then((created) => {
                    if (created) {
                      setNewLabelName('')
                      setAddingLabel(false)
                    }
                  })
                }}
                className="mb-1.5"
              >
                <input autoFocus value={newLabelName} onChange={(e) => setNewLabelName(e.target.value)} placeholder="标签名，回车保存" className="field field-sm selectable" />
                <div className="flex items-center gap-2 px-2.5 pt-2">
                  {labelColors.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNewLabelColor(c)}
                      aria-label={`颜色 ${c}`}
                      aria-pressed={newLabelColor === c}
                      className={`h-3.5 w-3.5 rounded-full ${newLabelColor === c ? 'ring-2 ring-ink ring-offset-2 ring-offset-bg' : ''}`}
                      style={{ background: c }}
                    />
                  ))}
                  <button type="button" onClick={() => setAddingLabel(false)} aria-label="取消新建标签" className="flat ml-auto !p-0.5">
                    <X size={12} />
                  </button>
                </div>
              </form>
            )}
            {labels.map((l) => {
              const on = !book && activeLabelId === l.id
              return (
                <div key={l.id} className="group relative flex flex-none">
                  <button onClick={() => setActiveLabel(activeLabelId === l.id ? null : l.id)} className={`acct ${on ? 'on' : ''}`}>
                    <span className="bead ml-1 mr-0.5" style={{ background: l.color }} />
                    <span className="truncate pr-4">{l.name}</span>
                  </button>
                  <button onClick={() => void deleteLabel(l.id)} title="删除标签" aria-label={`删除标签 ${l.name}`} className="flat warn invisible absolute right-1.5 top-1 group-hover:visible">
                    <X size={12} />
                  </button>
                </div>
              )
            })}

            <div className="side-lab">
              账号
              <button onClick={() => setAddAccount(true)} title="添加邮箱" aria-label="添加邮箱" className="flat">
                <Plus size={13} />
              </button>
            </div>
            {accountRows.map((a) => (
              <button key={a.id} onClick={() => setAccount(a.id)} title={tip(a.address, a.id)} className={`acct ${a.id === accountId ? 'on' : ''}`}>
                <span className="truncate pl-1">{twins.has(a.name) ? a.address : a.name}</span>
                <Count count={unreadOf(a.id)} />
              </button>
            ))}
          </>
        )}

        {!wide && (
          <div className="rail-accts">
            {accountRows.map((a) => (
              <button
                key={a.id}
                onClick={() => setAccount(a.id)}
                title={tip(a.id === ALL_ACCOUNTS ? '全部账号' : a.address, a.id)}
                aria-label={a.id === ALL_ACCOUNTS ? '全部账号' : a.address}
                className={`rail-acct ${a.id === accountId ? 'raise' : ''}`}
              >
                {a.id === ALL_ACCOUNTS ? <span className="mk"><Layers size={14} /></span> : <Avatar name={a.name} size={28} />}
                {unreadOf(a.id) > 0 && <span aria-label={`${unreadOf(a.id)} 封未读`} className="unread-badge pt !right-0.5 !top-0.5" />}
              </button>
            ))}
            <button onClick={() => setAddAccount(true)} title="添加邮箱" aria-label="添加邮箱" className="flat">
              <Plus size={16} />
            </button>
          </div>
        )}
      </div>

      <div className="side-foot">
        <div className={wide ? 'cap' : 'rail-foot'}>
          <button onClick={switchTheme} title={dark ? '切换到浅色' : '切换到深色'} aria-label="切换明暗主题" className={wide ? '' : 'rb'}>
            <span key={String(dark)} className="theme-icon">{dark ? <Sun size={16} /> : <Moon size={16} />}</span>
          </button>
          <button onClick={() => setSettings(true)} title="设置" aria-label="设置" className={wide ? '' : 'rb'}>
            <Settings size={16} />
          </button>
        </div>
      </div>
      <SidebarScene />
    </aside>
  )
}
