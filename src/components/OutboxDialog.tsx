import { CalendarClock, Clock, Loader2, Pencil, RefreshCw, Send, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import type { OutboxEntry } from '../api'
import { restoreDraft } from '../compose'
import { usePresence } from '../presence'
import { useStore } from '../store'

function formatSchedule(ts: number): string {
  const d = new Date(ts)
  const diffMin = Math.round((ts - Date.now()) / 60_000)
  const stamp = `${d.getMonth() + 1}月${d.getDate()}日 ${d.toTimeString().slice(0, 5)}`
  if (diffMin <= 0) return `${stamp}（即将发送）`
  if (diffMin < 60) return `${stamp}（约 ${diffMin} 分钟后）`
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  if (h < 24) return `${stamp}（约 ${h} 小时${m ? ` ${m} 分` : ''}后）`
  return `${stamp}（约 ${Math.floor(h / 24)} 天后）`
}

function OutboxDialogInner({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  const outbox = useStore((s) => s.outbox)
  const accounts = useStore((s) => s.accounts)
  const retryOutboxItem = useStore((s) => s.retryOutboxItem)
  const removeOutboxItem = useStore((s) => s.removeOutboxItem)
  const flushOutboxQueue = useStore((s) => s.flushOutboxQueue)
  const openCompose = useStore((s) => s.openCompose)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasRetryable = outbox.some((item) => item.send_at === 0 || item.attempts > 0)

  const sendNow = async (id: string) => {
    setBusyId(id)
    try {
      await retryOutboxItem(id)
    } finally {
      setBusyId(null)
    }
  }

  const retryAll = async () => {
    setBusyId('__all__')
    try {
      await flushOutboxQueue()
    } finally {
      setBusyId(null)
    }
  }

  const editItem = async (entry: OutboxEntry) => {
    await removeOutboxItem(entry.id)
    onClose()
    openCompose(
      restoreDraft(
        {
          accountId: entry.account_id,
          draftId: entry.id,
          to: entry.out.to,
          cc: entry.out.cc,
          subject: entry.out.subject,
          html: entry.out.html ?? '',
        },
        entry.out,
      ),
    )
  }

  return (
    <div onClick={onClose} className={`fade fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs ${closing ? 'closing' : ''}`}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="待发箱与定时发送"
        onClick={(e) => e.stopPropagation()}
        className="pop flex max-h-[80vh] w-[580px] max-w-full flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <Clock size={17} className="text-accent" />
          <h2 className="flex-1 text-base font-bold">待发箱与定时发送（{outbox.length}）</h2>
          {hasRetryable && (
            <button
              onClick={() => void retryAll()}
              disabled={busyId !== null}
              className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-on-primary disabled:opacity-40"
            >
              {busyId === '__all__' ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
              重试待发项
            </button>
          )}
          <button onClick={onClose} aria-label="关闭" className="rounded p-1 text-muted hover:bg-hover hover:text-ink">
            <X size={18} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {outbox.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted">待发箱已清空，没有排程中的定时或重发邮件</div>
          ) : (
            <div className="space-y-3">
              {outbox.map((item) => {
                const acct = accounts.find((a) => a.id === item.account_id)
                const isScheduled = item.send_at > 0 && item.attempts === 0
                return (
                  <div key={item.id} className="rounded-xl border border-line bg-bg/50 p-3.5">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-semibold">{item.out.subject || '（无主题）'}</span>
                          {isScheduled && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                              <CalendarClock size={11} /> 定时
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted">
                          发给：{item.out.to}
                          {acct ? ` · 经由 ${acct.name}` : ''}
                        </div>
                        {isScheduled && (
                          <div className="mt-1.5 text-xs text-accent">
                            计划发送：{formatSchedule(item.send_at)}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          onClick={() => void sendNow(item.id)}
                          disabled={busyId !== null}
                          title={isScheduled ? '不等定时，立即发送' : '立即重发'}
                          className="rounded-lg p-1.5 text-accent hover:bg-accent-soft disabled:opacity-40"
                        >
                          {busyId === item.id ? (
                            <Loader2 size={15} className="animate-spin" />
                          ) : isScheduled ? (
                            <Send size={15} />
                          ) : (
                            <RefreshCw size={15} />
                          )}
                        </button>
                        <button
                          onClick={() => void editItem(item)}
                          disabled={busyId !== null}
                          title="取消排程并回到写信窗修改"
                          className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink"
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          onClick={() => void removeOutboxItem(item.id)}
                          disabled={busyId !== null}
                          title="取消发送并丢弃"
                          className="rounded-lg p-1.5 text-muted hover:bg-danger/10 hover:text-danger"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                    {item.last_error && (
                      <div className="mt-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-xs text-danger">
                        上次失败（已尝试 {item.attempts} 次）：{item.last_error}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
        <div className="border-t border-line px-5 py-2.5 text-xs text-muted">
          定时邮件在应用最小化到托盘时也会每 10 秒准点派发；离线失败项在网络恢复并同步后自动补发。
        </div>
      </div>
    </div>
  )
}

export function OutboxDialog() {
  const open = useStore((s) => s.outboxOpen)
  const setOpen = useStore((s) => s.setOutboxOpen)
  const presence = usePresence(open)
  if (!presence.mounted) return null
  return <OutboxDialogInner closing={presence.closing} onClose={() => setOpen(false)} />
}
