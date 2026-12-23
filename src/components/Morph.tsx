import { useEffect, useRef, useState, type CSSProperties } from 'react'

const LEAVE_MS = 260

/**
 * 文字变化时从左到右带模糊地换成新文字。只有变了的字才动，“已选 3 封”变 4 时只有数字在动。
 * 用在偶尔变化的短文字上，不用于标题、正文这类频繁切换的内容。
 */
export function Morph({ text }: { text: string }) {
  const [state, setState] = useState({ text, old: '', run: 0 })
  if (state.text !== text) setState((s) => ({ text, old: s.text, run: s.run + 1 }))

  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    if (!state.old) return
    timer.current = setTimeout(() => setState((s) => (s.run === state.run ? { ...s, old: '' } : s)), LEAVE_MS)
    return () => clearTimeout(timer.current)
  }, [state.old, state.run])

  const now = [...state.text]
  const old = [...state.old]
  return (
    <span className="relative inline-block whitespace-pre">
      {now.map((c, i) => (
        <span
          key={old.length && old[i] !== c ? `${state.run}-${i}` : `${i}-${c}`}
          className={old.length && old[i] !== c ? 'morph-in' : undefined}
          style={{ '--i': i } as CSSProperties}
        >
          {c}
        </span>
      ))}
      {old.length > 0 && (
        <span aria-hidden="true" data-old={state.old} className="morph-out absolute left-0 top-0" key={state.run}>
          {/* 没变的字留空占位，避免重影 */}
          {old.map((c, i) => (
            <span key={i} style={{ '--i': i, visibility: now[i] === c ? 'hidden' : undefined } as CSSProperties}>
              {c}
            </span>
          ))}
        </span>
      )}
    </span>
  )
}
