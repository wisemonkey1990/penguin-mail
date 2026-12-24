export type FolderKind = 'inbox' | 'starred' | 'drafts' | 'sent' | 'junk' | 'trash'

/** 'all' 表示统一收件箱：所有账号合并显示 */
export const ALL_ACCOUNTS = 'all'

export interface Account {
  id: string
  name: string
  address: string
  color: string
  /** Cloud Mail 账号的服务器地址。这类账号没有垃圾邮件和回收站，草稿只存本机 */
  cloud?: string
}

export interface Attachment {
  name: string
  size: string
}

export interface MailSecurity {
  verdict: 'safe' | 'suspicious' | 'dangerous'
  score: number
  spf?: string
  dkim?: string
  dmarc?: string
  reasons?: string[]
}

export interface UnsubscribeInfo {
  http?: string
  mailto?: string
  one_click: boolean
}

export interface Mail {
  /** 全局唯一：账号|文件夹|UID */
  id: string
  uid: number
  accountId: string
  folder: FolderKind
  messageId: string
  /** 所回复邮件的 Message-ID，用来归并会话 */
  references: string[]
  fromName: string
  fromAddress: string
  to: string
  cc: string
  /** 实际收到这封信的地址（账号有多个地址时） */
  deliveredTo?: string
  subject: string
  preview: string
  /** 列表摘要阶段为空，打开阅读时从本地 SQLite 秒级按需加载并缓存 */
  body: string[]
  html?: string
  /** 正文是否已载入前端内存 */
  bodyLoaded?: boolean
  date: string
  time: string
  ts: number
  unread: boolean
  starred: boolean
  attachments: Attachment[]
  security?: MailSecurity
  unsubscribe?: UnsubscribeInfo
  labels?: string[]
}

export interface ComposeInit {
  accountId: string
  to: string
  cc: string
  subject: string
  /** 初始 HTML（已转义/可信），如签名与引用 */
  html: string
  inReplyTo?: string
  /** 完整的会话引用链（RFC 5322 References），防止多轮回复断链 */
  references?: string[]
  forward?: { folder: FolderKind; uid: number }
  /** 撤销发送或发送失败后重新打开时，恢复的内容 */
  bcc?: string
  attachments?: { name: string; size: number; data: string }[]
  plainText?: string
  error?: string
  draftId: string
  /** 发件地址，不填就用账号的主地址 */
  from?: string
}
