import { countIn } from '@tempolist/domain'
import type { Scope, Task } from '@tempolist/domain'
import { useDeferredValue, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { openAccounts } from '../account'
import { dropZone } from '../board/columns'
import { openFilterForm } from '../board/filters'
import { openSettings } from '../settings/Settings'
import { closePanel, navigate, openPanel, setPrefs, useApp } from '../store'
import { Icon, IconButton, useMobile } from '../ui'
import { dropPatch, patchTask, scopeName, toggleTask, trash } from './actions'
import { openListForm, openTagForm, ordered } from './menus'

function Entry({ scope, icon, color, count, edit }: { scope: Scope; icon: ReactNode; color?: string; count: number; edit?: () => void }) {
  const name = useApp((s) => scopeName(s.state, scope))
  const on = useApp((s) => s.module === 'tasks' && s.scope === scope)
  const today = useApp((s) => s.today)
  const accepts = scope === 'done' || scope === 'trash' || !!dropPatch(scope, undefined, today)
  const drop = (task: Task) => {
    if (scope === 'trash') return void trash(task.id)
    if (scope === 'done') return task.status === 'todo' ? toggleTask(task) : undefined
    void patchTask(task.id, dropPatch(scope, task, today)!, '已更新任务')
  }
  return (
    <button type="button" className={`si ${on ? 'chosen' : ''}`} aria-current={on ? 'page' : undefined}
      onClick={() => navigate('tasks', scope)} onContextMenu={edit && ((e) => { e.preventDefault(); edit() })} {...(accepts && dropZone(drop))}>
      <span className="sicon" aria-hidden="true" title={color ? String(icon) : undefined}>{color ? <i className="listDot" style={{background: color}} /> : icon}</span>
      <span className="thin">{scope === 'week' ? '最近七天' : scope === 'all' ? '所有任务' : name}</span>
      <small>{count || ''}</small>
    </button>
  )
}
function Section({ title, add, children }: { title: string; add: () => void; children: ReactNode }) {
  const key = `side:${title}`
  const collapsed = useApp((s) => s.prefs.collapsed)
  return (
    <div className="sg">
      <div className="shead">
        <button type="button" aria-expanded={!collapsed[key]} onClick={() => setPrefs({ collapsed: { ...collapsed, [key]: !collapsed[key] } })}>
          {title === '清单' ? '我的清单' : title}<Icon name={collapsed[key] ? 'chevronright' : 'chevrondown'} size={13} />
        </button>
        <IconButton icon="plus" label={`添加${title}`} size={16} onClick={add} />
      </div>
      {!collapsed[key] && children}
    </div>
  )
}

export function openTags() { openPanel(<TagBrowser />) }

function TagBrowser() {
  const { state, today } = useApp()
  const filters = Object.values(state.filter).sort((a, b) => a.sort_order - b.sort_order)
  const row = (scope: Scope, icon: ReactNode, edit?: () => void) => (
    <div key={scope} className="orgRow">
      <Entry scope={scope} icon={icon} count={countIn(state, scope, today)} edit={edit}/>
      {edit && <IconButton icon="ellipsis" label={'编辑' + scopeName(state, scope)} onClick={edit}/>}
    </div>
  )
  return <section className="tagBrowser">
    <h2>标签与筛选<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
    <h3>过滤器<IconButton icon="plus" label="新建过滤器" onClick={() => openFilterForm()} /></h3>
    {filters.map(f => row(`filter:${f.id}`, <Icon name="listfilter" size={16}/>, () => openFilterForm(f.id)))}
    <hr/>
    <h3>标签<IconButton icon="plus" label="新建标签" onClick={() => openTagForm()} /></h3>
    {ordered(state.tag).map(t => row(`tag:${t.id}`, <span style={{color: t.color}}><Icon name="tag" size={16}/></span>, () => openTagForm(t.id)))}
    <hr/>
    {row('today', <Icon name="sun" size={16}/>)}
    {row('week', <Icon name="calendarrange" size={16}/>)}
    {row('done', <Icon name="squarecheck" size={16}/>)}
    {row('trash', <Icon name="trash2" size={16}/>)}
  </section>
}

export function Sidebar() {
  const [expanded, setExpanded] = useState(false)
  const mobile = useMobile()
  const state = useDeferredValue(useApp((s) => s.state)) // 一万条任务逐入口计数要几十毫秒，不挡住勾选
  const today = useApp((s) => s.today)
  const showCounts = useApp((s) => s.prefs.showCounts)
  const [lists, tags, filters] = [ordered(state.list), ordered(state.tag), Object.values(state.filter).sort((a, b) => a.sort_order - b.sort_order)]
  const counts = useMemo(() => {
    const scopes: Scope[] = ['today', 'tomorrow', 'week', 'inbox', 'all', 'done', 'abandoned', 'trash',
      ...Object.keys(state.list).map((id): Scope => `list:${id}`), ...Object.keys(state.tag).map((id): Scope => `tag:${id}`),
      ...Object.keys(state.filter).map((id): Scope => `filter:${id}`)]
    return new Map(showCounts ? scopes.map((s) => [s, countIn(state, s, today)]) : [])
    // 检查项、评论等变化不影响计数
  }, [state.task, state.list, state.tag, state.filter, today, showCounts])
  const entry = (scope: Scope, icon: ReactNode, more?: { color?: string; edit?: () => void }) =>
    <Entry key={scope} scope={scope} icon={icon} count={counts.get(scope) ?? 0} {...more} />
  return (
    <aside className="sidebar" aria-label="清单栏">
      {mobile && (
        <div className="profile">
          <button type="button" className="ava" onClick={() => openAccounts()}><Icon name="inbox" /><b>账号与工作区</b></button>
          <IconButton icon="settings" label="设置" onClick={() => openSettings()} />
        </div>
      )}
      {entry('today', <Icon name="sun" size={17} />)}
      {entry('tomorrow', <Icon name="sunrise" size={18} />)}
      {entry('week', <Icon name="calendarrange" size={18} />)}
      {entry('inbox', <Icon name="inbox" size={18} />)}
      {entry('all', <Icon name="list" size={18} />)}
      <Section title="清单" add={() => openListForm()}>
        {lists.map((l) => entry(`list:${l.id}`, l.icon, { color: l.color, edit: () => openListForm(l.id) }))}
      </Section>
      <div className="tagEntry" onDragEnter={() => setExpanded(true)}>
        <button className="si" onClick={openTags}><Icon name="tag" size={16}/>标签与筛选</button>
        <IconButton icon={expanded ? 'chevrondown' : 'chevronright'} label="展开标签与筛选" onClick={() => setExpanded(!expanded)}/>
      </div>
      {expanded && <><Section title="标签" add={() => openTagForm()}>
        {tags.map((t) => entry(`tag:${t.id}`, <span style={{ color: t.color }}><Icon name="tag" size={16} /></span>, { edit: () => openTagForm(t.id) }))}
      </Section>
      {filters.length > 0 && (
        <Section title="过滤器" add={() => openFilterForm()}>
          {filters.map((f) => entry(`filter:${f.id}`, <Icon name="listfilter" size={18} />, { edit: () => openFilterForm(f.id) }))}
        </Section>
      )}
      </>}
      <div className="sg end">
        {entry('done', <Icon name="squarecheck" size={17} />)}
        {entry('abandoned', <Icon name="squarex" size={17} />)}
        {entry('trash', <Icon name="trash2" size={17} />)}
      </div>

    </aside>
  )
}
/** 手机从左侧滑出清单抽屉。 */
export function openDrawer(): void {
  openPanel(<Sidebar />)
}
