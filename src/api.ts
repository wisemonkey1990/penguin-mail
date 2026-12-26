import { invoke } from '@tauri-apps/api/core'
import type { Contact } from './contacts'
import type { FolderKind, Mail, MailSecurity, UnsubscribeInfo } from './types'

/** 是否运行在 Tauri 桌面壳里（浏览器预览时为 false，使用示例数据） */
export const isTauri = '__TAURI_INTERNALS__' in window

export interface AccountConfig {
  id: string
  name: string
  address: string
  imap_host: string
  imap_port: number
  smtp_host: string
  smtp_port: number
  save_sent_copy: boolean
  /** 'cloud' 是 Cloud Mail 的 HTTP 接口，其余都是 IMAP/SMTP */
  kind?: string
  /** Cloud Mail 服务器地址 */
  api_base?: string
}

interface RawMail {
  account: string
  uid: number
  folder: string
  message_id: string
  references?: string[]
  from_name: string
  from_address: string
  to: string
  cc: string
  delivered_to?: string
  subject: string
  preview: string
  body?: string
  html?: string | null
  date: string
  ts?: number
  unread: boolean
  starred: boolean
  attachments: { name: string; size: number }[]
  security?: MailSecurity | null
  unsubscribe?: UnsubscribeInfo | null
  labels?: string[]
}

export interface MailBody {
  body: string
  html: string | null
}

export interface Provider {
  key: string
  name: string
  imap_host: string
  imap_port: number
  smtp_host: string
  smtp_port: number
  /** 服务器是否在 SMTP 发信后自动保存到“已发送” */
  autoSaveSent: boolean
  hint: string
}

export const providers: Provider[] = [
  { key: 'qq', name: 'QQ邮箱', imap_host: 'imap.qq.com', imap_port: 993, smtp_host: 'smtp.qq.com', smtp_port: 465, autoSaveSent: true, hint: '网页版 QQ 邮箱 → 设置 → 账号 → 开启 IMAP/SMTP 服务，生成授权码（支持 qq.com / foxmail.com）' },
  { key: '163', name: '163邮箱', imap_host: 'imap.163.com', imap_port: 993, smtp_host: 'smtp.163.com', smtp_port: 465, autoSaveSent: true, hint: '网页版 163 邮箱 → 设置 → POP3/SMTP/IMAP，开启服务并获取授权码' },
  { key: '126', name: '126邮箱', imap_host: 'imap.126.com', imap_port: 993, smtp_host: 'smtp.126.com', smtp_port: 465, autoSaveSent: true, hint: '网页版 126 邮箱 → 设置 → POP3/SMTP/IMAP，开启服务并获取授权码' },
  { key: 'yeah', name: 'yeah.net', imap_host: 'imap.yeah.net', imap_port: 993, smtp_host: 'smtp.yeah.net', smtp_port: 465, autoSaveSent: true, hint: '网页版 yeah.net → 设置 → POP3/SMTP/IMAP，开启服务并获取授权码' },
  { key: 'gmail', name: 'Gmail', imap_host: 'imap.gmail.com', imap_port: 993, smtp_host: 'smtp.gmail.com', smtp_port: 465, autoSaveSent: true, hint: '需开启两步验证，并在 myaccount.google.com/apppasswords 生成 16 位应用专用密码' },
  { key: 'icloud', name: 'iCloud 邮件', imap_host: 'imap.mail.me.com', imap_port: 993, smtp_host: 'smtp.mail.me.com', smtp_port: 587, autoSaveSent: true, hint: '在 account.apple.com → 登录与安全 → App 专用密码中生成' },
  { key: 'outlook', name: 'Outlook', imap_host: 'outlook.office365.com', imap_port: 993, smtp_host: 'smtp.office365.com', smtp_port: 587, autoSaveSent: true, hint: '需使用应用密码；仅支持 OAuth 的账号暂不能接入' },
  { key: 'exmail', name: '腾讯企业邮', imap_host: 'imap.exmail.qq.com', imap_port: 993, smtp_host: 'smtp.exmail.qq.com', smtp_port: 465, autoSaveSent: true, hint: '若开启安全登录，请在企业邮 → 设置 → 账户 → 客户端专用密码中生成' },
  { key: 'aliyun', name: '阿里个人邮', imap_host: 'imap.aliyun.com', imap_port: 993, smtp_host: 'smtp.aliyun.com', smtp_port: 465, autoSaveSent: true, hint: '网页版 → 设置 → 账户 → POP3/SMTP 及 IMAP/SMTP 中开启 IMAP' },
  { key: 'qiye-aliyun', name: '阿里企业邮', imap_host: 'imap.qiye.aliyun.com', imap_port: 993, smtp_host: 'smtp.qiye.aliyun.com', smtp_port: 465, autoSaveSent: true, hint: '若开启三方客户端安全密码，请在设置 → 账户与安全中生成' },
  { key: 'qiye-163', name: '网易企业邮', imap_host: 'imaphz.qiye.163.com', imap_port: 993, smtp_host: 'smtphz.qiye.163.com', smtp_port: 465, autoSaveSent: true, hint: '如开启客户端授权密码，请使用授权密码登录' },
  { key: 'cloud', name: 'Cloud Mail', imap_host: '', imap_port: 0, smtp_host: '', smtp_port: 0, autoSaveSent: true, hint: '自己部署的 Cloud Mail 服务，用网页版的邮箱地址和密码登录' },
  { key: 'custom', name: '其他 IMAP', imap_host: '', imap_port: 993, smtp_host: '', smtp_port: 465, autoSaveSent: false, hint: '手动填写服务器地址与端口' },
]

