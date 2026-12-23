import { isTauri, setUnread } from './api'

/** 画任务栏角标：红底白字的未读数。返回 32×32 的 RGBA */
function draw(count: number): number[] | null {
  const c = document.createElement('canvas')
  c.width = c.height = 32
  const g = c.getContext('2d')
  if (!g) return null
  g.fillStyle = '#e5484d'
  g.beginPath()
  g.arc(16, 16, 16, 0, Math.PI * 2)
  g.fill()
  const text = count > 99 ? '99+' : String(count)
  g.fillStyle = '#fff'
  g.font = `700 ${[0, 24, 20, 15][text.length]}px "Segoe UI", sans-serif`
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(text, 16, 17)
  return Array.from(g.getImageData(0, 0, 32, 32).data)
}

export function showUnread(count: number) {
  // 角标更新失败不影响使用
  if (isTauri) void setUnread(count, count > 0 ? draw(count) : null).catch(() => {})
}
