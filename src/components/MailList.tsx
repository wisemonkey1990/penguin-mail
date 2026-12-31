import {
  Check,
  CheckCheck,
  CloudDownload,
  Forward,
  Inbox,
  Loader2,
  MailOpen,
  MailPlus,
  Paperclip,
  RefreshCw,
  Reply,
  ReplyAll,
  Search,
  ShieldAlert,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import * as api from '../api'
import { buildCompose, type ComposeMode } from '../compose'
import { useSettings } from '../settings'
import {
  deletesForever,
  expandRows,
  hydrateMail,
  rowMails,
  selectHasMore,
  selectVisible,
  threadMails,
  useStore,
  type Filter,
} from '../store'
import { ALL_ACCOUNTS, type Account, type FolderKind, type Mail } from '../types'
import { Morph } from './Morph'
import { EmptyScene } from './Scene'
import { Avatar } from './Sidebar'

const tabs: { key: Filter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'unread', label: '未读' },
  { key: 'read', label: '已读' },
]

const emptyText: Record<FolderKind, string> = {
  inbox: '收件箱空空如也',
  starred: '还没有星标邮件',
  drafts: '草稿箱是空的',
  sent: '还没有已发送的邮件',
  junk: '没有垃圾邮件',
  trash: '已删除里没有邮件',
}

/** 会话的参与者，按先后去重：“张三、我” */
function people(mails: Mail[], own: Set<string>) {
  const names = [...mails].reverse().map((m) => (m.folder === 'sent' || own.has(m.fromAddress.toLowerCase()) ? '我' : m.fromName))
  return [...new Set(names)].join('、')
}

/** 勾选邮件后代替筛选栏出现的批量操作 */
function BatchBar({ total }: { total: number }) {
  const checked = useStore((s) => s.checked)
  const mails = useStore((s) => s.mails)
  const searchResults = useStore((s) => s.searchResults)
  const accounts = useStore((s) => s.accounts)
  const clearChecked = useStore((s) => s.clearChecked)
  const checkAll = useStore((s) => s.checkAll)
  const setFlags = useStore((s) => s.setFlags)
  const move = useStore((s) => s.move)
  const remove = useStore((s) => s.remove)

  const { ids, picked } = useMemo(() => {
    const s = useStore.getState()
    const expanded = expandRows(s, [...checked])
    const want = new Set(expanded)
    const found: Mail[] = []
    for (const m of mails) if (want.has(m.id)) found.push(m)
    if (searchResults) {
      const seen = new Set(found.map((m) => m.id))
      for (const m of searchResults) if (want.has(m.id) && !seen.has(m.id)) found.push(m)
    }
    return { ids: expanded, picked: found }
  }, [checked, mails, searchResults])

  const anyUnread = picked.some((m) => m.unread)
  const allStarred = picked.length > 0 && picked.every((m) => m.starred)
  const all = checked.size >= total
  const every = (...f: FolderKind[]) => picked.length > 0 && picked.every((m) => f.includes(m.folder))
  const btn = 'rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink'
  const act = (label: string, icon: React.ReactNode, run: () => void, cls = btn) => (
    <button onClick={run} title={label} aria-label={label} className={cls}>
      {icon}
    </button>
  )
  return (
    <div role="toolbar" aria-label="批量操作" className="fade-in @container flex h-8 items-center gap-0.5 border-b border-line px-3">
      {act('取消选择（Esc）', <X size={16} />, clearChecked)}
      <span className="ml-1 hidden truncate text-sm font-medium tabular-nums @[260px]:inline"><Morph text={`已选 ${ids.length} 封`} /></span>
      <span className="ml-1 truncate text-sm font-medium tabular-nums @[260px]:hidden">{ids.length}</span>
      {!all && (
        <button onClick={checkAll} title="全选（Ctrl+A）" className="ml-1 shrink-0 rounded px-1.5 py-0.5 text-xs text-accent hover:bg-accent-soft">
          全选
        </button>
      )}
      <span className="flex-1" />
      {act(anyUnread ? '标为已读' : '标为未读（U）', anyUnread ? <MailOpen size={16} /> : <MailPlus size={16} />, () => setFlags(ids, 'seen', anyUnread))}
      {act(allStarred ? '取消星标' : '加星标', <Star size={16} fill={allStarred ? 'currentColor' : 'none'} />, () => setFlags(ids, 'flagged', !allStarred))}
      {every('inbox') && !picked.some((m) => accounts.find((a) => a.id === m.accountId)?.cloud) && act('移到垃圾邮件', <ShieldAlert size={16} />, () => move(ids, 'junk'))}
      {every('junk', 'trash') && act('移到收件箱', <Inbox size={16} />, () => move(ids, 'inbox'))}
      {act(picked.every((m) => deletesForever({ accounts }, m)) ? '永久删除（Delete）' : '删除（Delete）', <Trash2 size={16} />, () => remove(ids), 'rounded-lg p-1.5 text-muted hover:bg-danger/10 hover:text-danger')}
    </div>
  )
}

