import { create } from 'zustand'
import { isTauri, setCloseToTray } from './api'
import { applyPalette } from './themes'

export type ThemeMode = 'light' | 'dark' | 'system'
export type Density = 'comfortable' | 'compact'

interface Settings {
  theme: ThemeMode
  /** 配色方案，见 themes.json */
  palette: string
  /** 邮件列表里显示发件人头像 */
  avatars: boolean
  /** 窗口够宽时在阅读区右侧显示联系人栏 */
  contactPanel: boolean
  density: Density
  fontSize: number
  notify: boolean
  /** 弹出新邮件通知时播放提示音 */
  notifySound: boolean
  closeToTray: boolean
  /** 默认加载远程图片（关闭时每封邮件手动点“加载图片”） */
  loadRemoteImages: boolean
  /** 切换明暗、发信、来信时播放小场景 */
  scenes: boolean
  /** 收件箱里把往来邮件合并成一个会话 */
  threads: boolean
  /** 点发送后留几秒可以撤销，0 为立即发送 */
  sendDelay: number
  /** 翻译服务的接口地址、模型和目标语言；密钥不在这里 */
  trBase: string
  trModel: string
  trTarget: string
  /** 每个账号一份签名（纯文本） */
  signatures: Record<string, string>
  /** 左侧两栏的宽度，以及导航栏是否收起 */
  sidebarWidth: number
  listWidth: number
  sidebarCollapsed: boolean
  set: (patch: Partial<Omit<Settings, 'set' | 'setSignature'>>) => void
  setSignature: (accountId: string, text: string) => void
}

const KEY = 'penguin-mail.settings'

const defaults = {
  theme: 'light' as ThemeMode,
  palette: 'ink',
  avatars: false,
  contactPanel: true,
  density: 'comfortable' as Density,
  fontSize: 14,
  notify: true,
  notifySound: true,
  closeToTray: true,
  loadRemoteImages: false,
  scenes: true,
  threads: true,
  sendDelay: 5,
  trBase: '',
  trModel: '',
  trTarget: 'zh',
  signatures: {} as Record<string, string>,
  sidebarWidth: 256,
  listWidth: 384,
  sidebarCollapsed: false,
}

export function load(): typeof defaults {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }
  } catch {
    return defaults
  }
}

export const useSettings = create<Settings>((set, get) => ({
  ...load(),
  set: (patch) => {
    set(patch)
    persist(get())
    apply(get())
    if ('closeToTray' in patch && isTauri) void setCloseToTray(get().closeToTray)
  },
  setSignature: (accountId, text) => {
    set((s) => ({ signatures: { ...s.signatures, [accountId]: text } }))
    persist(get())
  },
}))

function persist(s: Settings) {
  // 函数无法序列化，JSON.stringify 会自动丢掉 set / setSignature
  localStorage.setItem(KEY, JSON.stringify(s))
}

const media = window.matchMedia('(prefers-color-scheme: dark)')

/** 把主题、密度、字号应用到 <html> */
export function apply(s: Pick<Settings, 'theme' | 'palette' | 'density' | 'fontSize'>) {
  const dark = s.theme === 'dark' || (s.theme === 'system' && media.matches)
  const root = document.documentElement
  // 主题变化时先关掉过渡，强制应用样式后下一帧恢复
  const themeChanged = root.classList.contains('dark') !== dark || root.dataset.palette !== s.palette
  root.dataset.palette = s.palette
  if (themeChanged) root.classList.add('no-transitions')
  root.classList.toggle('dark', dark)
  applyPalette(s.palette, dark)
  if (themeChanged) {
    void root.offsetHeight
    requestAnimationFrame(() => root.classList.remove('no-transitions'))
  }
  root.dataset.density = s.density
  root.style.setProperty('--base-font', `${s.fontSize}px`)
}

export function initSettings() {
  const s = useSettings.getState()
  apply(s)
  media.addEventListener('change', () => apply(useSettings.getState()))
  if (isTauri) void setCloseToTray(s.closeToTray)
}

export type SettingsTab = 'accounts' | 'appearance' | 'notify' | 'signature' | 'rules' | 'translate' | 'privacy' | 'keys' | 'about'
/** 设置窗口当前在哪一页，方便从别处直接打开某一页 */
export const useSettingsTab = create<{ tab: SettingsTab }>(() => ({ tab: 'accounts' }))
