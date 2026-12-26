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
  ShieldAlert,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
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

const folderName: Record<FolderKind, string> = {
  inbox: '收件箱',
  starred: '星标邮件',
  drafts: '草稿箱',
  sent: '已发送',
  junk: '垃圾邮件',
  trash: '已删除',
}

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
  const act = (label: string, icon: React.ReactNode, run: () => void, cls = '') => (
    <button onClick={run} title={label} aria-label={label} className={`flat ${cls}`}>
      {icon}
    </button>
  )
  return (
    <div role="toolbar" aria-label="批量操作" className="raise fade-in @container mx-0.5 mb-[15px] flex h-9 flex-none items-center gap-0.5 rounded-full px-2">
      {act('取消选择（Esc）', <X size={16} />, clearChecked)}
      <span className="ml-1 hidden truncate text-[13px] font-medium tabular-nums @[260px]:inline"><Morph text={`已选 ${ids.length} 封`} /></span>
      <span className="ml-1 truncate text-[13px] font-medium tabular-nums @[260px]:hidden">{ids.length}</span>
      {!all && (
        <button onClick={checkAll} title="全选（Ctrl+A）" className="ml-1 shrink-0 rounded-lg px-1.5 py-0.5 text-xs font-medium text-accent hover:bg-hover">
          全选
        </button>
      )}
      <span className="flex-1" />
      {act(anyUnread ? '标为已读' : '标为未读（U）', anyUnread ? <MailOpen size={16} /> : <MailPlus size={16} />, () => setFlags(ids, 'seen', anyUnread))}
      {act(allStarred ? '取消星标' : '加星标', <Star size={16} fill={allStarred ? 'currentColor' : 'none'} />, () => setFlags(ids, 'flagged', !allStarred))}
      {every('inbox') && !picked.some((m) => accounts.find((a) => a.id === m.accountId)?.cloud) && act('移到垃圾邮件', <ShieldAlert size={16} />, () => move(ids, 'junk'))}
      {every('junk', 'trash') && act('移到收件箱', <Inbox size={16} />, () => move(ids, 'inbox'))}
      {act(picked.every((m) => deletesForever({ accounts }, m)) ? '永久删除（Delete）' : '删除（Delete）', <Trash2 size={16} />, () => remove(ids), 'warn')}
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
          <mark key={i} className="rounded bg-[color-mix(in_oklab,var(--acc)_30%,transparent)] text-inherit">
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
  height: number
  compact: boolean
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
  height,
  compact,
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
    <span className={`tick ${isChecked ? 'yes' : picking ? '' : 'pick-idle'}`}>
      <Check size={avatars ? 17 : 11} strokeWidth={3.2} />
    </span>
  )
  const state = `${avatars ? 'pic' : ''} ${isUnread ? 'unread' : ''} ${isOpen ? 'on' : ''} ${isChecked ? 'picked' : ''} ${contextActive ? 'menu-open' : ''}`
  return (
    <div inert={isDeleting} className={`row-exit ${isDeleting ? 'gone' : ''}`}>
      <div className="min-h-0 overflow-hidden">
        <div
          onClick={(e) => {
            if (e.ctrlKey || e.shiftKey) onCheck(m.id, e.shiftKey)
            else onSelect(m.id)
          }}
          onDoubleClick={(e) => !e.ctrlKey && !e.shiftKey && onFocus()}
          onContextMenu={(e) => onContext(e, item)}
          className={`row group cursor-pointer ${state}`}
          style={{ height }}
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
            className="pick"
          >
            {avatars ? <Avatar name={m.fromName} /> : isUnread && !picking && <span className="dot" />}
            {check}
          </button>
          <div className="min-w-0 flex-1">
            <div className="l1">
              {isUnread && avatars && <span className="dot" />}
              <span title={from} className="truncate">
                <Highlight text={from} regex={highlightRe} />
              </span>
              {threadLen > 1 && <span title={`${threadLen} 封往来邮件`} className="cnt">{threadLen}</span>}
              {riskVerdict && (
                <span title={riskVerdict === 'dangerous' ? '高风险钓鱼警告' : '存在安全风险'} className={`shrink-0 ${riskVerdict === 'dangerous' ? 'text-danger' : 'text-accent'}`}>
                  <ShieldAlert size={13} />
                </span>
              )}
              <time className="mo">{m.time}</time>
            </div>
            <div className="l2">
              <div title={m.subject} className="min-w-0 flex-1 truncate">
                <Highlight text={m.subject} regex={highlightRe} />
              </div>
              {labelItems.slice(0, 2).map((l) => (
                <span key={l.id} title={l.name} className="tag">
                  <span className="bead !h-1.5 !w-1.5" style={{ background: l.color }} />
                  <span className="truncate">{l.name}</span>
                </span>
              ))}
              {showAccount && accountName && (
                <span title={accountName} className="tag">
                  <span className="bead !h-1.5 !w-1.5" style={{ background: accountColor }} />
                  <span className="truncate">{accountName}</span>
                </span>
              )}
              {hasAttachments && <Paperclip size={13} className="shrink-0 text-muted" />}
              <button
                aria-label={isStarred ? '取消星标' : '加星标'}
                onClick={(e) => {
                  e.stopPropagation()
                  onStar(m.id)
                }}
                className={`shrink-0 ${isStarred ? 'starred text-primary' : 'hidden text-muted group-hover:block'}`}
              >
                <Star size={13} fill={isStarred ? 'currentColor' : 'none'} />
              </button>
            </div>
            {!compact && (
              <div className="l3 truncate">
                <Highlight text={m.preview || ' '} regex={highlightRe} />
              </div>
            )}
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
const DAY_HEIGHT = 34

/**
 * 打开的那封邮件底下的“键”。换一封时滑过去；列表自己变了（新邮件、筛选）就直接就位，不乱飞
 */
function SlidingCard({ y, height, id }: { y: number | undefined; height: number; id: string | null }) {
  const ref = useRef<HTMLElement>(null)
  const last = useRef<{ id: string | null; y: number }>({ id: null, y: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || y === undefined) {
      last.current.id = null
      return
    }
    const from = last.current
    const slide = from.id !== null && from.id !== id && Math.abs(y - from.y) < 900
    el.style.transition = slide ? '' : 'none'
    el.style.transform = `translateY(${y}px)`
    el.style.height = `${height}px`
    last.current = { id, y }
  }, [y, height, id])
  return <i ref={ref} hidden={y === undefined} aria-hidden="true" className="card" />
}

