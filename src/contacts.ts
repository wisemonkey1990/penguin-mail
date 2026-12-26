import { create } from 'zustand'
import * as api from './api'
import type { Candidate } from './extract'
import { enqueue } from './pending'

export interface Contact {
  id: string
  name: string
  emails: string[]
  phone: string
  company: string
  title: string
  note: string
}

export type Draft = Omit<Contact, 'id'> & { id?: string }

interface Book {
  contacts: Contact[]
  /** 用户选择忽略的地址，不再出现在“发现”里 */
  ignored: string[]
}

interface State extends Book {
  /** 通讯录页面是否打开 */
  open: boolean
  /** 读取失败时不允许写入，避免用空数据覆盖原来的通讯录 */
  ready: boolean
  /** 通讯录文件读不出来的原因；非空时页面上一直提示 */
  broken: string | null
  /** 在邮件里点“加入通讯录”时弹出的表单 */
  dialog: Draft | null
  load: () => Promise<void>
  save: (d: Draft) => Promise<Contact | null>
  addMany: (list: Draft[]) => Promise<boolean>
  remove: (id: string) => Promise<void>
  ignore: (emails: string[], on: boolean) => Promise<void>
}

const KEY = 'penguin-mail.contacts'
const norm = (e: string) => e.trim().toLowerCase()

let onToast: ((msg: string) => void) | null = null
/** 由 store 初始化时注入提示回调，避免与 store.ts 形成循环动态导入 */
export function bindContactsNotice(toast: (msg: string) => void) {
  onToast = toast
}

const clean = (d: Draft): Contact => ({
  id: d.id ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  name: d.name.trim() || d.emails[0] || '',
  emails: [...new Set(d.emails.map(norm).filter(Boolean))],
  phone: d.phone.trim(),
  company: d.company.trim(),
  title: d.title.trim(),
  note: d.note.trim(),
})

/** 有相同邮箱的联系人合并成一个：已有的内容优先，只补空缺 */
function merge(list: Contact[], c: Contact): Contact[] {
  const hit = list.find((x) => x.id === c.id) ? undefined : list.find((x) => x.emails.some((e) => c.emails.includes(e)))
  if (!hit) return list.some((x) => x.id === c.id) ? list.map((x) => (x.id === c.id ? c : x)) : [...list, c]
  const joined: Contact = {
    ...hit,
    emails: [...new Set([...hit.emails, ...c.emails])],
    phone: hit.phone || c.phone,
    company: hit.company || c.company,
    title: hit.title || c.title,
    note: hit.note || c.note,
  }
  return list.map((x) => (x.id === hit.id ? joined : x))
}

export const useContacts = create<State>((set, get) => {
  /** 先写盘，成功后才更新界面：界面上有的就一定存下来了 */
  const commit = async (change: (b: Book) => Book) => {
    if (!get().ready) throw new Error('通讯录没有读取成功，为避免覆盖原有数据，暂时不能修改')
    const { contacts, ignored } = change(get())
    if (api.isTauri) await api.saveContacts({ contacts, ignored })
    else localStorage.setItem(KEY, JSON.stringify({ contacts, ignored }))
    set({ contacts, ignored })
  }
  const report = (e: unknown) => {
    onToast?.(`通讯录保存失败：${e instanceof Error ? e.message : e}`)
  }
  // 依次写盘，避免两次修改互相覆盖
  let queue: Promise<unknown> = Promise.resolve()
  const run = (change: (b: Book) => Book): Promise<boolean> => {
    const p = queue.then(() => commit(change)).then(
      () => true,
      (e) => {
        report(e)
        return false
      },
    )
    queue = p
    return p
  }

  return {
    contacts: [],
    ignored: [],
    open: false,
    ready: false,
    broken: null,
    dialog: null,

    load: async () => {
      try {
        const b = api.isTauri ? await api.loadContacts() : (JSON.parse(localStorage.getItem(KEY) ?? 'null') as Book | null)
        set({ contacts: b?.contacts ?? [], ignored: b?.ignored ?? [], ready: true, broken: null })
      } catch (e) {
        set({ broken: String(e) })
        onToast?.(`通讯录读取失败：${e}`)
      }
    },

    save: async (d) => {
      const c = clean(d)
      const ok = await run((b) => ({
        contacts: merge(b.contacts, c),
        ignored: b.ignored.filter((e) => !c.emails.includes(e)),
      }))
      return ok ? (get().contacts.find((x) => x.id === c.id || x.emails.some((e) => c.emails.includes(e))) ?? null) : null
    },
    addMany: (list) => run((b) => ({ ...b, contacts: list.map(clean).reduce(merge, b.contacts) })),

    remove: async (id) => {
      const c = get().contacts.find((x) => x.id === id)
      if (!c || !(await run((b) => ({ ...b, contacts: b.contacts.filter((x) => x.id !== id) })))) return
      enqueue(`已删除联系人 ${c.name}`, 5000, {
        undo: () => void run((b) => ({ ...b, contacts: [...b.contacts, c] })),
        commit: async () => true,
      })
    },

    ignore: async (emails, on) => {
      const list = emails.map(norm)
      await run((b) => ({ ...b, ignored: on ? [...new Set([...b.ignored, ...list])] : b.ignored.filter((e) => !list.includes(e)) }))
    },
  }
})

export const findContact = (contacts: Contact[], email: string) => contacts.find((c) => c.emails.includes(norm(email)))

export const toDraft = (c: Candidate): Draft => ({
  name: c.name || c.email.split('@')[0],
  emails: [c.email],
  phone: c.phone,
  company: c.company,
  title: c.title,
  note: '',
})