const palette = ['#1e6fff', '#d9363e', '#16a34a', '#9333ea', '#ea580c', '#0891b2']
export const colorOf = (s: string) => palette[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % palette.length]

function formatSize(n: number) {
  if (n > 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

function formatDate(iso: string) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return { date: '', time: '', ts: 0 }
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  return {
    date: `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`,
    time: sameDay ? d.toTimeString().slice(0, 5) : `${d.getMonth() + 1}/${d.getDate()}`,
    ts: d.getTime(),
  }
}

export const mailId = (accountId: string, folder: string, uid: number) => `${accountId}|${folder}|${uid}`

function toMail(fallbackAccount: string, r: RawMail): Mail {
  const accountId = r.account || fallbackAccount
  const { date, time, ts } = formatDate(r.date)
  return {
    id: mailId(accountId, r.folder, r.uid),
    uid: r.uid,
    accountId,
    folder: r.folder as FolderKind,
    messageId: r.message_id,
    references: r.references ?? [],
    fromName: r.from_name,
    fromAddress: r.from_address,
    to: r.to,
    cc: r.cc,
    deliveredTo: r.delivered_to || undefined,
    subject: r.subject,
    preview: r.preview,
    body: r.body ? r.body.split(/\r?\n/).filter((l) => l.trim() !== '') : [],
    html: r.html ?? undefined,
    bodyLoaded: r.body !== undefined,
    date,
    time,
    ts: r.ts && r.ts > 0 ? r.ts : ts,
    unread: r.unread,
    starred: r.starred,
    attachments: r.attachments.map((a) => ({ name: a.name, size: formatSize(a.size) })),
    security: r.security ?? undefined,
    unsubscribe: r.unsubscribe ?? undefined,
    labels: r.labels ?? [],
  }
}

// ---------------------------------------------------------------- 账号

export const listAccounts = () => invoke<AccountConfig[]>('list_accounts')
export const addAccount = (config: AccountConfig, password: string) =>
  invoke<AccountConfig>('add_account', { config, password })
export const removeAccount = (id: string) => invoke<void>('remove_account', { id })

// ---------------------------------------------------------------- 邮件

export interface FolderView {
  /** null 表示与已有内容相比没有变化 */
  mails: Mail[] | null
  /** 服务器上还有更早的邮件没载入 */
  hasMore: boolean
  /** 本次同步被本地规则静音/自动处理的新邮件 UID（不弹桌面通知） */
  mutedUids: number[]
}

interface RawFolder {
  items: RawMail[] | null
  has_more: boolean
  muted_uids?: number[]
}

const toView = (accountId: string, r: RawFolder): FolderView => ({
  mails: r.items?.map((m) => toMail(accountId, m)) ?? null,
  hasMore: r.has_more,
  mutedUids: r.muted_uids ?? [],
})

/** 增量同步；more 是额外往前载入几封更早的邮件，background 表示不是用户主动触发的 */
export const fetchFolder = async (accountId: string, folder: FolderKind, more = 0, background = false) =>
  toView(accountId, await invoke<RawFolder>('fetch_folder', { accountId, folder, more, background }))

export const cachedFolder = async (accountId: string, folder: FolderKind) =>
  toView(accountId, await invoke<RawFolder>('cached_folder', { accountId, folder }))

/** 按主键毫秒级加载单封邮件正文与 HTML */
export const getMailBody = (accountId: string, folder: FolderKind, uid: number) =>
  invoke<MailBody | null>('get_mail_body', { accountId, folder, uid })

/** 批量加载多封邮件正文（会话展开、相邻邮件预取） */
export const getMailBodies = (refs: [string, FolderKind, number][]) =>
  invoke<Record<string, MailBody>>('get_mail_bodies', { refs })

/** 通讯录发现候选时只拉取每个发件人最近几封信的落款尾部 */
export const contactBodyTails = () => invoke<Record<string, string>>('contact_body_tails')

export async function searchMails(query: string, accountId: string | null, hasAttachment: boolean): Promise<Mail[]> {
  const raw = await invoke<RawMail[]>('search_mails', { query, accountId, hasAttachment })
  return raw.map((r) => toMail('', r))
}

/** 服务端 IMAP 历史搜索（突破本地最近 100 封窗口） */
export async function searchServer(accountId: string, folder: FolderKind, query: string): Promise<Mail[]> {
  const raw = await invoke<RawMail[]>('search_server', { accountId, folder, query })
  return raw.map((r) => toMail(accountId, r))
}

/** 同一账号、同一文件夹里的一批邮件 */
export interface Batch {
  accountId: string
  folder: FolderKind
  uids: number[]
}

export const setFlag = (b: Batch, flag: 'seen' | 'flagged', on: boolean) => invoke<void>('set_flag', { ...b, flag, on })
export const deleteMails = (b: Batch) => invoke<void>('delete_mails', { ...b })
export const moveMails = (b: Batch, to: FolderKind) => invoke<void>('move_mails', { ...b, to })

const attachmentRef = (m: Mail, index: number) => ({
  accountId: m.accountId,
  folder: m.folder,
  uid: m.uid,
  index,
  name: m.attachments[index].name,
})
export interface AttachmentPreview {
  kind: 'image' | 'text'
  mime: string
  data: string
  truncated: boolean
}

/** 返回保存路径；另存为时用户取消则为 null */
export const downloadAttachment = (m: Mail, index: number, saveAs: boolean) =>
  invoke<string | null>('download_attachment', { ...attachmentRef(m, index), saveAs })
export const openAttachment = (m: Mail, index: number) => invoke<void>('open_attachment', attachmentRef(m, index))
export const readAttachmentPreview = (m: Mail, index: number) =>
  invoke<AttachmentPreview>('read_attachment_preview', attachmentRef(m, index))

// ---------------------------------------------------------------- 发信

export interface OutAttachment {
  name: string
  data: string // base64
}

export interface OutMail {
  to: string
  cc: string
  bcc: string
  subject: string
  text: string
  html: string | null
  attachments: OutAttachment[]
  in_reply_to: string | null
  references?: string[] | null
  forward: { folder: string; uid: number } | null
  draft_id: string | null
  /** 用账号下的哪个地址发（仅 Cloud Mail） */
  from: string | null
}

export const sendMail = (accountId: string, out: OutMail) => invoke<void>('send_mail', { accountId, out })

export interface OutboxEntry {
  id: string
  account_id: string
  created_at: string
  /** 0 表示失败待重发，> 0 表示定时发送的 Unix 毫秒时间戳 */
  send_at: number
  attempts: number
  last_error: string
  out: OutMail
}

export type MatchField = 'from' | 'to' | 'subject' | 'body' | 'has_attachment'

export interface RuleCondition {
  field: MatchField
  value: string
}

export interface RuleActions {
  mark_read: boolean
  star: boolean
  move_to: 'junk' | 'trash' | null
  mute: boolean
}

export interface MailRule {
  id: string
  name: string
  enabled: boolean
  account_id: string | null
  match_all: boolean
  conditions: RuleCondition[]
  actions: RuleActions
}

export interface StorageStats {
  db_bytes: number
  mail_count: number
  html_count: number
  html_raw_bytes: number
  html_stored_bytes: number
  outbox_count: number
}

export interface LabelItem {
  id: string
  name: string
  color: string
}

export interface FollowUpEntry {
  account_id: string
  message_id: string
  folder: FolderKind
  uid: number
  subject: string
  peer: string
  due_at: number
  status: 'open' | 'due' | 'replied' | 'done'
  updated_at: number
}

export const listOutbox = () => invoke<OutboxEntry[]>('list_outbox')
export const enqueueOutbox = (id: string, accountId: string, out: OutMail, lastError: string, sendAt = 0) =>
  invoke<OutboxEntry>('enqueue_outbox', { id, accountId, out, lastError, sendAt })
export const retryOutbox = (id: string) => invoke<void>('retry_outbox', { id })
export const flushOutbox = () => invoke<{ sent: number; failed: number }>('flush_outbox')
export const removeOutbox = (id: string) => invoke<void>('remove_outbox', { id })
export const unsubscribeOneClick = (url: string) => invoke<string>('unsubscribe_one_click', { url })
export const listLabels = () => (isTauri ? invoke<LabelItem[]>('list_labels') : Promise.resolve([]))
export const upsertLabel = (id: string, name: string, color: string) =>
  isTauri ? invoke<LabelItem>('upsert_label', { id, name, color }) : Promise.resolve({ id, name, color })
export const deleteLabel = (id: string) => (isTauri ? invoke<void>('delete_label', { id }) : Promise.resolve())
export const setMailLabel = (accountId: string, folder: FolderKind, uid: number, labelId: string, on: boolean) =>
  isTauri ? invoke<void>('set_mail_label', { accountId, folder, uid, labelId, on }) : Promise.resolve()
export const listFollowUps = () => (isTauri ? invoke<FollowUpEntry[]>('list_follow_ups') : Promise.resolve([]))
export const setFollowUp = (
  accountId: string,
  messageId: string,
  folder: FolderKind,
  uid: number,
  subject: string,
  peer: string,
  dueAt: number,
) =>
  isTauri
    ? invoke<FollowUpEntry>('set_follow_up', { accountId, messageId, folder, uid, subject, peer, dueAt })
    : Promise.resolve({ account_id: accountId, message_id: messageId, folder, uid, subject, peer, due_at: dueAt, status: 'open' as const, updated_at: Math.floor(Date.now() / 1000) })
export const updateFollowUpStatus = (accountId: string, messageId: string, status: 'open' | 'due' | 'replied' | 'done') =>
  isTauri ? invoke<void>('update_follow_up_status', { accountId, messageId, status }) : Promise.resolve()
export const removeFollowUp = (accountId: string, messageId: string) =>
  isTauri ? invoke<void>('remove_follow_up', { accountId, messageId }) : Promise.resolve()
export const loadRules = () => (isTauri ? invoke<MailRule[]>('load_rules') : Promise.resolve([]))
export const saveRules = (rules: MailRule[]) => (isTauri ? invoke<void>('save_rules', { rules }) : Promise.resolve())
export const applyRulesNow = (accountId: string | null) =>
  isTauri ? invoke<{ matched: number; affected: number }>('apply_rules_now', { accountId }) : Promise.resolve({ matched: 0, affected: 0 })
export const getAiSummary = (accountId: string, folder: FolderKind, uid: number) =>
  isTauri ? invoke<string | null>('get_ai_summary', { accountId, folder, uid }) : Promise.resolve(null)
export const saveAiSummary = (accountId: string, folder: FolderKind, uid: number, summary: string) =>
  isTauri ? invoke<void>('save_ai_summary', { accountId, folder, uid, summary }) : Promise.resolve()
export const storageStats = () => invoke<StorageStats>('storage_stats')
export const vacuumCache = () => invoke<StorageStats>('vacuum_cache')
export const saveDraft = (accountId: string, draftId: string, out: OutMail) =>
  invoke<void>('save_draft', { accountId, draftId, out })
export const discardDraft = (accountId: string, draftId: string) =>
  invoke<void>('discard_draft', { accountId, draftId })
/** 存在本机的草稿的完整内容；草稿在服务器上的账号返回 null */
export const loadDraft = (accountId: string, draftId: string) => invoke<OutMail | null>('load_draft', { accountId, draftId })
/** 账号下可以用来发信的地址 */
export const listSenders = (accountId: string) => invoke<string[]>('list_senders', { accountId })
export const setCloseToTray = (on: boolean) => invoke<void>('set_close_to_tray', { on })

// ---------------------------------------------------------------- 系统

export const openUrl = (url: string) =>
  isTauri ? invoke<void>('open_url', { url }) : Promise.resolve(void window.open(url, '_blank', 'noopener'))
export const setUnread = (count: number, badge: number[] | null) => invoke<void>('set_unread', { count, badge })

/** 桌面通知卡片里的一封邮件 */
export interface NoticeItem {
  id: string
  account: string
  from: string
  color: string
  subject: string
  preview: string
}
export const notifyMail = (items: NoticeItem[], sound: boolean) => invoke<void>('notify_mail', { items, sound })
export const quitAck = () => invoke<void>('quit_ack')
export const quitApp = () => invoke<void>('quit_app')
export const showWindow = () => invoke<void>('show_window')
export const getAutostart = () => invoke<boolean>('get_autostart')
export const setAutostart = (on: boolean) => invoke<void>('set_autostart', { on })
export const toggleFullscreen = () => invoke<void>('toggle_fullscreen')
/** 自绘标题栏的按钮；返回操作后窗口是否最大化 */
export const windowAction = (action: 'minimize' | 'maximize' | 'close' | 'state'): Promise<boolean> =>
  isTauri ? invoke<boolean>('window_action', { action }).then((v) => v === true, () => false) : Promise.resolve(false)

// ---------------------------------------------------------------- 通讯录

interface ContactBook {
  contacts: Contact[]
  ignored: string[]
}
export const loadContacts = () => invoke<ContactBook | null>('load_contacts')
export const saveContacts = (book: ContactBook) => invoke<void>('save_contacts', { book })

// ---------------------------------------------------------------- 翻译

/** 密钥只进不出：存进凭据管理器后，界面只能知道有没有 */
export const saveTranslateKey = (base: string, key: string) => invoke<void>('save_translate_key', { base, key })
export const hasTranslateKey = (base: string) => (isTauri ? invoke<boolean>('has_translate_key', { base }) : Promise.resolve(false))
export const translateModels = (base: string) => invoke<string[]>('translate_models', { base })
export const translateChat = (base: string, model: string, system: string, user: string) =>
  isTauri ? invoke<string>('translate_chat', { base, model, system, user }) : Promise.reject(new Error('浏览器预览中无法翻译'))
