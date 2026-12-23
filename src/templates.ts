import { create } from 'zustand'

export interface MailTemplate {
  id: string
  name: string
  /** 可选：若写信框主题为空则顺带填入主题 */
  subject?: string
  body: string
}

const KEY = 'penguin-mail.templates'

const DEFAULT_TEMPLATES: MailTemplate[] = [
  {
    id: 'tpl-ack',
    name: '收到确认',
    body: '您好，\n\n邮件已收到，感谢同步！我会尽快查阅并在今天内给您反馈。\n\n祝好，\n{{me}}',
  },
  {
    id: 'tpl-meeting',
    name: '会议时间确认',
    subject: '会议时间确认（{{date}}）',
    body: '您好，\n\n确认参加本次会议，时间对我来说方便。如会前有需要提前准备的资料，请随时告知。\n\n祝好，\n{{me}}',
  },
  {
    id: 'tpl-followup',
    name: '礼貌跟进',
    body: '您好，\n\n跟进一下此前沟通的事项，不知目前进展如何？如有需要我这边补充或协助的地方，请随时回复。\n\n感谢！\n{{me}}',
  },
  {
    id: 'tpl-attach',
    name: '附送资料',
    body: '您好，\n\n附件为本次整理好的相关文件，请查收。如有任何修改意见或需要补充的细节，欢迎随时联系。\n\n祝好，\n{{me}}',
  },
]

function loadTemplates(): MailTemplate[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULT_TEMPLATES
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : DEFAULT_TEMPLATES
  } catch {
    return DEFAULT_TEMPLATES
  }
}

interface TemplatesState {
  templates: MailTemplate[]
  save: (item: MailTemplate) => void
  remove: (id: string) => void
  resetDefaults: () => void
}

function persist(list: MailTemplate[]) {
  localStorage.setItem(KEY, JSON.stringify(list))
}

export const useTemplates = create<TemplatesState>((set, get) => ({
  templates: loadTemplates(),
  save: (item) => {
    const cur = get().templates
    const exists = cur.some((t) => t.id === item.id)
    const next = exists ? cur.map((t) => (t.id === item.id ? item : t)) : [...cur, item]
    set({ templates: next })
    persist(next)
  },
  remove: (id) => {
    const next = get().templates.filter((t) => t.id !== id)
    set({ templates: next })
    persist(next)
  },
  resetDefaults: () => {
    set({ templates: DEFAULT_TEMPLATES })
    persist(DEFAULT_TEMPLATES)
  },
}))

/** 展开模板里的动态变量：{{date}} / {{time}} / {{me}} / {{to}} */
export function renderTemplate(text: string, vars: { me?: string; to?: string }): string {
  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const time = now.toTimeString().slice(0, 5)
  const toLabel = (vars.to ?? '').split('@')[0] || ''
  return text
    .replaceAll('{{date}}', date)
    .replaceAll('{{time}}', time)
    .replaceAll('{{me}}', vars.me || '')
    .replaceAll('{{to}}', toLabel)
}
