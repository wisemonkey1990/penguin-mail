import { create } from 'zustand'
import * as api from './api'
import { bindContactsNotice, useContacts } from './contacts'
import { isSingle } from './layout'
import { accounts as demoAccounts, mails as demoMails } from './mockData'
import { enqueue } from './pending'
import { playScene } from './scene'
import { useSettings } from './settings'
import { threadsOf } from './threads'
import { ALL_ACCOUNTS, type Account, type ComposeInit, type FolderKind, type Mail } from './types'

export type Filter = 'all' | 'unread' | 'read'

export interface CachedBody {
  body: string[]
  html?: string
}

/** 前端最多在内存里保留 60 封邮件的完整正文/HTML（LRU 淘汰），把常驻内存压到极低 */
const MAX_BODY_CACHE = 60
const bodyOrder: string[] = []
const bodyLoading = new Set<string>()

interface State {
  accounts: Account[]
  mails: Mail[]
  /** 按需加载并受 LRU 上限保护的正文缓存（mail.id → body/html） */
  bodies: Record<string, CachedBody>
  /** 具体账号 id，或 ALL_ACCOUNTS（统一收件箱） */
  accountId: string
  folder: FolderKind
  filter: Filter
  query: string
  onlyAttachments: boolean
  searchResults: Mail[] | null
  serverSearching: boolean
  outbox: api.OutboxEntry[]
  outboxOpen: boolean
  labels: api.LabelItem[]
  activeLabelId: string | null
  followUps: api.FollowUpEntry[]
  followUpsOpen: boolean
  unsubscribedIds: Record<string, true>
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
  paletteOpen: boolean
  syncing: boolean
  error: string | null
  lastSync: string
  toast: string | null