interface RowModel {
  kind: 'mail'
  key: string
  mail: Mail
  from: string
  threadLen: number
  isUnread: boolean
  isStarred: boolean
  isChecked: boolean
  isOpen: boolean
  isDeleting: boolean
  hasAttachments: boolean
  accountName: string
  accountColor: string
  riskVerdict?: 'suspicious' | 'dangerous'
  labelItems: api.LabelItem[]
}

interface DayModel {
  kind: 'day'
  key: string
  label: string
}

type FlatItem = DayModel | RowModel

/** 提取搜索框中的高亮关键词（排除 is:/has:/folder: 这类元操作符，保留 from:/subject: 的值与自由词） */
function extractHighlightTerms(query: string): string[] {
  const out: string[] = []
  for (const raw of query.trim().split(/\s+/)) {
    if (!raw) continue
    const idx = raw.indexOf(':')
    if (idx > 0) {
      const k = raw.slice(0, idx).toLowerCase()
      const v = raw.slice(idx + 1).replace(/^"|"$/g, '')
      if (['from', 'to', 'subject', '发件人', '收件人', '主题'].includes(k) && v) out.push(v)
      continue
    }
    const clean = raw.replace(/^"|"$/g, '')
    if (clean) out.push(clean)
  }
  return out
}

function Highlight({ text, regex }: { text: string; regex: RegExp | null }) {
  if (!regex || !text) return text
  const parts = text.split(regex)
  if (parts.length === 1) return text
  return (
    <>
      {parts.map((part, i) =>
        i % 2 ? (
          <mark key={i} className="rounded bg-accent-soft px-0.5 text-accent">
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </>
  )
}

interface MailRowProps {
  item: RowModel
  avatars: boolean
  picking: boolean
  showAccount: boolean
  contextActive: boolean
  highlightRe: RegExp | null
  onSelect: (id: string) => void
  onCheck: (id: string, range: boolean) => void
  onFocus: () => void
  onStar: (id: string) => void
  onContext: (e: React.MouseEvent, item: RowModel) => void
}

const MailRow = memo(function MailRow({
  item,
  avatars,
  picking,
  showAccount,
  contextActive,
  highlightRe,
  onSelect,
  onCheck,
  onFocus,
  onStar,
  onContext,
}: MailRowProps) {
  const {
    mail: m,
    from,
    threadLen,
    isUnread,
    isStarred,
    isChecked,
    isOpen,
    isDeleting,
    hasAttachments,
    accountName,
    accountColor,
    riskVerdict,
    labelItems,
  } = item
  const check = (
    <span
      className={`absolute flex items-center justify-center border-2 transition-shadow ${avatars ? '-inset-px rounded-full' : 'h-4 w-4 rounded'} ${
        isChecked ? 'border-primary bg-primary text-on-primary' : `border-muted/60 bg-panel text-transparent ${picking ? '' : 'pick-idle'}`
      }`}
    >
      <Check size={avatars ? 18 : 12} strokeWidth={3} />
    </span>
  )
  return (
    <div inert={isDeleting} className={`row-exit px-1.5 py-0.5 ${isDeleting ? 'gone !py-0' : ''}`}>
      <div className="min-h-0 overflow-hidden">
        <div
          onClick={(e) => {
            if (e.ctrlKey || e.shiftKey) onCheck(m.id, e.shiftKey)
            else onSelect(m.id)
          }}
          onDoubleClick={(e) => !e.ctrlKey && !e.shiftKey && onFocus()}
          onContextMenu={(e) => onContext(e, item)}
          className={`group flex cursor-pointer items-center rounded-lg pr-3 transition-colors ${avatars ? 'gap-2.5 pl-2.5' : 'gap-1.5 pl-1.5'} ${
            isOpen || isChecked ? 'bg-accent-soft' : 'hover:bg-hover'
          } ${contextActive ? 'ring-1 ring-inset ring-accent' : isChecked ? 'ring-1 ring-inset ring-accent/40' : ''}`}
          style={{ paddingBlock: 'var(--row-pad)' }}
        >
          <button
            role="checkbox"
            aria-checked={isChecked}
            aria-label={`选择 ${m.subject}`}
            title={isChecked ? '取消勾选' : '勾选邮件'}
            onClick={(e) => {
              e.stopPropagation()
              onCheck(m.id, e.shiftKey)
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={`pick relative flex shrink-0 items-center justify-center transition-shadow ${
              avatars ? 'h-9 w-9 rounded-full hover:ring-2 hover:ring-accent/50' : 'h-6 w-5 self-start rounded'
            }`}
          >
            {avatars ? <Avatar name={m.fromName} /> : isUnread && !picking && <span className="h-2 w-2 rounded-full bg-unread group-hover:invisible" />}
            {check}
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {isUnread && avatars && <span className="h-2 w-2 shrink-0 rounded-full bg-unread" />}
              <span title={from} className={`truncate ${isUnread ? 'font-bold' : ''}`}>
                <Highlight text={from} regex={highlightRe} />
              </span>
              {threadLen > 1 && (
                <span title={`${threadLen} 封往来邮件`} className="shrink-0 rounded bg-hover px-1.5 text-xs tabular-nums text-muted">
                  {threadLen}
                </span>
              )}
              {riskVerdict && (
                <span
                  title={riskVerdict === 'dangerous' ? '高风险钓鱼警告' : '存在安全风险'}
                  className={`shrink-0 ${riskVerdict === 'dangerous' ? 'text-danger' : 'text-amber-500'}`}
                >
                  <ShieldAlert size={13} />
                </span>
              )}
              <span className="flex-1" />
              <span className="shrink-0 text-xs tabular-nums text-muted">{m.time}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <div title={m.subject} className={`min-w-0 flex-1 truncate ${isUnread ? 'font-semibold' : 'text-muted'}`}>
                <Highlight text={m.subject} regex={highlightRe} />
              </div>
              {labelItems.length > 0 && (
                <span className="flex shrink-0 items-center gap-1">
                  {labelItems.slice(0, 2).map((l) => (
                    <span
                      key={l.id}
                      title={l.name}
                      className="inline-flex max-w-14 items-center gap-1 truncate rounded-full bg-hover px-1.5 py-0.5 text-[10px] font-medium text-ink/80"
                    >
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: l.color }} />
                      <span className="truncate">{l.name}</span>
                    </span>
                  ))}
                </span>
              )}
              {showAccount && accountName && (
                <span title={accountName} className="inline-flex max-w-20 shrink-0 items-center gap-1 truncate rounded-full bg-hover/80 px-1.5 py-0.5 text-[10px] text-muted">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: accountColor }} />
                  <span className="truncate">{accountName}</span>
                </span>
              )}
              {hasAttachments && <Paperclip size={12} className="shrink-0 text-muted" />}
              <button
                aria-label={isStarred ? '取消星标' : '加星标'}
                onClick={(e) => {
                  e.stopPropagation()
                  onStar(m.id)
                }}
                className={`shrink-0 ${isStarred ? 'text-amber-400' : 'hidden text-muted group-hover:block'}`}
              >
                <Star size={14} fill={isStarred ? 'currentColor' : 'none'} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
})

interface ContextMenuState {
  x: number
  y: number
  item: RowModel
}

const dayBounds = () => {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dayMs = 86_400_000
  return { today, yesterday: today - dayMs, weekStart: today - ((now.getDay() + 6) % 7) * dayMs }
}

/** 虚拟滚动：只渲染可视窗口 ±8 项，列表加载 5000 封邮件也保持恒定 20+ DOM 节点 */
const OVERSCAN = 8
const DAY_HEIGHT = 28

export function MailList({ width }: { width: number }) {
  const threadsOn = useSettings((v) => v.threads)
  const avatars = useSettings((v) => v.avatars)
  const density = useSettings((v) => v.density)
  const fontSize = useSettings((v) => v.fontSize)

  const visible = useStore(useShallow(selectVisible))
  const more = useStore(selectHasMore)
  const accounts = useStore((s) => s.accounts)
  const accountId = useStore((s) => s.accountId)
  const folder = useStore((s) => s.folder)
  const labels = useStore((s) => s.labels)
  const activeLabelId = useStore((s) => s.activeLabelId)
  const setActiveLabel = useStore((s) => s.setActiveLabel)
  const toggleMailLabel = useStore((s) => s.toggleMailLabel)
  const filter = useStore((s) => s.filter)
  const query = useStore((s) => s.query)
  const onlyAttachments = useStore((s) => s.onlyAttachments)
  const selectedId = useStore((s) => s.selectedId)
  const deleting = useStore((s) => s.deleting)
  const checked = useStore((s) => s.checked)
  const syncing = useStore((s) => s.syncing)
  const lastSync = useStore((s) => s.lastSync)
  const loadingMore = useStore((s) => s.loadingMore)
  const serverSearching = useStore((s) => s.serverSearching)
  const sync = useStore((s) => s.sync)
  const loadMore = useStore((s) => s.loadMore)
  const searchOnServer = useStore((s) => s.searchOnServer)
  const setFilter = useStore((s) => s.setFilter)
  const setQuery = useStore((s) => s.setQuery)
  const setOnlyAttachments = useStore((s) => s.setOnlyAttachments)
  const setFlags = useStore((s) => s.setFlags)
  const select = useStore((s) => s.select)
  const check = useStore((s) => s.check)
  const setFocused = useStore((s) => s.setFocused)
  const toggleStar = useStore((s) => s.toggleStar)
  const move = useStore((s) => s.move)
  const remove = useStore((s) => s.remove)

  const searching = query.trim() !== ''
  const picking = checked.size > 0
  const showAccount = accountId === ALL_ACCOUNTS || searching
  const hasImapAccount = accounts.some((a) => !a.cloud && (accountId === ALL_ACCOUNTS || a.id === accountId))

  const highlightRe = useMemo(() => {
    const terms = extractHighlightTerms(query)
    if (!terms.length) return null
    const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return new RegExp(`(${escaped.join('|')})`, 'gi')
  }, [query])

  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ top: 0, height: 700 })
  const [bounds] = useState(dayBounds)

  // 按字号与密度估算单行高度（固定高度区间，零 layout thrashing）
  const rowHeight = useMemo(() => {
    const pad = density === 'compact' ? 16 : 28
    const lineH = Math.round(fontSize * 1.45)
    return Math.max(avatars ? 36 : 0, lineH * 2) + pad
  }, [density, fontSize, avatars])

  // 一次 useMemo 预计算全量扁平视图模型（含日期分组头），彻底消除 render 内变量突变和 O(N^2) 查询
  const { items, shownCount, unreadIds } = useMemo(() => {
    const s = useStore.getState()
    const acctMap = new Map<string, Account>(accounts.map((a) => [a.id, a]))
    const labelMap = new Map<string, api.LabelItem>(labels.map((l) => [l.id, l]))
    const own = new Set(accounts.map((a) => a.address.toLowerCase()))
    const dayOf = (ts: number) =>
      ts >= bounds.today ? '今天' : ts >= bounds.yesterday ? '昨天' : ts >= bounds.weekStart ? '本周' : '更早'

    const flat: FlatItem[] = []
    const unread: string[] = []
    let lastDay = ''
    let activeCount = 0

    for (const m of visible) {
      const isDeleting = deleting.has(m.id)
      const row = rowMails(s, m.id)
      const thread = threadMails(s, m.id)
      if (!isDeleting) {
        activeCount++
        const d = dayOf(m.ts)
        if (d !== lastDay) {
          lastDay = d
          flat.push({ kind: 'day', key: `day-${d}-${m.id}`, label: d })
        }
        for (const r of row) if (r.unread && !deleting.has(r.id)) unread.push(r.id)
      }
      const acct = acctMap.get(m.accountId)
      const verdict = row.some((x) => x.security?.verdict === 'dangerous')
        ? 'dangerous'
        : row.some((x) => x.security?.verdict === 'suspicious')
          ? 'suspicious'
          : undefined
      const labelItems = (m.labels ?? []).map((id) => labelMap.get(id)).filter((x): x is api.LabelItem => !!x)
      flat.push({
        kind: 'mail',
        key: m.id,
        mail: m,
        from: thread.length > 1 ? people(thread, own) : m.fromName,
        threadLen: thread.length,
        isUnread: row.some((x) => x.unread),
        isStarred: row.some((x) => x.starred),
        isChecked: row.some((x) => checked.has(x.id)),
        isOpen: row.some((x) => x.id === selectedId),
        isDeleting,
        hasAttachments: thread.some((x) => x.attachments.length > 0),
        accountName: acct?.name ?? '',
        accountColor: acct?.color ?? '#1e6fff',
        riskVerdict: verdict,
        labelItems,
      })
    }
    return { items: flat, shownCount: activeCount, unreadIds: unread }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, accounts, labels, deleting, checked, selectedId, threadsOn, bounds])

  // 预计算每一项的累计偏移量（O(N) 一次扫描，滚动时二分查找 O(log N)）
  const { offsets, totalHeight } = useMemo(() => {
    const arr = new Float64Array(items.length + 1)
    let y = 0
    for (let i = 0; i < items.length; i++) {
      arr[i] = y
      const it = items[i]
      y += it.kind === 'day' ? DAY_HEIGHT : it.isDeleting ? 0 : rowHeight
    }
    arr[items.length] = y
    return { offsets: arr, totalHeight: y }
  }, [items, rowHeight])

  // 监测可视容器高度
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const update = () => setViewport((v) => (v.height === el.clientHeight ? v : { ...v, height: el.clientHeight }))
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 滚动时关闭右键菜单
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  // 当列表较少（≤120）时保留全部 DOM 以让 .row-exit 高度动画绝对平滑；超过 120 项自动启用虚拟窗口
  const virtualized = items.length > 120
  const { startIdx, endIdx, padTop, padBottom } = useMemo(() => {
    if (!virtualized) return { startIdx: 0, endIdx: items.length, padTop: 0, padBottom: 0 }
    const findIndex = (targetY: number) => {
      let lo = 0
      let hi = items.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (offsets[mid + 1] <= targetY) lo = mid + 1
        else hi = mid
      }
      return lo
    }
    const start = Math.max(0, findIndex(viewport.top) - OVERSCAN)
    const end = Math.min(items.length, findIndex(viewport.top + viewport.height) + 1 + OVERSCAN)
    return {
      startIdx: start,
      endIdx: end,
      padTop: offsets[start],
      padBottom: Math.max(0, totalHeight - offsets[end]),
    }
  }, [virtualized, items.length, offsets, totalHeight, viewport.top, viewport.height])

  const handleFocus = useCallback(() => setFocused(true), [setFocused])
  const handleContext = useCallback((e: React.MouseEvent, item: RowModel) => {
    e.preventDefault()
    const menuW = 188
    const menuH = 260
    const x = Math.min(e.clientX, window.innerWidth - menuW - 8)
    const y = Math.min(e.clientY, window.innerHeight - menuH - 8)
    setMenu({ x: Math.max(8, x), y: Math.max(8, y), item })
  }, [])

  const composeFromMenu = async (mode: ComposeMode, m: Mail) => {
    setMenu(null)
    const s = useStore.getState()
    const account = s.accounts.find((a) => a.id === m.accountId) ?? s.accounts[0]
    if (!account) return
    await s.ensureBodies([m])
    const full = hydrateMail(useStore.getState(), m)
    s.openCompose(buildCompose(mode, account, useSettings.getState().signatures[account.id] ?? '', full))
  }

  return (
    <section style={{ width }} className="flex shrink-0 flex-col border-r border-line bg-panel">
      <div className="flex items-center gap-1 p-3">
        <button
          onClick={() => void sync()}
          title={lastSync ? `上次同步 ${lastSync}（F5 刷新）` : '立即同步（F5）'}
          className="rounded-lg p-2 text-muted hover:bg-hover"
        >
          <RefreshCw size={16} className={syncing ? 'animate-spin' : ''} />
        </button>
        <label
          title="支持操作符：from:发件人 subject:主题 is:unread is:starred has:attachment folder:sent"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-hover px-3 py-2 text-muted"
        >
          <Search size={16} className="shrink-0" />
          <input
            id="search-box"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索邮件（/），支持 from: is:unread"
            className="selectable w-full min-w-0 bg-transparent text-ink outline-none placeholder:text-muted"
          />
          {query && (
            <button onClick={() => setQuery('')} aria-label="清空搜索" className="shrink-0 rounded p-0.5 hover:bg-panel hover:text-ink">
              <X size={14} />
            </button>
          )}
        </label>
      </div>

      {picking ? <BatchBar total={shownCount} /> : (
        <div className="flex h-8 items-center gap-4 whitespace-nowrap border-b border-line px-4">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setFilter(t.key)}
              className={`h-8 border-b-2 ${
                filter === t.key ? 'border-accent font-medium text-accent' : 'border-transparent text-muted'
              }`}
            >
              {t.label}
            </button>
          ))}
          {unreadIds.length > 0 && (
            <button
              onClick={() => setFlags(unreadIds, 'seen', true)}
              title={`把当前列表的 ${unreadIds.length} 封未读标为已读`}
              aria-label="全部标为已读"
              className="ml-auto rounded-lg p-1 text-muted hover:bg-hover hover:text-ink"
            >
              <CheckCheck size={16} />
            </button>
          )}
          <button
            onClick={() => setOnlyAttachments(!onlyAttachments)}
            className={`${unreadIds.length ? '-ml-2' : 'ml-auto'} flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${
              onlyAttachments ? 'bg-primary text-on-primary' : 'bg-hover text-muted'
            }`}
          >
            <Paperclip size={11} /> 有附件
          </button>
        </div>
      )}

      {activeLabelId && (() => {
        const curLabel = labels.find((l) => l.id === activeLabelId)
        return curLabel ? (
          <div className="flex items-center gap-2 border-b border-line bg-accent-soft/40 px-4 py-1.5 text-xs">
            <span className="h-2 w-2 rounded-full" style={{ background: curLabel.color }} />
            <span className="font-medium">标签：{curLabel.name}</span>
            <span className="text-muted">（{shownCount} 封）</span>
            <button onClick={() => setActiveLabel(null)} className="ml-auto rounded px-1.5 py-0.5 text-muted hover:bg-hover hover:text-ink">
              清除筛选
            </button>
          </div>
        ) : null
      })()}

      {searching && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-4 py-1.5 text-xs text-muted">
          <span className="min-w-0 flex-1 truncate">搜索“{query}”：{shownCount} 个结果</span>
          {api.isTauri && hasImapAccount && (
            <button
              onClick={() => void searchOnServer()}
              disabled={serverSearching}
              className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-accent hover:bg-accent-soft disabled:opacity-50"
            >
              {serverSearching ? <Loader2 size={12} className="animate-spin" /> : <CloudDownload size={12} />}
              {serverSearching ? '正在服务器搜索…' : '在服务器搜更早邮件'}
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          if (menu) setMenu(null)
          if (virtualized) setViewport((v) => ({ ...v, top: e.currentTarget.scrollTop }))
        }}
        className="flex-1 overflow-y-auto"
      >
        {shownCount === 0 && syncing && (
          <div>
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="flex animate-pulse gap-3 border-b border-line px-4 py-3">
                <div className="h-9 w-9 rounded-full bg-hover" />
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-1/3 rounded bg-hover" />
                  <div className="h-3 w-2/3 rounded bg-hover" />
                  <div className="h-3 w-full rounded bg-hover" />
                </div>
              </div>
            ))}
          </div>
        )}
        {shownCount === 0 && !syncing && (
          <div className="mt-20 px-4 text-center text-muted">
            <EmptyScene />
            <div className="mt-3 font-medium text-ink">{searching ? '没有找到匹配的邮件' : emptyText[folder]}</div>
          </div>
        )}
        {padTop > 0 && <div style={{ height: padTop }} aria-hidden="true" />}
        {items.slice(startIdx, endIdx).map((it) =>
          it.kind === 'day' ? (
            <div key={it.key} className="day px-4 pb-1 pt-3 text-xs text-muted">
              {it.label}
            </div>
          ) : (
            <MailRow
              key={it.key}
              item={it}
              avatars={avatars}
              picking={picking}
              showAccount={showAccount}
              contextActive={menu?.item.key === it.key}
              highlightRe={highlightRe}
              onSelect={select}
              onCheck={check}
              onFocus={handleFocus}
              onStar={toggleStar}
              onContext={handleContext}
            />
          ),
        )}
        {padBottom > 0 && <div style={{ height: padBottom }} aria-hidden="true" />}
        {more && !searching && shownCount > 0 && (
          <button
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="no-press flex w-full items-center justify-center gap-2 py-4 text-sm text-accent hover:bg-hover disabled:text-muted"
          >
            {loadingMore ? <><Loader2 size={14} className="animate-spin" /> 正在加载…</> : '加载更早的邮件'}
          </button>
        )}
      </div>

      {menu && (
        <div
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
          className="float-in fixed z-30 w-44 rounded-xl border border-line bg-panel p-1 text-sm shadow-xl"
        >
          {menu.item.mail.folder !== 'drafts' && (
            <>
              <button onClick={() => void composeFromMenu('reply', menu.item.mail)} className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover">
                <Reply size={15} className="text-muted" /> 回复
              </button>
              <button onClick={() => void composeFromMenu('replyAll', menu.item.mail)} className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover">
                <ReplyAll size={15} className="text-muted" /> 全部回复
              </button>
              <button onClick={() => void composeFromMenu('forward', menu.item.mail)} className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover">
                <Forward size={15} className="text-muted" /> 转发
              </button>
              <div className="my-1 border-t border-line" />
            </>
          )}
          <button
            onClick={() => {
              const s = useStore.getState()
              setFlags(expandRows(s, [menu.item.mail.id]), 'seen', menu.item.isUnread)
              setMenu(null)
            }}
            className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
          >
            {menu.item.isUnread ? <MailOpen size={15} className="text-muted" /> : <MailPlus size={15} className="text-muted" />}
            {menu.item.isUnread ? '标为已读' : '标为未读'}
          </button>
          <button
            onClick={() => {
              toggleStar(menu.item.mail.id)
              setMenu(null)
            }}
            className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
          >
            <Star size={15} className="text-muted" fill={menu.item.isStarred ? 'currentColor' : 'none'} />
            {menu.item.isStarred ? '取消星标' : '加星标'}
          </button>
          {menu.item.mail.folder === 'inbox' && !accounts.find((a) => a.id === menu.item.mail.accountId)?.cloud && (
            <button
              onClick={() => {
                move(menu.item.mail.id, 'junk')
                setMenu(null)
              }}
              className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              <ShieldAlert size={15} className="text-muted" /> 移到垃圾邮件
            </button>
          )}
          {(menu.item.mail.folder === 'junk' || menu.item.mail.folder === 'trash') && (
            <button
              onClick={() => {
                move(menu.item.mail.id, 'inbox')
                setMenu(null)
              }}
              className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
            >
              <Inbox size={15} className="text-muted" /> 移到收件箱
            </button>
          )}
          {labels.length > 0 && (
            <>
              <div className="my-1 border-t border-line" />
              <div className="px-2.5 py-1 text-[11px] text-muted">标签</div>
              {labels.map((l) => {
                const on = menu.item.mail.labels?.includes(l.id) ?? false
                return (
                  <button
                    key={l.id}
                    onClick={() => {
                      void toggleMailLabel(menu.item.mail, l.id)
                      setMenu(null)
                    }}
                    className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1 text-left text-xs hover:bg-hover"
                  >
                    <span className="flex h-3.5 w-3.5 items-center justify-center">
                      {on ? <Check size={12} className="text-accent" /> : <span className="h-2 w-2 rounded-full" style={{ background: l.color }} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{l.name}</span>
                  </button>
                )
              })}
            </>
          )}
          <div className="my-1 border-t border-line" />
          <button
            onClick={() => {
              remove(menu.item.mail.id)
              setMenu(null)
            }}
            className="no-press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-danger hover:bg-danger/10"
          >
            <Trash2 size={15} /> {deletesForever({ accounts }, menu.item.mail) ? '永久删除' : '删除'}
          </button>
        </div>
      )}
    </section>
  )
}
