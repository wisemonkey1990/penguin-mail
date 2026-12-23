import type { Mail } from './types'

/** 从邮件里提取到的联系人线索。只是候选，用户确认后才会进通讯录 */
export interface Candidate {
  email: string
  name: string
  phone: string
  company: string
  title: string
  /** 对方来信、我去信的数量 */
  received: number
  sent: number
  lastTs: number
  /** 看起来是系统自动发信的地址 */
  automated: boolean
  /** 落款信息出自哪封邮件，给用户核对 */
  source?: { subject: string; date: string; lines: string[] }
}

const AUTOMATED =
  /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|notif(y|ication|ications)?|alerts?|news(letter)?|mailer([-_.]?daemon)?|postmaster|bounces?|system|auto(mated|reply)?|edm|promo(tions?)?|marketing|verify|verification|security|updates?|digest|subscriptions?|10000)([-_.+\d].*)?$|[-_.](no[-_.]?reply|notifications?)$/i

export const isAutomated = (email: string) => AUTOMATED.test(email.split('@')[0])

/** 引用原文、转发内容从这里开始：后面的落款是别人的 */
const QUOTED = /^\s*(>|-{2,}\s*(原始邮件|转发|original|forwarded)|发件人\s*[:：]|from\s*:|on .{5,120}wrote:?$)|写道\s*[:：]?\s*$/i

const MOBILE = /(?<!\d)(?:\+?86[-\s]?)?(1[3-9]\d)[-\s]?(\d{4})[-\s]?(\d{4})(?!\d)/
const LANDLINE = /(?<!\d)(0\d{2,3})[-\s](\d{7,8})(?:\s?(?:-|转)\s?(\d{1,5}))?(?!\d)/
/** 其他国家的号码写法太多，只认带 + 且有标注的 */
const FOREIGN = /(?:tel|phone|mobile|cell|电话|手机)\s*[:：.]?\s*(\+\d[\d\s().-]{7,18}\d)/i

const COMPANY = /(公司|集团|大学|学院|研究院|研究所|医院|事务所|银行|工作室|协会|中学|出版社)(（[^）]{1,12}）)?$|(?:^|\s)(inc|ltd|llc|corp|gmbh|limited|university)\.?$/i
const TITLE =
  /(经理|总监|工程师|主管|主任|教授|讲师|老师|律师|顾问|总裁|董事长|合伙人|创始人|设计师|助理|会计师?|编辑|专员|分析师|架构师|医生|秘书|处长|科长|部长)$|(?:^|\s)(ceo|cto|cfo|coo|founder|manager|director|engineer|designer|consultant|professor|analyst|developer)$/i
const LABEL = /^(公司|单位|职位|职务|部门|姓名|company|title|position)\s*[:：]\s*/i

export interface Signature {
  phone: string
  company: string
  title: string
  lines: string[]
}

/** 识别正文末尾的落款。拿不准的宁可留空 */
export function readSignature(body: string[]): Signature | null {
  const end = body.findIndex((l) => QUOTED.test(l))
  const tail = (end < 0 ? body : body.slice(0, end)).slice(-10)
  const out: Signature = { phone: '', company: '', title: '', lines: [] }
  for (const raw of tail) {
    const line = raw.trim()
    // 落款都是短行；长句子里出现的“某某公司”不是落款
    if (!line || line.length > 60) continue
    let used = false
    const take = (key: 'phone' | 'company' | 'title', value: string) => {
      if (out[key] || !value) return
      out[key] = value
      used = true
    }
    const mobile = MOBILE.exec(line)
    const landline = LANDLINE.exec(line)
    if (mobile) take('phone', `${mobile[1]} ${mobile[2]} ${mobile[3]}`)
    else if (landline) take('phone', `${landline[1]}-${landline[2]}${landline[3] ? `-${landline[3]}` : ''}`)
    else take('phone', FOREIGN.exec(line)?.[1].trim() ?? '')
    for (const part of line.split(/[|｜/·•,，;；]|\s{2,}/)) {
      const s = part.trim().replace(LABEL, '')
      if (/[。！？!?：:@]/.test(s)) continue
      if (s.length >= 4 && s.length <= 30 && COMPANY.test(s)) take('company', s)
      else if (s.length >= 2 && s.length <= 24 && TITLE.test(s)) {
        // “张三 产品经理”只取职位
        take('title', s.split(/\s+/).length === 2 && /[\u4e00-\u9fff]$/.test(s) ? s.split(/\s+/)[1] : s)
      }
    }
    if (used) out.lines.push(line)
  }
  return out.lines.length ? out : null
}

const addresses = (list: string) => list.split(/[,;]/).map((a) => a.trim().toLowerCase()).filter((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a))

/** 汇总所有往来过的人。own 是自己的邮箱地址 */
export function collect(mails: Mail[], own: Set<string>): Candidate[] {
  const map = new Map<string, Candidate>()
  const get = (email: string) => {
    let c = map.get(email)
    if (!c) {
      c = { email, name: '', phone: '', company: '', title: '', received: 0, sent: 0, lastTs: 0, automated: isAutomated(email) }
      map.set(email, c)
    }
    return c
  }
  // 新的在前：每一项以最近的落款为准
  const list = mails.filter((m) => m.folder === 'inbox' || m.folder === 'sent').sort((a, b) => b.ts - a.ts)
  for (const m of list) {
    const from = m.fromAddress.trim().toLowerCase()
    if (own.has(from) || m.folder === 'sent') {
      for (const a of new Set([...addresses(m.to), ...addresses(m.cc)])) {
        if (own.has(a)) continue
        const c = get(a)
        c.sent++
        c.lastTs = Math.max(c.lastTs, m.ts)
      }
      continue
    }
    if (!addresses(from).length) continue
    const c = get(from)
    c.received++
    c.lastTs = Math.max(c.lastTs, m.ts)
    if (!c.name && m.fromName.trim().toLowerCase() !== from) c.name = m.fromName.trim()
    if (c.automated || (c.phone && c.company && c.title)) continue
    const sig = readSignature(m.body)
    if (!sig) continue
    const adds = (!c.phone && sig.phone) || (!c.company && sig.company) || (!c.title && sig.title)
    if (!adds) continue
    c.phone ||= sig.phone
    c.company ||= sig.company
    c.title ||= sig.title
    c.source ??= { subject: m.subject, date: m.date, lines: sig.lines }
  }
  // 我写过信的人最可能是真联系人，其次看往来次数
  return [...map.values()].sort((a, b) => Number(b.sent > 0) - Number(a.sent > 0) || b.sent + b.received - (a.sent + a.received) || b.lastTs - a.lastTs)
}
