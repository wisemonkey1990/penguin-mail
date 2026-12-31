import { AlarmClock, Clock, FileText, Inbox, Layers, Moon, PanelLeftClose, PanelLeftOpen, PenSquare, Plus, Send, Settings, ShieldAlert, Star, Sun, Trash2, Users, X } from 'lucide-react'
import { useMemo, useState, type ComponentType, type ReactNode } from 'react'
import { buildCompose } from '../compose'
import { useContacts } from '../contacts'
import { SIDEBAR, toggleSidebar, useDrawer } from '../layout'
import { playScene } from '../scene'
import { useSettings } from '../settings'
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

export function Avatar({ name, size = 36 }: { name: string; size?: number }) {
  return (
    <div
      className="flex shrink-0 items-center justify-center rounded-full bg-avatar font-semibold text-avatar-ink"
      style={{ width: size, height: size, fontSize: size * 0.42 }}
    >
      {name.trim().slice(0, 1).toUpperCase() || '?'}
    </div>
  )
}

/** 导航栏收起、图标很小时，右上角只显示一个点 */
function Unread({ count, children }: { count: number; children: ReactNode }) {
  return (
    <span className="relative shrink-0">
      {children}
      {count > 0 && <span aria-label={`${count} 封未读`} className="unread-badge absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-unread" />}
    </span>
  )
}

