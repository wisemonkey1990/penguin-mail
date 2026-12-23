import { Bell, Info, Keyboard, Languages, PenLine, Shield, Palette, Users, X } from 'lucide-react'
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import * as api from '../api'
import { useSettings, useSettingsTab, type Density, type SettingsTab, type ThemeMode } from '../settings'
import { usePresence } from '../presence'
import { useStore } from '../store'
import { themes } from '../themes'
import { Avatar } from './Sidebar'
import { TranslateSettings } from './Translate'

const tabs: { key: SettingsTab; label: string; icon: ComponentType<{ size?: number }> }[] = [
  { key: 'accounts', label: '账号', icon: Users },
  { key: 'appearance', label: '外观', icon: Palette },
  { key: 'notify', label: '通知与启动', icon: Bell },
  { key: 'signature', label: '写信与签名', icon: PenLine },
  { key: 'translate', label: '翻译', icon: Languages },
  { key: 'privacy', label: '隐私与安全', icon: Shield },
  { key: 'keys', label: '快捷键', icon: Keyboard },
  { key: 'about', label: '关于', icon: Info },
]

const shortcuts: [string, string][] = [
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

export function SettingsDialog() {
  const { settingsOpen, setSettings, accounts, removeAccount, setAddAccount, showToast } = useStore()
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
                className="selectable h-40 w-full resize-none rounded-lg border border-line bg-transparent p-3 outline-none focus:border-accent"
              />
            </>
          )}

          {tab === 'translate' && <TranslateSettings />}

          {tab === 'privacy' && (
            <>
              <h2 className="mb-2 text-xl font-bold">隐私与安全</h2>
              <Row title="自动加载远程图片" desc="默认关闭：营销邮件常用远程图片追踪你是否打开了邮件">
                <Switch on={st.loadRemoteImages} onChange={(loadRemoteImages) => st.set({ loadRemoteImages })} />
              </Row>
              <div className="mt-4 space-y-1.5 text-sm text-muted">
                <p>· 邮件正文在沙箱中渲染，其中的脚本不会执行。</p>
                <p>· 只有点“翻译”时，那封邮件的主题和正文才会发给你设置的翻译服务。</p>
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
                Penguin Mail 0.4.0<br />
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
