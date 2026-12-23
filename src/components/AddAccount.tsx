import { Eye, EyeOff, Loader2, X } from 'lucide-react'
import { useState } from 'react'
import { providers } from '../api'
import { usePresence } from '../presence'
import { useStore } from '../store'

export function AddAccount() {
  const { addAccountOpen, accounts, setAddAccount, addAccount } = useStore()
  const [pk, setPk] = useState('qq')
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const presence = usePresence(addAccountOpen)
  const base = providers.find((p) => p.key === pk)!
  const cloud = pk === 'cloud'
  /** 没手动改过时，按邮箱域名猜服务器地址 */
  const [apiBase, setApiBase] = useState<string | null>(null)
  const domain = address.split('@')[1]?.trim()
  const apiUrl = apiBase ?? (domain?.includes('.') ? `https://mail.${domain}` : '')
  const [custom, setCustom] = useState({ imap_host: '', imap_port: 993, smtp_host: '', smtp_port: 465 })

  if (!presence.mounted) return null

  const server = pk === 'custom' ? custom : base
  const canSubmit = address.includes('@') && password && (cloud ? apiUrl.trim() : server.imap_host && server.smtp_host) && !busy

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await addAccount(
        {
          id: address.trim().toLowerCase(),
          name: base.key === 'custom' || cloud ? domain : base.name,
          address: address.trim(),
          imap_host: server.imap_host,
          imap_port: Number(server.imap_port),
          smtp_host: server.smtp_host,
          smtp_port: Number(server.smtp_port),
          save_sent_copy: !base.autoSaveSent,
          ...(cloud ? { kind: 'cloud', api_base: apiUrl.trim() } : {}),
        },
        password,
      )
      setPassword('')
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const field = 'selectable w-full rounded-lg border border-line bg-transparent px-3 py-2 outline-none focus:border-accent'

  return (
    <div className={`fade fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-6 backdrop-blur-sm ${presence.closing ? 'closing' : ''}`}>
      <div className="pop max-h-full w-[560px] max-w-full overflow-y-auto rounded-2xl border border-line bg-panel p-6 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-bold">添加邮箱账号</h2>
          {accounts.length > 0 && (
            <button onClick={() => setAddAccount(false)} className="rounded p-1 hover:bg-hover">
              <X size={18} />
            </button>
          )}
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 sm:grid-cols-4">
          {providers.map((p) => (
            <button
              key={p.key}
              onClick={() => setPk(p.key)}
              className={`whitespace-nowrap rounded-lg border px-2 py-2.5 ${
                pk === p.key ? 'border-accent bg-accent-soft font-medium text-accent' : 'border-line hover:bg-hover'
              }`}
            >
              {p.name}
            </button>
          ))}
        </div>

        <div className="mt-4 space-y-3">
          <input className={field} placeholder="邮箱地址" value={address} onChange={(e) => setAddress(e.target.value)} />
          <div className="relative">
            <input
              className={field}
              type={show ? 'text' : 'password'}
              placeholder={cloud ? '登录密码' : '授权码（不是登录密码）'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button onClick={() => setShow(!show)} className="absolute right-3 top-2.5 text-muted">
              {show ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          <p className="text-xs leading-5 text-muted">{base.hint}</p>
        </div>

        <div className="mt-3 grid grid-cols-[1fr_88px] gap-2 text-sm">
          {cloud ? (
            <div className="col-span-2 space-y-2">
              <input className={field} aria-label="服务器地址" placeholder="服务器地址，如 https://mail.example.com" value={apiUrl} onChange={(e) => setApiBase(e.target.value)} />
              <p className="text-xs leading-5 text-muted">
                Cloud Mail 没有回收站，删除后无法恢复；草稿和“标为未读”只保存在这台电脑上。
              </p>
            </div>
          ) : pk === 'custom' ? (
            <>
              <input className={field} placeholder="IMAP 服务器" value={custom.imap_host} onChange={(e) => setCustom({ ...custom, imap_host: e.target.value })} />
              <input className={field} placeholder="端口" value={custom.imap_port} onChange={(e) => setCustom({ ...custom, imap_port: Number(e.target.value) })} />
              <input className={field} placeholder="SMTP 服务器" value={custom.smtp_host} onChange={(e) => setCustom({ ...custom, smtp_host: e.target.value })} />
              <input className={field} placeholder="端口" value={custom.smtp_port} onChange={(e) => setCustom({ ...custom, smtp_port: Number(e.target.value) })} />
            </>
          ) : (
            <div className="col-span-2 text-xs text-muted">
              IMAP {base.imap_host}:{base.imap_port}（SSL） · SMTP {base.smtp_host}:{base.smtp_port}
            </div>
          )}
        </div>

        {error && <div className="mt-4 rounded-lg bg-danger/10 p-3 text-sm text-danger">{error}</div>}

        <button
          onClick={submit}
          disabled={!canSubmit}
          className="mt-5 flex w-full items-center justify-center gap-2 rounded-lg bg-primary py-2.5 font-medium text-on-primary disabled:opacity-40"
        >
          {busy && <Loader2 size={16} className="animate-spin" />}
          {busy ? '正在测试连接…' : '测试连接并添加'}
        </button>
      </div>
    </div>
  )
}
