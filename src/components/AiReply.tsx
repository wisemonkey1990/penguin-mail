import { useState } from 'react'
import { draftAiReplyHtml, type ReplyTone } from '../ai'
import { buildCompose } from '../compose'
import { useSettings } from '../settings'
import { hydrateMail, useStore } from '../store'
import type { Mail } from '../types'

/** 让 AI 按上下文起草一封回复，写好后在写信窗里打开，由用户改完再发 */
export function useAiReply(mail: Mail, thread: Mail[]) {
  const [busy, setBusy] = useState(false)
  const run = async (tone: ReplyTone, custom?: string) => {
    if (busy) return
    const s = useStore.getState()
    const account = s.accounts.find((a) => a.id === mail.accountId) ?? s.accounts[0]
    if (!account) return
    setBusy(true)
    s.showToast('AI 正在起草回复…')
    try {
      const draftHtml = await draftAiReplyHtml(mail, thread, tone, custom, account.name)
      if (!draftHtml) return
      await s.ensureBodies([mail])
      const full = hydrateMail(useStore.getState(), mail)
      const init = buildCompose('reply', account, useSettings.getState().signatures[account.id] ?? '', full)
      s.openCompose({ ...init, html: `${draftHtml}${init.html}` })
    } catch (e) {
      s.showToast(`AI 起草失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

const tones = [
  ['concise', '简洁确认', '2~4 句话礼貌确认收到并回复'],
  ['detailed', '专业详尽', '逐点回应邮件中的事项与安排'],
  ['decline', '礼貌婉拒', '得体说明暂不便配合并留有余地'],
] as const

export function AiMenu({ onPick }: { onPick: (tone: ReplyTone, custom?: string) => void }) {
  const [custom, setCustom] = useState('')
  return (
    <>
      <div className="menu-head">AI 根据上下文起草回复</div>
      {tones.map(([tone, title, sub]) => (
        <button key={tone} onClick={() => onPick(tone)} className="menu-item">
          <span>
            <span className="block font-medium">{title}</span>
            <span className="block text-[11.5px] text-muted">{sub}</span>
          </span>
        </button>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (custom.trim()) onPick('custom', custom)
        }}
        className="mt-1.5 flex items-center gap-2 p-1"
      >
        <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="或写一句要求，如：改约周四下午" className="field field-sm selectable min-w-0 flex-1" />
        <button type="submit" disabled={!custom.trim()} className="btn btn-go btn-sm">
          生成
        </button>
      </form>
    </>
  )
}
