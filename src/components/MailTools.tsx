import { AlarmClock, Check, Ellipsis, Forward, Inbox, Info, Loader2, MailPlus, Maximize2, Pencil, Reply, ReplyAll, ShieldAlert, Sparkles, Tag, Trash2, UserRound, Wand2 } from 'lucide-react'
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { summarizeMail } from '../ai'
import type { FollowUpEntry } from '../api'
import type { ComposeMode } from '../compose'
import { focusQuick } from '../quick'
import { useSettings } from '../settings'
import { useSlots } from '../slots'
import { deletesForever, useStore } from '../store'
import type { Mail } from '../types'
import { AiMenu, useAiReply } from './AiReply'
import { usePopover } from './usePopover'

const labelColors = ['#1e6fff', '#16a34a', '#ea580c', '#9333ea', '#d9363e', '#0891b2']

function LabelMenu({ mail }: { mail: Mail }) {
  const labels = useStore((s) => s.labels)
  const saveLabel = useStore((s) => s.saveLabel)
  const toggleMailLabel = useStore((s) => s.toggleMailLabel)
  const [name, setName] = useState('')
  return (
    <>
      <div className="menu-head">邮件标签</div>
      {labels.map((l) => (
        <button key={l.id} onClick={() => void toggleMailLabel(mail, l.id)} className="menu-item">
          <span className="grid h-3.5 w-3.5 place-items-center">
            {mail.labels?.includes(l.id) ? <Check size={13} className="text-primary" /> : <span className="bead" style={{ background: l.color }} />}
          </span>
          <span className="min-w-0 flex-1 truncate">{l.name}</span>
        </button>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!name.trim()) return
          void saveLabel(name, labelColors[labels.length % labelColors.length]).then((created) => {
            if (!created) return
            void toggleMailLabel(mail, created.id)
            setName('')
          })
        }}
        className="p-1 pt-1.5"
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="新建标签，回车保存" className="field field-sm selectable" />
      </form>
    </>
  )
}

function followPresets() {
  const now = new Date()
  const day = (n: number, h: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n, h, 0, 0)
  const tonight = day(0, now.getHours() < 18 ? 18 : 21)
  const list: { label: string; ts: number }[] = []
  if (tonight.getTime() > now.getTime() + 10 * 60_000) list.push({ label: `今天 ${tonight.getHours()}:00`, ts: tonight.getTime() })
  list.push({ label: '明早 09:00', ts: day(1, 9).getTime() })
  list.push({ label: '3 天后', ts: now.getTime() + 3 * 24 * 3600_000 })
  list.push({ label: '1 周后', ts: now.getTime() + 7 * 24 * 3600_000 })
  return list
}

function FollowMenu({ mail, active, onDone }: { mail: Mail; active?: FollowUpEntry; onDone: () => void }) {
  const setFollowUp = useStore((s) => s.setFollowUp)
  const removeFollowUp = useStore((s) => s.removeFollowUp)
  return (
    <>
      <div className="menu-head">到点没回复提醒我</div>
      {followPresets().map((p) => (
        <button key={p.label} onClick={() => { onDone(); void setFollowUp(mail, p.ts) }} className="menu-item">
          {p.label}
        </button>
      ))}
      {active && (
        <>
          <div className="menu-line" />
          <button onClick={() => { onDone(); void removeFollowUp(active.account_id, active.message_id) }} className="menu-item text-danger">
            取消跟进提醒
          </button>
        </>
      )}
    </>
  )
}

interface Action {
  key: string
  label: string
  hint?: string
  icon: ComponentType<{ size?: number; className?: string }>
  run: () => void
  on?: boolean
  danger?: boolean
  busy?: boolean
  /** 这个按钮打开的小菜单 */
  menu?: 'label' | 'follow' | 'ai'
}

