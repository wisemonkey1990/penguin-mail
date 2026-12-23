import type { FolderKind, Mail } from './types'

/** 参与归并会话的文件夹。草稿、垃圾邮件、已删除不混进来 */
const JOINED: FolderKind[] = ['inbox', 'sent']

const bare = (id: string) => id.replace(/^<|>$/g, '')

const cache = new WeakMap<Mail[], Map<string, Mail[]>>()

/**
 * 按 Message-ID / References 归并会话：mail.id → 同一会话的全部邮件（新的在前）。
 * 只认邮件头里的引用关系，不按主题猜，避免把“周报”这类同名邮件错并到一起。
 */
export function threadsOf(mails: Mail[]): Map<string, Mail[]> {
  const hit = cache.get(mails)
  if (hit) return hit

  // 并查集：邮件和它引用的 Message-ID 连在一起
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let root = x
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!
    while (x !== root) {
      const next = parent.get(x) ?? root
      parent.set(x, root)
      x = next
    }
    return root
  }
  const joined = mails.filter((m) => JOINED.includes(m.folder))
  const key = (m: Mail, id: string) => `${m.accountId}|${bare(id)}`
  const own = (m: Mail) => (m.messageId ? key(m, m.messageId) : m.id)
  for (const m of joined) for (const r of m.references) parent.set(find(key(m, r)), find(own(m)))

  const groups = new Map<string, Mail[]>()
  for (const m of joined) {
    const root = find(own(m))
    const g = groups.get(root)
    if (g) g.push(m)
    else groups.set(root, [m])
  }
  const out = new Map<string, Mail[]>()
  for (const g of groups.values()) {
    g.sort((a, b) => b.ts - a.ts || b.uid - a.uid)
    for (const m of g) out.set(m.id, g)
  }
  cache.set(mails, out)
  return out
}
