import {useRef, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {useTasks, type Task} from './store'
import './styles.css'

const paths = {
  inbox: 'M3 13l3-9h12l3 9v7H3z M3 13h5l2 3h4l2-3h5',
  pending:'M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3',
  done:'M20 11v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12 M8 10l4 4 10-10',
  edit:'M4 16l12-12 4 4-12 12H4z M14 6l4 4',
  sync:'M21 4v6h-6M3 20v-6h6 M21 10a9 9 0 0 0-17-2M3 14a9 9 0 0 0 17 2',
  add:'M12 5v14M5 12h14', check:'M5 12l5 5 10-11',
  close:'M6 6l12 12M18 6L6 18', down:'M6 9l6 6 6-6',
  send:'M12 20V4M5 11l7-7 7 7'
}
function Icon({name}:{name:keyof typeof paths}) {
  return <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]}/>
  </svg>
}
const filters = [['inbox','全部任务'],['pending','待完成'],['done','已完成']] as const
function App() {
  const {tasks,ready,live,failed,busy,error,submit,reload,clear} = useTasks()
  const [view,setView] = useState(0)
  const [title,setTitle] = useState('')
  const [edit,setEdit] = useState<Task|null>(null)
  const [fold,setFold] = useState([false,true])
  const newId = useRef('')
  const pending=tasks.filter(t=>!t.done), done=tasks.filter(t=>t.done)
  const counts = [tasks.length,pending.length,done.length]
  const percent = tasks.length ? Math.round(done.length*100/tasks.length) : 0
  const connected = live && ready && !failed
  const date = new Date().toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})

  async function add() {
    if (!title.trim() || busy) return
    newId.current ||= crypto.randomUUID()
    if (await submit({task_id:newId.current,base_version:0,changes:{title:title.trim()}})) {
      newId.current='';setTitle('');setFold([false,fold[1]])
    }
  }
  function row(t:Task) {
    return <div className={'task'+(t.done?' finished':'')} key={t.id}>
      <input type="checkbox" disabled={busy} aria-label={'完成状态 · '+t.title}
        checked={t.done} onChange={()=>submit({task_id:t.id,base_version:t.version,changes:{done:!t.done}})}/>
      <button className="taskTitle" title="修改标题" onClick={()=>setEdit(t)}>
        <span>{t.title}</span><Icon name="edit"/>
      </button>
    </div>
  }
  function section(items:Task[],i:number) {
    if (!items.length) return null
    if (view) return items.map(row)
    return <section>
      <button className="group" aria-expanded={!fold[i]}
        onClick={()=>setFold(old=>old.map((x,k)=>k===i?!x:x))}>
        <Icon name="down"/>{filters[i+1][1]}<small>{items.length}</small>
      </button>
      {!fold[i]&&items.map(row)}
    </section>
  }
  function cancel(){setEdit(null);clear()}
  const original = tasks.find(t=>t.id===edit?.id)
  const conflict = edit && original && original.version!==edit.version
  async function save(){
    if (!edit || !edit.title.trim() || conflict) return
    if(await submit({task_id:edit.id,base_version:edit.version,changes:{title:edit.title.trim()}})) cancel()
  }
  return <div className="app">
    <aside>
      <div className="brand"><b><Icon name="check"/></b>时序清单</div>
      <nav>{filters.map(([name,label],i)=>
        <button key={name} aria-current={view===i?'page':undefined} onClick={()=>setView(i)}>
          <Icon name={name}/>{label}<small>{ready?counts[i]:'–'}</small>
        </button>)}</nav>
      <div className="progress"><div>任务完成率 <strong>{percent}%</strong></div>
        <progress value={percent} max="100" aria-label="任务完成率"/>
      </div>
    </aside>
    <main>
      <header><h1>{filters[view][1]}</h1>
        <button className={'connection '+(connected?'ok':'')} onClick={reload} title="立即刷新" aria-live="polite">
          <i/>{failed?'同步中断':busy?'正在保存':connected?'实时同步':ready?'正在重连':'正在连接'}<Icon name="sync"/>
        </button>
      </header>
      <div className="meta">{date}　·　{ready?counts[view]+' 项任务':'正在读取清单'}</div>
      {!edit && (error||failed) && <p role="alert">{error||'暂时无法同步，请检查网络。输入内容会保留在当前页面。'} <button onClick={()=>{clear();reload()}}>刷新</button></p>}
      {view!==2 && <form className="add" onSubmit={e=>{e.preventDefault();void add()}}>
        <Icon name="add"/><input aria-label="新任务" placeholder="添加任务，按回车保存" maxLength={200} value={title}
          readOnly={busy} onChange={e=>setTitle(e.target.value)}/>
        <button className="send" disabled={!title.trim()||busy} aria-label="添加任务"><Icon name="send"/></button>
      </form>}
      {ready && !counts[view] && <div className="empty">
        <span><Icon name={view===2?'done':'inbox'}/></span>
        {['还没有任务，添加第一条吧','所有任务都已完成','还没有已完成的任务'][view]}
      </div>}
      {view!==2&&section(pending,0)}
      {view!==1&&section(done,1)}
    </main>
    {edit && <dialog ref={node=>{if(node && !node.open)node.showModal()}} aria-labelledby="editTitle" onCancel={e=>{e.preventDefault();if(!busy)cancel()}}>
      <form onSubmit={e=>{e.preventDefault();void save()}}>
        <h2 id="editTitle">修改任务</h2>
        <input autoFocus maxLength={200} aria-label="任务标题" value={edit.title} readOnly={busy}
          onChange={e=>setEdit({...edit,title:e.target.value})}/>
        {error && <p role="alert">{error}</p>}
        {conflict && <p role="alert">最新标题：{original.title} <button type="button"
          onClick={()=>{clear();setEdit({...edit,version:original.version})}}>保留我的修改并继续编辑</button></p>}
        <footer><button type="button" disabled={busy} onClick={cancel}>取消</button>
          <button disabled={busy||!edit.title.trim()||!!conflict} className="primary">保存</button></footer>
      </form>
    </dialog>}
  </div>
}
createRoot(document.getElementById('root')!).render(<App/>)
