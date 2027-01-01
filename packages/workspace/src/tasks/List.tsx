import { groupTasks, inScope, isActive, isStatusScope, sortTasks } from '@tempolist/domain'
import type { Group } from '@tempolist/domain'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { openQuickAdd, AddBar } from '../quick/QuickAdd'
import { columnDraft, groupTitle } from '../board/columns'
import { setPrefs, useApp } from '../store'
import { Icon, IconButton, useMobile } from '../ui'
import { listing } from './actions'
import { TaskRow } from './TaskRow'

type Block = Omit<Group, 'kind'> & { kind: Group['kind'] | 'done'; shut: boolean }

/** 当前入口按分组排好的任务，并登记可见顺序。看板只含待办。 */
export function useBlocks(board: boolean): Block[] {
  const { state, scope, today, prefs } = useApp()
  const batch = useApp((s) => s.multi !== null)
  const { sortBy, groupBy, showCompleted, collapsed } = prefs
  const groups = useMemo(() => {
    const all = sortTasks(Object.values(state.task).filter((t) => inScope(state, t, scope, today)), sortBy)
    const special = isStatusScope(scope)
    const rest = special || board || !showCompleted ? [] : all.filter((t) => !isActive(t))
    return [
      ...groupTasks(state, special ? all : all.filter(isActive), groupBy, scope, today),
      ...(rest.length ? [{ key: 'done', kind: 'done' as const, value: null, tasks: rest }] : []),
    ]
  }, [state.task, state.list, state.tag, state.filter, scope, today, sortBy, groupBy, showCompleted, board])
  const blocks = useMemo(
    () => groups.map((g) => ({ ...g, shut: !batch && !board && (collapsed[`group:${g.key}`] ?? g.kind === 'done') })),
    [groups, batch, board, collapsed],
  )
  useLayoutEffect(() => { listing.ids = blocks.flatMap((g) => (g.shut ? [] : g.tasks.map((t) => t.id))) }, [blocks])
  return blocks
}

function GroupBar({ block }: { block: Block }) {
  const title = useApp((s) => (block.kind === 'done' ? '已完成' : groupTitle(s.state, block as Group, s.today)))
  const list = useApp(s => block.kind === 'list' && block.value ? s.state.list[block.value] : undefined)
  const special = useApp(s => isStatusScope(s.scope))
  const draft = block.kind === 'done' || special ? null : columnDraft(block as Group)
  const multi = useApp((s) => s.multi)
  const all = useMemo(() => {
    const picked = new Set(multi)
    return !!multi && block.tasks.every((t) => picked.has(t.id))
  }, [multi, block])
  const click = () => {
    if (!multi) {
      const { collapsed } = useApp.getState().prefs
      return setPrefs({ collapsed: { ...collapsed, [`group:${block.key}`]: !block.shut } })
    }
    const own = new Set(block.tasks.map((t) => t.id))
    useApp.setState({ multi: all ? multi.filter((id) => !own.has(id)) : [...new Set([...multi, ...own])] })
  }
  return (
    <div className={`groupHeading ${block.kind}`}>
    <button type="button" className="groupbar" aria-expanded={!block.shut} onClick={click}>
      {multi && <span className={`selround ${all ? 'yes' : ''}`} />}
      <Icon name={block.shut ? 'chevronright' : 'chevrondown'} size={14} />
      {(list || block.kind === 'overdue') && <i style={{ background: list?.color ?? 'var(--red)' }} />}
      <b>{list?.name ?? title}</b><small>{block.tasks.length}</small>
    </button>
    {!multi && draft && <IconButton icon="plus" label={`添加至${list?.name ?? title}`} size={17} onClick={() => openQuickAdd(draft)} />}
    </div>
  )
}

const EXTRA = 10 // 视口外上下各多渲染的行数
/**
 * 行数不多时按内容自然排版。超过 200 行改为定高，只渲染视口附近的行。
 * 持有键盘焦点的行始终保留，滚远了焦点也不会丢。
 */
