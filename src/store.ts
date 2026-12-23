import { create } from 'zustand'
import * as api from './api'
import { accounts as demoAccounts, mails as demoMails } from './mockData'
import { useContacts } from './contacts'
import { enqueue } from './pending'
import { isSingle } from './layout'
import { playScene } from './scene'
import { useSettings } from './settings'
import { threadsOf } from './threads'
import { ALL_ACCOUNTS, type Account, type ComposeInit, type FolderKind, type Mail } from './types'

export type Filter = 'all' | 'unread' | 'read'

interface State {
  accounts: Account[]
  mails: Mail[]
  /** 具体账号 id，或 ALL_ACCOUNTS（统一收件箱） */
  accountId: string
  folder: FolderKind
  filter: Filter
  query: string
  onlyAttachments: boolean
  searchResults: Mail[] | null
  selectedId: string | null
  /** 专注阅读：隐藏邮件列表，只看当前邮件 */
  focused: boolean
  /** 打开当前邮件时还未读的那些：会话里默认展开它们 */
  fresh: Set<string>
  /** 正在删除（或已删除）的邮件：列表里滑出隐藏。删除失败时移除，邮件滑回来 */
  deleting: Set<string>
  /** 多选勾中的邮件 */
  checked: Set<string>
  /** 哪些“账号|文件夹”在服务器上还有更早的邮件 */
  hasMore: Record<string, boolean>
  loadingMore: boolean
  compose: ComposeInit | null
  addAccountOpen: boolean
  settingsOpen: boolean
  syncing: boolean
  error: string | null
  lastSync: string
  toast: string | null

  init: () => Promise<void>
  sync: (opts?: { notify?: boolean }) => Promise<void>
  loadMore: () => Promise<void>
  addAccount: (config: api.AccountConfig, password: string) => Promise<void>
  removeAccount: (id: string) => Promise<void>
  setAccount: (id: string) => void
  setFolder: (f: FolderKind) => void
  setFilter: (f: Filter) => void
  setQuery: (q: string) => void
  setOnlyAttachments: (on: boolean) => void
  select: (id: string) => void
  /** 从桌面通知打开一封邮件：切到它所在的收件箱 */
  openMail: (id: string) => void
  setFocused: (on: boolean) => void
  /** 从正文回到列表 */
  back: () => void
  /** 按列表顺序切到上一封(-1)或下一封(1) */
  step: (delta: 1 | -1) => void
  toggleStar: (id: string) => void
  markUnread: (id: string) => void
  setFlags: (ids: string[], flag: 'seen' | 'flagged', on: boolean) => void
  /** 勾选/取消一封；range 为 true 时从上次勾选的位置一直选到这封 */
  check: (id: string, range?: boolean) => void
  checkAll: () => void
  clearChecked: () => void
  /** 删除（几秒内可撤销）。默认连同会话里的其他邮件，exact 为 true 时只删这一封 */
  remove: (ids: string | string[], exact?: boolean) => void
  /** 移到其他文件夹（几秒内可撤销） */
  move: (ids: string | string[], to: FolderKind) => void
  openCompose: (init: ComposeInit) => void
  closeCompose: () => void
  setAddAccount: (open: boolean) => void
  setSettings: (open: boolean) => void
  showToast: (msg: string) => void
}

const toAccount = (c: api.AccountConfig): Account => ({
  id: c.id,
  name: c.name,
  address: c.address,
  color: api.colorOf(c.id),
  cloud: c.kind === 'cloud' ? c.api_base : undefined,
})

/** 用新抓取的结果替换某账号某文件夹的邮件，其余保持不动 */
const replaceFolder = (all: Mail[], accountId: string, folder: FolderKind, fresh: Mail[]) => [
  ...all.filter((m) => !(m.accountId === accountId && m.folder === folder)),
  ...fresh.map(withOverlay),
]

