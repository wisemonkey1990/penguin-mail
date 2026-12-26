import { useEffect, useState } from 'react'
import { isTauri, mailId, notifyMail, quitAck, quitApp, showWindow, toggleFullscreen, type FollowUpEntry } from './api'
import { showUnread } from './badge'
import { AddAccount } from './components/AddAccount'
import { CommandPalette } from './components/CommandPalette'
import { Compose } from './components/Compose'
import { ContactDialog, Contacts } from './components/Contacts'
import { FollowUpDialog } from './components/FollowUpDialog'
import { MailList } from './components/MailList'
import { Morph } from './components/Morph'
import { OutboxDialog } from './components/OutboxDialog'
import { Reader } from './components/Reader'
import { SettingsDialog } from './components/Settings'
import { Sidebar, SidebarDrawer } from './components/Sidebar'
import { Splitter } from './components/Splitter'
import { TitleBar } from './components/TitleBar'
import { buildCompose } from './compose'
import { useContacts } from './contacts'
import { isSingle, LIST, SIDEBAR, toggleSidebar, useDrawer, useLayout } from './layout'
import { flushPending, undoLast, usePending } from './pending'
import { usePresence } from './presence'
import { focusQuick } from './quick'
import { initSettings, useSettings } from './settings'
import { expandRows, findMail, hydrateMail, selectUnread, threadMails, useStore } from './store'
import { translateMail } from './translate'

