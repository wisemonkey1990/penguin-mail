import { create } from 'zustand'

/** 快速回复里写到一半的文字，按邮件存：看一眼别的信再回来，内容还在 */
export const useQuick = create<{ texts: Record<string, string> }>(() => ({ texts: {} }))

export const setQuick = (id: string, text: string) => useQuick.setState((s) => ({ texts: { ...s.texts, [id]: text } }))

/** 把光标放进当前邮件的快速回复框。没有回复框（草稿、没打开邮件）时返回 false */
export function focusQuick() {
  const el = document.getElementById('quick-reply')
  el?.focus({ preventScroll: true })
  return !!el
}
