import { Bell, Filter, HardDrive, Info, Keyboard, Languages, Loader2, PenLine, Play, Plus, Shield, Palette, Trash2, Users, X } from 'lucide-react'
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import * as api from '../api'
import { useSettings, useSettingsTab, type Density, type SettingsTab, type ThemeMode } from '../settings'
import { usePresence } from '../presence'
import { useStore } from '../store'
import { useTemplates } from '../templates'
import { themes } from '../themes'
import { Avatar } from './Sidebar'
import { TranslateSettings } from './Translate'

const tabs: { key: SettingsTab; label: string; icon: ComponentType<{ size?: number }> }[] = [
  { key: 'accounts', label: '账号', icon: Users },
  { key: 'appearance', label: '外观', icon: Palette },
  { key: 'notify', label: '通知与启动', icon: Bell },
  { key: 'signature', label: '写信与模板', icon: PenLine },
  { key: 'rules', label: '收件规则', icon: Filter },
  { key: 'translate', label: 'AI 与翻译', icon: Languages },
  { key: 'privacy', label: '隐私与安全', icon: Shield },
  { key: 'keys', label: '快捷键', icon: Keyboard },
  { key: 'about', label: '关于', icon: Info },
]

const shortcuts: [string, string][] = [
  ['Ctrl+K', '打开快捷命令面板'],
  ['C', '写新邮件'],
  ['R', '回复当前邮件'],
  ['Shift + R', '全部回复'],
  ['F', '转发'],
  ['Ctrl+Enter', '发送正在写的邮件'],
  ['Delete', '删除当前或已勾选的邮件'],
  ['Ctrl+Z', '撤销刚才的删除、移动或发送'],
  ['Ctrl+单击', '勾选一封邮件'],
  ['Shift+单击', '连续勾选到这一封'],
  ['Ctrl+A', '全选当前列表'],
  ['T', '翻译邮件 / 切换原文和译文'],
  ['U', '标为未读'],
  ['F11', '全屏 / 退出全屏'],
  ['Ctrl+B', '收起 / 展开导航栏'],
  ['Ctrl+Shift+B', '专注阅读 / 返回列表'],
  ['J / K', '下一封 / 上一封'],
  ['S', '加/取消星标'],
  ['/', '聚焦搜索框'],
  ['F5', '立即同步'],
  ['Esc', '关闭弹窗 / 取消勾选 / 退出专注阅读'],
]

function Row({ title, desc, children }: { title: string; desc?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line py-4">
      <div className="min-w-0 flex-1 basis-40">
        <div className="font-medium">{title}</div>
        {desc && <div className="mt-0.5 text-xs text-muted">{desc}</div>}
      </div>
      {children}
    </div>
  )
}

