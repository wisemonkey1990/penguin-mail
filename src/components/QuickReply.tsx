import { Loader2, Maximize2, Reply, Send, Wand2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { focusQuick, setQuick, useQuick } from '../quick'
import { prepareReply, sendQuickReply } from '../send'
import { useStore } from '../store'
import type { Mail } from '../types'
import { AiMenu, useAiReply } from './AiReply'
import { usePopover } from './usePopover'

/** 正文底下的回复槽：点进去长高，写完直接发。要加附件、改格式就转到写信窗 */
export function QuickReply({ mail, thread }: { mail: Mail; thread: Mail[] }) {
  const text = useQuick((s) => s.texts[mail.id] ?? '')
  const openCompose = useStore((s) => s.openCompose)
  const [focused, setFocused] = useState(false)
  const [busy, setBusy] = useState(false)
  const pop = usePopover()
  const ai = useAiReply(mail, thread)
  const box = useRef<HTMLDivElement>(null)
  const on = focused || !!text.trim() || !!pop.open
  const ready = !!text.trim()

  const send = async () => {
    if (!ready) return void focusQuick()
    if (busy) return
    setBusy(true)
    try {
      if (!(await sendQuickReply(mail, text.trim()))) return
      setQuick(mail.id, '')
      ;(document.activeElement as HTMLElement | null)?.blur()
    } finally {
      setBusy(false)
    }
  }
  const expand = async () => {
    const r = await prepareReply(mail, text.trim())
    if (!r) return
    setQuick(mail.id, '')
    openCompose(r.init)
  }

  return (
    <div
      ref={box}
      className={`ft ${on ? 'on' : ''}`}
      onFocus={() => setFocused(true)}
      onBlur={(e) => !box.current?.contains(e.relatedTarget) && setFocused(false)}
    >
      <div className="well slot">
        <textarea
          id="quick-reply"
          value={text}
          onChange={(e) => setQuick(mail.id, e.target.value)}
          onKeyDown={(e) => {
            if (e.ctrlKey && e.key === 'Enter') {
              e.preventDefault()
              void send()
            } else if (e.key === 'Escape') {
              // 只退出输入，不要顺带退出专注阅读
              e.stopPropagation()
              e.currentTarget.blur()
            }
          }}
          placeholder={`回复 ${mail.fromName}…`}
          aria-label={`回复 ${mail.fromName}`}
        />
        <div className="tl">
          <button type="button" onClick={() => void expand()} title="转到写信窗（加附件、改格式）" aria-label="转到写信窗" className="flat !p-2">
            <Maximize2 size={15} />
          </button>
          <button type="button" onClick={() => pop.toggle('ai')} disabled={ai.busy} title="AI 起草" aria-label="AI 起草" className="flat !p-2">
            {ai.busy ? <Loader2 size={15} className="animate-spin" /> : <Wand2 size={15} />}
          </button>
        </div>
      </div>
      <button type="button" onClick={() => void send()} disabled={busy} title={ready ? '发送（Ctrl+Enter）' : '回复（R）'} aria-label={ready ? '发送回复' : '写回复'} className="rb">
        {busy ? <Loader2 size={19} className="animate-spin" /> : ready ? <Send size={19} /> : <Reply size={19} />}
      </button>
      {pop.open === 'ai' && (
        <div ref={pop.ref} className="menu float-in absolute bottom-full left-7 z-20 mb-2 w-72 max-w-[calc(100%-3.5rem)] !origin-bottom-left">
          <AiMenu onPick={(tone, custom) => { pop.close(); void ai.run(tone, custom) }} />
        </div>
      )}
    </div>
  )
}