export function TaskList({ blocks, empty }: { blocks: Block[]; empty: string }) {
  const mobile = useMobile()
  const notes = useApp((s) => s.prefs.showDescription)
  const selectedId = useApp((s) => s.selectedId)
  const canAdd=useApp(s=>!isStatusScope(s.scope)&&!s.multi)
  const box = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ top: 0, height: innerHeight })
  const [focused, setFocused] = useState<string | null>(null)
  const ROW = (mobile ? 52 : 42) + (notes ? 23 : 0), HEAD = mobile ? 48 : 34, GAP = mobile ? 16 : 13
  const fixed = blocks.reduce((n, g) => n + (g.shut ? 0 : g.tasks.length), 0) > 200

  let total = 0
  const placed = blocks.map((g) => {
    const top = total
    const height = HEAD + (g.shut ? 0 : g.tasks.length * ROW)
    total += height + GAP
    return { g, top, height }
  })
  useEffect(() => {
    const resize = () => setView((v) => ({ ...v, height: innerHeight }))
    addEventListener('resize', resize)
    return () => removeEventListener('resize', resize)
  }, [])
  useEffect(() => {
    const el = box.current
    if (!selectedId || !el) return
    if (!fixed) {
      el.querySelector(`[data-id="${selectedId}"]`)?.scrollIntoView?.({ block: 'nearest' }) // 新版 Chrome 会返回 Promise，不能当清理函数
      return
    }
    for (const { g, top } of placed) {
      const i = g.shut ? -1 : g.tasks.findIndex((t) => t.id === selectedId)
      if (i < 0) continue
      const y = top + HEAD + i * ROW
      if (y < el.scrollTop) el.scrollTop = y
      else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight
    }
    // 只在选中项变化时跟随，任务内容更新不移动列表
  }, [selectedId])

  const from = view.top - EXTRA * ROW, to = view.top + view.height + EXTRA * ROW
  return (
    <div className="scroll taskscroll" ref={box}
      onScroll={(e) => {
        const top = Math.floor(e.currentTarget.scrollTop / (ROW * 4)) * ROW * 4 // 每过四行才重绘一次
        if (top !== view.top) setView({ ...view, top })
      }}
      onFocus={(e) => setFocused(e.target.closest<HTMLElement>('.taskrow')?.dataset.id ?? null)}>
      {!blocks.some((g) => g.kind !== 'done') && <div className="empt"><div><Icon name="clipboardcheck" size={54} /></div>{empty}</div>}
      {!fixed && blocks.map((g) => (
        <div key={g.key} className={`gblock ${g.kind === 'done' ? 'endg' : ''}`}>
          <GroupBar block={g} />
          {!g.shut && g.tasks.map((t) => <TaskRow key={t.id} task={t} />)}
        </div>
      ))}
      {fixed && (
        <div className="fixedList" style={{ height: total }}>
          {placed.map(({ g, top, height }) => {
            const first = Math.max(0, Math.floor((from - top - HEAD) / ROW)), last = Math.ceil((to - top - HEAD) / ROW)
            const seen = g.shut ? [] : g.tasks.slice(first, Math.max(first, last)).map((t, i) => [t, first + i] as const)
            const kept = g.shut || !focused ? -1 : g.tasks.findIndex((t) => t.id === focused)
            if (kept >= 0 && (kept < first || kept >= last)) seen.push([g.tasks[kept], kept])
            if (!seen.length && (top > to || top + height < from)) return null
            return (
              <div key={g.key} className={`gblock ${g.kind === 'done' ? 'endg' : ''}`} style={{ top, height }}>
                <GroupBar block={g} />
                {seen.map(([t, i]) => <div key={t.id} className="slot" style={{ top: HEAD + i * ROW, height: ROW }}><TaskRow task={t} /></div>)}
              </div>
            )
          })}
        </div>
      )}
      {!mobile&&canAdd&&<AddBar/>}
    </div>
  )
}