type Flags = Partial<Pick<Mail, 'unread' | 'starred'>>
/** 刚在本地改过的标记：更早发出的同步可能带回旧状态，这段时间内以本地为准 */
const overlay = new Map<string, { flags: Flags; until: number }>()
const withOverlay = (m: Mail): Mail => {
  const o = overlay.get(m.id)
  if (!o) return m
  if (o.until < Date.now()) {
    overlay.delete(m.id)
    return m
  }
  return { ...m, ...o.flags }
}

const folderKey = (accountId: string, folder: FolderKind) => `${accountId}|${folder}`

/** 按账号和文件夹分组，一组只需登录一次服务器 */
function batches(list: Mail[]) {
  const map = new Map<string, api.Batch & { ids: Set<string> }>()
  for (const m of list) {
    const k = folderKey(m.accountId, m.folder)
    const b = map.get(k) ?? { accountId: m.accountId, folder: m.folder, uids: [], ids: new Set<string>() }
    b.uids.push(m.uid)
    b.ids.add(m.id)
    map.set(k, b)
  }
  return [...map.values()]
}
const toBatch = ({ accountId, folder, uids }: api.Batch): api.Batch => ({ accountId, folder, uids })

/** 在当前列表和搜索结果里找邮件（搜索结果可能来自还没打开过的文件夹） */
const lookup = (s: State, ids: string[]) => {
  const want = new Set(ids)
  const found = new Map<string, Mail>()
  for (const m of [...(s.searchResults ?? []), ...s.mails]) if (want.has(m.id)) found.set(m.id, m)
  return [...found.values()]
}

const patch = (s: State, ids: Set<string>, flags: Flags) => {
  const f = (m: Mail) => (ids.has(m.id) ? { ...m, ...flags } : m)
  return { mails: s.mails.map(f), searchResults: s.searchResults?.map(f) ?? null }
}

/** 这封邮件删了就找不回来：已在“已删除”里，或者账号没有回收站（Cloud Mail） */
export const deletesForever = (s: Pick<State, 'accounts'>, m: Mail) =>
  m.folder === 'trash' || !!s.accounts.find((a) => a.id === m.accountId)?.cloud
/** Cloud Mail 没有垃圾邮件和已删除；当前范围内全是这种账号时不显示它们 */
export const selectHasTrash = (s: State) =>
  s.accounts.length === 0 || s.accounts.some((a) => !a.cloud && (s.accountId === ALL_ACCOUNTS || a.id === s.accountId))

const syncTargets = (s: State) => (s.accountId === ALL_ACCOUNTS ? s.accounts.map((a) => a.id) : [s.accountId])
/** “星标邮件”是跨文件夹的虚拟视图，实际同步收件箱 */
const realFolder = (f: FolderKind): FolderKind => (f === 'starred' ? 'inbox' : f)

let searchSeq = 0
/** 与 index.css 里 .row-exit 的总时长一致 */
const EXIT_MS = 300
/** 删除、移动后可以撤销的时间 */
const UNDO_MS = 5000
const folderLabel: Record<FolderKind, string> = {
  inbox: '收件箱', starred: '星标邮件', drafts: '草稿箱', sent: '已发送', junk: '垃圾邮件', trash: '已删除',
}

let anchor: string | null = null
/** 写信窗已打开时要恢复的其他邮件，等当前这封关掉后依次打开 */
const composeQueue: ComposeInit[] = []
/** 同一文件夹同时只跑一个同步 */
const syncing = new Map<string, Promise<Mail[]>>()

const synced = new Set<string>()
/** 已经提醒过的邮件：几个同步同时跑时不重复弹 */
const notified = new Set<string>()

