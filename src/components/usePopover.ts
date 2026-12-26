import { useCallback, useEffect, useRef, useState } from 'react'

/** 小弹出菜单：点外面或按 Esc 收起。同一处有几个菜单时只开一个，open 是当前那个的名字 */
export function usePopover() {
  const [open, setOpen] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  /** 触发按钮：点它由 toggle 处理，不算“点外面” */
  const trigger = useRef<Element | null>(null)
  const close = useCallback(() => setOpen(null), [])
  const toggle = (name: string) => {
    trigger.current = document.activeElement?.closest('button') ?? null
    setOpen((o) => (o === name ? null : name))
  }
  /** 从一个菜单换到另一个，锚点不变 */
  const swap = (name: string) => setOpen(name)

  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      const t = e.target as Element
      if (!ref.current?.contains(t) && !trigger.current?.contains(t)) setOpen(null)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopImmediatePropagation()
      setOpen(null)
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', close) // 点到网页邮件里（iframe）收不到 pointerdown
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', close)
    }
  }, [open, close])

  return { open, toggle, swap, close, ref }
}
