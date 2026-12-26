import { AlarmClock, Check, CheckCircle2, ExternalLink, Trash2, X } from 'lucide-react'
import { mailId } from '../api'
import { usePresence } from '../presence'
import { useStore } from '../store'
import { Scrim } from './Scrim'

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
    if (status === 'due') return <span className="chip !font-semibold !text-danger">已到期</span>
    if (status === 'replied') return <span className="chip"><Check size={11} /> 对方已回复</span>
    if (status === 'done') return <span className="chip">已处理</span>
    return <span className="chip !text-accent">提醒：{formatDue(dueAt)}</span>
  }

  return (
    <Scrim closing={closing} onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="待跟进与等回复"
        onClick={(e) => e.stopPropagation()}
        className="pop float relative flex max-h-full w-[600px] max-w-full flex-col rounded-[30px] p-5"
      >
        <div className="flex items-center gap-2.5 pb-4 pl-2">
          <AlarmClock size={18} className="text-primary" />
          <h2 className="flex-1 text-lg font-semibold">待跟进与等回复（{followUps.length}）</h2>
          <button onClick={onClose} aria-label="关闭" className="rb sm">
            <X size={16} />
          </button>
        </div>

        <div className="well min-h-0 flex-1 overflow-y-auto rounded-[22px] p-3.5">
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
                    className="raise rounded-[18px] p-4"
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
                          className="flat !text-accent"
                        >
                          <ExternalLink size={15} />
                        </button>
                        {(f.status === 'open' || f.status === 'due') && (
                          <button
                            onClick={() => void updateStatus(f.account_id, f.message_id, 'done')}
                            title="标记已处理"
                            className="flat"
                          >
                            <Check size={15} />
                          </button>
                        )}
                        <button
                          onClick={() => void remove(f.account_id, f.message_id)}
                          title="删除提醒"
                          className="flat warn"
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
        <div className="flex items-center gap-1.5 px-2 pt-4 text-xs text-muted">
          <CheckCircle2 size={13} className="shrink-0" />
          收到同会话的新回复时，对应的等回复提醒会自动标记为“对方已回复”。
        </div>
      </div>
    </Scrim>
  )
}

export function FollowUpDialog() {
  const open = useStore((s) => s.followUpsOpen)
  const setOpen = useStore((s) => s.setFollowUpsOpen)
  const presence = usePresence(open)
  if (!presence.mounted) return null
  return <FollowUpDialogInner closing={presence.closing} onClose={() => setOpen(false)} />
}
