import type { ReactNode } from 'react'

/** 弹窗的底层：把后面的界面罩上一层雾。顶上一条仍然可以拖动窗口 */
export function Scrim({ closing, onClose, className = '', children }: { closing: boolean; onClose?: () => void; className?: string; children: ReactNode }) {
  return (
    <div className={`fade fixed inset-0 z-20 flex items-center justify-center px-4 pb-5 pt-[72px] ${closing ? 'closing' : ''} ${className}`} onClick={onClose}>
      <div className="scrim absolute inset-0" />
      <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-[62px]" onClick={(e) => e.stopPropagation()} />
      {children}
    </div>
  )
}