/** 增量同步一个文件夹，返回新来的未读邮件 */
async function syncFolder(accountId: string, folder: FolderKind, more = 0, background = false): Promise<Mail[]> {
  const key = folderKey(accountId, folder)
  const active = syncing.get(key)
  if (active) {
    if (!more) return active
    // 载入更早的邮件要等正在跑的同步结束，否则它会按较小的范围把刚载入的又清掉
    await active.catch(() => {})
    return syncFolder(accountId, folder, more)
  }
  const p = fetchInto(accountId, folder, more, background).finally(() => {
    syncing.delete(key)
    useStore.setState({ syncing: syncing.size > 0 })
  })
  syncing.set(key, p)
  useStore.setState({ syncing: true })
  return p
}

async function fetchInto(accountId: string, folder: FolderKind, more: number, background: boolean): Promise<Mail[]> {
  const view = await api.fetchFolder(accountId, folder, more, background)
  // 比本地最新一封还新的才算新邮件：往前载入的旧邮件不能当成新邮件通知
  const newest = Math.max(0, ...useStore.getState().mails.filter((m) => m.accountId === accountId && m.folder === folder).map((m) => m.uid))
  applyView(accountId, folder, view)
  // 刚添加的账号第一次同步，拿到的都是以前的邮件，不提醒
  const key = folderKey(accountId, folder)
  const first = !synced.has(key) && newest === 0
  synced.add(key)
  if (first) return []
  return view.mails?.filter((m) => m.unread && m.uid > newest) ?? []
}

function applyView(accountId: string, folder: FolderKind, view: api.FolderView) {
  useStore.setState((s) => ({
    mails: view.mails ? replaceFolder(s.mails, accountId, folder, view.mails) : s.mails,
    hasMore: { ...s.hasMore, [folderKey(accountId, folder)]: view.hasMore },
  }))
}

/** 移动或删除：先从列表里滑出，倒计时结束才真正发给服务器；to 为 null 是删除 */
function relocate(ids: string[], to: FolderKind | null) {
  const before = useStore.getState()
  const list = lookup(before, ids).filter((m) => !before.deleting.has(m.id) && m.folder !== to)
  if (!list.length) return
  const gone = new Set(list.map((m) => m.id))
  const current = before.selectedId !== null && gone.has(before.selectedId) ? before.selectedId : null

  // 专注阅读时接着看下一封（没有就上一封），否则取消选中
  let neighbor: Mail | undefined
  // 只删会话里的一封：留在这个会话里
  const rest = current ? rowMails(before, current).find((m) => !gone.has(m.id)) : undefined
  if (rest) neighbor = rest
  else if (before.focused && current) {
    const { list: rows, index } = position(before)
    neighbor = rows.slice(index + 1).find((m) => !gone.has(m.id)) ?? rows.slice(0, index).findLast((m) => !gone.has(m.id))
  }
  useStore.setState((s) => ({
    deleting: new Set([...s.deleting, ...gone]),
    checked: new Set([...s.checked].filter((id) => !gone.has(id))),
    selectedId: rest ? rest.id : current ? null : s.selectedId,
    focused: current && !rest ? false : s.focused,
  }))
  if (neighbor && !rest) {
    useStore.getState().select(neighbor.id)
    useStore.setState({ focused: true })
  }

  const restore = (back: Set<string>, error?: string) =>
    useStore.setState((s) => ({
      deleting: new Set([...s.deleting].filter((id) => !back.has(id))),
      ...(error ? { error } : {}),
    }))

  const n = list.length > 1 ? ` ${list.length} 封邮件` : ''
  const label = to ? `已将${n || '邮件'}移到${folderLabel[to]}` : list.every((m) => deletesForever(before, m)) ? `已永久删除${n}` : `已删除${n}`
  const started = Date.now()
  enqueue(label, UNDO_MS, {
    undo: () => {
      restore(gone)
      // 专注阅读里撤销时回到刚才那封
      if (current && neighbor && useStore.getState().selectedId === neighbor.id) useStore.setState({ selectedId: current })
    },
    commit: async () => {
      let ok = true
      for (const b of batches(list)) {
        try {
          if (api.isTauri) await (to ? api.moveMails(toBatch(b), to) : api.deleteMails(toBatch(b)))
        } catch (e) {
          ok = false
          restore(b.ids, String(e))
          continue
        }
        await new Promise((r) => setTimeout(r, Math.max(0, EXIT_MS - (Date.now() - started))))
        // id 留在 deleting 里：之前就发出的同步请求可能把它带回来，不能让它重新出现
        useStore.setState((s) => ({
          mails: s.mails.filter((x) => !b.ids.has(x.id)),
          searchResults: s.searchResults?.filter((x) => !b.ids.has(x.id)) ?? null,
        }))
      }
      return ok
    },
  })
}

