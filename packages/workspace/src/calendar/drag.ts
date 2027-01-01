import { addDays, diffDays, fromMinutes, toMinutes } from '@tempolist/domain'
import type { Task } from '@tempolist/domain'
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent, PointerEvent, RefObject } from 'react'
import { useLayer } from '../ui'
import { lengthOf } from './model'

const STEP = 15
const LAST = 1439 // 时刻最晚为 23:59
const LONG_PRESS = 370

/** 落点即排期改动。没有的字段保持不变，例如在月视图改日期时保留时刻。 */
export interface Drop { due_date: string; end_date?: string | null; start_time?: string | null; end_time?: string | null }
export type Edge = 'start' | 'end'

interface TimeDrop {
  at: number // 指针所在分钟
  task?: Pick<Task, 'start_time' | 'end_time'> & Partial<Pick<Task, 'due_date' | 'end_date'>>
  origin?: string // 拖动开始所在的日期列，可能是跨日任务的后半段
  edge?: Edge
  hold?: number // 按下处距任务顶端的分钟数
  from?: number // 拖出新区间的起点
  least?: number
}
export function timeDrop(due_date: string, { at, task, edge, origin, hold = 0, from = at, least = STEP }: TimeDrop): Drop {
  const snap = (m: number, max = LAST) => Math.max(0, Math.min(max, Math.round(m / STEP) * STEP))
  if (!task && origin && origin !== due_date) {
    const a = snap(from), b = snap(at)
    return origin < due_date
      ? { due_date: origin, end_date: due_date, start_time: fromMinutes(a), end_time: fromMinutes(b) }
      : { due_date, end_date: origin, start_time: fromMinutes(b), end_time: fromMinutes(a) }
  }
  if (task?.due_date && task.end_date && task.end_date > task.due_date) {
    const span = diffDays(task.end_date, task.due_date)
    const offset = origin ? diffDays(origin, task.due_date) : 0
    if (!task.start_time || !task.end_time) {
      // 多日全天改为计时，保留首末日期，并给末日分配一个小时。
      const day = addDays(due_date, -offset)
      const start = snap(at, 1380)
      return { due_date: day, end_date: addDays(day, span), start_time: fromMinutes(start), end_time: fromMinutes(Math.min(LAST, start + 60)) }
    }
    if (edge) return {
      due_date: task.due_date, end_date: task.end_date,
      start_time: edge === 'start' ? fromMinutes(snap(at)) : task.start_time,
      end_time: edge === 'end' ? fromMinutes(snap(at)) : task.end_time,
    }
    // 从续段按下时，距任务开头的分钟数要计入前几天。
    const length = span * 1440 + toMinutes(task.end_time) - toMinutes(task.start_time)
    const elapsed = offset ? offset * 1440 - toMinutes(task.start_time) : 0
    const start = Math.round((at - hold - elapsed) / STEP) * STEP
    const end = start + length
    const day = addDays(due_date, Math.floor(start / 1440))
    const last = addDays(due_date, Math.floor(end / 1440))
    const clock = (n: number) => fromMinutes(((n % 1440) + 1440) % 1440)
    return { due_date: day, end_date: day === last ? null : last, start_time: clock(start), end_time: clock(end) }
  }
  let start: number
  let end: number | null
  if (task && edge) {
    start = toMinutes(task.start_time!)
    end = Math.min(LAST, start + lengthOf(task))
    if (edge === 'start') start = Math.max(0, Math.min(end - STEP, snap(at)))
    else end = Math.min(LAST, Math.max(start + STEP, snap(at)))
  } else if (task) {
    const length = task.end_time ? lengthOf(task) : 0
    start = snap(at - hold, Math.floor((LAST - length) / STEP) * STEP)
    end = length ? start + length : null
  } else {
    const [a, b] = [snap(from), snap(at)]
    start = Math.min(a, b, LAST + 1 - STEP)
    end = Math.min(LAST, Math.max(a, b, start + least))
  }
  return { due_date, start_time: fromMinutes(start), end_time: end === null ? null : fromMinutes(end) }
}
const sameDrop = (a: Drop | null, b: Drop | null): boolean =>
  a?.due_date === b?.due_date && a?.end_date === b?.end_date && a?.start_time === b?.start_time && a?.end_time === b?.end_time

interface Gesture {
  id: number; x: number; y: number; touch: boolean
  task?: Task; el: HTMLElement | null; day: HTMLElement | null; edge?: Edge
  hold: number; from: number; can: boolean; active: boolean; moved: boolean; drop: Drop | null
  timer?: ReturnType<typeof setTimeout>
}
export interface Drag { by: Gesture; task?: Task; drop: Drop | null; x: number; y: number }

const minuteAt = (col: Element, y: number): number => {
  const r = col.getBoundingClientRect()
  return ((y - r.top) / r.height) * 1440
}

/**
 * 日历的指针手势。拖动只改本地预览，松手后才交给 onMove 写入一次。
 * DOM 约定：data-caltask 为任务，data-calday 为落点，data-edge 为起止边缘。
 */
