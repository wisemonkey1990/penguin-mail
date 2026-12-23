import { FileText, Inbox, Layers, Menu, Moon, PenSquare, Plus, Send, Settings, ShieldAlert, Star, Sun, Trash2, Users } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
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

export function Avatar({ name, color, size = 36 }: { name: string; color: string; size?: number }) {
  return (
    <div
      className="flex shrink-0 items-center justify-center rounded-full font-semibold text-white"
      style={{ width: size, height: size, background: color, fontSize: size * 0.42 }}
    >
      {name.trim().slice(0, 1).toUpperCase() || '?'}
    </div>
  )
}

/** 头像右上角的未读数，dot 为 true 时（导航栏收起、图标很小）只显示红点；外圈与所在背景同色，把角标和头像隔开 */
function Unread({ count, on, dot, children }: { count: number; on: boolean; dot?: boolean; children: ReactNode }) {
  return (
    <span className="relative shrink-0">
      {children}
      {count > 0 && (
        <span
          aria-label={`${count} 封未读`}
          className={`unread-badge absolute rounded-full bg-danger ring-2 ${dot ? '-right-0.5 -top-0.5 h-2 w-2' : '-right-1.5 -top-1 flex h-[18px] min-w-[18px] items-center justify-center px-1 text-[11px] font-semibold leading-none tabular-nums text-white'} ${on ? 'ring-accent-soft' : 'ring-sidebar'}`}
        >
          {!dot && (count > 99 ? '99+' : count)}
        </span>
      )}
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
  const { accounts, accountId, folder, mails, deleting, setAccount, setFolder, openCompose, setAddAccount, setSettings } =
    useStore()
  const { theme, set, signatures } = useSettings()
  const hasTrash = useStore(selectHasTrash)
  const folders = hasTrash ? allFolders : allFolders.filter((f) => f.kind !== 'junk' && f.kind !== 'trash')
  const dark = theme === 'dark'
  const book = useContacts((s) => s.open)
  const openBook = () => useContacts.setState({ open: true })
  const unreadMails = mails.filter((m) => m.folder === 'inbox' && m.unread && !deleting.has(m.id))
  const unreadOf = (id: string) => (id === ALL_ACCOUNTS ? unreadMails : unreadMails.filter((m) => m.accountId === id)).length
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
      `relative flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${on ? 'bg-accent-soft text-accent' : 'hover:bg-hover'}`
    return (
      <aside style={{ width }} className="col-anim flex shrink-0 flex-col items-center gap-1 overflow-y-auto overflow-x-hidden transition-[width] duration-200 border-r border-line bg-sidebar py-3">
        <button onClick={toggleSidebar} title="展开导航栏（Ctrl+B）" aria-label="展开导航栏" className={btn(false)}>
          <Menu size={18} />
        </button>
        {accounts.length > 1 && (
          <button onClick={() => setAccount(ALL_ACCOUNTS)} title={tip('全部账号', ALL_ACCOUNTS)} aria-label="全部账号" className={btn(accountId === ALL_ACCOUNTS)}>
            <Unread dot count={unreadOf(ALL_ACCOUNTS)} on={accountId === ALL_ACCOUNTS}><Layers size={18} /></Unread>
          </button>
        )}
        {accounts.map((a) => (
          <button key={a.id} onClick={() => setAccount(a.id)} title={tip(a.address, a.id)} aria-label={a.address} className={btn(a.id === accountId)}>
            <Unread dot count={unreadOf(a.id)} on={a.id === accountId}><Avatar name={a.name} color={a.color} size={28} /></Unread>
          </button>
        ))}
        <button onClick={() => setAddAccount(true)} title="添加邮箱" aria-label="添加邮箱" className={btn(false)}>
          <Plus size={18} />
        </button>
        <button onClick={write} disabled={!sender} title="写邮件（C）" aria-label="写邮件" className="my-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent text-white hover:opacity-90 disabled:opacity-40">
          <PenSquare size={16} />
        </button>
        {folders.map(({ kind, label, icon: Icon }) => (
          <button key={kind} onClick={() => setFolder(kind)} title={label} aria-label={label} className={btn(!book && folder === kind)}>
            <span className={!book && folder === kind ? `nav-icon nav-${kind}` : undefined}><Icon size={18} /></span>
            {kind === 'inbox' && unread > 0 && <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent" />}
          </button>
        ))}
        <button onClick={openBook} title="通讯录" aria-label="通讯录" className={btn(book)}>
          <Users size={18} />
        </button>
        <div className="flex-1" />
        <button onClick={switchTheme} title={dark ? '切换到浅色' : '切换到深色'} aria-label="切换明暗主题" className={btn(false)}>
          <span key={theme} className="theme-icon">{dark ? <Sun size={17} /> : <Moon size={17} />}</span>
        </button>
        <button onClick={() => setSettings(true)} title="设置" aria-label="设置" className={btn(false)}>
          <Settings size={17} />
        </button>
      </aside>
    )
  }

  return (
    <aside style={{ width }} className="col-anim relative isolate flex shrink-0 overflow-hidden border-r border-line bg-sidebar transition-[width] duration-200">
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden whitespace-nowrap p-3">
      {/* 与收起状态下的按钮在同一位置 */}
      <button
        onClick={(e) => {
          e.stopPropagation()
          toggleSidebar()
        }}
        title="收起导航栏（Ctrl+B）"
        aria-label="收起导航栏"
        className="-ml-0.5 flex h-10 w-10 shrink-0 items-center justify-center self-start rounded-lg hover:bg-hover"
      >
        <Menu size={18} />
      </button>
      <div className="space-y-1">
        {accounts.length > 1 && (
          <button
            onClick={() => setAccount(ALL_ACCOUNTS)}
            className={`no-press flex w-full items-center gap-3 rounded-lg p-2 text-left ${
              accountId === ALL_ACCOUNTS ? 'bg-accent-soft' : 'hover:bg-hover'
            }`}
          >
            <Unread count={unreadOf(ALL_ACCOUNTS)} on={accountId === ALL_ACCOUNTS}>
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-white">
                <Layers size={18} />
              </div>
            </Unread>
            <div>
              <div className="font-semibold">全部账号</div>
              <div className="text-xs text-muted">统一收件箱</div>
            </div>
          </button>
        )}
        {accounts.map((a) => (
          <button
            key={a.id}
            onClick={() => setAccount(a.id)}
            className={`no-press flex w-full items-center gap-3 rounded-lg p-2 text-left ${
              a.id === accountId ? 'bg-accent-soft' : 'hover:bg-hover'
            }`}
          >
            <Unread count={unreadOf(a.id)} on={a.id === accountId}><Avatar name={a.name} color={a.color} /></Unread>
            <div className="min-w-0">
              <div className="font-semibold">{a.name}</div>
              <div className="truncate text-xs text-muted">{a.address}</div>
            </div>
          </button>
        ))}
        <button
          onClick={() => setAddAccount(true)}
          className="no-press flex w-full items-center gap-3 rounded-lg p-2 text-muted hover:bg-hover"
        >
          <Plus size={18} /> 添加邮箱
        </button>
      </div>

      <button
        onClick={write}
        disabled={!sender}
        className="flex items-center justify-center gap-2 rounded-lg bg-accent py-2.5 font-medium text-white hover:opacity-90 disabled:opacity-40"
      >
        <PenSquare size={16} /> 写邮件
      </button>

      <nav className="flex-1 space-y-0.5">
        {folders.map(({ kind, label, icon: Icon }) => (
          <button
            key={kind}
            onClick={() => setFolder(kind)}
            className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-2 ${
              !book && folder === kind ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'
            }`}
          >
            <span className={!book && folder === kind ? `nav-icon nav-${kind}` : undefined}><Icon size={18} /></span>
            <span className="flex-1 text-left">{label}</span>
            {kind === 'inbox' && unread > 0 && (
              <span className="rounded-full bg-accent px-2 text-xs leading-5 text-white"><Morph text={String(unread)} /></span>
            )}
          </button>
        ))}
        <button onClick={openBook} className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-2 ${book ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'}`}>
          <Users size={18} />
          <span className="flex-1 text-left">通讯录</span>
        </button>
      </nav>

      <div className="flex gap-1">
        <button
          onClick={switchTheme}
          title={dark ? '切换到浅色' : '切换到深色'}
          className="rounded-lg p-2 text-muted hover:bg-hover"
        >
          <span key={theme} className="theme-icon">{dark ? <Sun size={17} /> : <Moon size={17} />}</span>
        </button>
        <button onClick={() => setSettings(true)} className="flex flex-1 items-center gap-2 rounded-lg px-3 py-2 text-muted hover:bg-hover">
          <Settings size={17} /> 设置
        </button>
      </div>
      </div>
      <SidebarScene />
    </aside>
  )
}