export const useStore = create<State>((set, get) => ({
  accounts: api.isTauri ? [] : demoAccounts,
  mails: api.isTauri ? [] : demoMails,
  accountId: api.isTauri ? '' : demoAccounts[0].id,
  folder: 'inbox',
  filter: 'all',
  query: '',
  onlyAttachments: false,
  searchResults: null,
  selectedId: null,
  focused: false,
  fresh: new Set(),
  deleting: new Set(),
  checked: new Set(),
  hasMore: {},
  loadingMore: false,
  compose: null,
  addAccountOpen: false,
  settingsOpen: false,
  syncing: false,
  error: null,
  lastSync: '',
  toast: null,

  init: async () => {
    if (!api.isTauri) return
    const list = (await api.listAccounts()).map(toAccount)
    set({ accounts: list, accountId: list[0]?.id ?? '', addAccountOpen: list.length === 0 })
    // 先用本地缓存秒开，再联网同步
    await Promise.all(list.map(async (a) => applyView(a.id, 'inbox', await api.cachedFolder(a.id, 'inbox'))))
    // 已发送用来补全会话，读不到也不影响收件箱
    await Promise.all(list.map(async (a) => applyView(a.id, 'sent', await api.cachedFolder(a.id, 'sent')))).catch(() => {})
    if (list.length) await get().sync()
  },

  sync: async (opts) => {
    const s = get()
    if (!api.isTauri || !s.accountId) return
    const folder = realFolder(s.folder)
    // 当前文件夹之外，所有账号的收件箱也一起检查，这样停在哪里都能收到新邮件提醒
    const jobs = new Map<string, [string, FolderKind]>()
    for (const id of syncTargets(s)) jobs.set(folderKey(id, folder), [id, folder])
    for (const a of s.accounts) jobs.set(folderKey(a.id, 'inbox'), [a.id, 'inbox'])
    // 会话里要有自己的回复，顺带更新已发送；定时轮询时跳过，少连几次服务器
    if (!opts?.notify && useSettings.getState().threads && folder === 'inbox') {
      for (const id of syncTargets(s)) void syncFolder(id, 'sent').catch(() => {})
    }
    const added: Mail[] = []
    let error: string | null = null
    await Promise.all(
      [...jobs.values()].map(async ([id, f]) => {
        try {
          const fresh = await syncFolder(id, f, 0, opts?.notify)
          if (f === 'inbox') added.push(...fresh)
        } catch (e) {
          // 一个账号出错不影响其他账号
          const name = s.accounts.length > 1 ? `${s.accounts.find((a) => a.id === id)?.name ?? id}：` : ''
          error ??= name + String(e)
        }
      }),
    )
    set(error ? { error } : { error: null, lastSync: new Date().toTimeString().slice(0, 8) })
    if (opts?.notify && added.length && document.hasFocus()) playScene('arrive')
    if (opts?.notify && added.length && useSettings.getState().notify) void notifyNew(added)
  },

  loadMore: async () => {
    const s = get()
    if (!api.isTauri || s.loadingMore) return
    const folder = realFolder(s.folder)
    set({ loadingMore: true })
    try {
      await Promise.all(
        syncTargets(s)
          .filter((id) => s.hasMore[folderKey(id, folder)])
          .map((id) => syncFolder(id, folder, 100)),
      )
    } catch (e) {
      set({ error: String(e) })
    } finally {
      set({ loadingMore: false })
    }
  },

  addAccount: async (config, password) => {
    await api.addAccount(config, password)
    const list = (await api.listAccounts()).map(toAccount)
    set({ accounts: list, accountId: config.id, folder: 'inbox', addAccountOpen: false })
    await get().sync()
  },

  removeAccount: async (id) => {
    await api.removeAccount(id)
    const list = (await api.listAccounts()).map(toAccount)
    set((s) => ({
      accounts: list,
      mails: s.mails.filter((m) => m.accountId !== id),
      accountId: s.accountId === id ? (list[0]?.id ?? '') : s.accountId,
      addAccountOpen: list.length === 0,
    }))
  },

  setAccount: (accountId) => {
    useContacts.setState({ open: false })
    set({ accountId, selectedId: null, focused: false, searchResults: null, checked: new Set() })
    if (['junk', 'trash'].includes(get().folder) && !selectHasTrash(get())) set({ folder: 'inbox' })
    void loadFolderThenSync()
  },
  setFolder: (folder) => {
    useContacts.setState({ open: false })
    set({ folder, selectedId: null, focused: false, searchResults: null, checked: new Set() })
    void loadFolderThenSync()
  },
  setFilter: (filter) => set({ filter, checked: new Set() }),
  setQuery: (query) => {
    set({ query, checked: new Set() })
    void runSearch()
  },
  setOnlyAttachments: (onlyAttachments) => {
    set({ onlyAttachments })
    void runSearch()
  },

  select: (id) => {
    const unread = rowMails(get(), id).filter((m) => m.unread).map((m) => m.id)
    set({ selectedId: id, fresh: new Set(unread) })
    if (unread.length) get().setFlags(unread, 'seen', true)
  },

  openMail: (id) => {
    const s = get()
    const mail = s.mails.find((m) => m.id === id)
    if (!mail) return
    useContacts.setState({ open: false })
    set({
      accountId: s.accountId === ALL_ACCOUNTS ? ALL_ACCOUNTS : mail.accountId,
      folder: mail.folder, filter: 'all', query: '', onlyAttachments: false, searchResults: null, checked: new Set(), settingsOpen: false,
    })
    get().select(id)
  },

  setFocused: (focused) => set({ focused: focused && get().selectedId !== null }),
  back: () => set(isSingle() ? { focused: false, selectedId: null } : { focused: false }),
  step: (delta) => {
    const { list, index } = position(get())
    const next = list[index + delta]
    if (index >= 0 && next) get().select(next.id)
  },

  toggleStar: (id) => {
    // 会话里任何一封有星标都算已加；取消时全部取消
    const starred = rowMails(get(), id).filter((m) => m.starred).map((m) => m.id)
    if (starred.length) get().setFlags(starred, 'flagged', false)
    else get().setFlags([id], 'flagged', true)
  },
  markUnread: (id) => get().setFlags([id], 'seen', false),

  setFlags: (ids, flag, on) => {
    const flags: Flags = flag === 'seen' ? { unread: !on } : { starred: on }
    const undone: Flags = flag === 'seen' ? { unread: on } : { starred: !on }
    const list = lookup(get(), ids).filter((m) => (flag === 'seen' ? m.unread === on : m.starred !== on))
    if (!list.length) return
    set((s) => patch(s, new Set(list.map((m) => m.id)), flags))
    if (!api.isTauri) return
    for (const b of batches(list)) {
      for (const id of b.ids) overlay.set(id, { flags: { ...overlay.get(id)?.flags, ...flags }, until: Infinity })
      api.setFlag(toBatch(b), flag, on).then(
        () => {
          for (const id of b.ids) {
            const o = overlay.get(id)
            if (o) o.until = Date.now() + 5000
          }
        },
        (e) => {
          // 服务器同步失败时回滚
          for (const id of b.ids) overlay.delete(id)
          set((s) => ({ ...patch(s, b.ids, undone), error: String(e) }))
        },
      )
    }
  },

  check: (id, range) => {
    const { list } = position(get())
    const from = list.findIndex((m) => m.id === (anchor ?? get().selectedId))
    const to = list.findIndex((m) => m.id === id)
    set((s) => {
      const checked = new Set(s.checked)
      if (range && from >= 0) {
        for (const m of list.slice(Math.min(from, to), Math.max(from, to) + 1)) checked.add(m.id)
      } else if (!checked.delete(id)) checked.add(id)
      return { checked }
    })
    if (!range || from < 0) anchor = id
  },
  checkAll: () => set((s) => ({ checked: new Set(position(s).list.map((m) => m.id)) })),
  clearChecked: () => {
    anchor = null
    set({ checked: new Set() })
  },

  remove: (ids, exact) => relocate(exact ? [ids].flat() : expandRows(get(), [ids].flat()), null),
  move: (ids, to) => relocate(expandRows(get(), [ids].flat()), to),

  openCompose: (init) => {
    const open = get().compose
    if (!open) return set({ compose: init })
    if (init.draftId === open.draftId) return
    if (init.error || init.attachments) {
      // 撤销发送或发送失败要恢复的邮件不能丢，排队等当前这封关掉
      composeQueue.push(init)
      get().showToast('关闭当前写信窗后，会重新打开刚才那封邮件')
    } else get().showToast('请先发送或关闭正在写的邮件')
  },
  closeCompose: () => set({ compose: composeQueue.shift() ?? null }),
  setAddAccount: (addAccountOpen) => set({ addAccountOpen }),
  setSettings: (settingsOpen) => set({ settingsOpen }),
  showToast: (toast) => {
    set({ toast })
    setTimeout(() => get().toast === toast && set({ toast: null }), 4000)
  },
}))