function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={`no-press relative h-6 w-11 shrink-0 rounded-full ${on ? 'bg-primary' : 'bg-line'}`}
    >
      <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-[left] duration-150 ${on ? 'left-5.5' : 'left-0.5'}`} />
    </button>
  )
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex rounded-lg bg-hover p-0.5">
      {options.map(([v, label]) => (
        <button
          key={v}
          onClick={() => onChange(v)}
          className={`rounded-md px-3 py-1 text-sm ${value === v ? 'bg-panel font-medium text-accent shadow-sm' : 'text-muted'}`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

function testNotice() {
  if (!api.isTauri) return
  const item = { id: 'test', account: 'Penguin Mail', from: '小企鹅', color: '#1e6fff', subject: '新邮件会这样提醒你', preview: '点卡片直接打开那封邮件，右上角可以标为已读。' }
  api.notifyMail([item], useSettings.getState().notifySound).catch((e) => useStore.getState().showToast(`弹出通知失败：${e}`))
}

/** 每张小样左半是浅色、右半是深色 */
function PalettePicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  return (
    <div role="radiogroup" aria-label="配色方案" className="mb-4 grid grid-cols-[repeat(auto-fill,minmax(108px,1fr))] gap-3">
      {themes.map((t) => (
        <button key={t.id} role="radio" aria-checked={value === t.id} onClick={() => onChange(t.id)} className="no-press text-center">
          <span className={`flex h-14 overflow-hidden rounded-lg ring-2 ring-offset-2 ring-offset-panel ${value === t.id ? 'ring-accent' : 'ring-transparent'}`}>
            {[t.light, t.dark].map((c, i) => (
              <span key={i} className="flex flex-1 gap-1 py-1 pl-1 pr-0" style={{ background: c.bg }}>
                <span className="mt-0.5 h-2 w-3 shrink-0 rounded-sm" style={{ background: c.primary }} />
                <span className="flex flex-1 flex-col gap-1.5 rounded-l p-1" style={{ background: c.panel }}>
                  <span className="h-2.5 rounded-sm" style={{ background: c['accent-soft'] }} />
                  <span className="h-1 w-4/5 rounded-full" style={{ background: c.text }} />
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: c.unread }} />
                </span>
              </span>
            ))}
          </span>
          <span className={`mt-1.5 block text-xs ${value === t.id ? 'font-semibold' : 'text-muted'}`}>{t.name}</span>
        </button>
      ))}
    </div>
  )
}

function formatBytes(n: number) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

const FIELD_LABEL: Record<api.MatchField, string> = {
  from: '发件人包含',
  to: '收件人/抄送包含',
  subject: '主题包含',
  body: '正文包含',
  has_attachment: '带有附件',
}

function RulesSection() {
  const showToast = useStore((s) => s.showToast)
  const reloadCachedInbox = useStore((s) => s.reloadCachedInbox)
  const [rules, setRules] = useState<api.MailRule[]>([])
  const [loading, setLoading] = useState(true)
  const [applying, setApplying] = useState(false)
  const [name, setName] = useState('')
  const [field, setField] = useState<api.MatchField>('from')
  const [value, setValue] = useState('')
  const [markRead, setMarkRead] = useState(false)
  const [star, setStar] = useState(false)
  const [mute, setMute] = useState(true)
  const [moveTo, setMoveTo] = useState<'' | 'junk' | 'trash'>('')

  useEffect(() => {
    let alive = true
    void api
      .loadRules()
      .then((list) => alive && setRules(list))
      .catch(() => {})
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [])

  const persist = async (next: api.MailRule[]) => {
    setRules(next)
    try {
      await api.saveRules(next)
    } catch (e) {
      showToast(`保存规则失败：${e}`)
    }
  }

  const addRule = async () => {
    if (field !== 'has_attachment' && !value.trim()) {
      showToast('请填写匹配关键词')
      return
    }
    if (!markRead && !star && !mute && !moveTo) {
      showToast('请至少选择一个执行动作')
      return
    }
    const rule: api.MailRule = {
      id: `rule-${Date.now()}`,
      name: name.trim() || `${FIELD_LABEL[field]}${field === 'has_attachment' ? '' : `「${value.trim()}」`}`,
      enabled: true,
      account_id: null,
      match_all: true,
      conditions: [{ field, value: field === 'has_attachment' ? 'true' : value.trim() }],
      actions: { mark_read: markRead, star, mute, move_to: moveTo || null },
    }
    await persist([...rules, rule])
    setName('')
    setValue('')
    showToast('收件规则已保存')
  }

  const runNow = async () => {
    if (!api.isTauri) return showToast('浏览器预览中无法执行本地规则')
    setApplying(true)
    try {
      const res = await api.applyRulesNow(null)
      await reloadCachedInbox()
      showToast(res.matched > 0 ? `命中 ${res.matched} 封邮件，已自动整理 ${res.affected} 项` : '当前收件箱没有命中规则的邮件')
    } catch (e) {
      showToast(`执行规则失败：${e}`)
    } finally {
      setApplying(false)
    }
  }

  const describeActions = (a: api.RuleActions) => {
    const parts: string[] = []
    if (a.star) parts.push('自动标星')
    if (a.mark_read) parts.push('标为已读')
    if (a.mute) parts.push('静音通知')
    if (a.move_to === 'junk') parts.push('移至垃圾邮件')
    if (a.move_to === 'trash') parts.push('移至已删除')
    return parts.join(' · ') || '无动作'
  }

  return (
    <>
      <div className="mb-2 flex items-center gap-2">
        <h2 className="flex-1 text-xl font-bold">收件规则</h2>
        {rules.length > 0 && (
          <button
            onClick={() => void runNow()}
            disabled={applying}
            className="flex items-center gap-1.5 rounded-lg bg-hover px-3 py-1.5 text-xs font-medium hover:bg-accent-soft hover:text-accent disabled:opacity-40"
          >
            {applying ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            立即整理收件箱
          </button>
        )}
      </div>
      <p className="mb-4 text-xs text-muted">
        新邮件同步到收件箱时自动执行，命中静音的邮件不会弹出桌面通知；规则独立保存，清理缓存不丢失。
      </p>

      <div className="rounded-xl border border-line bg-bg/40 p-3.5">
        <div className="mb-2.5 text-xs font-semibold">新建自动分拣规则</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_1.35fr]">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="规则名（可选）"
            className="selectable rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs outline-none focus:border-accent"
          />
          <select
            value={field}
            onChange={(e) => setField(e.target.value as api.MatchField)}
            className="rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs outline-none focus:border-accent"
          >
            {Object.entries(FIELD_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          {field !== 'has_attachment' ? (
            <input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="关键词，如 github.com / 发票"
              className="selectable rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs outline-none focus:border-accent"
            />
          ) : (
            <div className="flex items-center px-2 text-xs text-muted">邮件包含任意附件即命中</div>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={mute} onChange={(e) => setMute(e.target.checked)} className="accent-[var(--accent)]" /> 静音通知
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={markRead} onChange={(e) => setMarkRead(e.target.checked)} className="accent-[var(--accent)]" /> 标为已读
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={star} onChange={(e) => setStar(e.target.checked)} className="accent-[var(--accent)]" /> 自动标星
          </label>
          <select
            value={moveTo}
            onChange={(e) => setMoveTo(e.target.value as '' | 'junk' | 'trash')}
            className="rounded-md border border-line bg-panel px-2 py-1 text-xs outline-none"
          >
            <option value="">保留在收件箱</option>
            <option value="junk">移至垃圾邮件</option>
            <option value="trash">移至已删除</option>
          </select>
          <button
            onClick={() => void addRule()}
            className="ml-auto flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-on-primary"
          >
            <Plus size={13} /> 添加规则
          </button>
        </div>
      </div>

      <div className="mt-4 space-y-2">
        {loading ? (
          <div className="py-6 text-center text-xs text-muted">正在加载规则…</div>
        ) : rules.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted">还没有规则，例如可把“账单/发票”自动标星，或把“noreply”自动静音</div>
        ) : (
          rules.map((r) => (
            <div key={r.id} className="flex items-center gap-3 rounded-xl border border-line px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <div className={`truncate text-sm font-medium ${r.enabled ? '' : 'text-muted line-through'}`}>{r.name}</div>
                <div className="mt-0.5 truncate text-xs text-muted">
                  条件：{r.conditions.map((c) => `${FIELD_LABEL[c.field]}${c.field === 'has_attachment' ? '' : `「${c.value}」`}`).join(' 且 ')} · 动作：
                  {describeActions(r.actions)}
                </div>
              </div>
              <Switch
                on={r.enabled}
                onChange={(enabled) => void persist(rules.map((x) => (x.id === r.id ? { ...x, enabled } : x)))}
              />
              <button
                onClick={() => void persist(rules.filter((x) => x.id !== r.id))}
                title="删除规则"
                className="rounded-lg p-1.5 text-muted hover:bg-danger/10 hover:text-danger"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))
        )}
      </div>
    </>
  )
}

function TemplatesSection() {
  const templates = useTemplates((s) => s.templates)
  const save = useTemplates((s) => s.save)
  const remove = useTemplates((s) => s.remove)
  const resetDefaults = useTemplates((s) => s.resetDefaults)
  const showToast = useStore((s) => s.showToast)
  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')

  const add = () => {
    if (!name.trim() || !body.trim()) return showToast('请填写模板名称和正文内容')
    save({ id: `tpl-${Date.now()}`, name: name.trim(), subject: subject.trim() || undefined, body: body.trim() })
    setName('')
    setSubject('')
    setBody('')
    showToast('写信模板已保存')
  }

  return (
    <div className="mt-6 border-t border-line pt-5">
      <div className="flex items-center justify-between">
        <div>
          <div className="font-medium">写信快捷模板</div>
          <p className="mt-0.5 text-xs text-muted">
            写信窗工具栏点“模板”一键插入，支持变量 <code>{'{{date}}'}</code> <code>{'{{time}}'}</code> <code>{'{{me}}'}</code> <code>{'{{to}}'}</code>。
          </p>
        </div>
        <button onClick={resetDefaults} className="rounded-lg px-2.5 py-1 text-xs text-muted hover:bg-hover hover:text-ink">
          恢复默认
        </button>
      </div>
      <div className="mt-3 space-y-2">
        {templates.map((t) => (
          <div key={t.id} className="flex items-start gap-2 rounded-xl border border-line px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold">{t.name}</div>
              <div className="mt-0.5 truncate text-xs text-muted">{t.body.replace(/\s+/g, ' ')}</div>
            </div>
            <button onClick={() => remove(t.id)} title="删除模板" className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger">
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="mt-3 space-y-2 rounded-xl border border-line bg-bg/40 p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="模板名称，如：周报提交"
            className="selectable rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs outline-none focus:border-accent"
          />
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="默认主题（可选），如：周报 {{date}}"
            className="selectable rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs outline-none focus:border-accent"
          />
        </div>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="模板正文…"
          className="selectable h-20 w-full resize-none rounded-lg border border-line bg-panel p-2.5 text-xs outline-none focus:border-accent"
        />
        <button onClick={add} className="flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-on-primary">
          <Plus size={13} /> 添加模板
        </button>
      </div>
    </div>
  )
}

function StorageSection() {
  const showToast = useStore((s) => s.showToast)
  const [stats, setStats] = useState<api.StorageStats | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!api.isTauri) return
    let alive = true
    void api.storageStats().then((s) => alive && setStats(s)).catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  if (!api.isTauri) return null
  const savedPct =
    stats && stats.html_raw_bytes > 0
      ? Math.max(0, Math.round((1 - stats.html_stored_bytes / stats.html_raw_bytes) * 100))
      : 0

  const compact = async () => {
    setBusy(true)
    try {
      const next = await api.vacuumCache()
      setStats(next)
      showToast(`缓存整理完成，当前占用 ${formatBytes(next.db_bytes)}`)
    } catch (e) {
      showToast(`整理缓存失败：${e}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-5 rounded-xl border border-line p-4">
      <div className="flex items-center gap-2 font-medium">
        <HardDrive size={16} className="text-accent" /> 本地缓存与压缩引擎
      </div>
      {stats ? (
        <div className="mt-2.5 space-y-1 text-xs leading-5 text-muted">
          <div>
            数据库占用：<span className="font-medium text-ink">{formatBytes(stats.db_bytes)}</span> · 已缓存{' '}
            <span className="font-medium text-ink">{stats.mail_count}</span> 封邮件
            {stats.outbox_count > 0 && ` · 待发箱 ${stats.outbox_count} 封`}
          </div>
          {stats.html_raw_bytes > 0 && (
            <div>
              HTML 正文透明压缩：{formatBytes(stats.html_raw_bytes)} →{' '}
              <span className="font-medium text-accent">{formatBytes(stats.html_stored_bytes)}</span>（节省 {savedPct}% 磁盘空间）
            </div>
          )}
        </div>
      ) : (
        <div className="mt-2 text-xs text-muted">正在读取缓存统计…</div>
      )}
      <button
        onClick={() => void compact()}
        disabled={busy}
        className="mt-3 flex items-center gap-1.5 rounded-lg bg-hover px-3 py-1.5 text-xs font-medium hover:bg-accent-soft hover:text-accent disabled:opacity-50"
      >
        {busy && <Loader2 size={13} className="animate-spin" />}
        {busy ? '正在整理并压缩…' : '整理并压缩缓存（VACUUM）'}
      </button>
    </div>
  )
}

