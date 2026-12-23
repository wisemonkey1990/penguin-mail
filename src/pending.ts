import { create } from 'zustand'

/**
 * 可撤销的操作：界面立即生效，真正发给服务器的动作推迟几秒，期间可以撤销。
 * commit 自己处理失败（回滚、提示），返回是否成功。
 */
interface Op {
  undo: () => void
  commit: () => Promise<boolean>
  timer: ReturnType<typeof setTimeout>
}

interface PendingState {
  /** 还能撤销的操作，最新的在最后 */
  list: { id: number; label: string }[]
}

export const usePending = create<PendingState>(() => ({ list: [] }))

const ops = new Map<number, Op>()
const running = new Set<Promise<boolean>>()
let seq = 0

function take(id: number) {
  const op = ops.get(id)
  if (!op) return
  clearTimeout(op.timer)
  ops.delete(id)
  usePending.setState((s) => ({ list: s.list.filter((x) => x.id !== id) }))
  return op
}

function run(commit: Op['commit']) {
  const p = commit().catch(() => false)
  running.add(p)
  void p.finally(() => running.delete(p))
}

function fire(id: number) {
  const op = take(id)
  if (op) run(op.commit)
}

export function enqueue(label: string, ms: number, op: Omit<Op, 'timer'>) {
  if (ms <= 0) return run(op.commit)
  const id = ++seq
  ops.set(id, { ...op, timer: setTimeout(() => fire(id), ms) })
  usePending.setState((s) => ({ list: [...s.list, { id, label }] }))
}

/** 撤销最近一次操作 */
export function undoLast() {
  const last = usePending.getState().list.at(-1)
  if (last) take(last.id)?.undo()
}

/** 退出前：不再等倒计时，立即执行并等全部完成。返回是否都成功 */
export async function flushPending() {
  for (const id of [...ops.keys()]) fire(id)
  return (await Promise.all(running)).every(Boolean)
}