/** 切换账号/文件夹：先读缓存立刻显示，再联网同步 */
async function loadFolderThenSync() {
  const s = useStore.getState()
  if (api.isTauri && s.accountId) {
    const folder = realFolder(s.folder)
    for (const id of syncTargets(s)) {
      applyView(id, folder, await api.cachedFolder(id, folder))
    }
  }
  await useStore.getState().sync()
}

/** 当前列表后面服务器上是否还有更早的邮件 */
export const selectHasMore = (s: State) => syncTargets(s).some((id) => s.hasMore[folderKey(id, realFolder(s.folder))])

/** 所有账号收件箱的未读总数 */
export const selectUnread = (s: State) => s.mails.filter((m) => m.folder === 'inbox' && m.unread && !s.deleting.has(m.id)).length

/** 全文搜索（桌面端走 SQLite FTS，浏览器预览时只做本地过滤） */
async function runSearch() {
  const { query, onlyAttachments, accountId } = useStore.getState()
  if (!api.isTauri || !query.trim()) {
    useStore.setState({ searchResults: null })
    return
  }
  const seq = ++searchSeq
  try {
    const res = await api.searchMails(query, accountId === ALL_ACCOUNTS ? null : accountId, onlyAttachments)
    if (seq === searchSeq) useStore.setState({ searchResults: res })
  } catch (e) {
    useStore.setState({ error: String(e) })
  }
}

