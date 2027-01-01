import { useMemo, useState } from 'react'
import { closePanel, navigate, openPanel, select, setPrefs, useApp } from '../store'
import { Icon } from '../ui'
import type { IconName } from '../icons'
import { openQuickAdd } from '../quick/QuickAdd'
import { openSettings } from '../settings/Settings'
import { openHelp } from './shortcuts'

export function openSearch() { openPanel(<Search />) }

const modes = [
  ['day', '日', 'D'], ['days', '多日', ''], ['week', '周', 'W'], ['weeks', '多周', ''],
  ['month', '月', 'M'], ['year', '年', 'Y'], ['agenda', '日程', 'A'],
] as const

type Result = { label: string; hint: string; icon: IconName; run: () => void }

function Search() {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const state = useApp(s => s.state)
  const q = query.trim().toLowerCase()
  const commands: Result[] = [
    { label: '新建任务', hint: 'N', icon: 'plus', run: () => openQuickAdd() },
    { label: '定位到今天', hint: 'T', icon: 'sun', run: () => navigate('tasks', 'today') },
    { label: '任务清单', hint: '', icon: 'listchecks', run: () => navigate('tasks') },
    { label: '日历', hint: '', icon: 'calendardays', run: () => navigate('calendar') },
    { label: '四象限', hint: '', icon: 'grid2x2', run: () => navigate('quadrants') },
    { label: '切换明暗模式', hint: '', icon: 'moon', run: () => setPrefs({ theme: document.documentElement.dataset.dark === 'yes' ? 'light' : 'dark' }) },
    { label: '外观与设置', hint: '', icon: 'paintroller', run: () => openSettings() },
    { label: '快捷键', hint: '?', icon: 'monitor', run: () => openHelp() },
    ...modes.map(([mode, title, hint]): Result => ({
      label: title + '视图', hint, icon: 'calendardays', run: () => {
        setPrefs({ calendar: { ...useApp.getState().prefs.calendar, mode } })
        navigate('calendar')
      },
    })),
  ]
  const actions = commands.filter(c => c.label.includes(q) || c.hint.toLowerCase() === q).slice(0, q ? commands.length : 5)
  const matches = useMemo(() => {
    const found = new Set<string>()
    if (q) {
      for (const item of Object.values(state.checklist)) if (item.title.toLowerCase().includes(q)) found.add(item.task_id)
      for (const item of Object.values(state.comment)) if (item.body.toLowerCase().includes(q)) found.add(item.task_id)
    }
    const tasks: Result[] = []
    for (const t of Object.values(state.task)) {
      if (t.deleted_at) continue
      const list = state.list[t.list_id ?? '']?.name ?? '收集箱'
      if (q && !found.has(t.id) && ![t.title, t.description, list, ...t.tag_ids.map(id => state.tag[id]?.name)].some(v => v?.toLowerCase().includes(q))) continue
      tasks.push({
        label: t.title, hint: t.due_date || list, icon: t.status === 'done' ? 'squarecheck' : 'circle',
        run: () => {
          navigate('tasks', t.status === 'done' ? 'done' : t.status === 'abandoned' ? 'abandoned' : 'all')
          select(t.id)
        },
      })
      if (tasks.length === (q ? 30 : 6)) break
    }
    return tasks
  }, [q, state])
  const results = [...actions, ...matches]
  const active = Math.min(cursor, results.length - 1)
  const choose = (item: Result) => { closePanel(); item.run() }
  const group = (title: string, items: Result[], offset: number) => !!items.length && <>
    <h3>{title}</h3>
    {items.map((r, index) => <button key={index} id={'result-' + (offset + index)}
      className={'choice ' + (offset + index === active ? 'chosen' : '')} onClick={() => choose(r)}>
      <Icon name={r.icon} size={16}/><span className="thin">{r.label}</span><small>{r.hint}</small>
    </button>)}
  </>
  return <div className="searchBox">
    <header><Icon name="search" size={19}/><input autoFocus aria-label="搜索任务或命令" placeholder="搜索任务或输入命令…" value={query}
      onChange={e => { setQuery(e.target.value); setCursor(0) }} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter' && results[active]) choose(results[active])
        if (['ArrowUp', 'ArrowDown'].includes(e.key) && results.length) {
          e.preventDefault()
          const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length
          setCursor(next)
          document.getElementById('result-' + next)?.scrollIntoView({ block: 'nearest' })
        }
      }}/><button aria-label="关闭搜索" onClick={() => closePanel()}>Esc</button></header>
    {!results.length && <p>未找到匹配的任务或命令</p>}
    {group('操作', actions, 0)}
    {group('任务', matches, actions.length)}
  </div>
}
