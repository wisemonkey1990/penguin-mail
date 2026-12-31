import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { useSettings } from './settings'

export const SIDEBAR = { min: 180, max: 360, default: 256, rail: 60 }
export const LIST = { min: 260, max: 600, default: 384 }
const READER_MIN = 360
/** 浮动面板的右边距和边框占掉的宽度（单栏时没有） */
const GUTTER = 10
/** 窄于此宽度时导航栏自动收成图标栏，展开时浮在内容上方 */
const COMPACT = 960
/** 窄于此宽度时列表和正文不再并排，一次只显示一个 */
const SINGLE = 720

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max))

export const isCompact = () => window.innerWidth < COMPACT
export const isSingle = () => window.innerWidth < SINGLE

/** 窄窗口里临时浮出的完整导航栏 */
export const useDrawer = create<{ open: boolean }>(() => ({ open: false }))

/** ☰ 和 Ctrl+B：宽窗口切换并记住收起状态，窄窗口只临时展开，不改用户的设置 */
export function toggleSidebar() {
  if (isCompact()) useDrawer.setState((s) => ({ open: !s.open }))
  else useSettings.getState().set({ sidebarCollapsed: !useSettings.getState().sidebarCollapsed })
}

/** 根据用户设置和当前窗口宽度算出实际栏宽：阅读区至少保留 READER_MIN，不够时先压缩邮件列表 */
export function useLayout(reading: boolean) {
  const s = useSettings()
  const [win, setWin] = useState(window.innerWidth)
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>
    const onResize = () => {
      setWin(window.innerWidth)
      if (!isCompact()) useDrawer.setState({ open: false })
      // 拖动窗口边缘时栏宽要紧跟鼠标，不能带着过渡动画慢半拍
      document.body.classList.add('window-resizing')
      clearTimeout(t)
      t = setTimeout(() => document.body.classList.remove('window-resizing'), 150)
    }
    window.addEventListener('resize', onResize)
    return () => {
      clearTimeout(t)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  const single = win < SINGLE
  const room = single ? win : win - GUTTER
  const rail = s.sidebarCollapsed || win < COMPACT
  const listNeeds = reading ? 0 : LIST.min
  const sidebar = rail ? SIDEBAR.rail : clamp(s.sidebarWidth, SIDEBAR.min, Math.min(SIDEBAR.max, room - READER_MIN - listNeeds))
  // 专注阅读时列表只是不可见，仍保持原宽度，返回时滚动位置不丢
  const list = single ? win - sidebar : clamp(s.listWidth, LIST.min, Math.min(LIST.max, room - READER_MIN - sidebar))

  return {
    single,
    rail,
    sidebar,
    list,
    sidebarMax: Math.min(SIDEBAR.max, room - READER_MIN - list),
    listMax: Math.min(LIST.max, room - READER_MIN - sidebar),
  }
}
