import {useEffect, useRef, useState} from 'react'

export type Task = {id: string; title: string; done: boolean; version: number}
type Snapshot = {items: Task[]; cursor: number}
type Change = {task_id: string; base_version: number; changes: Partial<Pick<Task,'title'|'done'>>}

function upsert(previous: Task[], items: Task[]) {
  if (!items.length) return previous
  const map = new Map(previous.map(t => [t.id, t]))
  for (const item of items) {
    if ((map.get(item.id)?.version ?? -1) < item.version) map.set(item.id, item)
  }
  return [...map.values()]
}

const get = (url:string) => fetch(url,{cache:'no-store',signal:AbortSignal.timeout(12000)})
export function useTasks() {
  const [tasks,setTasks] = useState<Task[]>([])
  const [ready,setReady] = useState(false)
  const [live,setLive] = useState(false)
  const [failed,setFailed] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const refresh = useRef<() => void>(() => {})
  const writing = useRef(false)
  const retries = useRef(new Map<string,string>())

  useEffect(() => {
    let cursor: number | null = null
    let disposed = false, running = false, queued = false
    let retry = 0
    // Only a successful snapshot or changes read advances the local cursor.
    async function pull() {
      if (running) {queued = true; return}
      if (disposed || !navigator.onLine) return
      running = true
      window.clearTimeout(retry)
      try {
        let full = cursor === null
        let r = await get(full ? '/api/tasks' : '/api/changes?after=' + cursor)
        if (r.status === 409) { full = true; r = await get('/api/tasks') }
        if (!r.ok) throw Error()
        const x: Snapshot = await r.json()
        if (disposed) return
        setTasks(old => full ? x.items : upsert(old,x.items))
        cursor = x.cursor
        setFailed(false); setReady(true)
      } catch {
        if (!disposed) {
          setFailed(true)
          retry = window.setTimeout(pull,5000)
        }
      } finally {
        running = false
        if (queued) {queued = false; void pull()}
      }
    }
    const sse = new EventSource('/api/events')
    sse.onopen = () => {setLive(true); void pull()}
    sse.onmessage = e => {
      try {if (JSON.parse(e.data).cursor !== cursor) void pull()} catch {void pull()}
    }
    const offline = () => {setLive(false);setFailed(true)}
    sse.onerror = () => setLive(false)
    if (!navigator.onLine) offline()
    const wake = () => {if (!document.hidden) void pull()}
    window.addEventListener('online',wake)
    window.addEventListener('offline',offline)
    document.addEventListener('visibilitychange',wake)
    const fallback = window.setInterval(() => {
      if (sse.readyState !== EventSource.OPEN) wake()
    },15000)
    refresh.current = pull
    void pull()
    return () => {
      disposed = true; sse.close()
      window.removeEventListener('online',wake)
      window.removeEventListener('offline',offline)
      document.removeEventListener('visibilitychange',wake)
      window.clearInterval(fallback); window.clearTimeout(retry)
    }
  },[])

  async function submit(change: Change) {
    if (writing.current) return false
    writing.current = true; setBusy(true); setError('')
    try {
      const key = JSON.stringify(change)
      const operation_id = retries.current.get(key) ?? crypto.randomUUID()
      retries.current.set(key,operation_id)
      const r = await fetch('/api/operations',{
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...change,operation_id}),signal:AbortSignal.timeout(12000)
      })
      if (!r.ok) {
        setError(r.status === 409 ? '任务在别处有修改，请核对最新内容再提交。'
          : '提交未成功，请检查内容后重试。')
        return false
      }
      const {task} = await r.json() as {task: Task}
      setTasks(previous => upsert(previous,[task]))
      retries.current.delete(key)
      return true
    } catch {
      setError('暂时无法确认保存结果，请恢复连接后重试。')
      return false
    } finally {
      writing.current = false; setBusy(false); refresh.current()
    }
  }
  return {tasks,ready,live,failed,busy,error,submit,
    reload:()=>refresh.current(), clear:()=>setError('')}
}
