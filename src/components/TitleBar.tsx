import { Menu, Search, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { windowAction } from '../api'
import { toggleSidebar } from '../layout'
import { searchSlot, toolsSlot } from '../slots'
import { useStore } from '../store'

/** 最小化、最大化、关闭。系统标题栏去掉后由这里代替 */
function WindowControls() {
  const [max, setMax] = useState(false)
  useEffect(() => {
    const read = () => void windowAction('state').then(setMax)
    read()
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  // 窗口是方角还是贴边，由最大化状态决定
  useEffect(() => void (document.documentElement.dataset.max = String(max)), [max])
  const act = (a: 'minimize' | 'maximize' | 'close') => () => void windowAction(a).then(setMax)
  return (
    <div className="wc">
      <button onClick={act('minimize')} aria-label="最小化窗口" tabIndex={-1}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" /></svg>
      </button>
      <button onClick={act('maximize')} aria-label={max ? '还原窗口' : '最大化窗口'} tabIndex={-1}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d={max ? 'M.5 2.500h7v7h-7zM2.500 2.500v-2h7v7h-2' : 'M.5.5h9v9h-9z'} /></svg>
      </button>
      <button onClick={act('close')} aria-label="关闭窗口" tabIndex={-1}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M.5.5l9 9M9.500.5l-9 9" /></svg>
      </button>
    </div>
  )
}

function MailSearch() {
  const query = useStore((s) => s.query)
  const setQuery = useStore((s) => s.setQuery)
  return (
    <label className="find" title="按 / 直接搜索。可以加条件：from:发件人 subject:主题 is:unread is:starred has:attachment folder:sent">
      <Search size={15} className="shrink-0" />
      <input id="search-box" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索邮件" aria-label="搜索邮件" className="selectable" />
      {query && (
        <button onClick={() => setQuery('')} aria-label="清空搜索" className="flat">
          <X size={14} />
        </button>
      )}
    </label>
  )
}

interface Props {
  /** 导航栏、列表当前的宽度，标题栏的分段和下面对齐 */
  sidebar: number
  list: number
  rail: boolean
  single: boolean
  /** 列表隐藏、只看正文 */
  reading: boolean
  /** 正在看通讯录：搜索框由通讯录自己放进来 */
  book: boolean
}

export function TitleBar({ sidebar, list, rail, single, reading, book }: Props) {
  // 单栏时搜索框和邮件操作共用一段
  const search = !reading
  return (
    <header className="bar" data-tauri-drag-region>
      <div data-tauri-drag-region style={{ width: sidebar }} className={`bar-brand ${rail ? '' : 'full'}`}>
        <button onClick={(e) => { e.stopPropagation(); toggleSidebar() }} title={`${rail ? '展开' : '收起'}导航栏（Ctrl+B）`} aria-label={`${rail ? '展开' : '收起'}导航栏`} className="flat !p-2">
          <Menu size={17} />
        </button>
        {!rail && <b data-tauri-drag-region className="truncate text-sm font-semibold tracking-tight">Penguin Mail</b>}
      </div>
      {search && (
        <div data-tauri-drag-region ref={book ? searchSlot : undefined} style={single ? undefined : { width: list }} className={`bar-find ${single ? 'grow' : ''}`}>
          {!book && <MailSearch />}
        </div>
      )}
      {(!single || reading) && <div data-tauri-drag-region ref={toolsSlot} className="bar-tools" />}
      <WindowControls />
    </header>
  )
}
