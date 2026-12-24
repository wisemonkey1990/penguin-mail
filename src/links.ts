import * as api from './api'
import { buildCompose } from './compose'
import { useSettings } from './settings'
import { useStore } from './store'

const host = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** 链接文字本身写成了网址时，取出它声称要去的域名 */
function claimedHost(text: string) {
  const m = /^\s*(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?=[/:?#\s]|$)/i.exec(text)
  return m ? host(`https://${m[1]}`) : ''
}

/** 文字写着 A 网站、实际打开 B 网站：钓鱼邮件的典型手法 */
export function isDeceptive(url: string, text: string) {
  const claimed = claimedHost(text)
  const real = host(url)
  if (!claimed || !real) return false
  return claimed !== real && !real.endsWith(`.${claimed}`) && !claimed.endsWith(`.${real}`)
}

/** 打开邮件里的链接：网页交给系统浏览器，mailto 直接写信，其余一律不处理；风险邮件强制确认域名 */
export async function openLink(url: string, text: string, risky = false) {
  const s = useStore.getState()
  if (/^mailto:/i.test(url)) {
    const [to, params] = url.slice(7).split('?')
    const mail = s.mails.find((m) => m.id === s.selectedId)
    const account = s.accounts.find((a) => a.id === mail?.accountId) ?? s.accounts[0]
    if (!account) return
    const init = buildCompose('new', account, useSettings.getState().signatures[account.id] ?? '')
    let address = to
    try {
      address = decodeURIComponent(to)
    } catch {
      /* 编码不规范时按原文填入 */
    }
    s.openCompose({ ...init, to: address, subject: new URLSearchParams(params).get('subject') ?? '' })
    return
  }
  if (!/^https?:/i.test(url)) return
  if (
    isDeceptive(url, text) &&
    !window.confirm(`这个链接显示的是 ${claimedHost(text)}，实际会打开：\n\n${host(url)}\n\n可能是钓鱼链接，仍要打开吗？`)
  ) {
    return
  }
  if (
    risky &&
    !isDeceptive(url, text) &&
    !window.confirm(`这封邮件被标记为存在钓鱼或安全风险。\n\n该链接将打开域名：${host(url)}\n完整地址：${url}\n\n确认要继续打开吗？`)
  ) {
    return
  }
  try {
    await api.openUrl(url)
  } catch (e) {
    s.showToast(String(e))
  }
}

/** 把纯文本拆成普通文字和网址 */
export const splitLinks = (text: string) => text.split(/(https?:\/\/[^\s<>"'，。；、！？（）【】《》“”]*[^\s<>"'，。；、！？（）【】《》“”.,;:!?)\]])/i)
