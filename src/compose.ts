import type { OutMail } from './api'
import type { Account, ComposeInit, Mail } from './types'

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft'

export const newDraftId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const textToHtml = (s: string) => escapeHtml(s).replace(/\r?\n/g, '<br>')

const signatureHtml = (sig: string) => (sig.trim() ? `<br><br>-- <br>${textToHtml(sig.trim())}` : '')

/** 完整日期时间。列表里非当天的邮件 time 是“月/日”，这里要换成时刻 */
export const fullDate = (m: Mail) => `${m.date} ${m.time.includes('/') ? new Date(m.ts).toTimeString().slice(0, 5) : m.time}`

/** 引用原文：用纯文本转义后放进 blockquote，不把原邮件的 HTML 带进编辑器（避免远程内容和脚本） */
function quote(m: Mail, forward: boolean) {
  const who = `${escapeHtml(m.fromName)} &lt;${escapeHtml(m.fromAddress)}&gt;`
  const head = forward
    ? `---------- 转发的邮件 ----------<br>发件人：${who}<br>日期：${fullDate(m)}<br>主题：${escapeHtml(m.subject)}<br>收件人：${escapeHtml(m.to)}<br><br>`
    : `${fullDate(m)}，${who} 写道：<br>`
  const body = m.body.map((p) => escapeHtml(p)).join('<br>')
  return forward
    ? `<br><br>${head}${body}`
    : `<br><br><div>${head}<blockquote style="margin:6px 0 0 0;padding-left:12px;border-left:3px solid #c8d0dc;color:#6b7686">${body}</blockquote></div>`
}

const prefix = (subject: string, p: string) => (new RegExp(`^${p}\\s*:`, 'i').test(subject) ? subject : `${p}: ${subject}`)

const dedupe = (list: string[], own: string) => {
  const seen = new Set<string>([own.toLowerCase()])
  return list.filter((a) => {
    const k = a.toLowerCase()
    if (!a || seen.has(k)) return false
    seen.add(k)
    return true
  })
}

const split = (s: string) => s.split(/[,;]/).map((x) => x.trim()).filter(Boolean)

export function buildCompose(mode: ComposeMode, account: Account, signature: string, mail?: Mail): ComposeInit {
  const base = { accountId: account.id, draftId: newDraftId() }
  const sig = signatureHtml(signature)
  if (mode === 'new' || !mail) return { ...base, to: '', cc: '', subject: '', html: sig }

  if (mode === 'draft') {
    const id = /<?draft-(.+)@penguin-mail\.local>?/.exec(mail.messageId)?.[1]
    return {
      ...base,
      draftId: id ?? base.draftId,
      to: mail.to,
      cc: mail.cc,
      subject: mail.subject === '（无主题）' ? '' : mail.subject,
      html: mail.html ?? mail.body.map((p) => escapeHtml(p)).join('<br>'),
    }
  }

  if (mode === 'forward') {
    return {
      ...base,
      to: '',
      cc: '',
      subject: prefix(mail.subject, 'Fwd'),
      html: sig + quote(mail, true),
      forward: mail.attachments.length ? { folder: mail.folder, uid: mail.uid } : undefined,
      from: account.cloud ? mail.deliveredTo : undefined,
    }
  }

  // 账号有多个地址时，用收到（或发出）这封信的那个地址回复
  const own = mail.deliveredTo ?? (mail.folder === 'sent' ? mail.fromAddress : account.address)
  const from = account.cloud ? own : undefined
  // 回复自己发出的邮件时，收件人应是原邮件的收件人
  const toSelf = mail.fromAddress.toLowerCase() === own.toLowerCase()
  const primary = toSelf ? split(mail.to) : [mail.fromAddress]
  const refChain = [...new Set([...mail.references, ...(mail.messageId ? [mail.messageId] : [])].filter(Boolean))]
  if (mode === 'reply') {
    return {
      ...base,
      to: dedupe(primary, toSelf ? '' : own).join(', '),
      cc: '',
      subject: prefix(mail.subject, 'Re'),
      html: sig + quote(mail, false),
      inReplyTo: mail.messageId,
      references: refChain,
      from,
    }
  }
  const to = dedupe([...primary, ...(toSelf ? [] : split(mail.to))], own)
  const cc = dedupe(split(mail.cc), own).filter((a) => !to.includes(a))
  return {
    ...base,
    to: to.join(', '),
    cc: cc.join(', '),
    subject: prefix(mail.subject, 'Re'),
    html: sig + quote(mail, false),
    inReplyTo: mail.messageId,
    references: refChain,
    from,
  }
}

/** 把存在本机的草稿补全：密送、附件和回复关系在邮件列表里是没有的 */
export function restoreDraft(init: ComposeInit, out: OutMail): ComposeInit {
  return {
    ...init,
    to: out.to,
    cc: out.cc,
    bcc: out.bcc,
    subject: out.subject,
    html: out.html ?? textToHtml(out.text),
    plainText: out.html === null ? out.text : undefined,
    attachments: out.attachments.map((a) => ({ ...a, size: Math.floor((a.data.replace(/=+$/, '').length * 3) / 4) })),
    inReplyTo: out.in_reply_to ?? undefined,
    references: out.references ?? init.references,
    forward: (out.forward as ComposeInit['forward']) ?? undefined,
    from: out.from ?? undefined,
  }
}