export function MailList({ width }: { width: number }) {
  const threadsOn = useSettings((v) => v.threads)
  const avatars = useSettings((v) => v.avatars)
  const compact = useSettings((v) => v.density === 'compact')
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
  const mails = useStore((s) => s.mails)
  const loadingMore = useStore((s) => s.loadingMore)
  const serverSearching = useStore((s) => s.serverSearching)
  const sync = useStore((s) => s.sync)
  const loadMore = useStore((s) => s.loadMore)
  const searchOnServer = useStore((s) => s.searchOnServer)
  const setFilter = useStore((s) => s.setFilter)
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
    const k = fontSize / 14
    return compact ? Math.round(41 * k) + 16 : Math.round(59 * k) + 27
  }, [compact, fontSize])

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

  const openAt = useMemo(() => {
    const i = items.findIndex((it) => it.kind === 'mail' && it.isOpen && !it.isDeleting)
    return i < 0 ? undefined : offsets[i]
  }, [items, offsets])

  // 顶上的大数字：收件箱里是未读数，别处是封数
  const label = labels.find((l) => l.id === activeLabelId)
  const inbox = folder === 'inbox' && !searching && !label
  const unreadTotal = useMemo(
    () => mails.filter((m) => m.folder === 'inbox' && m.unread && !deleting.has(m.id) && (accountId === ALL_ACCOUNTS || m.accountId === accountId)).length,
    [mails, deleting, accountId],
  )
  const total = inbox ? unreadTotal : shownCount
  const big = total > 999 ? '999+' : `${total}${!inbox && !searching && more ? '+' : ''}`
  const unit = searching ? '个结果' : inbox ? '封未读' : '封邮件'
  const place = searching ? '搜索' : label ? label.name : folderName[folder]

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
    setMenu({ x: e.clientX, y: e.clientY, item })
  }, [])
  // 量出菜单实际大小再定位，标签多时也不会伸出窗口
  const menuRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el || !menu) return
    el.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - el.offsetWidth - 10))}px`
    el.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - el.offsetHeight - 10))}px`
  }, [menu])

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
    <section style={{ width }} className="list">
      <div className="lh">
        <div key={big} data-len={big.length} className="num">{big}</div>
        <div className="ti">
          <b>{unit}</b>
          <span title={place}>{place}</span>
        </div>
        <div className="cap">
          <button onClick={() => void sync()} title={lastSync ? `上次同步 ${lastSync}（F5 刷新）` : '立即同步（F5）'} aria-label="立即同步">
            <RefreshCw size={15} className={syncing ? 'animate-spin' : ''} />
          </button>
          <button onClick={() => setOnlyAttachments(!onlyAttachments)} title={onlyAttachments ? '显示全部邮件' : '只看有附件的'} aria-label="有附件" aria-pressed={onlyAttachments} data-on={onlyAttachments}>
            <Paperclip size={15} />
          </button>
          <button
            onClick={() => setFlags(unreadIds, 'seen', true)}
            disabled={!unreadIds.length}
            title={unreadIds.length ? `把当前列表的 ${unreadIds.length} 封未读标为已读` : '当前列表没有未读'}
            aria-label="全部标为已读"
          >
            <CheckCheck size={16} />
          </button>
        </div>
      </div>

      {picking ? <BatchBar total={shownCount} /> : (
        <div role="group" aria-label="筛选" className="seg mx-0.5 mb-[15px]" style={{ '--n': tabs.length, '--i': tabs.findIndex((t) => t.key === filter) } as CSSProperties}>
          <i aria-hidden="true" />
          {tabs.map((t) => (
            <button key={t.key} onClick={() => setFilter(t.key)} aria-pressed={filter === t.key}>
              {t.label}
            </button>
          ))}
        </div>
      )}

      {label && !searching && (
        <div className="-mt-1 mb-2.5 flex flex-none items-center gap-2 px-3.5 text-xs text-muted">
          <span className="bead" style={{ background: label.color }} />
          <span className="min-w-0 truncate">标签：{label.name}</span>
          <button onClick={() => setActiveLabel(null)} className="ml-auto shrink-0 rounded-lg px-1.5 py-0.5 font-medium text-accent hover:bg-hover">
            清除筛选
          </button>
        </div>
      )}

      {searching && (
        <div className="-mt-1 mb-2.5 flex flex-none flex-wrap items-center gap-x-2 gap-y-1 px-3.5 text-xs text-muted">
          <span className="min-w-0 flex-1 truncate">搜索“{query}”：{shownCount} 个结果</span>
          {api.isTauri && hasImapAccount && (
            <button
              onClick={() => void searchOnServer()}
              disabled={serverSearching}
              className="flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-0.5 font-medium text-accent hover:bg-hover disabled:opacity-50"
            >
              {serverSearching ? <Loader2 size={12} className="animate-spin" /> : <CloudDownload size={12} />}
              {serverSearching ? '正在服务器搜索…' : '在服务器搜更早邮件'}
            </button>
          )}
        </div>
      )}

      <div className="well box">
      <div
        ref={scrollRef}
        onScroll={(e) => {
          if (menu) setMenu(null)
          if (virtualized) setViewport((v) => ({ ...v, top: e.currentTarget.scrollTop }))
        }}
        className="sc"
      >
        {shownCount === 0 && syncing && (
          <div>
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="flex animate-pulse px-6 py-4">
                <div className="flex-1 space-y-2.5">
                  <div className="h-2.5 w-1/3 rounded-full bg-hover" />
                  <div className="h-2.5 w-2/3 rounded-full bg-hover" />
                  <div className="h-2.5 w-full rounded-full bg-hover" />
                </div>
              </div>
            ))}
          </div>
        )}
        {shownCount === 0 && !syncing && (
          <div className="mt-14 px-4 text-center text-muted">
            <EmptyScene />
            <div className="mt-3 font-medium text-ink">{searching ? '没有找到匹配的邮件' : emptyText[folder]}</div>
          </div>
        )}
        <div className="relative">
        <SlidingCard y={openAt} height={rowHeight} id={selectedId} />
        {padTop > 0 && <div style={{ height: padTop }} aria-hidden="true" />}
        {items.slice(startIdx, endIdx).map((it) =>
          it.kind === 'day' ? (
            <div key={it.key} className="day">
              {it.label}
            </div>
          ) : (
            <MailRow
              key={it.key}
              item={it}
              height={rowHeight}
              compact={compact}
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
        </div>
        {more && !searching && shownCount > 0 && (
          <button
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="mx-auto mt-3 flex items-center justify-center gap-2 rounded-full px-4 py-1.5 text-[13px] font-medium text-accent hover:bg-hover disabled:text-muted"
          >
            {loadingMore ? <><Loader2 size={14} className="animate-spin" /> 正在加载…</> : '加载更早的邮件'}
          </button>
        )}
      </div>
      </div>

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          onClick={(e) => e.stopPropagation()}
          className="menu float-in fixed z-30 max-h-[calc(100vh-16px)] w-44 overflow-y-auto"
        >
          {menu.item.mail.folder !== 'drafts' && (
            <>
              <button onClick={() => void composeFromMenu('reply', menu.item.mail)} className="menu-item">
                <Reply size={15} /> 回复
              </button>
              <button onClick={() => void composeFromMenu('replyAll', menu.item.mail)} className="menu-item">
                <ReplyAll size={15} /> 全部回复
              </button>
              <button onClick={() => void composeFromMenu('forward', menu.item.mail)} className="menu-item">
                <Forward size={15} /> 转发
              </button>
              <div className="menu-line" />
            </>
          )}
          <button
            onClick={() => {
              const s = useStore.getState()
              setFlags(expandRows(s, [menu.item.mail.id]), 'seen', menu.item.isUnread)
              setMenu(null)
            }}
            className="menu-item"
          >
            {menu.item.isUnread ? <MailOpen size={15} /> : <MailPlus size={15} />}
            {menu.item.isUnread ? '标为已读' : '标为未读'}
          </button>
          <button
            onClick={() => {
              toggleStar(menu.item.mail.id)
              setMenu(null)
            }}
            className="menu-item"
          >
            <Star size={15} fill={menu.item.isStarred ? 'currentColor' : 'none'} />
            {menu.item.isStarred ? '取消星标' : '加星标'}
          </button>
          {menu.item.mail.folder === 'inbox' && !accounts.find((a) => a.id === menu.item.mail.accountId)?.cloud && (
            <button
              onClick={() => {
                move(menu.item.mail.id, 'junk')
                setMenu(null)
              }}
              className="menu-item"
            >
              <ShieldAlert size={15} /> 移到垃圾邮件
            </button>
          )}
          {(menu.item.mail.folder === 'junk' || menu.item.mail.folder === 'trash') && (
            <button
              onClick={() => {
                move(menu.item.mail.id, 'inbox')
                setMenu(null)
              }}
              className="menu-item"
            >
              <Inbox size={15} /> 移到收件箱
            </button>
          )}
          {labels.length > 0 && (
            <>
              <div className="menu-line" />
              <div className="menu-head">标签</div>
              {labels.map((l) => {
                const on = menu.item.mail.labels?.includes(l.id) ?? false
                return (
                  <button
                    key={l.id}
                    onClick={() => {
                      void toggleMailLabel(menu.item.mail, l.id)
                      setMenu(null)
                    }}
                    className="menu-item"
                  >
                    <span className="flex h-3.5 w-3.5 items-center justify-center">
                      {on ? <Check size={12} className="text-accent" /> : <span className="bead" style={{ background: l.color }} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{l.name}</span>
                  </button>
                )
              })}
            </>
          )}
          <div className="menu-line" />
          <button
            onClick={() => {
              remove(menu.item.mail.id)
              setMenu(null)
            }}
            className="menu-item !text-danger hover:!bg-danger/10 [&>svg]:!text-danger"
          >
            <Trash2 size={15} /> {deletesForever({ accounts }, menu.item.mail) ? '永久删除' : '删除'}
          </button>
        </div>
      )}
    </section>
  )
}
