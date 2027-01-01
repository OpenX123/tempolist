import { completeTask, each, isStatusScope, trashTask, updateTask } from '@tempolist/domain'
import type { GroupBy, Mutation, Scope, SortBy, State, Task } from '@tempolist/domain'
import { Suspense, lazy, useEffect, useSyncExternalStore } from 'react'
import { openSuggestions } from '../board/Suggestions'
import { openFilterForm } from '../board/filters'
import { openQuickAdd, AddButton } from '../quick/QuickAdd'
import { openSettings } from '../settings/Settings'
import { closePanel, notify, openPanel, run, select, setPrefs, useApp } from '../store'
import type { ViewMode } from '../store'
import { Choice, Icon, IconButton, useLayer, useMobile } from '../ui'
import type { IconName } from '../icons'
import { listing, scopeEntity, scopeName } from './actions'
import { Detail } from './Detail'
import { TaskList, useBlocks } from './List'
import { Menu, openListChooser, openListForm, openTagForm } from './menus'
import { openSearch } from './Search'
import { openDrawer } from './Sidebar'

const Board = lazy(() => import('../board/Board'))
const Timeline = lazy(() => import('../board/Timeline'))

const wideQuery = typeof matchMedia === 'undefined' ? null : matchMedia('(min-width:1041px)')
const useWide = (): boolean => useSyncExternalStore(
  (cb) => { wideQuery?.addEventListener('change', cb); return () => wideQuery?.removeEventListener('change', cb) },
  () => wideQuery?.matches ?? true,
)
const VIEWS: [ViewMode, string, IconName][] = [['list', '列表', 'list'], ['board', '看板', 'columns3'], ['timeline', '时间线', 'chartgantt']]
const GROUPS: [GroupBy, string][] = [['list', '清单'], ['date', '日期'], ['priority', '优先级'], ['tag', '标签'], ['none', '无']]
const SORTS: [SortBy, string][] = [['default', '默认'], ['priority', '优先级'], ['date', '日期'], ['created', '创建时间'], ['title', '标题']]
/** 状态入口只有列表，时间线只属于自建清单。 */
const viewsOf = (scope: Scope) => (isStatusScope(scope) ? [] : VIEWS.filter(([v]) => v !== 'timeline' || scope.startsWith('list:')))

function openSortMenu(anchor: Element) {
  const pick = (patch: Parameters<typeof setPrefs>[0]) => () => { setPrefs(patch); closePanel() }
  const { groupBy, sortBy } = useApp.getState().prefs
  openPanel(
    <Menu>
      <h3>分组</h3>
      {GROUPS.map(([v, name]) => <Choice key={v} on={v === groupBy} onClick={pick({ groupBy: v })}>{name}</Choice>)}
      <h3>排序</h3>
      {SORTS.map(([v, name]) => <Choice key={v} on={v === sortBy} onClick={pick({ sortBy: v })}>{name}</Choice>)}
    </Menu>, { kind: 'menu', anchor })
}
function openViewMenu(anchor: Element) {
  const { scope, prefs } = useApp.getState()
  const mode = prefs.views[scope] ?? 'list'
  const views = viewsOf(scope)
  const act = (fn: () => void) => () => { closePanel(); fn() }
  const id = scope.slice(scope.indexOf(':') + 1)
  openPanel(
    <Menu className="dropTop">
      {views.length > 0 && (
        <>
          <h3>视图</h3>
          <div className="types">
            {views.map(([v, name, icon]) => (
              <button type="button" key={v} aria-pressed={v === mode} className={v === mode ? 'chosen' : ''}
                onClick={act(() => { select(null); setPrefs({ views: { ...prefs.views, [scope]: v } }) })}><Icon name={icon} />{name}</button>
            ))}
          </div>
        </>
      )}
      <Choice icon={<Icon name="arrowdownup" size={18} />} onClick={act(() => openSortMenu(anchor))}>分组与排序</Choice>
      {!isStatusScope(scope) && <Choice icon={<Icon name="squarecheck" size={18} />} onClick={act(() => setPrefs({ showCompleted: !prefs.showCompleted }))}>{prefs.showCompleted ? '隐藏已完成' : '显示已完成'}</Choice>}
      <Choice icon={<Icon name="alignleft" size={18} />} onClick={act(() => setPrefs({ showDescription: !prefs.showDescription }))}>{prefs.showDescription ? '隐藏描述' : '显示描述'}</Choice>
      {scope !== 'trash' && <Choice icon={<Icon name="listchecks" size={18} />} onClick={act(() => useApp.setState({ multi: [], selectedId: null }))}>批量编辑</Choice>}
      <Choice icon={<Icon name="listfilter" size={18} />} onClick={act(() => openFilterForm())}>新建过滤器</Choice>
      {scope.startsWith('list:') && <Choice icon={<Icon name="pencil" size={18} />} onClick={act(() => openListForm(id))}>编辑清单</Choice>}
      {scope.startsWith('tag:') && <Choice icon={<Icon name="pencil" size={18} />} onClick={act(() => openTagForm(id))}>编辑标签</Choice>}
      {scope.startsWith('filter:') && <Choice icon={<Icon name="pencil" size={18} />} onClick={act(() => openFilterForm(id))}>编辑过滤器</Choice>}
      <Choice icon={<Icon name="settings" size={18} />} onClick={act(() => openSettings())}>设置</Choice>
    </Menu>, { kind: 'menu', anchor })
}

