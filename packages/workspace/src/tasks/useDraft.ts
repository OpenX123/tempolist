import type { Repo } from '@tempolist/storage'
import { useEffect, useReducer, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { useApp } from '../store'

interface Draft { text: string; from: object; writing: Promise<void>; failed?: string }
// 草稿放在组件外：保存失败后离开再回来仍在，换工作区后读不到。
const drafts = new WeakMap<Repo, Map<string, Draft>>()

/**
 * 文本草稿。输入停顿或失焦才写入，组字期间不写。聚焦时不显示远端更新，光标不会被抢走。
 * save 收到开始输入时的实体 from，以它为基准写入，他端同时改了同一字段会成为冲突，不会被静默覆盖。
 * add 用于新增：只在回车、失焦和离开时提交，成功后清空。
 */
export function useDraft<T extends object>(
  key: string, row: T, field: keyof T, save: (text: string, from: T) => Promise<boolean>,
  { required = false, add = false } = {},
) {
  const [repo] = useState(() => useApp.getState().repo!)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const live = useRef({ timer: 0 as ReturnType<typeof setTimeout> | 0, focused: false, composing: false })
  let map = drafts.get(repo)
  if (!map) drafts.set(repo, (map = new Map()))
  const all = map
  const saved = (d: Draft) => (d.from as T)[field] as string

  const edit = (): Draft => {
    let d = all.get(key)
    if (!d) all.set(key, (d = { text: row[field] as string, from: row, writing: Promise.resolve() }))
    return d
  }
  const flush = (leaving = false) => {
    clearTimeout(live.current.timer)
    const d = all.get(key)
    if (!d) return
    // 排队写入。上一次落盘后基准才前移，连续输入不会和自己冲突。
    d.writing = d.writing.then(async () => {
      const text = d.text
      const blank = required && !text.trim()
      // 失焦时刚失败过的内容，离开时不再立刻重试，回来后再写。
      if (text !== saved(d) && !blank && !(leaving && d.failed === text) && useApp.getState().repo === repo) {
        if (add) { d.text = ''; redraw() }
        const ok = await save(text, d.from as T)
        if (ok && !add) d.from = { ...d.from, [field]: text }
        if (!ok && add) d.text = text + d.text
        d.failed = ok ? undefined : text
      }
      if (!live.current.focused && (d.text === saved(d) || blank)) all.delete(key)
      redraw()
    })
  }
  const later = () => {
    clearTimeout(live.current.timer)
    if (!add) live.current.timer = setTimeout(() => flush(), 400)
  }
  const latest = useRef(flush)
  latest.current = flush
  useEffect(() => {
    const state = live.current
    if (all.has(key)) later() // 上次没能写入的草稿
    // 关页或切到后台后可能再没有机会等到停顿，立即写入
    const leave = () => { if (!live.current.composing && document.visibilityState !== 'visible') latest.current() }
    const quit = () => latest.current()
    addEventListener('pagehide', quit)
    document.addEventListener('visibilitychange', leave)
    return () => {
      removeEventListener('pagehide', quit)
      document.removeEventListener('visibilitychange', leave)
      state.focused = false
      latest.current(true)
    }
  }, [key])

  return {
    flush: () => flush(),
    input: {
      value: all.get(key)?.text ?? (row[field] as string),
      onFocus: () => { live.current.focused = true; edit() },
      onChange: (e: ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
        edit().text = e.target.value
        redraw()
        if (!live.current.composing) later()
      },
      onBlur: () => { live.current.focused = live.current.composing = false; flush() },
      onCompositionStart: () => { live.current.composing = true; clearTimeout(live.current.timer) },
      onCompositionEnd: () => { live.current.composing = false; later() },
    },
  }
}
/** 选词时的回车。WebKit 在组字结束后才发出这次按键，只能从 229 认出。 */
export const isComposing = (e: { nativeEvent: KeyboardEvent; keyCode: number }): boolean => e.nativeEvent.isComposing || e.keyCode === 229