/** 账号右侧的未读数 */
function Count({ count }: { count: number }) {
  if (!count) return null
  return (
    <span aria-label={`${count} 封未读`} className="unread-badge ml-auto shrink-0 text-xs font-semibold tabular-nums text-unread">
      {count > 99 ? '99+' : count}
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
    <div className={`fade absolute inset-0 z-[15] bg-black/30 ${box.closing ? 'closing' : ''}`} onClick={close}>
      <div className="drawer flex h-full w-fit max-w-full shadow-2xl">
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
  const theme = useSettings((s) => s.theme)
  const set = useSettings((s) => s.set)
  const signatures = useSettings((s) => s.signatures)
  const hasTrash = useStore(selectHasTrash)
  const folders = hasTrash ? allFolders : allFolders.filter((f) => f.kind !== 'junk' && f.kind !== 'trash')
  const dark = theme === 'dark'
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
  if (collapsed) {
    const btn = (on: boolean) =>
      `relative flex h-8 w-10 shrink-0 items-center justify-center rounded-lg ${on ? 'bg-accent-soft' : 'hover:bg-hover'}`
    return (
      <aside style={{ width }} className="side col-anim flex shrink-0 flex-col items-center overflow-hidden py-2 transition-[width] duration-200">
        <button onClick={write} disabled={!sender} title="写邮件（C）" aria-label="写邮件" className="mb-1.5 flex h-9 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-on-primary hover:opacity-90 disabled:opacity-40">
          <PenSquare size={16} />
        </button>
        <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {folders.map(({ kind, label, icon: Icon }) => (
            <button key={kind} onClick={() => setFolder(kind)} title={label} aria-label={label} className={btn(!book && folder === kind)}>
              <span className={!book && folder === kind ? `nav-icon nav-${kind}` : undefined}><Icon size={16} /></span>
              {kind === 'inbox' && unread > 0 && <span className="absolute right-2 top-1 h-1.5 w-1.5 rounded-full bg-unread" />}
            </button>
          ))}
          <button onClick={openBook} title="通讯录" aria-label="通讯录" className={btn(book)}>
            <Users size={16} />
          </button>
          {openFollowUps > 0 && (
            <button onClick={() => setFollowUpsOpen(true)} title={`待跟进（${openFollowUps} 项）`} aria-label="待跟进" className={btn(false)}>
              <Unread count={dueFollowUps || openFollowUps}><AlarmClock size={16} /></Unread>
            </button>
          )}
          {outboxCount > 0 && (
            <button onClick={() => setOutboxOpen(true)} title={`待发箱与定时发送（${outboxCount} 封）`} aria-label="待发箱" className={btn(false)}>
              <Unread count={outboxCount}><Clock size={16} /></Unread>
            </button>
          )}
          <div className="my-1 h-px w-6 shrink-0 bg-line" />
          {accounts.length > 1 && (
            <button onClick={() => setAccount(ALL_ACCOUNTS)} title={tip('全部账号', ALL_ACCOUNTS)} aria-label="全部账号" className={btn(accountId === ALL_ACCOUNTS)}>
              <Unread count={unreadOf(ALL_ACCOUNTS)}><Layers size={16} /></Unread>
            </button>
          )}
          {accounts.map((a) => (
            <button key={a.id} onClick={() => setAccount(a.id)} title={tip(a.address, a.id)} aria-label={a.address} className={btn(a.id === accountId)}>
              <Unread count={unreadOf(a.id)}><Avatar name={a.name} size={22} /></Unread>
            </button>
          ))}
          <button onClick={() => setAddAccount(true)} title="添加邮箱" aria-label="添加邮箱" className={btn(false)}>
            <Plus size={16} />
          </button>
        </div>
        <div className="mt-1 flex shrink-0 flex-col items-center gap-0.5 pt-1">
          <button onClick={switchTheme} title={dark ? '切换到浅色' : '切换到深色'} aria-label="切换明暗主题" className={`${btn(false)} text-muted hover:text-ink`}>
            <span key={theme} className="theme-icon">{dark ? <Sun size={16} /> : <Moon size={16} />}</span>
          </button>
          <button onClick={() => setSettings(true)} title="设置" aria-label="设置" className={`${btn(false)} text-muted hover:text-ink`}>
            <Settings size={16} />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation()
              toggleSidebar()
            }}
            title="展开导航栏（Ctrl+B）"
            aria-label="展开导航栏"
            className={`${btn(false)} text-muted hover:text-ink`}
          >
            <PanelLeftOpen size={16} />
          </button>
        </div>
      </aside>
    )
  }

  return (
    <aside style={{ width }} className="side col-anim relative isolate flex shrink-0 overflow-hidden transition-[width] duration-200">
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden whitespace-nowrap p-3">
      <button
        onClick={write}
        disabled={!sender}
        className="flex shrink-0 items-center gap-3 rounded-lg bg-primary px-3 py-2 font-semibold text-on-primary hover:opacity-90 disabled:opacity-40"
      >
        <PenSquare size={16} /> 写邮件
      </button>

      <div className="flex-1">
        <nav className="space-y-0.5">
          {folders.map(({ kind, label, icon: Icon }) => (
            <button
              key={kind}
              onClick={() => setFolder(kind)}
              className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 ${!book && !activeLabelId && folder === kind ? 'bg-accent-soft font-semibold' : 'hover:bg-hover'}`}
            >
              <span className={!book && !activeLabelId && folder === kind ? `nav-icon nav-${kind}` : undefined}><Icon size={17} /></span>
              <span className="flex-1 text-left">{label}</span>
              {kind === 'inbox' && unread > 0 && (
                <span className="text-xs font-semibold tabular-nums text-unread"><Morph text={String(unread)} /></span>
              )}
            </button>
          ))}
          <button onClick={openBook} className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 ${book ? 'bg-accent-soft font-semibold' : 'hover:bg-hover'}`}>
            <Users size={17} />
            <span className="flex-1 text-left">通讯录</span>
          </button>
          <button onClick={() => setFollowUpsOpen(true)} className="no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 hover:bg-hover">
            <AlarmClock size={17} className={dueFollowUps > 0 ? 'text-danger' : 'text-muted'} />
            <span className="flex-1 text-left">待跟进</span>
            {openFollowUps > 0 && (
              <span className={`text-xs font-semibold tabular-nums ${dueFollowUps > 0 ? 'text-danger' : 'text-muted'}`}>{openFollowUps}</span>
            )}
          </button>
          {outboxCount > 0 && (
            <button onClick={() => setOutboxOpen(true)} className="no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 hover:bg-hover">
              <Clock size={17} className="text-accent" />
              <span className="flex-1 text-left">待发箱</span>
              <span className="text-xs font-semibold tabular-nums text-unread">{outboxCount}</span>
            </button>
          )}
        </nav>

        <div className="mb-1 mt-5 flex items-center px-3 text-xs text-muted">
          <span className="flex-1">标签</span>
          <button
            onClick={() => setAddingLabel((v) => !v)}
            title="新建标签"
            aria-label="新建标签"
            className="rounded p-0.5 hover:bg-hover hover:text-ink"
          >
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
            className="mb-1.5 rounded-lg border border-line bg-panel p-2"
          >
            <input
              autoFocus
              value={newLabelName}
              onChange={(e) => setNewLabelName(e.target.value)}
              placeholder="输入标签名回车"
              className="selectable w-full bg-transparent text-xs outline-none"
            />
            <div className="mt-1.5 flex items-center gap-1.5">
              {labelColors.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setNewLabelColor(c)}
                  className={`h-3.5 w-3.5 rounded-full ${newLabelColor === c ? 'ring-2 ring-ink ring-offset-1 ring-offset-panel' : ''}`}
                  style={{ background: c }}
                />
              ))}
              <button type="button" onClick={() => setAddingLabel(false)} className="ml-auto text-muted hover:text-ink">
                <X size={12} />
              </button>
            </div>
          </form>
        )}
        <div className="space-y-0.5">
          {labels.map((l) => (
            <div
              key={l.id}
              className={`group flex items-center rounded-lg pr-1 ${!book && activeLabelId === l.id ? 'bg-accent-soft font-semibold' : 'hover:bg-hover'}`}
            >
              <button
                onClick={() => setActiveLabel(activeLabelId === l.id ? null : l.id)}
                className="no-press flex min-w-0 flex-1 items-center gap-2.5 px-3 py-1.5 text-left text-sm"
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: l.color }} />
                <span className="truncate">{l.name}</span>
              </button>
              <button
                onClick={() => void deleteLabel(l.id)}
                title="删除标签"
                className="hidden rounded p-1 text-muted hover:text-danger group-hover:block"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>

        <div className="mb-1 mt-5 px-3 text-xs text-muted">账号</div>
        <div className="space-y-0.5">
          {accounts.length > 1 && (
            <button
              onClick={() => setAccount(ALL_ACCOUNTS)}
              className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left ${accountId === ALL_ACCOUNTS ? 'bg-accent-soft' : 'hover:bg-hover'}`}
            >
              <Layers size={17} className="shrink-0" />
              <span title="统一收件箱" className="truncate">全部账号</span>
              <Count count={unreadOf(ALL_ACCOUNTS)} />
            </button>
          )}
          {accounts.map((a) => (
            <button
              key={a.id}
              onClick={() => setAccount(a.id)}
              className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left ${a.id === accountId ? 'bg-accent-soft' : 'hover:bg-hover'}`}
            >
              <div className="min-w-0">
                <div className="truncate">{a.name}</div>
                <div title={a.address} className="truncate text-xs text-muted">{a.address}</div>
              </div>
              <Count count={unreadOf(a.id)} />
            </button>
          ))}
          <button onClick={() => setAddAccount(true)} className="no-press flex w-full items-center gap-3 rounded-lg px-3 py-1.5 text-muted hover:bg-hover">
            <Plus size={17} /> 添加邮箱
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1">
        <button
          onClick={switchTheme}
          title={dark ? '切换到浅色' : '切换到深色'}
          aria-label="切换明暗主题"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-ink"
        >
          <span key={theme} className="theme-icon">{dark ? <Sun size={17} /> : <Moon size={17} />}</span>
        </button>
        <button
          onClick={() => setSettings(true)}
          className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-muted hover:bg-hover hover:text-ink"
        >
          <Settings size={17} className="shrink-0" />
          <span className="truncate">设置</span>
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation()
            toggleSidebar()
          }}
          title="收起导航栏（Ctrl+B）"
          aria-label="收起导航栏"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-ink"
        >
          <PanelLeftClose size={17} />
        </button>
      </div>
      </div>
      <SidebarScene />
    </aside>
  )
}
