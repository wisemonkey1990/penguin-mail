import { Eye, EyeOff, Loader2, X } from 'lucide-react'
import { useState } from 'react'
import { providers } from '../api'
import { usePresence } from '../presence'
import { useStore } from '../store'
import { Scrim } from './Scrim'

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

  const field = 'field selectable'

  return (
    <Scrim closing={presence.closing}>
      <div role="dialog" aria-modal="true" aria-label="添加邮箱账号" className="pop float relative max-h-full w-[560px] max-w-full overflow-y-auto rounded-[30px] p-7">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-semibold">添加邮箱账号</h2>
          {accounts.length > 0 && (
            <button onClick={() => setAddAccount(false)} aria-label="关闭" className="rb sm">
              <X size={16} />
            </button>
          )}
        </div>

        <div className="opts mt-5 grid grid-cols-3 sm:grid-cols-4">
          {providers.map((p) => (
            <button
              key={p.key}
              onClick={() => setPk(p.key)}
              aria-pressed={pk === p.key}
              className={`opt !h-10 !px-2 ${pk === p.key ? 'on' : ''}`}
            >
              {p.name}
            </button>
          ))}
        </div>

        <div className="mt-5 space-y-3">
          <input className={field} placeholder="邮箱地址" value={address} onChange={(e) => setAddress(e.target.value)} />
          <div className="relative">
            <input
              className={field}
              type={show ? 'text' : 'password'}
              placeholder={cloud ? '登录密码' : '授权码（不是登录密码）'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button onClick={() => setShow(!show)} aria-label={show ? '隐藏' : '显示'} className="flat absolute right-2.5 top-1.5">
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

        {error && <div className="selectable mt-4 rounded-[16px] bg-danger/10 px-4 py-3 text-sm text-danger">{error}</div>}

        <button
          onClick={submit}
          disabled={!canSubmit}
          className="btn btn-go mt-6 !h-11 w-full !rounded-[22px]"
        >
          {busy && <Loader2 size={16} className="animate-spin" />}
          {busy ? '正在测试连接…' : '测试连接并添加'}
        </button>
      </div>
    </Scrim>
  )
}
