import type { Account, Mail } from './types'

// 浏览器预览用的示例数据（桌面应用里由 IMAP 同步的真实数据替代）。不使用真实品牌名。
export const accounts: Account[] = [
  { id: 'qq', name: 'QQ邮箱', address: 'demo@qq.com', color: '#1e6fff' },
  { id: '163', name: '163邮箱', address: 'demo@163.com', color: '#d9363e' },
]

let n = 0
const m = (
  fromName: string,
  subject: string,
  preview: string,
  time: string,
  extra: Partial<Mail> = {},
): Mail => {
  n += 1
  const [h, min] = time.split(':').map(Number)
  return {
    id: `qq|inbox|${n}`,
    uid: n,
    accountId: 'qq',
    folder: 'inbox',
    messageId: `<demo-${n}@example.com>`,
    references: [],
    fromName,
    fromAddress: 'no-reply@example.com',
    to: 'demo@qq.com',
    cc: '',
    subject,
    preview,
    body: [preview, '这是一封示例邮件，用于预览界面效果。', '此致，', fromName],
    date: '2026年12月21日',
    time,
    ts: new Date().setHours(h, min, 0, 0),
    unread: false,
    starred: false,
    attachments: [],
    ...extra,
  }
}

export const mails: Mail[] = [
  m('产品团队', '年度产品更新公告', '亲爱的用户：我们将于12月25日推出全新版本…', '14:32', {
    unread: true,
    starred: true,
    body: ['亲爱的用户：', '感谢您一直以来的支持与信任。我们将于 12 月 25 日进行年度产品更新。', '产品团队'],
    attachments: [
      { name: '更新说明.docx', size: '2.3 MB' },
      { name: '功能对比表.xlsx', size: '1.1 MB' },
    ],
  }),
  m('安全中心', '登录提醒：新设备登录', '你的账号在新设备上登录，如非本人操作请及时修改密码', '13:20', { unread: true }),
  m('商城订单', '双旦促销，精选好物低至5折', '限时三天，更多优惠等你来', '11:15', {
    attachments: [{ name: '优惠清单.pdf', size: '520 KB' }],
  }),
  m('林小雨', '周末一起去看展吗？', '听说市美术馆新展不错，周六下午有空吗', '10:50', { unread: true }),
  m('知识社区', '如何提高工作效率？', '这篇文章值得一看', '09:37'),
]
