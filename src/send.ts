import * as api from './api'
import { buildCompose, fullDate, textToHtml } from './compose'
import { enqueue } from './pending'
import { playScene } from './scene'
import { useSettings } from './settings'
import { hydrateMail, useStore } from './store'
import type { ComposeInit, Mail } from './types'

/** Cloud Mail 一个账号有多个地址：用 name+tag@ 收到的信，用去掉标签后的地址回复；都对不上就用主地址 */
export function pickSender(list: string[], want: string) {
  const same = (x: string) => list.find((a) => a.toLowerCase() === x.toLowerCase())
  return same(want) ?? same(want.replace(/\+[^@]*@/, '@')) ?? list[0] ?? want
}

/** 排进发送队列：倒计时内能撤销，撤销或失败时用 again 原样重新打开写信窗 */
export function queueSend(accountId: string, out: api.OutMail, again: ComposeInit) {
  enqueue('正在发送…', useSettings.getState().sendDelay * 1000, {
    undo: () => useStore.getState().openCompose(again),
    commit: async () => {
      const s = useStore.getState()
      try {
        if (api.isTauri) await api.sendMail(accountId, out)
      } catch (e) {
        s.showToast('发送失败，邮件已重新打开')
        s.openCompose({ ...again, error: String(e) })
        return false
      }
      s.showToast('邮件已发送')
      playScene('send')
      setTimeout(() => void useStore.getState().sync(), 3000)
      return true
    },
  })
}

/** 准备一封回复：把快速回复框里的文字放到签名和引用前面 */
export async function prepareReply(mail: Mail, text: string): Promise<{ init: ComposeInit; full: Mail; signature: string } | null> {
  const s = useStore.getState()
  const account = s.accounts.find((a) => a.id === mail.accountId) ?? s.accounts[0]
  if (!account) return null
  await s.ensureBodies([mail])
  const full = hydrateMail(useStore.getState(), mail)
  const signature = useSettings.getState().signatures[account.id] ?? ''
  const init = buildCompose('reply', account, signature, full)
  if (text) init.html = `<div>${textToHtml(text)}</div>${init.html}`
  if (account.cloud && api.isTauri) {
    init.from = pickSender(await api.listSenders(account.id).catch(() => []), init.from ?? account.address)
  }
  return { init, full, signature }
}

/** 发出快速回复，走和写信窗同一条发送队列 */
export async function sendQuickReply(mail: Mail, text: string) {
  const ready = await prepareReply(mail, text)
  if (!ready) return false
  const { init, full, signature } = ready
  const plain = [
    text,
    signature.trim() && `-- \n${signature.trim()}`,
    `${fullDate(full)}，${full.fromName} <${full.fromAddress}> 写道：\n${full.body.map((p) => p.replace(/^/gm, '> ')).join('\n')}`,
  ]
  queueSend(
    init.accountId,
    {
      to: init.to,
      cc: '',
      bcc: '',
      subject: init.subject,
      text: plain.filter(Boolean).join('\n\n'),
      html: init.html,
      attachments: [],
      in_reply_to: init.inReplyTo ?? null,
      references: init.references ?? null,
      forward: null,
      draft_id: init.draftId,
      from: init.from ?? null,
    },
    init,
  )
  return true
}