const leaveBatch = () => useApp.setState({ multi: null })
function BatchBar({ multi }: { multi: string[] }) {
  /** 只处理仍存在且确实会改变的任务。失败时保留选择。 */
  const apply = async (changes: (t: Task) => boolean, command: (s: State, id: string) => Mutation[], text: (n: number) => string) => {
    const { task } = useApp.getState().state
    const ids = multi.filter((id) => task[id] && !task[id].deleted_at && changes(task[id]))
    if (!ids.length) return notify('没有需要修改的任务')
    if (await run((s) => each(s, ids, command), text(ids.length))) leaveBatch()
  }
  const toToday = () => {
    const due_date = useApp.getState().today
    void apply((t) => t.due_date !== due_date, (s, id) => updateTask(s, id, { due_date }), (n) => `已将 ${n} 项改到今天`)
  }
  const move = (anchor: Element) => {
    const { state } = useApp.getState()
    openListChooser(state.task[multi[0]]?.list_id ?? null, (list_id) =>
      void apply((t) => t.list_id !== list_id, (s, id) => updateTask(s, id, { list_id }), (n) => `已移动 ${n} 项`), anchor)
  }
  return (
    <div className="batchBox" role="toolbar" aria-label="批量操作">
      <b>已选 {multi.length} 项</b>
      <IconButton icon="calendarcheck" label="改到今天" onClick={toToday} />
      <IconButton icon="folderinput" label="移动" onClick={(e) => move(e.currentTarget)} />
      <IconButton icon="check" label="完成" onClick={() => void apply((t) => t.status !== 'done', completeTask, (n) => `已完成 ${n} 项`)} />
      <IconButton icon="trash2" label="移到垃圾桶" onClick={() => void apply(() => true, trashTask, (n) => `已将 ${n} 项移到垃圾桶`)} />
      <IconButton icon="x" label="退出多选" onClick={leaveBatch} />
    </div>
  )
}

function Head({count}:{count:number}) {
  const mobile = useMobile()
  const { state, scope, multi, today } = useApp()
  const entity = scopeEntity(state, scope)
  const title = (scope.startsWith('list:') && entity && 'icon' in entity ? `${entity.icon} ` : '') + scopeName(state, scope)
  if (mobile && multi) {
    const picked = new Set(multi)
    const all = listing.ids.every((id) => picked.has(id))
    return (
      <div className="mainHead batchHead">
        <button type="button" onClick={() => useApp.setState({ multi: all ? [] : [...listing.ids] })}>{all ? '取消全选' : '全选'}</button>
        <small>选中 {multi.length} 项</small>
        <IconButton icon="check" label="完成选择" onClick={leaveBatch} />
        <h1>{title}</h1>
      </div>
    )
  }
  return (
    <div className="mainHead">
      <IconButton icon="panelleft" label="切换清单栏" size={17} onClick={() => mobile ? openDrawer() : useApp.setState(s => ({folded: !s.folded}))} />
      <h1>{title}</h1>
      <small className="countPill">{count}</small>
      {scope==='today'&&<small className="headDate">{new Date(today+'T12:00:00').toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})}</small>}
      <div className="headops">
        <IconButton icon="search" label="搜索任务" size={17} onClick={openSearch}/>
        {scope === 'today' && <IconButton icon="lightbulb" label="推荐任务" size={20} onClick={(e) => openSuggestions(e.currentTarget)} />}
        <IconButton icon="arrowdownup" label="分组与排序" size={18} onClick={(e) => openSortMenu(e.currentTarget)} />
        <IconButton icon="ellipsis" label="更多选项" size={18} onClick={(e) => openViewMenu(e.currentTarget)} />
        {!isStatusScope(scope)&&<button aria-label={mobile ? "添加任务" : "新建任务"} className="newTask" onClick={()=>openQuickAdd()}><Icon name="plus" size={17}/><span>新建</span></button>}
      </div>
    </div>
  )
}

export default function TaskModule() {
  const mobile = useMobile()
  const wide = useWide()
  const { scope, multi, prefs } = useApp()
  const view = useApp((s) => s.prefs.views[s.scope])
  const mode = viewsOf(scope).some(([v]) => v === view) ? view! : 'list'
  const special = isStatusScope(scope)
  const blocks = useBlocks(mode !== 'list')
  const selected = useApp((s) => (s.selectedId && s.state.task[s.selectedId] ? s.selectedId : null))
  const missing = useApp((s) => s.scope.includes(':') && !scopeEntity(s.state, s.scope))
  // 正在看的清单、标签或过滤器被删除，包括在他端删除。
  useEffect(() => { if (missing) useApp.setState({ scope: 'inbox', selectedId: null, multi: null }) }, [missing])
  useLayer(!!selected || !!multi, () => useApp.setState({ selectedId: null, multi: null }))

  const count=blocks.reduce((n,b)=>b.kind==="done"?n:n+b.tasks.length,0)
  const panel = multi ? <BatchBar multi={multi} /> : selected && <Detail taskId={selected} />
  return (
    <>

      <div className="taskspace">
        <Head count={count}/>
        {!special&&!multi&&<div className="viewModes">{viewsOf(scope).map(([key,text,icon])=>
          <button key={key} aria-label={text+"视图"} aria-pressed={mode===key} onClick={()=>setPrefs({views:{...useApp.getState().prefs.views,[scope]:key}})}><Icon name={icon} size={15}/>{text}</button>
        )}<small>{count} 项待办</small></div>}
        {mode === 'list' ? <TaskList key={scope} blocks={blocks} empty={special ? '暂无记录' : '没有待办任务'} />
          : <Suspense fallback={<div className="empt">正在加载…</div>}>{mode === 'board' ? <Board /> : <Timeline />}</Suspense>}
        {mobile && (prefs.floatingAdd ?? prefs.fabLeft) && !special && !multi && <AddButton />}
      </div>
      {wide && mode === 'list'
        ? panel && <div className="rightPane">{panel}</div>
        : panel && (
          <div className={`detailsOverlay ${multi ? 'batching' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && select(null)}>{panel}</div>
        )}
    </>
  )
}
