import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { MailOpen, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { NoticeItem } from '../api'
import { apply, load } from '../settings'
import { Avatar } from './Sidebar'

const STAY_MS = 8000
/** 与 index.css 里 .notice-card 的退场时长一致 */
const EXIT_MS = 180
const MAX_ROWS = 3

interface Batch {
  seq: number
  items: NoticeItem[]
}

/** 桌面右下角的新邮件卡片，单独一个小窗口 */
export default function Notice() {
  const [batch, setBatch] = useState<Batch | null>(null)
  const [state, setState] = useState<'wait' | 'open' | 'closing'>('wait')
  const [hover, setHover] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    apply(load())
    const update = (b: Batch) => {
      // 这个小窗口可能一直开着，配色在主窗口里改过要跟上
      apply(load())
      setBatch((old) => (old && old.seq >= b.seq ? old : b))
      setState((s) => (s === 'closing' ? 'open' : s))
    }
    const off = listen<Batch>('notice', (e) => update(e.payload))
    void off.then(() => invoke<Batch>('notice_items')).then(update)
    return () => void off.then((f) => f())
  }, [])

  // 先按内容量好高度再显示窗口，显示之后才播放进场
  useLayoutEffect(() => {
    if (!batch || !box.current) return
    void invoke('notice_show', { height: box.current.offsetHeight }).then(() => setState((s) => (s === 'wait' ? 'open' : s)))
  }, [batch])

  // 鼠标停在上面时不消失
  useEffect(() => {
    if (!batch || hover || state !== 'open') return
    const t = setTimeout(() => setState('closing'), STAY_MS)
    return () => clearTimeout(t)
  }, [batch, hover, state])

  useEffect(() => {
    if (state !== 'closing' || !batch) return
    const t = setTimeout(() => void invoke('notice_close', { seq: batch.seq }), EXIT_MS)
    return () => clearTimeout(t)
  }, [state, batch])

  if (!batch) return null
  const { items } = batch
  const one = items.length === 1
  const rows = items.slice(0, MAX_ROWS)
  const close = () => setState('closing')
  const open = (id: string | null) => {
    void invoke('notice_open', { id })
    close()
  }
  const read = () => {
    void invoke('notice_read', { ids: items.map((m) => m.id) })
    close()
  }
  const icon = 'rounded-md p-1.5 text-muted hover:bg-hover hover:text-ink'

  return (
    <div ref={box} className="p-4">
      <div
        role="alert"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        className={`notice-card ${state} overflow-hidden rounded-xl border border-line bg-panel text-sm text-ink`}
      >
        <div className="flex items-center gap-1 pl-4 pr-2 pt-2">
          <span className="min-w-0 flex-1 truncate text-xs text-muted">{one ? `新邮件 · ${items[0].account}` : `${items.length} 封新邮件`}</span>
          <button onClick={read} title={one ? '标为已读' : '全部标为已读'} aria-label={one ? '标为已读' : '全部标为已读'} className={icon}>
            <MailOpen size={15} />
          </button>
          <button onClick={close} title="关闭" aria-label="关闭" className={icon}>
            <X size={15} />
          </button>
        </div>
        <div className="p-1.5 pt-0.5">
          {rows.map((m) => (
            <button key={m.id} onClick={() => open(m.id)} className="no-press flex w-full items-start gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-hover">
              <Avatar name={m.from} size={one ? 38 : 30} />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate font-semibold">{m.from}</span>
                  {!one && <span className="max-w-28 shrink-0 truncate text-xs text-muted">{m.account}</span>}
                </span>
                <span className="block truncate">{m.subject}</span>
                {one && m.preview && <span className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted">{m.preview}</span>}
              </span>
            </button>
          ))}
          {items.length > MAX_ROWS && (
            <button onClick={() => open(null)} className="no-press w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-accent hover:bg-hover">
              还有 {items.length - MAX_ROWS} 封，打开收件箱
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
