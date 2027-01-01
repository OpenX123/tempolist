import { updateTask, type Task, type TaskImage } from '@tempolist/domain'
import { ApiError, imageRequest } from '@tempolist/sync'
import { useEffect, useRef, useState } from 'react'
import { notify, run, useApp } from '../store'
import { sha256 } from '../transfer/hash'
import { validImages } from '../transfer/package'
import { Icon } from '../ui'

function read(file: Blob, format: 'url' | 'bytes'): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result!)
    reader.onerror = () => reject(reader.error)
    if (format === 'url') reader.readAsDataURL(file)
    else reader.readAsArrayBuffer(file)
  })
}

async function digest(blob: Blob) {
  const bytes = await read(blob, 'bytes') as ArrayBuffer
  if (!crypto.subtle) return sha256(new Uint8Array(bytes))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

function Thumbnail({ image, remove }: { image: TaskImage; remove?: () => void }) {
  const [url, setUrl] = useState('')
  const [zoom, setZoom] = useState(false)
  const [attempt, retry] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const repo = useApp(s => s.repo)!
  const info = useApp(s => s.info)
  useEffect(() => {
    let active = true, objectUrl = ''
    async function load() {
      if (!validImages([image])) throw Error()
      if (info?.kind !== 'account') {
        const data = await repo.getMeta<string>('image:' + image.id)
        if (!data?.startsWith('data:' + image.type + ';base64,')) throw Error()
        return data
      }
      if (!info.token || !info.server_url) throw Error()
      const blob = await imageRequest(info.server_url, info.token, image.id)
      if (!(blob instanceof Blob) || blob.size !== image.size || await digest(blob) !== image.id || !active) throw Error()
      return objectUrl = URL.createObjectURL(blob)
    }
    setUrl('')
    load().then(src => { if (active) setUrl(src) }, () => { if (active) setUrl('failed') })
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [attempt, repo, info, image.id, image.size, image.type])
  const picture = url && url !== 'failed'
  return <div className="taskThumb">
    <button disabled={!url} onClick={() => picture ? dialog.current?.showModal() : retry(attempt + 1)}>
      {picture ? <img src={url} alt="预览描述图片" onError={() => setUrl('failed')} /> : url ? '图片不可用 · 重试' : '载入中…'}
    </button>
    {remove && <button aria-label="移除图片" onClick={remove}>×</button>}
    <dialog ref={dialog} onClose={() => setZoom(false)} onClick={() => dialog.current?.close()}>
      {picture && <img className={zoom ? 'zoom' : ''} src={url} alt="描述图片原图" onClick={e => { e.stopPropagation(); setZoom(!zoom) }} />}
      <button aria-label="关闭预览">×</button>
    </dialog>
  </div>
}

export function Images({ task }: { task: Task }) {
  const repo = useApp(s => s.repo)!
  const info = useApp(s => s.info)
  const picker = useRef<HTMLInputElement>(null)
  const busy = useRef(false)
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<File[]>([])
  const [failure, setFailure] = useState('')
  const local = info?.kind !== 'account'
  async function add(files: File[]) {
    if (!files.length || task.deleted_at) return
    if (failed.length && files !== failed) return notify('请先重试或放弃未保存的图片')
    if (busy.current) return notify('请等待当前图片保存完成')
    if (files.length > 10) return notify('每次最多添加 10 张图片')
    busy.current = true
    setSending(true)
    const errors: File[] = []
    let reason = ''
    try {
      for (const file of files) {
        const current = useApp.getState()
        if (current.repo !== repo || !current.state.task[task.id] || current.state.task[task.id].deleted_at) break
        const images = current.state.task[task.id].images ?? []
        const ref = { id: '0'.repeat(64), size: file.size, type: file.type }
        if (!validImages([ref])) {
          notify('支持 JPG、PNG、WebP、GIF、HEIC、HEIF。单张最多 20 MB，每个任务最多 30 张、合计 200 MB')
          continue
        }
        try {
          ref.id = await digest(file)
          if (useApp.getState().repo !== repo) break
          const existing = images.some(i => i.id === ref.id)
          if (!existing && !validImages([...images, ref])) { notify('每个任务最多 30 张图片、合计 200 MB'); continue }
          if (existing && local && await repo.getMeta('image:' + ref.id)) { notify('图片已添加'); continue }
          if (local) await repo.setMeta('image:' + ref.id, await read(file, 'url'))
          else {
            if (!info.token || !info.server_url) throw Error()
            const stored = await imageRequest(info.server_url, info.token, file)
            if (stored instanceof Blob || !validImages([stored]) || stored.id !== ref.id || stored.size !== file.size) throw Error()
            ref.type = stored.type
          }
          if (useApp.getState().repo !== repo) break
          if (existing) { notify('图片已保存，点击重试即可重新加载'); continue }
          if (!await run(s => {
            const t = s.task[task.id]
            if (!t || t.deleted_at || t.images?.some(i => i.id === ref.id)) return []
            const next = [...(t.images ?? []), ref]
            if (!validImages(next)) throw Error()
            return updateTask(s, task.id, { images: next })
          })) errors.push(file)
        } catch (e) {
          if (e instanceof ApiError && e.code === 'image_quota') reason = '图片存储空间不足，请联系管理员'
          errors.push(file)
        }
      }
    } finally {
      busy.current = false
      setSending(false)
      setFailed(errors)
      setFailure(reason)
      if (errors.length && useApp.getState().repo === repo && !picker.current) notify(reason || '图片未保存，请重新打开任务并再次添加')
    }
  }
  useEffect(() => {
    const note = picker.current?.closest('.det-description')?.querySelector<HTMLTextAreaElement>('#taskNote')
    function paste(e: ClipboardEvent) {
      const files = Array.from(e.clipboardData?.files ?? []).filter(f => f.type.startsWith('image/'))
      if (files.length) { e.preventDefault(); void add(files) }
    }
    note?.addEventListener('paste', paste)
    return () => note?.removeEventListener('paste', paste)
  })
  return <div className="taskImages">
    {!task.deleted_at && <button className="addImage" aria-label="添加图片" title={local ? '添加图片 · 仅本机' : '添加图片 · 同步到账号'} disabled={sending || !!failed.length} onClick={() => picker.current?.click()}><Icon name="image" size={16}/></button>}
    <input type="file" ref={picker} hidden multiple accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif"
      onChange={e => { void add(Array.from(e.target.files ?? [])); e.target.value = '' }}/>
    {task.images?.map(i => <Thumbnail key={i.id} image={i} remove={task.deleted_at ? undefined : () => void run(s =>
      updateTask(s, task.id, { images: s.task[task.id].images?.filter(x => x.id !== i.id) ?? [] }), '已移除图片')} />)}
    {sending ? <small>正在保存图片…</small> : !!failed.length && <small>{failure || (local ? '本机保存失败' : navigator.onLine ? '上传失败' : '离线，尚未上传')} · {failed.length} 张
      <button onClick={() => void add(failed)}>重试</button><button onClick={() => setFailed([])}>放弃</button></small>}
  </div>
}
