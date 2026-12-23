import { Check, Languages, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import * as api from '../api'
import { useSettings } from '../settings'
import { cancelTranslation, isForeign, LANGS, openTranslateSettings, testTranslate, translateMail, useTranslation } from '../translate'
import type { Mail } from '../types'

const link = 'shrink-0 font-medium text-accent hover:underline'

/** 正文上方的翻译条：只在外文邮件，或已经用快捷键翻译过时出现 */
export function TranslateBar({ mail }: { mail: Mail }) {
  const t = useTranslation((s) => s.items[mail.id])
  const target = useSettings((s) => s.trTarget)
  if (mail.folder === 'drafts' || (!t && !isForeign(mail, target))) return null
  const start = () => void translateMail(mail)
  const again = t?.status === 'done' && t.target !== target
  return (
    <div role="status" className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
      {t?.status === 'busy' ? <Loader2 size={15} className="animate-spin" /> : <Languages size={15} />}
      {!t && (
        <button onClick={start} title={`翻译成${LANGS[target]}（T）`} className={link}>翻译成{LANGS[target]}</button>
      )}
      {t?.status === 'busy' && (
        <>
          <span className="tabular-nums">正在翻译{t.total > 1 && ` ${t.done}/${t.total}`}…</span>
          <button onClick={() => cancelTranslation(mail.id)} className={link}>取消</button>
        </>
      )}
      {t?.status === 'error' && (
        <>
          <span className="min-w-0 text-danger [overflow-wrap:anywhere]">{t.error}</span>
          <button onClick={start} className={link}>重试</button>
          <button onClick={openTranslateSettings} className={link}>翻译设置</button>
        </>
      )}
      {t?.status === 'done' && (
        <>
          <span>
            {t.show ? `AI 译文（${LANGS[t.target]}），重要信息请核对原文` : '当前显示原文'}
            {t.show && t.missing > 0 && `；有 ${t.missing} 段没有译出，保留原文`}
          </span>
          <button onClick={() => useTranslation.setState((s) => ({ items: { ...s.items, [mail.id]: { ...t, show: !t.show } } }))} className={link}>
            {t.show ? '显示原文' : '显示译文'}
          </button>
          {again && <button onClick={start} className={link}>改译成{LANGS[target]}</button>}
          {t.show && t.subject && <div className="selectable w-full text-base font-semibold text-ink">{t.subject}</div>}
        </>
      )}
    </div>
  )
}

const presets = [
  { name: 'DeepSeek', base: 'https://api.deepseek.com', model: 'deepseek-flash', hint: '在 platform.deepseek.com 创建 API 密钥。' },
  { name: '通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash', hint: '在阿里云百炼控制台创建 API 密钥。控制台若给了专属域名，把接口地址换成它。' },
  { name: '本机 Ollama', base: 'http://localhost:11434/v1', model: '', hint: '需要先安装 Ollama 并下载模型，不用填密钥，邮件内容不出这台电脑。' },
]

export function TranslateSettings() {
  const { trBase, trModel, trTarget, set } = useSettings()
  const [custom, setCustom] = useState(!!trBase && !presets.some((p) => p.base === trBase))
  const [key, setKey] = useState('')
  const [saved, setSaved] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const preset = custom ? undefined : presets.find((p) => p.base === trBase)
  const field = 'selectable min-w-0 flex-1 rounded-lg border border-line bg-transparent px-3 py-2 outline-none focus:border-accent'
  const button = 'shrink-0 whitespace-nowrap rounded-lg bg-hover px-3 py-2 text-sm hover:bg-accent-soft disabled:opacity-40'

  useEffect(() => {
    let live = true
    if (!trBase) return
    void api.hasTranslateKey(trBase).then((v) => live && setSaved(v), () => live && setSaved(false))
    return () => {
      live = false
    }
  }, [trBase])

  const choose = (base: string, model: string, isCustom = false) => {
    setCustom(isCustom)
    set({ trBase: base, trModel: model })
    setModels([])
    setKey('')
    setSaved(false)
    setNote(null)
  }
  const run = async (name: string, job: () => Promise<string>) => {
    setBusy(name)
    setNote(null)
    try {
      setNote({ ok: true, text: await job() })
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy('')
    }
  }
  const store = async () => {
    if (!key.trim()) return
    await api.saveTranslateKey(trBase, key)
    setKey('')
    setSaved(true)
  }

  return (
    <>
      <h2 className="mb-2 text-xl font-bold">翻译</h2>
      <p className="mb-4 text-sm text-muted">点“翻译”时，这封邮件的主题和正文会发送给下面选择的服务，附件和收发件人栏不会发送。不点就不发送。</p>
      <div className="mb-1 text-xs text-muted">翻译服务</div>
      <div className="flex flex-wrap gap-2">
        {presets.map((p) => (
          <button key={p.name} aria-pressed={preset === p} onClick={() => choose(p.base, p.model)} className={`rounded-lg border px-3 py-1.5 ${preset === p ? 'border-accent bg-accent-soft font-medium text-accent' : 'border-line hover:bg-hover'}`}>
            {p.name}
          </button>
        ))}
        <button aria-pressed={custom} onClick={() => choose('', '', true)} className={`rounded-lg border px-3 py-1.5 ${custom ? 'border-accent bg-accent-soft font-medium text-accent' : 'border-line hover:bg-hover'}`}>
          其他（兼容 OpenAI 格式）
        </button>
      </div>
      {preset && <p className="mt-2 text-xs text-muted">{preset.hint}</p>}

      {(trBase || custom) && (
        <div className="mt-4 space-y-3">
          <label className="block">
            <span className="mb-1 block text-xs text-muted">接口地址</span>
            <input aria-label="接口地址" className={`${field} w-full`} value={trBase} placeholder="https://…/v1" onChange={(e) => { setCustom(!presets.some((p) => p.base === e.target.value)); set({ trBase: e.target.value.trim() }); setSaved(false) }} />
          </label>
          <div>
            <div className="mb-1 flex items-center gap-1 text-xs text-muted">
              API 密钥 {saved && <span className="flex items-center gap-0.5 text-accent"><Check size={12} /> 已保存在 Windows 凭据管理器</span>}
            </div>
            <div className="flex gap-2">
              <input aria-label="API 密钥" type="password" autoComplete="off" className={field} value={key} placeholder={saved ? '要更换时在这里粘贴新的' : '粘贴密钥'} onChange={(e) => setKey(e.target.value)} />
              <button disabled={!key.trim() || !trBase || !!busy} className={button} onClick={() => void run('key', async () => { await store(); return '密钥已保存' })}>保存</button>
              {saved && (
                <button disabled={!!busy} className={button} onClick={() => void run('key', async () => { await api.saveTranslateKey(trBase, ''); setSaved(false); return '密钥已删除' })}>删除</button>
              )}
            </div>
          </div>
          <div>
            <div className="mb-1 text-xs text-muted">模型</div>
            <div className="flex gap-2">
              <input aria-label="模型" list="tr-models" className={field} value={trModel} placeholder="模型名称" onChange={(e) => set({ trModel: e.target.value.trim() })} />
              <datalist id="tr-models">{models.map((m) => <option key={m} value={m} />)}</datalist>
              <button
                disabled={!trBase || !!busy}
                className={button}
                onClick={() => void run('models', async () => {
                  await store()
                  const list = await api.translateModels(trBase)
                  setModels(list)
                  if (!trModel && list.length) set({ trModel: list[0] })
                  return list.length ? `找到 ${list.length} 个模型，清空输入框后可以从下拉列表里选` : '这个服务没有可用的模型'
                })}
              >
                {busy === 'models' ? '获取中…' : '获取列表'}
              </button>
            </div>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs text-muted">翻译成</span>
            <select aria-label="翻译成" value={trTarget} onChange={(e) => set({ trTarget: e.target.value })} className="rounded-lg border border-line bg-panel px-3 py-2">
              {Object.entries(LANGS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <button
            disabled={!trBase || !trModel || !!busy}
            onClick={() => void run('test', async () => { await store(); return `测试成功：${await testTranslate()}` })}
            className="rounded-lg bg-primary px-4 py-2 font-medium text-on-primary disabled:opacity-40"
          >
            {busy === 'test' ? '测试中…' : '测试一下'}
          </button>
          {note && <div role="status" className={`selectable rounded-lg px-3 py-2 text-sm [overflow-wrap:anywhere] ${note.ok ? 'bg-accent-soft' : 'bg-danger/10 text-danger'}`}>{note.text}</div>}
        </div>
      )}
    </>
  )
}