export function useDrag(stage: RefObject<HTMLDivElement | null>, on: {
  task: (id: string) => Task | undefined
  move: (t: Task, d: Drop) => Promise<unknown>
  draw: (d: Drop) => void
  open: (id: string) => void
  swipe: (dx: number, dy: number) => boolean
}) {
  const [drag, setDrag] = useState<Drag | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const gesture = useRef<Gesture | null>(null)
  const skipClick = useRef(false)
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined)

  const end = () => {
    clearTimeout(gesture.current?.timer)
    gesture.current = null
    reset.current = setTimeout(() => (skipClick.current = false), 50) // 松手后紧跟的 click 不算点击
  }
  useLayer(!!drag, () => { clearTimeout(gesture.current?.timer); gesture.current = null; setDrag(null) })
  useEffect(() => {
    const el = stage.current!
    // React 的 touchmove 是被动监听，不能阻止滚动。
    const hold = (e: TouchEvent) => { if (gesture.current?.active) e.preventDefault() }
    el.addEventListener('touchmove', hold, { passive: false })
    return () => { el.removeEventListener('touchmove', hold); clearTimeout(gesture.current?.timer) }
  }, [stage])

  const track = (g: Gesture, x: number, y: number) => {
    const target = g.edge ? g.day : document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-calday]')
    const due_date = target?.dataset.calday
    let drop: Drop | null = null
    if (target && due_date) {
      const origin = g.day?.dataset.calday
      if (target.classList.contains('cal-col')) {
        drop = timeDrop(due_date, {
          ...g, origin: g.task || g.day?.classList.contains('cal-col') ? origin : undefined,
          at: minuteAt(target, y), least: g.moved ? STEP : 60,
        })
      } else {
        const offset = origin && g.task?.due_date && g.task.end_date ? diffDays(origin, g.task.due_date) : 0
        drop = { due_date: offset ? addDays(due_date, -offset) : due_date }
        if (target.classList.contains('cal-cell')) {
          drop.start_time = drop.end_time = null
          if (g.task?.end_time === '00:00' && g.task.end_date && g.task.due_date) {
            const last = addDays(drop.due_date, diffDays(g.task.end_date, g.task.due_date) - 1)
            drop.end_date = last === drop.due_date ? null : last
          }
        }
      }
    }
    if (!sameDrop(g.drop, drop)) g.drop = drop
    const box = stage.current!.getBoundingClientRect()
    setDrag({
      by: g, task: g.task, drop: g.drop,
      x: Math.max(0, Math.min(box.width - 150, x - box.left + 15)), y: Math.max(0, Math.min(box.height - 55, y - box.top - 45)),
    })
  }
  const activate = (g: Gesture, x: number, y: number) => {
    g.active = true
    skipClick.current = true
    stage.current!.setPointerCapture(g.id)
    track(g, x, y)
  }

  return {
    drag, selected,
    handlers: {
      onPointerDown(e: PointerEvent) {
        const target = e.target as Element
        if (e.button !== 0 || !e.isPrimary || target.closest('.cal-top,.cal-side,.cal-compare,[data-preview]')) return
        clearTimeout(gesture.current?.timer)
        clearTimeout(reset.current)
        skipClick.current = false
        const touch = e.pointerType === 'touch'
        const el = target.closest<HTMLElement>('[data-caltask]')
        const day = target.closest<HTMLElement>('[data-calday]')
        const task = el ? on.task(el.dataset.caltask!) : undefined
        const col = day?.classList.contains('cal-col')
        const edge = !touch || selected === task?.id ? target.closest<HTMLElement>('[data-edge]')?.dataset.edge as Edge | undefined : undefined
        const g: Gesture = gesture.current = {
          id: e.pointerId, x: e.clientX, y: e.clientY, touch, task, el, day, edge, active: false, moved: false, drop: null,
          hold: task && col ? minuteAt(day!, e.clientY) - minuteAt(day!, el!.getBoundingClientRect().top) : 0,
          from: col ? minuteAt(day!, e.clientY) : 0,
          can: !target.closest('button') && !!(task || col || (touch && day)),
        }
        if (touch && edge) activate(g, g.x, g.y)
        else if (touch && g.can) g.timer = setTimeout(() => activate(g, g.x, g.y), LONG_PRESS)
      },
      onPointerMove(e: PointerEvent) {
        const g = gesture.current
        if (!g || e.pointerId !== g.id) return
        if (Math.hypot(g.x - e.clientX, g.y - e.clientY) > 5) {
          g.moved = true
          clearTimeout(g.timer)
          if (!g.touch && g.can && !g.active) activate(g, e.clientX, e.clientY)
        }
        if (g.active) track(g, e.clientX, e.clientY)
      },
      onPointerUp(e: PointerEvent) {
        const g = gesture.current
        end()
        if (!g || e.pointerId !== g.id) return
        const { task, drop } = g
        if (g.active) {
          const done = () => setDrag((now) => (now?.by === g ? null : now))
          // 预览留到写入完成，避免任务先跳回原处。
          if (task && g.moved) return void (drop ? on.move(task, drop).then(done) : done())
          done()
          if (!task) { if (drop) on.draw(drop) }
          else if (g.el!.classList.contains('cal-item')) setSelected(task.id)
          else on.open(task.id)
          return
        }
        if (g.touch && !(e.target as Element).closest('.cal-schedule') && on.swipe(e.clientX - g.x, e.clientY - g.y)) return void (skipClick.current = true)
        if (g.moved) return
        if (g.touch) setSelected(null)
        else if (!task && g.can) {
          skipClick.current = true
          on.draw(timeDrop(g.day!.dataset.calday!, { at: g.from, least: 60 }))
        }
      },
      onPointerCancel() { end(); setDrag(null) },
      onClickCapture(e: MouseEvent) { if (skipClick.current) { e.stopPropagation(); e.preventDefault() } },
    },
  }
}