async function notifyNew(added: Mail[]) {
  const list = added.filter((m) => !notified.has(m.id)).sort((a, b) => b.ts - a.ts)
  if (!list.length) return
  for (const m of list) notified.add(m.id)
  const { accounts } = useStore.getState()
  try {
    await api.notifyMail(
      list.map((m) => ({
        id: m.id,
        account: accounts.find((a) => a.id === m.accountId)?.name ?? m.accountId,
        from: m.fromName,
        color: api.colorOf(m.fromName),
        subject: m.subject,
        preview: m.preview,
      })),
      useSettings.getState().notifySound,
    )
  } catch {
    /* 通知失败不影响收信 */
  }
}

/** 收件箱按会话合并显示；搜索和其他文件夹逐封列出 */
const grouping = (s: State) => s.folder === 'inbox' && !s.query.trim() && useSettings.getState().threads

/** 列表里这一行包含的邮件（只算当前文件夹的，新的在前） */
export function rowMails(s: State, id: string): Mail[] {
  const row = grouping(s) ? threadsOf(s.mails).get(id)?.filter((m) => m.folder === s.folder) : undefined
  return row?.length ? row : lookup(s, [id])
}

/** 行 → 其中的全部邮件 id，批量操作用 */
export const expandRows = (s: State, ids: string[]) => [
  ...new Set(ids.flatMap((id) => rowMails(s, id).filter((m) => !s.deleting.has(m.id)).map((m) => m.id))),
]

