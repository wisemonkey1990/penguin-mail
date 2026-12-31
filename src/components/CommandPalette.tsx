import {
  AlarmClock,
  Clock,
  FileText,
  Filter,
  Inbox,
  Layers,
  Moon,
  Paperclip,
  PenSquare,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Star,
  Sun,
  Trash2,
  Users,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { summarizeMail } from '../ai'
import { buildCompose } from '../compose'
import { useContacts } from '../contacts'
import { usePresence } from '../presence'
import { playScene } from '../scene'
import { useSettings, useSettingsTab } from '../settings'
import { findMail, selectHasTrash, threadMails, useStore } from '../store'
import { ALL_ACCOUNTS, type FolderKind } from '../types'

type IconComp = ComponentType<{ size?: number }>

interface Command {
  id: string
  label: string
  hint?: string
  keywords: string
  icon: IconComp
  run: () => void
}

function CommandPaletteDialog({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  const accounts = useStore((s) => s.accounts)
  const accountId = useStore((s) => s.accountId)
  const hasTrash = useStore(selectHasTrash)
  const theme = useSettings((s) => s.theme)

  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [])

  const commands = useMemo<Command[]>(() => {
    const s = useStore.getState()
    const st = useSettings.getState()
    const sender = accounts.find((a) => a.id === accountId) ?? accounts[0]
    const dark = theme === 'dark'
    const list: Command[] = [
      {
        id: 'compose',
        label: '写新邮件',
        hint: 'C',
        keywords: 'compose write new xie 写邮件 新邮件',
        icon: PenSquare,
        run: () => sender && s.openCompose(buildCompose('new', sender, st.signatures[sender.id] ?? '')),
      },
      {
        id: 'sync',
        label: '立即同步全部账号',
        hint: 'F5',
        keywords: 'sync refresh 同步 刷新 收信',
        icon: RefreshCw,
        run: () => void s.sync(),
      },
      {
        id: 'ai-summary',
        label: 'AI 总结当前邮件 / 会话',
        keywords: 'ai summary zhaiyao 总结 摘要 待办',
        icon: Sparkles,
        run: () => {
          const picked = findMail(s, s.selectedId)
          if (!picked) return s.showToast('请先选择一封邮件')
          const list = st.threads ? threadMails(s, picked.id) : [picked]
          void summarizeMail(list[0] ?? picked, list)
        },
      },
      {
        id: 'outbox',
        label: '打开待发箱与定时发送',
        keywords: 'outbox schedule 定时 待发箱 队列',
        icon: Clock,
        run: () => s.setOutboxOpen(true),
      },
      {
        id: 'followups',
        label: '打开待跟进与等回复提醒',
        keywords: 'followup reminder waiting 跟进 提醒 等回复',
        icon: AlarmClock,
        run: () => s.setFollowUpsOpen(true),
      },
      {
        id: 'rules',
        label: '管理自动收件分拣规则',
        keywords: 'rules filter triage 规则 分拣 过滤 静音',
        icon: Filter,
        run: () => {
          useSettingsTab.setState({ tab: 'rules' })
          s.setSettings(true)
        },
      },
      {
        id: 'search-unread',
        label: '搜索所有未读邮件',
        hint: 'is:unread',
        keywords: 'unread search 未读 搜索',
        icon: Search,
        run: () => {
          useContacts.setState({ open: false })
          s.setQuery('is:unread')
        },
      },
      {
        id: 'search-att',
        label: '搜索带附件的邮件',
        hint: 'has:attachment',
        keywords: 'attachment file 附件 搜索',
        icon: Paperclip,
        run: () => {
          useContacts.setState({ open: false })
          s.setQuery('has:attachment')
        },
      },
      {
        id: 'search-star',
        label: '搜索所有星标邮件',
        hint: 'is:starred',
        keywords: 'starred star 星标 收藏',
        icon: Star,
        run: () => {
          useContacts.setState({ open: false })
          s.setQuery('is:starred')
        },
      },
    ]

    const folders: [FolderKind, string, IconComp, string][] = [
      ['inbox', '前往：收件箱', Inbox, 'inbox shoujian 收件箱'],
      ['starred', '前往：星标邮件', Star, 'starred xingbiao 星标'],
      ['drafts', '前往：草稿箱', FileText, 'drafts caogao 草稿'],
      ['sent', '前往：已发送', Send, 'sent yifasong 已发送'],
      ...(hasTrash
        ? ([
            ['junk', '前往：垃圾邮件', ShieldAlert, 'junk spam laji 垃圾'],
            ['trash', '前往：已删除', Trash2, 'trash deleted yishanchu 已删除 回收站'],
          ] as [FolderKind, string, IconComp, string][])
        : []),
    ]
    for (const [f, label, icon, kw] of folders) {
      list.push({ id: `folder-${f}`, label, keywords: kw, icon, run: () => s.setFolder(f) })
    }

    list.push({
      id: 'contacts',
      label: '打开通讯录',
      keywords: 'contacts addressbook 通讯录 联系人',
      icon: Users,
      run: () => useContacts.setState({ open: true }),
    })

    if (accounts.length > 1) {
      list.push({
        id: 'acct-all',
        label: '切换账号：全部账号（统一收件箱）',
        keywords: 'all unified 全部 统一',
        icon: Layers,
        run: () => s.setAccount(ALL_ACCOUNTS),
      })
    }
    for (const a of accounts) {
      list.push({
        id: `acct-${a.id}`,
        label: `切换账号：${a.name}`,
        hint: a.address,
        keywords: `account ${a.name} ${a.address} 账号`,
        icon: Layers,
        run: () => s.setAccount(a.id),
      })
    }

    list.push(
      {
        id: 'theme',
        label: dark ? '切换到浅色模式' : '切换到深色模式',
        keywords: 'theme dark light 深色 浅色 暗黑 主题',
        icon: dark ? Sun : Moon,
        run: () => {
          st.set({ theme: dark ? 'light' : 'dark' })
          playScene('theme')
        },
      },
      {
        id: 'settings',
        label: '打开设置',
        keywords: 'settings preferences 设置 偏好',
        icon: Settings,
        run: () => s.setSettings(true),
      },
    )
    return list
  }, [accounts, accountId, hasTrash, theme])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return commands
    return commands.filter((c) => c.label.toLowerCase().includes(q) || c.keywords.toLowerCase().includes(q) || c.hint?.toLowerCase().includes(q))
  }, [commands, query])

  const exec = (cmd: Command | undefined) => {
    if (!cmd) return
    onClose()
    cmd.run()
  }

  return (
    <div
      onClick={onClose}
      className={`fade fixed inset-0 z-30 flex items-start justify-center bg-black/45 px-4 pt-[14vh] backdrop-blur-sm ${closing ? 'closing' : ''}`}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="快捷命令"
        onClick={(e) => e.stopPropagation()}
        className="pop flex max-h-[60vh] w-[520px] max-w-full flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3 text-muted">
          <Search size={16} className="shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActive((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActive((i) => Math.max(i - 1, 0))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                exec(filtered[active])
              } else if (e.key === 'Escape') {
                e.preventDefault()
                onClose()
              }
            }}
            placeholder="输入命令、文件夹或账号名…"
            className="selectable min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-muted"
          />
          <kbd className="rounded bg-hover px-1.5 py-0.5 text-[11px]">Esc</kbd>
        </div>
        <div className="overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted">没有匹配的命令</div>
          ) : (
            filtered.map((c, i) => {
              const Icon = c.icon
              return (
                <button
                  key={c.id}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => exec(c)}
                  className={`no-press flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm ${
                    i === active ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'
                  }`}
                >
                  <span className="shrink-0 opacity-80"><Icon size={16} /></span>
                  <span className="min-w-0 flex-1 truncate">{c.label}</span>
                  {c.hint && <span className="shrink-0 text-xs text-muted">{c.hint}</span>}
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}

/** Ctrl+K 快捷命令面板：纯键盘秒切文件夹、账号、筛选与高频操作 */
export function CommandPalette() {
  const open = useStore((s) => s.paletteOpen)
  const setOpen = useStore((s) => s.setPaletteOpen)
  const presence = usePresence(open)
  if (!presence.mounted) return null
  return <CommandPaletteDialog closing={presence.closing} onClose={() => setOpen(false)} />
}
