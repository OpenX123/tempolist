import { inScope, isActive, sortTasks, suggest } from '@tempolist/domain'
import type { Suggestions as Groups, Task } from '@tempolist/domain'
import { scheduleLabel } from '../quick/format'
import { closeAllPanels, closePanel, openPanel, useApp } from '../store'
import { openTask, patchTask } from '../tasks/actions'
import { Menu } from '../tasks/menus'
import { Tick } from '../tasks/TaskRow'
import { Choice, Icon, IconButton } from '../ui'

const TITLES: [keyof Groups, string][] = [['recent', '最近添加'], ['rescheduled', '多次修改时间'], ['stale', '长期未完成'], ['soon', '即将到来']]
const show = (id: string) => { closeAllPanels(); openTask(id) }

function reason(key: keyof Groups, t: Task, today: string): string {
  if (key === 'rescheduled') return `已修改 ${t.reschedule_count} 次`
  if (key === 'soon') return scheduleLabel(t, today)
  const days = Math.floor((Date.now() - Date.parse(t.created_at)) / 86_400_000)
  return days > 0 ? `${days} 天前创建` : '今天添加'
}
function Head({ title }: { title: string }) {
  return <h2>{title}<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
}
function Empty({ text }: { text: string }) {
  return <div className="empt"><div><Icon name="clipboardcheck" size={54} /></div>{text}</div>
}
function Recommended() {
  const { state, today } = useApp()
  const groups = suggest(state, today)
  return (
    <div className="recommended">
      <Head title="推荐任务" />
      {TITLES.map(([key, title]) => !!groups[key].length && (
        <section key={key}>
          <h3>{title}</h3>
          {groups[key].map((t) => (
            <div className="rec" key={t.id}>
              <Tick task={t} />
              <span data-act="" onClick={() => show(t.id)}>{t.title}<small>{reason(key, t, today)}</small></span>
              <IconButton icon="plus" label={`把「${t.title}」加入今天`} title="加入今天" onClick={() => void patchTask(t.id, { due_date: today }, '已加入今天')} />
            </div>
          ))}
        </section>
      ))}
      {TITLES.every(([key]) => !groups[key].length) && <Empty text="暂无推荐任务" />}
    </div>
  )
}
function Plan() {
  const { state, today } = useApp()
  const tasks = sortTasks(Object.values(state.task).filter((t) => isActive(t) && inScope(state, t, 'today', today)), 'date')
  return (
    <div className="recommended">
      <Head title="今日计划" />
      {tasks.map((t) => <Choice key={t.id} icon={<Icon name="circle" size={18} />} onClick={() => show(t.id)}>{t.title}<small className="blue"> {scheduleLabel(t, today)}</small></Choice>)}
      {!tasks.length && <Empty text="没有任务，放松一下" />}
    </div>
  )
}
/** 今天推荐。手机先选推荐任务或今日计划。 */
export function openSuggestions(anchor?: Element): void {
  const recommend = () => openPanel(<Recommended />, { kind: 'menu', anchor })
  if (!matchMedia('(max-width:760px)').matches) return void recommend()
  openPanel(
    <Menu className="dropTop">
      <Choice icon={<Icon name="lightbulb" size={18} />} onClick={() => { closePanel(); recommend() }}>推荐任务</Choice>
      <Choice icon={<Icon name="calendarclock" size={18} />} onClick={() => { closePanel(); openPanel(<Plan />) }}>今日计划</Choice>
    </Menu>, { kind: 'menu', anchor })
}