/** 全局快捷键：在输入框、编辑区里打字时不触发 */
function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState()
      if (e.key === 'Escape') {
        if (s.paletteOpen) s.setPaletteOpen(false)
        else if (s.outboxOpen) s.setOutboxOpen(false)
        else if (s.followUpsOpen) s.setFollowUpsOpen(false)
        else if (useDrawer.getState().open) useDrawer.setState({ open: false })
        else if (useContacts.getState().dialog) useContacts.setState({ dialog: null })
        else if (s.settingsOpen) s.setSettings(false)
        else if (s.checked.size) s.clearChecked()
        else if ((s.focused || (isSingle() && s.selectedId)) && !s.compose && !s.addAccountOpen) s.back()
        return
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        s.setPaletteOpen(!s.paletteOpen)
        return
      }
      if (e.key === 'F11') {
        e.preventDefault()
        if (isTauri) void toggleFullscreen()
        return
      }
      const el = e.target as HTMLElement
      if (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return
      // Ctrl+B 收起导航栏，Ctrl+Shift+B 专注阅读（编辑区里的 Ctrl+B 仍是加粗）
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        if (e.shiftKey) s.setFocused(!s.focused)
        else toggleSidebar()
        return
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        undoLast()
        return
      }
      // 通讯录里没有邮件可操作，只保留写信和搜索
      const book = useContacts.getState()
      if (book.dialog || (book.open && (e.ctrlKey || !['c', '/', 'F5'].includes(e.key.toLowerCase())))) return
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a' && !s.focused && !s.compose && !s.addAccountOpen && !s.settingsOpen) {
        e.preventDefault()
        s.checkAll()
        return
      }
      if (e.ctrlKey || e.metaKey || e.altKey || s.compose || s.addAccountOpen || s.settingsOpen || s.paletteOpen) return
      if (e.key === 'F5') {
        e.preventDefault()
        void s.sync()
        return
      }
      // 会话里默认操作最新的一封
      const mail = s.selectedId ? threadMails(s, s.selectedId)[0] : undefined
      const account = s.accounts.find((a) => a.id === (mail?.accountId ?? s.accountId)) ?? s.accounts[0]
      const sig = (id: string) => useSettings.getState().signatures[id] ?? ''
      const key = e.key.toLowerCase()
      // 凡是被快捷键处理掉的按键都要阻止默认行为，否则这个字符会被输进新打开的编辑区
      if (key === 'c' && account) {
        e.preventDefault()
        s.openCompose(buildCompose('new', account, sig(account.id)))
      } else if (key === '/') {
        e.preventDefault()
        // 专注阅读时先回到列表，搜索框可见后再聚焦
        s.back()
        requestAnimationFrame(() => document.getElementById('search-box')?.focus())
      } else if (key === 'j' || key === 'k') {
        e.preventDefault()
        s.step(key === 'j' ? 1 : -1)
      } else if (s.checked.size && e.key === 'Delete') {
        e.preventDefault()
        s.remove([...s.checked])
      } else if (s.checked.size && key === 'u') {
        e.preventDefault()
        s.setFlags(expandRows(s, [...s.checked]), 'seen', false)
      } else if (mail && account) {
        if (key === 'r' || key === 'f') {
          e.preventDefault()
          const mode = key === 'f' ? 'forward' : e.shiftKey ? 'replyAll' : 'reply'
          if (mode === 'reply' && focusQuick()) return
          void s.ensureBodies([mail]).then(() => {
            const full = hydrateMail(useStore.getState(), mail)
            useStore.getState().openCompose(buildCompose(mode, account, sig(account.id), full))
          })
        } else if (key === 't' && mail.folder !== 'drafts') {
          e.preventDefault()
          void translateMail(mail)
        } else if (key === 's') {
          e.preventDefault()
          s.toggleStar(s.selectedId!)
        } else if (e.key === 'Delete') {
          e.preventDefault()
          s.remove(s.selectedId!)
        } else if (key === 'u') {
          e.preventDefault()
          s.markUnread(s.selectedId!)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

export default function App() {
  const init = useStore((s) => s.init)
  const sync = useStore((s) => s.sync)
  const syncing = useStore((s) => s.syncing)
  const error = useStore((s) => s.error)
  const toast = useStore((s) => s.toast)
  useShortcuts()
  const toastBox = usePresence(!!toast)
  const [toastText, setToastText] = useState('')
  if (toast && toast !== toastText) setToastText(toast)
  const undoable = usePending((p) => p.list.at(-1))
  const undoBox = usePresence(!!undoable)
  const [undoText, setUndoText] = useState('')
  if (undoable && undoable.label !== undoText) setUndoText(undoable.label)
  const unread = useStore(selectUnread)
  useEffect(() => showUnread(unread), [unread])
  const focused = useStore((s) => s.focused)
  const hasMail = useStore((s) => !!findMail(s, s.selectedId))
  const layout = useLayout(focused && hasMail)
  // 窄窗口一次只显示一栏：选中邮件就是在阅读
  const book = useContacts((s) => s.open)
  const reading = !book && hasMail && (focused || layout.single)
  const set = useSettings((s) => s.set)

  // 邮件在别处被删掉等情况下退出专注阅读，避免下次一点邮件就直接进去
  useEffect(() => {
    if (focused && !hasMail) useStore.getState().setFocused(false)
  }, [focused, hasMail])

  useEffect(() => {
    initSettings()
    void init()
    void useContacts.getState().load()

    // 兜底轮询（IDLE 不可用或断线时）+ 切回窗口时按 20 秒冷却节流同步，防止频繁 Alt-Tab 引发同步风暴
    const t = setInterval(() => void useStore.getState().sync({ notify: true }), 60_000)
    let lastFocusSync = Date.now()
    const onFocus = () => {
      const now = Date.now()
      if (now - lastFocusSync < 20_000) return
      lastFocusSync = now
      void useStore.getState().sync({ notify: true })
    }
    window.addEventListener('focus', onFocus)

    // 后端的 IMAP IDLE 推送：精准同步收到推送的那个账号
    const unlisten: (() => void)[] = []
    if (isTauri) {
      void import('@tauri-apps/api/event').then(async ({ listen }) => {
        unlisten.push(
          await listen<string>('new-mail', (e) =>
            void useStore.getState().sync({ notify: true, accountId: typeof e.payload === 'string' && e.payload ? e.payload : undefined }),
          ),
        )
        unlisten.push(
          await listen<{ accountId: string; error: string }>('account-auth-error', (e) => {
            if (!e.payload) return
            const acct = useStore.getState().accounts.find((a) => a.id === e.payload.accountId)
            useStore.setState({ error: `${acct ? `${acct.name}：` : ''}${e.payload.error}（请到设置里重新添加账号更新授权码）` })
          }),
        )
        unlisten.push(
          await listen<{ sent: number; failed: number }>('outbox-changed', (e) => {
            const s = useStore.getState()
            void s.refreshOutbox()
            if (e.payload?.sent) {
              s.showToast(`定时邮件已准点发出 ${e.payload.sent} 封`)
              setTimeout(() => void useStore.getState().sync(), 2500)
            } else if (e.payload?.failed) {
              s.showToast(`有 ${e.payload.failed} 封定时邮件发送失败，已留在待发箱`)
            }
          }),
        )
        unlisten.push(
          await listen<FollowUpEntry[]>('followups-due', (e) => {
            const s = useStore.getState()
            void s.refreshFollowUps()
            const items = e.payload ?? []
            if (!items.length) return
            s.showToast(`有 ${items.length} 封邮件的跟进提醒已到期`)
            if (useSettings.getState().notify) {
              void notifyMail(
                items.map((f) => ({
                  id: mailId(f.account_id, f.folder, f.uid),
                  account: '跟进提醒',
                  from: f.peer || '待跟进邮件',
                  color: '#d9363e',
                  subject: `⏰ ${f.subject || '（无主题）'}`,
                  preview: '设定的跟进提醒时间已到，点击直达这封邮件',
                })),
                useSettings.getState().notifySound,
              ).catch(() => {})
            }
          }),
        )
        unlisten.push(await listen('followups-changed', () => void useStore.getState().refreshFollowUps()))
        unlisten.push(await listen<string | null>('open-mail', (e) => e.payload && useStore.getState().openMail(e.payload)))
        unlisten.push(await listen<string[]>('read-mail', (e) => useStore.getState().setFlags(e.payload, 'seen', true)))
        // 退出前把还在倒计时里的发送、删除做完；有失败就重新显示窗口，不能悄悄丢掉
        unlisten.push(
          await listen('quit-request', async () => {
            await quitAck()
            await ((await flushPending()) ? quitApp() : showWindow())
          }),
        )
      })
    }
    return () => {
      clearInterval(t)
      window.removeEventListener('focus', onFocus)
      unlisten.forEach((u) => u())
    }
  }, [init])

  return (
    <div className="shell">
      <TitleBar sidebar={layout.sidebar} list={layout.list} rail={layout.rail} single={layout.single} reading={reading} book={book} />
      {/* 同步中不打扰：状态只体现在列表右上角刷新图标的旋转上；只有出错才显示横幅 */}
      {error && (
        <div className="dent fade-in mx-5 mb-1 mt-2 flex flex-none items-center gap-3 rounded-full px-5 py-1.5 text-[13px] text-danger">
          <span className="flex-1 truncate">{`${error}（已缓存的邮件仍可阅读）`}</span>
          <button onClick={() => void sync()} disabled={syncing} className="font-medium underline underline-offset-4 disabled:opacity-50">
            {syncing ? '重试中…' : '重试'}
          </button>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1">
        <Sidebar width={layout.sidebar} collapsed={layout.rail} />
        <SidebarDrawer />
        {!layout.rail && (
          <Splitter
            label="调整导航栏宽度"
            width={layout.sidebar}
            min={SIDEBAR.min}
            max={layout.sidebarMax}
            onResize={(sidebarWidth) => set({ sidebarWidth })}
            onReset={() => set({ sidebarWidth: SIDEBAR.default })}
          />
        )}
        <div className="flex min-w-0 flex-1">
        {book && <Contacts listWidth={layout.list} single={layout.single} />}
        <div
          hidden={book}
          inert={reading || book}
          style={{ width: reading ? 0 : layout.list }}
          // 只在隐藏时过渡 visibility：重新出现要立刻可见，搜索框才能马上聚焦
          className={`col-anim ${book ? 'hidden' : 'flex'} shrink-0 overflow-hidden duration-200 ${
            reading ? 'invisible transition-[width,visibility]' : 'transition-[width]'
          }`}
        >
          <MailList width={layout.list} />
        </div>
        {!book && !reading && !layout.single && (
          <Splitter
            label="调整邮件列表宽度"
            width={layout.list}
            min={LIST.min}
            max={layout.listMax}
            onResize={(listWidth) => set({ listWidth })}
            onReset={() => set({ listWidth: LIST.default })}
          />
        )}
        {!book && (reading || !layout.single) && <Reader reading={reading} single={layout.single} />}
        </div>
      </div>
      <Compose />
      <AddAccount />
      <SettingsDialog />
      <ContactDialog />
      <OutboxDialog />
      <FollowUpDialog />
      <CommandPalette />
      {/* 提示停在阅读区中间、回复槽上方，不盖住列表 */}
      <div style={{ left: layout.single || reading ? layout.sidebar : layout.sidebar + layout.list }} className="toasts">
        {toastBox.mounted && (
          <div role="status" className={`toast float max-w-xl rounded-[21px] px-5 py-2.5 text-[13.5px] font-medium ${toastBox.closing ? 'closing' : ''}`}>
            <Morph text={toastText} />
          </div>
        )}
        {undoBox.mounted && (
          <div role="status" className={`undo-bar toast float pointer-events-auto flex items-center gap-1.5 rounded-[21px] py-1 pl-5 pr-1.5 text-[13.5px] font-medium ${undoBox.closing ? 'closing' : ''}`}>
            <Morph text={undoText} />
            <button onClick={undoLast} title="撤销（Ctrl+Z）" className="rounded-full px-3 py-1.5 font-semibold text-accent hover:bg-hover">
              撤销
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
