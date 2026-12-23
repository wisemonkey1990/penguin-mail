import { Check, CheckCheck, Inbox, Loader2, MailOpen, MailPlus, Paperclip, RefreshCw, Search, ShieldAlert, Star, Trash2, X } from 'lucide-react'
import { Fragment } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useSettings } from '../settings'
import { deletesForever, expandRows, rowMails, selectHasMore, selectVisible, threadMails, useStore, type Filter } from '../store'
import { ALL_ACCOUNTS, type FolderKind, type Mail } from '../types'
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

/** 列表按日期分组的组名 */
function dayLabel(ts: number) {
  const today = new Date().setHours(0, 0, 0, 0)
  const day = 86_400_000
  if (ts >= today) return '今天'
  if (ts >= today - day) return '昨天'
  // 周一算一周的开始
  return ts >= today - ((new Date().getDay() + 6) % 7) * day ? '本周' : '更早'
}

/** 勾选邮件后代替筛选栏出现的批量操作 */
function BatchBar({ total }: { total: number }) {
  const s = useStore()
  // 勾选会话等于勾选其中的全部邮件
  const ids = expandRows(s, [...s.checked])
  const want = new Set(ids)
  const picked = [...s.mails, ...(s.searchResults ?? [])].filter((m) => want.has(m.id))
  const anyUnread = picked.some((m) => m.unread)
  const allStarred = picked.every((m) => m.starred)
  const all = s.checked.size >= total
  // 只有全部在可恢复/可举报的文件夹里才给出对应的移动操作
  const every = (...f: FolderKind[]) => picked.every((m) => f.includes(m.folder))
  const btn = 'rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink'
  const act = (label: string, icon: React.ReactNode, run: () => void, cls = btn) => (
    <button onClick={run} title={label} aria-label={label} className={cls}>
      {icon}
    </button>
  )
  return (
    <div role="toolbar" aria-label="批量操作" className="fade-in flex h-8 items-center gap-0.5 border-b border-line px-3">
      {act('取消选择（Esc）', <X size={16} />, s.clearChecked)}
      <span className="ml-1 truncate text-sm font-medium tabular-nums"><Morph text={`已选 ${ids.length} 封`} /></span>
      {!all && (
        <button onClick={s.checkAll} title="全选（Ctrl+A）" className="ml-1 shrink-0 rounded px-1.5 py-0.5 text-xs text-accent hover:bg-accent-soft">
          全选
        </button>
      )}
      <span className="flex-1" />
      {act(anyUnread ? '标为已读' : '标为未读（U）', anyUnread ? <MailOpen size={16} /> : <MailPlus size={16} />, () => s.setFlags(ids, 'seen', anyUnread))}
      {act(allStarred ? '取消星标' : '加星标', <Star size={16} fill={allStarred ? 'currentColor' : 'none'} />, () => s.setFlags(ids, 'flagged', !allStarred))}
      {every('inbox') && !picked.some((m) => s.accounts.find((a) => a.id === m.accountId)?.cloud) && act('移到垃圾邮件', <ShieldAlert size={16} />, () => s.move(ids, 'junk'))}
      {every('junk', 'trash') && act('移到收件箱', <Inbox size={16} />, () => s.move(ids, 'inbox'))}
      {act(picked.every((m) => deletesForever(s, m)) ? '永久删除（Delete）' : '删除（Delete）', <Trash2 size={16} />, () => s.remove(ids), 'rounded-lg p-1.5 text-muted hover:bg-danger/10 hover:text-danger')}
    </div>
  )
}