/** 阅读区显示的整个会话，包含自己发出的回复（新的在前） */
export function threadMails(s: State, id: string): Mail[] {
  const all = grouping(s) ? threadsOf(s.mails).get(id)?.filter((m) => !s.deleting.has(m.id)) : undefined
  return all?.length ? all : lookup(s, [id])
}

/** 会话合并成一行，用最新一封代表；正在删除的行保留到滑出动画结束 */
function collapse(s: State, list: Mail[]): Mail[] {
  if (!grouping(s)) return list
  const threads = threadsOf(s.mails)
  const seen = new Set<Mail[]>()
  const pass = new Set(list.map((m) => m.id))
  const out: Mail[] = []
  for (const m of list) {
    const t = threads.get(m.id)
    if (!t) {
      out.push(m)
      continue
    }
    if (seen.has(t)) continue
    seen.add(t)
    const mine = t.filter((x) => pass.has(x.id))
    out.push(mine.find((x) => !s.deleting.has(x.id)) ?? mine[0])
  }
  return out
}

/** 当前文件夹 + 筛选 + 搜索后的邮件列表（桌面端搜索结果来自后端） */
export function selectVisible(s: State): Mail[] {
  const sorted = (list: Mail[]) => [...list].sort((a, b) => b.ts - a.ts || b.uid - a.uid)
  if (s.searchResults) {
    return sorted(
      s.searchResults.filter((m) => m.id === s.selectedId || (s.filter === 'unread' ? m.unread : s.filter === 'read' ? !m.unread : true)),
    )
  }
  const q = s.query.trim().toLowerCase()
  const open = new Set(s.selectedId ? rowMails(s, s.selectedId).map((m) => m.id) : [])
  const list = sorted(
    s.mails.filter((m) => {
      if (s.accountId !== ALL_ACCOUNTS && m.accountId !== s.accountId) return false
      if (s.folder === 'starred' ? !m.starred : m.folder !== s.folder) return false
      // 当前选中的邮件始终留在列表里：“未读”筛选下一点开就消失会让下面的邮件顺位上移，双击会点到别的邮件
      if (!open.has(m.id) && s.filter === 'unread' && !m.unread) return false
      if (!open.has(m.id) && s.filter === 'read' && m.unread) return false
      if (s.onlyAttachments && m.attachments.length === 0) return false
      if (q && !`${m.fromName}${m.subject}${m.preview}`.toLowerCase().includes(q)) return false
      return true
    }),
  )
  return collapse(s, list)
}

/** 当前邮件在列表里的位置 */
export function position(s: State): { list: Mail[]; index: number } {
  const list = selectVisible(s).filter((m) => !s.deleting.has(m.id))
  // 会话来了新邮件后，代表这一行的邮件会变，选中的仍是同一行
  const row = new Set(s.selectedId ? rowMails(s, s.selectedId).map((m) => m.id) : [])
  return { list, index: list.findIndex((m) => row.has(m.id)) }
}
