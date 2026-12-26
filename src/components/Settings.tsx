import { Bell, Filter, HardDrive, Info, Keyboard, Languages, Loader2, PenLine, Play, Plus, Shield, Palette, Trash2, Users, X } from 'lucide-react'
import { useEffect, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react'
import * as api from '../api'
import { useDark, useSettings, useSettingsTab, type Density, type SettingsTab, type ThemeMode } from '../settings'
import { usePresence } from '../presence'
import { useStore } from '../store'
import { useTemplates } from '../templates'
import { paletteId, palettes } from '../themes'
import { Scrim } from './Scrim'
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
  ['R', '回复：光标进到正文下面的回复框'],
  ['Shift+R', '全部回复'],
  ['F', '转发'],
  ['Ctrl+Enter', '发送正在写的邮件或回复'],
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
      className={`switch ${on ? 'on' : ''}`}
    >
      <span />
    </button>
  )
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg" style={{ '--n': options.length, '--i': options.findIndex(([v]) => v === value) } as CSSProperties}>
      <i aria-hidden="true" />
      {options.map(([v, label]) => (
        <button key={v} onClick={() => onChange(v)} aria-pressed={value === v}>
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

/** 浅色、深色各选一套。点哪颗就马上换成哪颗；跟随系统时，另一组留到切换后再用 */
function PalettePicker() {
  const st = useSettings()
  const dark = useDark()
  const pick = (id: string, forDark: boolean) =>
    st.set({ [forDark ? 'paletteDark' : 'palette']: id, ...(st.theme === 'system' ? {} : { theme: forDark ? 'dark' : 'light' }) })
  return (
    <div className="well mb-2 flex flex-wrap gap-x-10 gap-y-4 rounded-[24px] px-6 py-5">
      {[false, true].map((forDark) => {
        const chosen = paletteId(forDark ? st.paletteDark : st.palette, forDark)
        return (
          <div key={String(forDark)}>
            <div className="mb-3 text-xs text-muted">{forDark ? '深色时用' : '浅色时用'}</div>
            <div role="radiogroup" aria-label={forDark ? '深色配色' : '浅色配色'} className="flex gap-4">
              {palettes.filter((p) => p.dark === forDark).map((p) => (
                <button key={p.id} role="radio" aria-checked={chosen === p.id} onClick={() => pick(p.id, forDark)} className="group flex flex-col items-center gap-2 text-xs">
                  <span className={`grid h-12 w-12 place-items-center rounded-full ${chosen === p.id ? 'raise' : ''}`}>
                    <span className="h-9 w-9 rounded-full" style={{ background: p.swatch, boxShadow: 'inset 1px 1.5px 2px rgb(255 255 255/.55), 0 0 0 1px rgb(0 0 0/.1), 1px 2px 4px rgb(0 0 0/.22)' }} />
                  </span>
                  <span className={chosen === p.id ? `font-semibold ${dark === forDark ? 'text-accent' : ''}` : 'text-muted group-hover:text-ink'}>{p.name}</span>
                </button>
              ))}
            </div>
          </div>
        )
      })}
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
        <h2 className="flex-1 text-xl font-semibold">收件规则</h2>
        {rules.length > 0 && (
          <button
            onClick={() => void runNow()}
            disabled={applying}
            className="btn btn-sm mr-10"
          >
            {applying ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            立即整理收件箱
          </button>
        )}
      </div>
      <p className="mb-4 text-xs text-muted">
        新邮件同步到收件箱时自动执行，命中静音的邮件不会弹出桌面通知；规则独立保存，清理缓存不丢失。
      </p>

      <div className="raise rounded-[22px] p-4">
        <div className="mb-3 text-[13px] font-semibold">新建自动分拣规则</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_1.35fr]">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="规则名（可选）"
            className="field field-sm selectable"
          />
          <select
            value={field}
            onChange={(e) => setField(e.target.value as api.MatchField)}
            aria-label="匹配条件"
            className="field field-sm"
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
              className="field field-sm selectable"
            />
          ) : (
            <div className="flex items-center px-2 text-xs text-muted">邮件包含任意附件即命中</div>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={mute} onChange={(e) => setMute(e.target.checked)} className="tick-box" /> 静音通知
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={markRead} onChange={(e) => setMarkRead(e.target.checked)} className="tick-box" /> 标为已读
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={star} onChange={(e) => setStar(e.target.checked)} className="tick-box" /> 自动标星
          </label>
          <select
            value={moveTo}
            onChange={(e) => setMoveTo(e.target.value as '' | 'junk' | 'trash')}
            aria-label="移动到"
            className="field field-sm"
          >
            <option value="">保留在收件箱</option>
            <option value="junk">移至垃圾邮件</option>
            <option value="trash">移至已删除</option>
          </select>
          <button
            onClick={() => void addRule()}
            className="btn btn-go btn-sm ml-auto"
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
            <div key={r.id} className="dent flex items-center gap-3 rounded-[18px] px-4 py-3">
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
                aria-label={`删除规则 ${r.name}`}
                className="flat warn"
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
    <div className="mt-7">
      <div className="flex items-center justify-between">
        <div>
          <div className="font-medium">写信快捷模板</div>
          <p className="mt-0.5 text-xs text-muted">
            写信窗工具栏点“模板”一键插入，支持变量 <code>{'{{date}}'}</code> <code>{'{{time}}'}</code> <code>{'{{me}}'}</code> <code>{'{{to}}'}</code>。
          </p>
        </div>
        <button onClick={resetDefaults} className="btn btn-sm">
          恢复默认
        </button>
      </div>
      <div className="mt-3 space-y-2">
        {templates.map((t) => (
          <div key={t.id} className="dent flex items-start gap-2 rounded-[18px] px-4 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold">{t.name}</div>
              <div className="mt-0.5 truncate text-xs text-muted">{t.body.replace(/\s+/g, ' ')}</div>
            </div>
            <button onClick={() => remove(t.id)} title="删除模板" aria-label={`删除模板 ${t.name}`} className="flat warn">
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="raise mt-4 space-y-2.5 rounded-[22px] p-4">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="模板名称，如：周报提交"
            className="field field-sm selectable"
          />
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="默认主题（可选），如：周报 {{date}}"
            className="field field-sm selectable"
          />
        </div>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="模板正文…"
          className="field field-sm selectable h-20 resize-none"
        />
        <button onClick={add} className="btn btn-go btn-sm">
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
    <div className="dent mt-5 rounded-[22px] px-5 py-4">
      <div className="flex items-center gap-2 font-medium">
        <HardDrive size={16} className="text-primary" /> 本地缓存与压缩引擎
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
        className="btn btn-sm mt-4"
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
    <Scrim closing={presence.closing}>
      <div role="dialog" aria-modal="true" aria-label="设置" className="pop float relative flex h-[620px] max-h-full w-[880px] max-w-full rounded-[30px] p-4">
        <nav className="well tabs-nav w-14 shrink-0 overflow-y-auto rounded-[22px] p-1.5 md:w-48" style={{ '--i': tabs.findIndex((t) => t.key === tab) } as CSSProperties}>
          <i aria-hidden="true" />
          {tabs.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              title={label}
              aria-label={label}
              aria-current={tab === key ? 'page' : undefined}
              className="tab"
            >
              <Icon size={17} /> <span className="hidden md:inline">{label}</span>
            </button>
          ))}
        </nav>

        <div key={tab} className="fade-in min-w-0 flex-1 overflow-y-auto px-4 pb-4 pt-3 md:px-7">
          {tab === 'accounts' && (
            <>
              <h2 className="mb-2 text-xl font-semibold">账号</h2>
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
                    className="btn btn-sm text-danger"
                  >
                    移除
                  </button>
                </div>
              ))}
              <button
                onClick={() => { setSettings(false); setAddAccount(true) }}
                className="btn btn-go mt-5"
              >
                添加账号
              </button>
              <p className="mt-3 text-xs text-muted">授权码或密码失效时，移除账号后重新添加即可。</p>
            </>
          )}

          {tab === 'appearance' && (
            <>
              <h2 className="mb-2 text-xl font-semibold">外观</h2>
              <div className="font-medium">配色方案</div>
              <p className="mb-3 mt-0.5 text-xs text-muted">点一下立即换上。带底色的网页邮件保持发件人原来的样子。</p>
              <PalettePicker />
              <Row title="明暗">
                <Segmented<ThemeMode> value={st.theme} onChange={(theme) => st.set({ theme })} options={[['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']]} />
              </Row>
              <Row title="列表密度" desc="紧凑模式不显示正文预览，一屏能看到更多邮件">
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
                <input type="range" min={12} max={18} value={st.fontSize} onChange={(e) => st.set({ fontSize: Number(e.target.value) })} aria-label="字号" className="w-40 accent-[var(--ai)]" />
              </Row>
            </>
          )}

          {tab === 'notify' && (
            <>
              <h2 className="mb-2 text-xl font-semibold">通知与启动</h2>
              <Row title="新邮件通知" desc="在桌面右下角弹出卡片，点开直达那封邮件；全屏看视频或演示时不打扰">
                <button onClick={testNotice} className="btn btn-sm">弹一条看看</button>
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
              <h2 className="mb-2 text-xl font-semibold">写信与模板</h2>
              <Row title="撤销发送" desc="点发送后先等几秒，期间可以点“撤销”继续修改">
                <Segmented value={String(st.sendDelay)} onChange={(v) => st.set({ sendDelay: Number(v) })} options={[['0', '关闭'], ['5', '5 秒'], ['10', '10 秒']]} />
              </Row>
              <div className="mt-4 font-medium">签名</div>
              <p className="mb-3 mt-0.5 text-xs text-muted">写新邮件、回复和转发时自动插入，每个账号一份。</p>
              {accounts.length > 1 && (
                <select value={sigId} onChange={(e) => setSigAccount(e.target.value)} aria-label="签名所属账号" className="field mb-3">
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
                aria-label="签名"
                className="field selectable h-32 resize-none !rounded-[20px]"
              />
              <TemplatesSection />
            </>
          )}

          {tab === 'rules' && <RulesSection />}

          {tab === 'translate' && (
            <>
              <TranslateSettings />
            </>
          )}

          {tab === 'privacy' && (
            <>
              <h2 className="mb-2 text-xl font-semibold">隐私与安全</h2>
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
              <h2 className="mb-2 text-xl font-semibold">快捷键</h2>
              {shortcuts.map(([k, d]) => (
                <div key={k} className="flex items-center justify-between border-b border-line py-3">
                  <span>{d}</span>
                  <kbd className="chip mo">{k}</kbd>
                </div>
              ))}
            </>
          )}

          {tab === 'about' && (
            <>
              <h2 className="mb-2 text-xl font-semibold">关于</h2>
              <p className="text-sm leading-7 text-muted">
                Penguin Mail 0.5.1<br />
                基于 Tauri 2 + React，通过标准 IMAP / SMTP 或 Cloud Mail 接口收发邮件。<br />
                QQ、163、126 邮箱使用授权码登录，Cloud Mail 使用网页版的登录密码。
              </p>
            </>
          )}
        </div>
        <button onClick={() => setSettings(false)} aria-label="关闭设置" title="关闭（Esc）" className="rb sm absolute right-5 top-5">
          <X size={16} />
        </button>
      </div>
    </Scrim>
  )
}