export function MailList({ width }: { width: number }) {
  useSettings((v) => v.threads) // 开关会话视图时重新计算列表
  const visible = useStore(useShallow(selectVisible))
  const s = useStore()
  const more = useStore(selectHasMore)
  const searching = s.query.trim() !== ''
  const shown = visible.filter((m) => !s.deleting.has(m.id))
  const picking = s.checked.size > 0
  const own = new Set(s.accounts.map((a) => a.address.toLowerCase()))
  const unread = shown.flatMap((m) => rowMails(s, m.id)).filter((m) => m.unread && !s.deleting.has(m.id))
  const showAccount = s.accountId === ALL_ACCOUNTS || searching
  const avatars = useSettings((v) => v.avatars)
  let lastDay = ''

  return (
    <section style={{ width }} className="flex shrink-0 flex-col border-r border-line bg-panel">
      <div className="flex items-center gap-1 p-3">
        <button
          onClick={() => void s.sync()}
          title={s.lastSync ? `上次同步 ${s.lastSync}（F5 刷新）` : '立即同步（F5）'}
          className="rounded-lg p-2 text-muted hover:bg-hover"
        >
          <RefreshCw size={16} className={s.syncing ? 'animate-spin' : ''} />
        </button>
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-hover px-3 py-2 text-muted">
          <Search size={16} />
          <input
            id="search-box"
            value={s.query}
            onChange={(e) => s.setQuery(e.target.value)}
            placeholder="搜索邮件（/）"
            className="selectable w-full bg-transparent text-ink outline-none placeholder:text-muted"
          />
        </label>
      </div>

      {picking ? <BatchBar total={shown.length} /> : (
      <div className="flex h-8 items-center gap-4 whitespace-nowrap border-b border-line px-4">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => s.setFilter(t.key)}
            className={`h-8 border-b-2 ${
              s.filter === t.key ? 'border-accent font-medium text-accent' : 'border-transparent text-muted'
            }`}
          >
            {t.label}
          </button>
        ))}
        {unread.length > 0 && (
          <button
            onClick={() => s.setFlags(unread.map((m) => m.id), 'seen', true)}
            title={`把当前列表的 ${unread.length} 封未读标为已读`}
            aria-label="全部标为已读"
            className="ml-auto rounded-lg p-1 text-muted hover:bg-hover hover:text-ink"
          >
            <CheckCheck size={16} />
          </button>
        )}
        <button
          onClick={() => s.setOnlyAttachments(!s.onlyAttachments)}
          className={`${unread.length ? '-ml-2' : 'ml-auto'} flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${
            s.onlyAttachments ? 'bg-primary text-on-primary' : 'bg-hover text-muted'
          }`}
        >
          <Paperclip size={11} /> 有附件
        </button>
      </div>
      )}

      {searching && <div className="px-4 py-1.5 text-xs text-muted">搜索“{s.query}”：{shown.length} 个结果（仅限已同步到本地的邮件）</div>}

      <div className="flex-1 overflow-y-auto">
        {shown.length === 0 && s.syncing && (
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
        {shown.length === 0 && !s.syncing && (
          <div className="mt-20 px-4 text-center text-muted">
            <EmptyScene />
            <div className="mt-3 font-medium text-ink">{searching ? '没有找到匹配的邮件' : emptyText[s.folder]}</div>
          </div>
        )}
        {visible.map((m) => {
          const acct = s.accounts.find((a) => a.id === m.accountId)
          const row = rowMails(s, m.id)
          const thread = threadMails(s, m.id)
          const from = thread.length > 1 ? people(thread, own) : m.fromName
          const isUnread = row.some((x) => x.unread)
          const isStarred = row.some((x) => x.starred)
          const isChecked = row.some((x) => s.checked.has(x.id))
          const isOpen = row.some((x) => x.id === s.selectedId)
          let day = ''
          if (!s.deleting.has(m.id) && dayLabel(m.ts) !== lastDay) day = lastDay = dayLabel(m.ts)
          const check = (
            <span
              className={`absolute flex items-center justify-center border-2 ${avatars ? '-inset-px rounded-full' : 'h-4 w-4 rounded'} ${
                isChecked ? 'border-primary bg-primary text-on-primary' : `border-muted/60 bg-panel text-transparent ${picking ? '' : 'pick-idle'}`
              }`}
            >
              <Check size={avatars ? 18 : 12} strokeWidth={3} />
            </span>
          )
          return (
            <Fragment key={m.id}>
              {day && <div className="day px-4 pb-1 pt-3 text-xs text-muted">{day}</div>}
              <div inert={s.deleting.has(m.id)} className={`row-exit ${s.deleting.has(m.id) ? 'gone' : ''}`}>
                <div className="min-h-0 overflow-hidden">
                  <div
                    onClick={(e) => {
                      if (e.ctrlKey || e.shiftKey) s.check(m.id, e.shiftKey)
                      else s.select(m.id)
                    }}
                    onDoubleClick={(e) => !e.ctrlKey && !e.shiftKey && s.setFocused(true)}
                    className={`group flex cursor-pointer items-center pr-4 ${avatars ? 'gap-3 pl-4' : 'gap-1.5 pl-2'} ${
                      isOpen || isChecked ? 'bg-accent-soft' : 'hover:bg-hover'
                    }`}
                    style={{ paddingBlock: 'var(--row-pad)' }}
                  >
                    {/* 头像或未读点兼作勾选框：悬停或已进入多选时显示 */}
                    <button
                      role="checkbox"
                      aria-checked={isChecked}
                      aria-label={`选择 ${m.subject}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        s.check(m.id, e.shiftKey)
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                      className={`pick relative flex shrink-0 items-center justify-center ${avatars ? 'h-9 w-9 rounded-full' : 'h-6 w-5 self-start rounded'}`}
                    >
                      {avatars ? <Avatar name={m.fromName} /> : isUnread && !picking && <span className="h-2 w-2 rounded-full bg-unread group-hover:invisible" />}
                      {check}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        {isUnread && avatars && <span className="h-2 w-2 shrink-0 rounded-full bg-unread" />}
                        <span title={from} className={`truncate ${isUnread ? 'font-bold' : ''}`}>
                          {from}
                        </span>
                        {thread.length > 1 && (
                          <span title={`${thread.length} 封往来邮件`} className="shrink-0 rounded bg-hover px-1.5 text-xs tabular-nums text-muted">
                            {thread.length}
                          </span>
                        )}
                        <span className="flex-1" />
                        <span className="shrink-0 text-xs tabular-nums text-muted">{m.time}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <div title={m.subject} className={`min-w-0 flex-1 truncate ${isUnread ? 'font-semibold' : 'text-muted'}`}>
                          {m.subject}
                        </div>
                        {showAccount && acct && <span className="max-w-20 shrink-0 truncate text-[11px] text-muted">{acct.name}</span>}
                        {thread.some((x) => x.attachments.length > 0) && <Paperclip size={12} className="shrink-0 text-muted" />}
                        <button
                          aria-label={isStarred ? '取消星标' : '加星标'}
                          onClick={(e) => {
                            e.stopPropagation()
                            s.toggleStar(m.id)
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
            </Fragment>
          )
        })}
        {more && !searching && shown.length > 0 && (
          <button
            onClick={() => void s.loadMore()}
            disabled={s.loadingMore}
            className="no-press flex w-full items-center justify-center gap-2 py-4 text-sm text-accent hover:bg-hover disabled:text-muted"
          >
            {s.loadingMore ? <><Loader2 size={14} className="animate-spin" /> 正在加载…</> : '加载更早的邮件'}
          </button>
        )}
      </div>
    </section>
  )
}
