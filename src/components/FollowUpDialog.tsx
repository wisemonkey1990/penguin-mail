import { AlarmClock, Check, CheckCircle2, ExternalLink, Trash2, X } from 'lucide-react'
import { mailId } from '../api'
import { usePresence } from '../presence'
import { useStore } from '../store'

function formatDue(ts: number) {
  const d = new Date(ts)
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.toTimeString().slice(0, 5)}`
}

function FollowUpDialogInner({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  const followUps = useStore((s) => s.followUps)
  const accounts = useStore((s) => s.accounts)
  const openMail = useStore((s) => s.openMail)
  const updateStatus = useStore((s) => s.updateFollowUpStatus)
  const remove = useStore((s) => s.removeFollowUp)

  const badge = (status: string, dueAt: number) => {
    if (status === 'due') return <span className="rounded-full bg-danger/15 px-2 py-0.5 text-[11px] font-semibold text-danger">已到期</span>
    if (status === 'replied') return <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">对方已回复</span>
    if (status === 'done') return <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">已处理</span>
    return <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">提醒：{formatDue(dueAt)}</span>
  }

  return (
    <div onClick={onClose} className={`fade fixed inset-0 z-20 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm ${closing ? 'closing' : ''}`}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="待跟进与等回复"
        onClick={(e) => e.stopPropagation()}
        className="pop flex max-h-[80vh] w-[580px] max-w-full flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <AlarmClock size={17} className="text-accent" />
          <h2 className="flex-1 text-base font-bold">待跟进与等回复（{followUps.length}）</h2>
          <button onClick={onClose} aria-label="关闭" className="rounded p-1 text-muted hover:bg-hover hover:text-ink">
            <X size={18} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {followUps.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted">
              暂无跟进提醒。在任意邮件顶部点“跟进提醒”图标，到点会自动弹窗提示，对方回复后自动标为已回复。
            </div>
          ) : (
            <div className="space-y-2.5">
              {followUps.map((f) => {
                const acct = accounts.find((a) => a.id === f.account_id)
                const id = mailId(f.account_id, f.folder, f.uid)
                return (
                  <div
                    key={`${f.account_id}|${f.message_id}`}
                    className={`rounded-xl border p-3.5 ${f.status === 'due' ? 'border-danger/40 bg-danger/5' : 'border-line bg-bg/40'}`}
                  >
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-semibold">{f.subject || '（无主题）'}</span>
                          {badge(f.status, f.due_at)}
                        </div>
                        <div className="mt-1 truncate text-xs text-muted">
                          对象：{f.peer || '—'}
                          {acct ? ` · ${acct.name}` : ''}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          onClick={() => {
                            onClose()
                            openMail(id)
                          }}
                          title="打开这封邮件"
                          className="rounded-lg p-1.5 text-accent hover:bg-accent-soft"
                        >
                          <ExternalLink size={15} />
                        </button>
                        {(f.status === 'open' || f.status === 'due') && (
                          <button
                            onClick={() => void updateStatus(f.account_id, f.message_id, 'done')}
                            title="标记已处理"
                            className="rounded-lg p-1.5 text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                          >
                            <Check size={15} />
                          </button>
                        )}
                        <button
                          onClick={() => void remove(f.account_id, f.message_id)}
                          title="删除提醒"
                          className="rounded-lg p-1.5 text-muted hover:bg-danger/10 hover:text-danger"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5 border-t border-line px-5 py-2.5 text-xs text-muted">
          <CheckCircle2 size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
          收到同会话的新回复时，对应的等回复提醒会自动标记为“对方已回复”。
        </div>
      </div>
    </div>
  )
}

export function FollowUpDialog() {
  const open = useStore((s) => s.followUpsOpen)
  const setOpen = useStore((s) => s.setFollowUpsOpen)
  const presence = usePresence(open)
  if (!presence.mounted) return null
  return <FollowUpDialogInner closing={presence.closing} onClose={() => setOpen(false)} />
}