  init: () => Promise<void>
  sync: (opts?: { notify?: boolean; accountId?: string }) => Promise<void>
  loadMore: () => Promise<void>
  searchOnServer: () => Promise<void>
  ensureBodies: (mails: Mail[]) => Promise<void>
  refreshOutbox: () => Promise<void>
  saveToOutbox: (id: string, accountId: string, out: api.OutMail, lastError: string, sendAt?: number) => Promise<void>
  retryOutboxItem: (id: string) => Promise<void>
  removeOutboxItem: (id: string) => Promise<void>
  flushOutboxQueue: () => Promise<void>
  reloadCachedInbox: () => Promise<void>
  setOutboxOpen: (open: boolean) => void
  refreshLabels: () => Promise<void>
  saveLabel: (name: string, color: string, id?: string) => Promise<api.LabelItem | null>
  deleteLabel: (id: string) => Promise<void>
  toggleMailLabel: (mail: Mail, labelId: string) => Promise<void>
  setActiveLabel: (id: string | null) => void
  refreshFollowUps: () => Promise<void>
  setFollowUp: (mail: Mail, dueAt: number) => Promise<void>
  updateFollowUpStatus: (accountId: string, messageId: string, status: api.FollowUpEntry['status']) => Promise<void>
  removeFollowUp: (accountId: string, messageId: string) => Promise<void>
  setFollowUpsOpen: (open: boolean) => void
  markUnsubscribed: (mailId: string) => void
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
  setPaletteOpen: (open: boolean) => void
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

/** 在当前列表和搜索结果里找邮件（不分配合并数组） */
export function findMail(s: Pick<State, 'mails' | 'searchResults'>, id: string | null): Mail | undefined {
  if (!id) return undefined
  return s.mails.find((m) => m.id === id) ?? s.searchResults?.find((m) => m.id === id)
}

/** 把按需加载的正文/HTML 合并到邮件对象上（用于回复引用、翻译、联系人落款等） */
export function hydrateMail(s: Pick<State, 'bodies'>, m: Mail): Mail {
  const hit = s.bodies[m.id]
  if (!hit) return m
  return { ...m, body: hit.body, html: hit.html, bodyLoaded: true }
}

const lookup = (s: State, ids: string[]) => {
  const want = new Set(ids)
  const found = new Map<string, Mail>()
  if (s.searchResults) for (const m of s.searchResults) if (want.has(m.id)) found.set(m.id, m)
  for (const m of s.mails) if (want.has(m.id)) found.set(m.id, m)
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
let searchTimer: ReturnType<typeof setTimeout> | null = null
/** 与 index.css 里 .row-exit 的总时长一致 */
const EXIT_MS = 300
/** 删除、移动后可以撤销的时间 */
const UNDO_MS = 5000
/** 切换回最近 15 秒内刚同步过的文件夹时直接用缓存，避免重复敲服务器 */
const FOLDER_COOLDOWN_MS = 15_000
const folderLabel: Record<FolderKind, string> = {
  inbox: '收件箱', starred: '星标邮件', drafts: '草稿箱', sent: '已发送', junk: '垃圾邮件', trash: '已删除',
}

let anchor: string | null = null
/** 写信窗已打开时要恢复的其他邮件，等当前这封关掉后依次打开 */
const composeQueue: ComposeInit[] = []
/** 同一文件夹同时只跑一个同步 */
const syncing = new Map<string, Promise<Mail[]>>()
const syncedAt = new Map<string, number>()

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
  const newest = Math.max(0, ...useStore.getState().mails.filter((m) => m.accountId === accountId && m.folder === folder).map((m) => m.uid))
  applyView(accountId, folder, view)
  const key = folderKey(accountId, folder)
  syncedAt.set(key, Date.now())
  const first = !synced.has(key) && newest === 0
  synced.add(key)
  if (first) return []
  const muted = new Set(view.mutedUids)
  return view.mails?.filter((m) => m.unread && m.uid > newest && !muted.has(m.uid)) ?? []
}

function applyView(accountId: string, folder: FolderKind, view: api.FolderView) {
  useStore.setState((s) => {
    if (!view.mails) {
      return { hasMore: { ...s.hasMore, [folderKey(accountId, folder)]: view.hasMore } }
    }
    const nextMails = replaceFolder(s.mails, accountId, folder, view.mails)
    // 清理已经不在列表里的历史 deleting id，防止长时间运行内存泄漏
    const liveIds = new Set(nextMails.map((m) => m.id))
    const nextDeleting = s.deleting.size ? new Set([...s.deleting].filter((id) => liveIds.has(id))) : s.deleting
    return {
      mails: nextMails,
      deleting: nextDeleting,
      hasMore: { ...s.hasMore, [folderKey(accountId, folder)]: view.hasMore },
    }
  })
}

function touchBodyOrder(id: string) {
  const idx = bodyOrder.indexOf(id)
  if (idx >= 0) bodyOrder.splice(idx, 1)
  bodyOrder.push(id)
}

/** 移动或删除：先从列表里滑出，倒计时结束才真正发给服务器；to 为 null 是删除 */
function relocate(ids: string[], to: FolderKind | null) {
  const before = useStore.getState()
  const list = lookup(before, ids).filter((m) => !before.deleting.has(m.id) && m.folder !== to)
  if (!list.length) return
  const gone = new Set(list.map((m) => m.id))
  const current = before.selectedId !== null && gone.has(before.selectedId) ? before.selectedId : null

  let neighbor: Mail | undefined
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
  mails: api.isTauri ? [] : demoMails.map((m) => ({ ...m, bodyLoaded: true })),
  bodies: {},
  accountId: api.isTauri ? '' : demoAccounts[0].id,
  folder: 'inbox',
  filter: 'all',
  query: '',
  onlyAttachments: false,
  searchResults: null,
  serverSearching: false,
  outbox: [],
  outboxOpen: false,
  labels: api.isTauri
    ? []
    : [
        { id: 'lbl-work', name: '项目', color: '#1e6fff' },
        { id: 'lbl-finance', name: '账单', color: '#ea580c' },
      ],
  activeLabelId: null,
  followUps: [],
  followUpsOpen: false,
  unsubscribedIds: {},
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
  paletteOpen: false,
  syncing: false,
  error: null,
  lastSync: '',
  toast: null,

  init: async () => {
    bindContactsNotice(
      (msg) => get().showToast(msg),
      (msg) => set({ error: msg }),
    )
    if (!api.isTauri) return
    const list = (await api.listAccounts()).map(toAccount)
    set({ accounts: list, accountId: list[0]?.id ?? '', addAccountOpen: list.length === 0 })
    // 先用本地缓存秒开（仅摘要，零大正文 IPC），同时载入待发箱、标签与跟进提醒，再联网同步
    await Promise.all([
      ...list.map(async (a) => applyView(a.id, 'inbox', await api.cachedFolder(a.id, 'inbox'))),
      get().refreshOutbox().catch(() => {}),
      get().refreshLabels().catch(() => {}),
      get().refreshFollowUps().catch(() => {}),
    ])
    await Promise.all(list.map(async (a) => applyView(a.id, 'sent', await api.cachedFolder(a.id, 'sent')))).catch(() => {})
    if (list.length) await get().sync()
  },

  sync: async (opts) => {
    const s = get()
    if (!api.isTauri || !s.accountId) return
    const folder = realFolder(s.folder)
    const jobs = new Map<string, [string, FolderKind]>()
    if (opts?.accountId) {
      // IDLE 精准推送：只同步触发通知的那个账号的收件箱，不再全账号重扫
      jobs.set(folderKey(opts.accountId, 'inbox'), [opts.accountId, 'inbox'])
    } else {
      for (const id of syncTargets(s)) jobs.set(folderKey(id, folder), [id, folder])
      for (const a of s.accounts) jobs.set(folderKey(a.id, 'inbox'), [a.id, 'inbox'])
      if (!opts?.notify && useSettings.getState().threads && folder === 'inbox') {
        for (const id of syncTargets(s)) void syncFolder(id, 'sent').catch(() => {})
      }
    }
    const added: Mail[] = []
    let error: string | null = null
    await Promise.all(
      [...jobs.values()].map(async ([id, f]) => {
        try {
          const fresh = await syncFolder(id, f, 0, opts?.notify)
          if (f === 'inbox') added.push(...fresh)
        } catch (e) {
          const name = s.accounts.length > 1 ? `${s.accounts.find((a) => a.id === id)?.name ?? id}：` : ''
          error ??= name + String(e)
        }
      }),
    )
    set(error ? { error } : { error: null, lastSync: new Date().toTimeString().slice(0, 8) })
    // 联网同步成功后若有到期或离线待发邮件，自动在后台补发
    const now = Date.now()
    if (!error && get().outbox.some((e) => e.send_at === 0 || e.send_at <= now)) void get().flushOutboxQueue()
    if (opts?.notify && added.length && document.hasFocus()) playScene('arrive')
    if (opts?.notify && added.length && useSettings.getState().notify) void notifyNew(added)
  },

  searchOnServer: async () => {
    const s = get()
    const q = s.query.trim()
    if (!api.isTauri || !q || s.serverSearching) return
    const folder = realFolder(s.folder)
    const targets = syncTargets(s).filter((id) => !s.accounts.find((a) => a.id === id)?.cloud)
    if (!targets.length) {
      s.showToast('当前账号为 Cloud Mail，请点“加载更早的邮件”后再搜索')
      return
    }
    set({ serverSearching: true })
    try {
      const merged = new Map<string, Mail>((s.searchResults ?? []).map((m) => [m.id, m]))
      let remoteAdded = 0
      await Promise.all(
        targets.map(async (id) => {
          const hits = await api.searchServer(id, folder, q)
          for (const m of hits) {
            if (!merged.has(m.id)) remoteAdded++
            merged.set(m.id, m)
          }
        }),
      )
      set({ searchResults: [...merged.values()] })
      s.showToast(remoteAdded > 0 ? `在服务器上又找到 ${remoteAdded} 封更早的邮件` : '服务器上没有更多匹配的邮件')
    } catch (e) {
      s.showToast(`服务器搜索失败：${e}`)
    } finally {
      set({ serverSearching: false })
    }
  },

  refreshOutbox: async () => {
    if (!api.isTauri) return
    const list = await api.listOutbox()
    set({ outbox: list })
  },

  saveToOutbox: async (id, accountId, out, lastError, sendAt = 0) => {
    if (!api.isTauri) return
    await api.enqueueOutbox(id, accountId, out, lastError, sendAt)
    await get().refreshOutbox()
    if (sendAt > 0) {
      const d = new Date(sendAt)
      const label = `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 5)}`
      get().showToast(`已排程定时发送（${label}），最小化到托盘也会准点发出`)
    } else {
      get().showToast('已存入待发箱，网络恢复后将自动发送')
    }
  },

  retryOutboxItem: async (id) => {
    if (!api.isTauri) return
    try {
      await api.retryOutbox(id)
      await get().refreshOutbox()
      get().showToast('待发邮件已发出')
      playScene('send')
      setTimeout(() => void get().sync(), 2500)
    } catch (e) {
      await get().refreshOutbox()
      get().showToast(`重试发送失败：${e}`)
    }
  },

  removeOutboxItem: async (id) => {
    if (!api.isTauri) return
    await api.removeOutbox(id)
    await get().refreshOutbox()
  },

  flushOutboxQueue: async () => {
    if (!api.isTauri || !get().outbox.length) return
    try {
      const res = await api.flushOutbox()
      await get().refreshOutbox()
      if (res.sent > 0) {
        get().showToast(`待发箱已自动发出 ${res.sent} 封邮件`)
        playScene('send')
      }
    } catch {
      /* 下次同步再试 */
    }
  },

  reloadCachedInbox: async () => {
    if (!api.isTauri) return
    await Promise.all(get().accounts.map(async (a) => applyView(a.id, 'inbox', await api.cachedFolder(a.id, 'inbox'))))
  },

  setOutboxOpen: (outboxOpen) => set({ outboxOpen }),

  refreshLabels: async () => {
    if (!api.isTauri) return
    set({ labels: await api.listLabels() })
  },

  saveLabel: async (name, color, id) => {
    const trimmed = name.trim()
    if (!trimmed) return null
    const labelId = id ?? `lbl-${Date.now().toString(36)}`
    try {
      const item = await api.upsertLabel(labelId, trimmed, color)
      set((s) => ({
        labels: s.labels.some((l) => l.id === item.id)
          ? s.labels.map((l) => (l.id === item.id ? item : l))
          : [...s.labels, item],
      }))
      return item
    } catch (e) {
      get().showToast(`保存标签失败：${e}`)
      return null
    }
  },

  deleteLabel: async (id) => {
    try {
      await api.deleteLabel(id)
      const strip = (m: Mail) => (m.labels?.includes(id) ? { ...m, labels: m.labels.filter((x) => x !== id) } : m)
      set((s) => ({
        labels: s.labels.filter((l) => l.id !== id),
        activeLabelId: s.activeLabelId === id ? null : s.activeLabelId,
        mails: s.mails.map(strip),
        searchResults: s.searchResults?.map(strip) ?? null,
      }))
    } catch (e) {
      get().showToast(`删除标签失败：${e}`)
    }
  },

  toggleMailLabel: async (mail, labelId) => {
    const cur = mail.labels ?? []
    const on = !cur.includes(labelId)
    const nextLabels = on ? [...cur, labelId] : cur.filter((x) => x !== labelId)
    const apply = (m: Mail) => (m.id === mail.id ? { ...m, labels: nextLabels } : m)
    set((s) => ({ mails: s.mails.map(apply), searchResults: s.searchResults?.map(apply) ?? null }))
    try {
      await api.setMailLabel(mail.accountId, mail.folder, mail.uid, labelId, on)
    } catch (e) {
      // 回滚
      const revert = (m: Mail) => (m.id === mail.id ? { ...m, labels: cur } : m)
      set((s) => ({ mails: s.mails.map(revert), searchResults: s.searchResults?.map(revert) ?? null }))
      get().showToast(`更新标签失败：${e}`)
    }
  },

  setActiveLabel: (activeLabelId) => {
    useContacts.setState({ open: false })
    set({ activeLabelId, selectedId: null, focused: false, searchResults: null, query: '', checked: new Set() })
  },

  refreshFollowUps: async () => {
    if (!api.isTauri) return
    set({ followUps: await api.listFollowUps() })
  },

  setFollowUp: async (mail, dueAt) => {
    const key = mail.messageId || `uid:${mail.folder}:${mail.uid}`
    const peer = mail.folder === 'sent' ? mail.to || mail.fromName : mail.fromName || mail.fromAddress
    const entry = await api.setFollowUp(mail.accountId, key, mail.folder, mail.uid, mail.subject, peer, dueAt)
    set((s) => ({
      followUps: [
        entry,
        ...s.followUps.filter((f) => !(f.account_id === entry.account_id && f.message_id === entry.message_id)),
      ],
    }))
    const d = new Date(dueAt)
    get().showToast(`已设跟进提醒：${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 5)}`)
  },

  updateFollowUpStatus: async (accountId, messageId, status) => {
    await api.updateFollowUpStatus(accountId, messageId, status)
    set((s) => ({
      followUps: s.followUps.map((f) => (f.account_id === accountId && f.message_id === messageId ? { ...f, status } : f)),
    }))
  },

  removeFollowUp: async (accountId, messageId) => {
    await api.removeFollowUp(accountId, messageId)
    set((s) => ({
      followUps: s.followUps.filter((f) => !(f.account_id === accountId && f.message_id === messageId)),
    }))
  },

  setFollowUpsOpen: (followUpsOpen) => set({ followUpsOpen }),

  markUnsubscribed: (mailId) => set((s) => ({ unsubscribedIds: { ...s.unsubscribedIds, [mailId]: true } })),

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

  ensureBodies: async (list) => {
    if (!api.isTauri || !list.length) return
    const cur = get().bodies
    const need: Mail[] = []
    for (const m of list) {
      if (m.bodyLoaded || cur[m.id] || bodyLoading.has(m.id)) {
        if (cur[m.id]) touchBodyOrder(m.id)
        continue
      }
      bodyLoading.add(m.id)
      need.push(m)
    }
    if (!need.length) return
    try {
      const refs: [string, FolderKind, number][] = need.map((m) => [m.accountId, m.folder, m.uid])
      const loaded = await api.getMailBodies(refs)
      set((s) => {
        const next = { ...s.bodies }
        for (const m of need) {
          const raw = loaded[m.id]
          next[m.id] = raw
            ? {
                body: raw.body ? raw.body.split(/\r?\n/).filter((l) => l.trim() !== '') : [],
                html: raw.html ?? undefined,
              }
            : { body: [], html: undefined }
          touchBodyOrder(m.id)
        }
        while (bodyOrder.length > MAX_BODY_CACHE) {
          const evict = bodyOrder.shift()
          if (evict && evict !== s.selectedId) delete next[evict]
        }
        return { bodies: next }
      })
    } finally {
      for (const m of need) bodyLoading.delete(m.id)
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
    set((s) => {
      const nextBodies: Record<string, CachedBody> = {}
      for (const [k, v] of Object.entries(s.bodies)) if (!k.startsWith(`${id}|`)) nextBodies[k] = v
      return {
        accounts: list,
        mails: s.mails.filter((m) => m.accountId !== id),
        bodies: nextBodies,
        accountId: s.accountId === id ? (list[0]?.id ?? '') : s.accountId,
        addAccountOpen: list.length === 0,
      }
    })
  },

  setAccount: (accountId) => {
    useContacts.setState({ open: false })
    set({ accountId, activeLabelId: null, selectedId: null, focused: false, searchResults: null, checked: new Set() })
    if (['junk', 'trash'].includes(get().folder) && !selectHasTrash(get())) set({ folder: 'inbox' })
    void loadFolderThenSync()
  },
  setFolder: (folder) => {
    useContacts.setState({ open: false })
    set({ folder, activeLabelId: null, selectedId: null, focused: false, searchResults: null, checked: new Set() })
    void loadFolderThenSync()
  },
  setFilter: (filter) => set({ filter, checked: new Set() }),
  setQuery: (query) => {
    set({ query, checked: new Set() })
    scheduleSearch()
  },
  setOnlyAttachments: (onlyAttachments) => {
    set({ onlyAttachments })
    void runSearch()
  },

  select: (id) => {
    const s = get()
    const unread = rowMails(s, id).filter((m) => m.unread).map((m) => m.id)
    set({ selectedId: id, fresh: new Set(unread) })
    if (unread.length) get().setFlags(unread, 'seen', true)
    // 秒级加载当前会话正文 + 静默预取上下相邻两封，J/K 切换零等待
    const currentThread = threadMails(get(), id)
    const { list, index } = position(get())
    const neighbors = [list[index + 1], list[index - 1]].filter((m): m is Mail => !!m)
    void get().ensureBodies([...currentThread, ...neighbors])
  },

  openMail: (id) => {
    const s = get()
    const mail = findMail(s, id)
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
      composeQueue.push(init)
      get().showToast('关闭当前写信窗后，会重新打开刚才那封邮件')
    } else get().showToast('请先发送或关闭正在写的邮件')
  },
  closeCompose: () => set({ compose: composeQueue.shift() ?? null }),
  setAddAccount: (addAccountOpen) => set({ addAccountOpen }),
  setSettings: (settingsOpen) => set({ settingsOpen }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  showToast: (toast) => {
    set({ toast })
    setTimeout(() => get().toast === toast && set({ toast: null }), 4000)
  },
}))

