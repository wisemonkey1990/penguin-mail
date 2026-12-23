import { useRef } from 'react'

interface Props {
  label: string
  /** 当前实际显示的宽度 */
  width: number
  min: number
  max: number
  onResize: (width: number) => void
  onReset: () => void
}

/** 两栏之间的拖动条：本身不占宽度，左右各留 4px 的可抓取区域 */
export function Splitter({ label, width, min, max, onResize, onReset }: Props) {
  const start = useRef<{ x: number; width: number } | null>(null)
  const resize = (w: number) => onResize(Math.round(Math.min(Math.max(w, min), max)))
  const stop = () => {
    start.current = null
    document.body.classList.remove('resizing')
  }

  return (
    <div className="relative z-10 w-0 shrink-0">
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuenow={width}
        aria-valuemin={min}
        aria-valuemax={max}
        tabIndex={0}
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
          start.current = { x: e.clientX, width }
          document.body.classList.add('resizing')
        }}
        onPointerMove={(e) => start.current && resize(start.current.width + e.clientX - start.current.x)}
        onLostPointerCapture={stop}
        onDoubleClick={onReset}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          resize(width + (e.key === 'ArrowLeft' ? -16 : 16))
        }}
        className="absolute inset-y-0 -left-1 w-2 cursor-col-resize touch-none outline-none hover:bg-accent/30 focus-visible:bg-accent/50 active:bg-accent/50"
      />
    </div>
  )
}