export function SettingsDialog() {
  const settingsOpen = useStore((s) => s.settingsOpen)
  const setSettings = useStore((s) => s.setSettings)
  const accounts = useStore((s) => s.accounts)
  const removeAccount = useStore((s) => s.removeAccount)
  const setAddAccount = useStore((s) => s.setAddAccount)
  const showToast = useStore((s) => s.showToast)
  const st = useSettings()
  const tab = useSettingsTab((s) => s.tab)
  const setTab = (tab: SettingsTab) => useSettingsTab.setState({ tab })
  const [sigAccount, setSigAccount] = useState('')
  const presence = usePresence(settingsOpen)
  const [autostart, setAutostart] = useState(false)
  // 以系统里的实际状态为准：用户可能在任务管理器里关掉过
  useEffect(() => {
    if (settingsOpen && api.isTauri) void api.getAutostart().then(setAutostart).catch(() => {})
  }, [settingsOpen])

  if (!presence.mounted) return null
  const sigId = sigAccount || accounts[0]?.id || ''

  return (
    <div className={`fade fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-3 backdrop-blur-sm sm:p-6 ${presence.closing ? 'closing' : ''}`}>
      <div className="pop flex h-[600px] max-h-full w-[860px] max-w-full overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl">
        <nav className="w-14 shrink-0 space-y-0.5 overflow-y-auto border-r border-line bg-sidebar p-2 md:w-52 md:p-3">
          <div className="hidden px-3 pb-3 pt-1 text-lg font-bold md:block">设置</div>
          {tabs.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              title={label}
              aria-label={label}
              className={`no-press flex w-full items-center justify-center gap-3 rounded-lg px-2 py-2.5 md:justify-start md:px-3 md:py-2 ${tab === key ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'}`}
            >
              <Icon size={17} /> <span className="hidden md:inline">{label}</span>
            </button>
          ))}
        </nav>

        <div key={tab} className="fade-in relative min-w-0 flex-1 overflow-y-auto p-5 md:p-8">
          <button onClick={() => setSettings(false)} className="absolute right-4 top-4 rounded p-1 hover:bg-hover">
            <X size={18} />
          </button>

          {tab === 'accounts' && (
            <>
              <h2 className="mb-2 text-xl font-bold">账号</h2>
              {accounts.map((a) => (
                <div key={a.id} className="flex items-center gap-3 border-b border-line py-3">
                  <Avatar name={a.name} />
                  <div className="flex-1">
                    <div className="font-medium">{a.name}</div>
                    <div className="text-xs text-muted">{a.address}</div>
                  </div>
                  <button
                    onClick={async () => {
                      if (!window.confirm(`移除账号 ${a.address}？\n只会删除本机缓存和已保存的授权码或密码，不影响服务器上的邮件。`)) return
                      try {
                        await removeAccount(a.id)
                      } catch (e) {
                        showToast(`移除失败：${e}`)
                      }
                    }}
                    className="rounded-lg px-3 py-1.5 text-sm text-danger hover:bg-danger/10"
                  >
                    移除
                  </button>
                </div>
              ))}
              <button
                onClick={() => { setSettings(false); setAddAccount(true) }}
                className="mt-4 rounded-lg bg-primary px-4 py-2 text-on-primary"
              >
                添加账号
              </button>
              <p className="mt-3 text-xs text-muted">授权码或密码失效时，移除账号后重新添加即可。</p>
            </>
          )}

          {tab === 'appearance' && (
            <>
              <h2 className="mb-2 text-xl font-bold">外观</h2>
              <div className="font-medium">配色方案</div>
              <p className="mb-3 mt-0.5 text-xs text-muted">点一下立即生效，每套都有浅色和深色两版。邮件正文保持发件人原来的样式。</p>
              <PalettePicker value={st.palette} onChange={(palette) => st.set({ palette })} />
              <Row title="主题">
                <Segmented<ThemeMode> value={st.theme} onChange={(theme) => st.set({ theme })} options={[['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']]} />
              </Row>
              <Row title="列表密度" desc="紧凑模式一屏能看到更多邮件">
                <Segmented<Density> value={st.density} onChange={(density) => st.set({ density })} options={[['comfortable', '舒适'], ['compact', '紧凑']]} />
              </Row>
              <Row title="列表里显示头像" desc="关闭后一屏更整齐，用圆点标记未读">
                <Switch on={st.avatars} onChange={(avatars) => st.set({ avatars })} />
              </Row>
              <Row title="联系人栏" desc="窗口够宽时，在邮件右侧显示发件人资料、最近往来和附件">
                <Switch on={st.contactPanel} onChange={(contactPanel) => st.set({ contactPanel })} />
              </Row>
              <Row title="场景动效" desc="切换明暗、发出邮件、收到新邮件时，导航栏底部升起一小片南极营地">
                <Switch on={st.scenes} onChange={(scenes) => st.set({ scenes })} />
              </Row>
              <Row title="会话视图" desc="收件箱里把同一话题的往来邮件合并成一行，打开后一起显示">
                <Switch on={st.threads} onChange={(threads) => st.set({ threads })} />
              </Row>
              <Row title="字号" desc={`当前 ${st.fontSize}px`}>
                <input type="range" min={12} max={18} value={st.fontSize} onChange={(e) => st.set({ fontSize: Number(e.target.value) })} className="w-40 accent-[var(--accent)]" />
              </Row>
            </>
          )}

          {tab === 'notify' && (
            <>
              <h2 className="mb-2 text-xl font-bold">通知与启动</h2>
              <Row title="新邮件通知" desc="在桌面右下角弹出卡片，点开直达那封邮件；全屏看视频或演示时不打扰">
                <button onClick={testNotice} className="rounded-lg border border-line px-3 py-1 text-sm hover:bg-hover">弹一条看看</button>
                <Switch on={st.notify} onChange={(notify) => st.set({ notify })} />
              </Row>
              <Row title="通知提示音" desc="使用 Windows 声音方案里的“新邮件通知”">
                <Switch on={st.notifySound} onChange={(notifySound) => st.set({ notifySound })} />
              </Row>
              <Row title="开机时自动启动" desc="登录 Windows 后在托盘里安静运行，不弹出窗口">
                <Switch
                  on={autostart}
                  onChange={async (on) => {
                    try {
                      if (api.isTauri) await api.setAutostart(on)
                      setAutostart(on)
                    } catch (e) {
                      showToast(String(e))
                    }
                  }}
                />
              </Row>
              <Row title="关闭窗口时最小化到托盘" desc="关闭后仍在后台收信；从托盘图标右键退出才会真正关闭">
                <Switch on={st.closeToTray} onChange={(closeToTray) => st.set({ closeToTray })} />
              </Row>
            </>
          )}

          {tab === 'signature' && (
            <>
              <h2 className="mb-2 text-xl font-bold">写信与签名</h2>
              <Row title="撤销发送" desc="点发送后先等几秒，期间可以点“撤销”继续修改">
                <Segmented value={String(st.sendDelay)} onChange={(v) => st.set({ sendDelay: Number(v) })} options={[['0', '关闭'], ['5', '5 秒'], ['10', '10 秒']]} />
              </Row>
              <div className="mt-4 font-medium">签名</div>
              <p className="mb-3 mt-0.5 text-xs text-muted">写新邮件、回复和转发时自动插入，每个账号一份。</p>
              {accounts.length > 1 && (
                <select value={sigId} onChange={(e) => setSigAccount(e.target.value)} className="mb-3 rounded-lg border border-line bg-transparent px-3 py-2">
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>{a.address}</option>
                  ))}
                </select>
              )}
              <textarea
                key={sigId}
                defaultValue={st.signatures[sigId] ?? ''}
                onChange={(e) => st.setSignature(sigId, e.target.value)}
                placeholder="例如：张三 | 产品经理"
                className="selectable h-32 w-full resize-none rounded-lg border border-line bg-transparent p-3 outline-none focus:border-accent"
              />
              <TemplatesSection />
            </>
          )}

          {tab === 'rules' && <RulesSection />}

          {tab === 'translate' && (
            <>
              <div className="mb-3 rounded-xl border border-accent/20 bg-accent-soft/40 px-3.5 py-2.5 text-xs leading-5 text-ink/85">
                此处配置的 OpenAI 兼容模型与密钥会同时驱动：<b>邮件翻译</b>、<b>一键 AI 摘要（本地缓存）</b> 与 <b>AI 帮写回复</b>。
              </div>
              <TranslateSettings />
            </>
          )}

          {tab === 'privacy' && (
            <>
              <h2 className="mb-2 text-xl font-bold">隐私与安全</h2>
              <Row title="自动加载远程图片" desc="默认关闭：营销邮件常用远程图片追踪你是否打开了邮件">
                <Switch on={st.loadRemoteImages} onChange={(loadRemoteImages) => st.set({ loadRemoteImages })} />
              </Row>
              <StorageSection />
              <div className="mt-4 space-y-1.5 text-sm text-muted">
                <p>· 邮件正文在沙箱中渲染，其中的脚本不会执行，内嵌表单与跳转会被自动拦截。</p>
                <p>· 点“翻译”时，那封邮件的主题和正文会发给你设置的服务；点“AI 总结”或“AI 帮写”时，发送的是整个会话的发件人、时间、主题和正文。不点就不发送。</p>
                <p>· 邮箱授权码、密码和翻译密钥保存在 Windows 凭据管理器，不写入任何文件。</p>
                <p>· 邮件缓存保存在本机应用数据目录，移除账号时一并清除。</p>
              </div>
            </>
          )}

          {tab === 'keys' && (
            <>
              <h2 className="mb-2 text-xl font-bold">快捷键</h2>
              {shortcuts.map(([k, d]) => (
                <div key={k} className="flex items-center justify-between border-b border-line py-3">
                  <span>{d}</span>
                  <kbd className="rounded-md bg-hover px-2 py-0.5 text-xs">{k}</kbd>
                </div>
              ))}
            </>
          )}

          {tab === 'about' && (
            <>
              <h2 className="mb-2 text-xl font-bold">关于</h2>
              <p className="text-sm leading-7 text-muted">
                Penguin Mail 0.6.1<br />
                基于 Tauri 2 + React，通过标准 IMAP / SMTP 或 Cloud Mail 接口收发邮件。<br />
                QQ、163、126 邮箱使用授权码登录，Cloud Mail 使用网页版的登录密码。
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