/** 切换账号/文件夹：并发读缓存立刻显示；若刚同步过则跳过多余网络往返 */
async function loadFolderThenSync() {
  const s = useStore.getState()
  if (!api.isTauri || !s.accountId) return
  const folder = realFolder(s.folder)
  const targets = syncTargets(s)
  await Promise.all(targets.map(async (id) => applyView(id, folder, await api.cachedFolder(id, folder))))
  const now = Date.now()
  const needsSync = targets.some((id) => now - (syncedAt.get(folderKey(id, folder)) ?? 0) > FOLDER_COOLDOWN_MS)
  if (needsSync) await useStore.getState().sync()
}

/** 当前列表后面服务器上是否还有更早的邮件 */
export const selectHasMore = (s: State) => syncTargets(s).some((id) => s.hasMore[folderKey(id, realFolder(s.folder))])

/** 所有账号收件箱的未读总数 */
export const selectUnread = (s: State) => {
  let n = 0
  for (const m of s.mails) if (m.folder === 'inbox' && m.unread && !s.deleting.has(m.id)) n++
  return n
}

/** 搜索防抖：连续打字或拼音输入法组合时不反复敲 SQLite IPC */
function scheduleSearch() {
  if (searchTimer) clearTimeout(searchTimer)
  const q = useStore.getState().query.trim()
  if (!api.isTauri || !q) {
    searchSeq++
    useStore.setState({ searchResults: null })
    return
  }
  searchTimer = setTimeout(() => void runSearch(), 150)
}

/** 全文搜索（桌面端走 SQLite FTS + 操作符解析，浏览器预览时只做本地过滤） */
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

/** 收件箱按会话合并显示；标签视图、搜索和其他文件夹逐封列出 */
const grouping = (s: State) => !s.activeLabelId && s.folder === 'inbox' && !s.query.trim() && useSettings.getState().threads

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
      if (s.activeLabelId) {
        if (!m.labels?.includes(s.activeLabelId)) return false
      } else if (s.folder === 'starred' ? !m.starred : m.folder !== s.folder) {
        return false
      }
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
  const row = new Set(s.selectedId ? rowMails(s, s.selectedId).map((m) => m.id) : [])
  return { list, index: list.findIndex((m) => row.has(m.id)) }
}
