import { useEffect, useState } from 'react'

/** 关闭时延迟卸载，让退场过渡有机会播完（时长与 index.css 里的 .closing 一致） */
export function usePresence(open: boolean, ms = 150) {
  const [mounted, setMounted] = useState(open)
  if (open && !mounted) setMounted(true)
  useEffect(() => {
    if (open) return
    const t = setTimeout(() => setMounted(false), ms)
    return () => clearTimeout(t)
  }, [open, ms])
  return { mounted: open || mounted, closing: !open }
}