/** 量一量标题栏里这一段有多宽，放不下的按钮收进“更多” */
function useWidth(el: HTMLElement | null) {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!el) return
    const watch = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)))
    watch.observe(el)
    return () => watch.disconnect()
  }, [el])
  return width
}

interface Props {
  mail: Mail
  /** 列表里选中的那一行，会话时整组一起删除、移动 */
  picked: Mail
  thread: Mail[]
  compose: (mode: ComposeMode) => void
  reading: boolean
  single: boolean
  /** 阅读区够宽，放得下联系人栏 */
  wide: boolean
  followUp?: FollowUpEntry
  meta: boolean
  onMeta: () => void
}

/** 标题栏上的邮件操作 */
export function MailTools({ mail, picked, thread, compose, reading, single, wide, followUp, meta, onMeta }: Props) {
  const slot = useSlots((s) => s.tools)
  const width = useWidth(slot)
  const accounts = useStore((s) => s.accounts)
  const remove = useStore((s) => s.remove)
  const move = useStore((s) => s.move)
  const markUnread = useStore((s) => s.markUnread)
  const setFocused = useStore((s) => s.setFocused)
  const panelOn = useSettings((v) => v.contactPanel)
  const pop = usePopover()
  const ai = useAiReply(mail, thread)
  if (!slot) return null

  const cloud = !!accounts.find((a) => a.id === picked.accountId)?.cloud
  const isDraft = mail.folder === 'drafts'
  const back = picked.folder === 'junk' || picked.folder === 'trash'
  const many = thread.length > 1

  const act = {
    draft: { key: 'draft', label: '继续编辑', icon: Pencil, run: () => compose('draft') },
    reply: { key: 'reply', label: '回复', hint: 'R', icon: Reply, run: () => void (focusQuick() || compose('reply')) },
    all: { key: 'all', label: '全部回复', hint: 'Shift+R', icon: ReplyAll, run: () => compose('replyAll') },
    forward: { key: 'forward', label: '转发', hint: 'F', icon: Forward, run: () => compose('forward') },
    del: { key: 'del', label: many ? '删除会话' : deletesForever({ accounts }, picked) ? '永久删除' : '删除', hint: 'Delete', icon: Trash2, danger: true, run: () => remove(picked.id) },
    unread: { key: 'unread', label: '标为未读', hint: 'U', icon: MailPlus, run: () => markUnread(picked.id) },
    back: { key: 'back', label: picked.folder === 'junk' ? '不是垃圾邮件' : '恢复到收件箱', icon: Inbox, run: () => move(picked.id, 'inbox') },
    label: { key: 'label', label: '贴标签', icon: Tag, menu: 'label', run: () => {} },
    follow: { key: 'follow', label: '跟进提醒', icon: AlarmClock, menu: 'follow', run: () => {}, on: followUp?.status === 'open' || followUp?.status === 'due' },
    sum: { key: 'sum', label: 'AI 总结要点与待办', icon: Sparkles, run: () => void summarizeMail(mail, thread) },
    write: { key: 'write', label: 'AI 帮写回复', icon: Wand2, menu: 'ai', run: () => {}, busy: ai.busy },
    junk: { key: 'junk', label: '移到垃圾邮件', icon: ShieldAlert, run: () => move(picked.id, 'junk') },
    focus: { key: 'focus', label: '专注阅读', hint: 'Ctrl+Shift+B，或双击邮件', icon: Maximize2, run: () => setFocused(true) },
    meta: { key: 'meta', label: meta ? '隐藏技术信息' : '查看邮件头与技术信息', icon: Info, run: onMeta },
    who: { key: 'who', label: panelOn ? '收起联系人栏' : '显示联系人栏', icon: UserRound, on: panelOn, run: () => useSettings.getState().set({ contactPanel: !panelOn }) },
  } satisfies Record<string, Action>

  // 从宽到窄四档，越不常用的越先收起来
  const tier = width >= 450 ? 3 : width >= 350 ? 2 : width >= 235 ? 1 : 0
  const groups: Action[][] = isDraft
    ? [[act.draft], [act.del]]
    : [
        tier > 0 ? [act.reply, act.all, act.forward] : [act.reply],
        [act.del, ...(back ? [act.back] : [act.unread]), ...(tier > 1 ? [act.label] : []), ...(tier > 2 ? [act.follow] : [])],
        ...(tier > 1 ? [tier > 2 ? [act.sum, act.write] : [act.sum]] : []),
      ]
  const shown = new Set(groups.flat().map((a) => a.key))
  const rest: Action[] = [
    ...(isDraft ? [] : [act.all, act.forward, act.unread, act.label, act.follow, act.sum, act.write]),
    ...(picked.folder === 'inbox' && !cloud ? [act.junk] : []),
    ...(!reading && !single ? [act.focus] : []),
    act.meta,
    ...(wide && !reading && tier < 3 ? [act.who] : []),
  ].filter((a: Action) => !shown.has(a.key))

  const menus: Record<string, ReactNode> = {
    label: <LabelMenu mail={mail} />,
    follow: <FollowMenu mail={mail} active={followUp} onDone={pop.close} />,
    ai: <AiMenu onPick={(tone, custom) => { pop.close(); void ai.run(tone, custom) }} />,
  }
  const box = (name: string) => (
    <div ref={pop.ref} className={`menu float-in absolute right-0 top-full z-20 mt-2.5 !origin-top-right ${name === 'ai' ? 'w-72' : 'w-52'}`}>
      {menus[name]}
    </div>
  )
  const button = (a: Action, cls = '') => {
    const { icon: Icon } = a
    const el = (
      <button
        key={a.key}
        onClick={() => (a.menu ? pop.toggle(a.menu) : (pop.close(), a.run()))}
        disabled={a.busy}
        title={a.hint ? `${a.label}（${a.hint}）` : a.label}
        aria-label={a.label}
        data-on={a.on}
        className={`${cls} ${a.danger ? 'hover:!text-danger' : ''} ${a.key === 'follow' && followUp?.status === 'due' ? '!text-danger' : ''}`}
      >
        {a.busy ? <Loader2 size={17} className="animate-spin" /> : <Icon size={17} />}
      </button>
    )
    if (!a.menu) return el
    return (
      <span key={a.key} className="relative grid">
        {el}
        {pop.open === a.menu && box(a.menu)}
      </span>
    )
  }

  return createPortal(
    <div role="toolbar" aria-label="邮件操作" className="contents">
      {groups.map((g) => (
        <div key={g[0].key} className="cap">
          {g.map((a) => button(a))}
        </div>
      ))}
      <span className="relative">
        <button onClick={() => pop.toggle('more')} title="更多操作" aria-label="更多操作" aria-expanded={pop.open === 'more'} className="rb">
          <Ellipsis size={17} />
        </button>
        {pop.open === 'more' && (
          <div ref={pop.ref} role="menu" className="menu float-in absolute right-0 top-full z-20 mt-2.5 w-56 !origin-top-right">
            {rest.map((a) => {
              const { icon: Icon } = a
              return (
                <button key={a.key} role="menuitem" disabled={a.busy} onClick={() => (a.menu ? pop.swap(a.menu) : (pop.close(), a.run()))} className="menu-item">
                  <Icon size={15} />
                  <span className="flex-1 truncate">{a.label}</span>
                </button>
              )
            })}
          </div>
        )}
        {/* 收在“更多”里的标签、跟进、AI 菜单，就从“更多”底下打开 */}
        {(['label', 'follow', 'ai'] as const).map((m) => pop.open === m && !shown.has(m === 'ai' ? 'write' : m) && <span key={m}>{box(m)}</span>)}
      </span>
      <span data-tauri-drag-region className="flex-1 self-stretch" />
      {wide && !reading && tier > 2 && button(act.who, 'rb')}
    </div>,
    slot,
  )
}
