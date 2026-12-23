import { create } from 'zustand'
import { useSettings } from './settings'

/** theme：切换明暗；send：邮差把信送出去；arrive：邮差带着新邮件过来 */
export type SceneKind = 'theme' | 'send' | 'arrive'

interface SceneState {
  kind: SceneKind
  /** 每次播放 +1，让横穿画面的邮差重新出发 */
  run: number
  /** 挂载中；shown 为 false 时元素沉在地平线下 */
  mounted: boolean
  shown: boolean
}

export const useScene = create<SceneState>(() => ({ kind: 'theme', run: 0, mounted: false, shown: false }))

const HOLD_MS = 3400
const LEAVE_MS = 700
let timers: ReturnType<typeof setTimeout>[] = []

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** 播放一次场景：升起、停留、沉下。连续触发时延长停留，不会从头闪一遍 */
export function playScene(kind: SceneKind) {
  if (!useSettings.getState().scenes || reduced() || document.hidden) return
  timers.forEach(clearTimeout)
  useScene.setState((s) => ({ kind, run: s.run + 1, mounted: true }))
  timers = [
    // 先以沉下的状态挂载，再升起，过渡才会发生
    setTimeout(() => useScene.setState({ shown: true }), 30),
    setTimeout(() => useScene.setState({ shown: false }), HOLD_MS),
    setTimeout(() => useScene.setState({ mounted: false }), HOLD_MS + LEAVE_MS),
  ]
}
