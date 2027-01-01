import type { Priority } from '@tempolist/domain'
import { useEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'

interface Destination { priority: Priority; position?: number; before?: string; after?: string }
interface Lift {
  id: string | null
  pointer: number
  x: number
  y: number
  moved: boolean
}

function locate(zone: HTMLElement, y: number, id: string | null): Destination {
  const priority = Number(zone.dataset.priority) as Priority
  if (!id || !Number.isFinite(y)) return { priority }
  const scroll = zone.querySelector<HTMLElement>('.qscroll')!
  const bounds = scroll.getBoundingClientRect()
  if (y < bounds.top + 24) scroll.scrollTop -= 10
  if (y > bounds.bottom - 24) scroll.scrollTop += 10
  const rows = Array.from(scroll.querySelectorAll<HTMLElement>('[data-qid]')).filter(row => row.dataset.qid !== id)
  const index = rows.findIndex(row => {
    const rect = row.getBoundingClientRect()
    return y < rect.top + rect.height / 2
  })
  if (index < 0) return { priority, position: rows.length, after: rows.at(-1)?.dataset.qid }
  return { priority, position: index, before: rows[index].dataset.qid }
}

// 整行沿用清单的原生拖动协议；触屏只从手柄或加号发起，给列表保留纵向滚动。
export function useQuadrantDrag(drop: (id: string | null, destination: Destination) => void) {
  const lift = useRef<Lift | null>(null)
  const native = useRef<string | null>(null)
  const blockClick = useRef(false)
  const [over, setOver] = useState<Destination | null>(null)
  const [ghost, setGhost] = useState<{ id: string | null; x: number; y: number } | null>(null)
  const reset = () => {
    lift.current = null
    native.current = null
    setGhost(null)
    setOver(null)
  }
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (lift.current && e.key === 'Escape') {
        e.stopPropagation()
        reset()
      }
    }
    document.addEventListener('keydown', escape, true)
    window.addEventListener('blur', reset)
    return () => {
      document.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', reset)
    }
  }, [])
  const target = (e: PointerEvent, id: string | null) => {
    const zone = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.quadrant')
    return zone ? locate(zone, e.clientY, id) : null
  }
  const pointer = (id: string | null, click: (el: HTMLElement) => void) => ({
    onPointerDown(e: PointerEvent<HTMLButtonElement>) {
      if (e.button !== 0 || lift.current) return
      blockClick.current = false
      lift.current = { id, pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
      e.currentTarget.setPointerCapture?.(e.pointerId)
    },
    onPointerMove(e: PointerEvent<HTMLButtonElement>) {
      const d = lift.current
      if (!d || d.pointer !== e.pointerId) return
      if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return
      d.moved = blockClick.current = true
      setGhost({ id, x: e.clientX, y: e.clientY })
      setOver(target(e, id))
    },
    onPointerUp(e: PointerEvent<HTMLButtonElement>) {
      const d = lift.current
      if (!d || d.pointer !== e.pointerId) return
      const destination = d.moved ? target(e, id) : null
      reset()
      if (destination) drop(id, destination)
    },
    onPointerCancel: reset,
    onLostPointerCapture: reset,
    onClick(e: React.MouseEvent<HTMLButtonElement>) {
      if (blockClick.current) { blockClick.current = false; return }
      click(e.currentTarget)
    },
  })
  return {
    pointer, over, ghost, source: ghost?.id ?? native.current,
    zones: {
      onDragStart(e: React.DragEvent<HTMLElement>) { native.current = e.dataTransfer.getData('text/plain') },
      onDragEnd: reset,
      onDragEnter(e: React.DragEvent<HTMLElement>) { e.preventDefault() },
      onDragOver(e: React.DragEvent<HTMLElement>) {
        e.preventDefault()
        setOver(locate(e.currentTarget, e.clientY, native.current))
      },
      onDragLeave(e: React.DragEvent<HTMLElement>) {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null)
      },
      onDrop(e: React.DragEvent<HTMLElement>) {
        e.preventDefault()
        const id = e.dataTransfer.getData('text/plain')
        const destination = locate(e.currentTarget, e.clientY, id)
        reset()
        if (id) drop(id, destination)
      },
    },
  }
}
