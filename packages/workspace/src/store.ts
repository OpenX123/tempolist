import {
  DEFAULT_ZONE, RuleError, applyLocal, emptyState, localNow, mergeChanges, undo as undoMutations,
} from '@tempolist/domain'
import type { GroupBy, Mutation, Scope, SortBy, State } from '@tempolist/domain'
import type { Repo, WorkspaceInfo } from '@tempolist/storage'
import { localStatus } from '@tempolist/sync'
import type { SyncStatus } from '@tempolist/sync'
import type { ReactNode } from 'react'
import { create } from 'zustand'
import { playDone } from './settings/sound'

export type ModuleName = 'tasks' | 'calendar' | 'quadrants'
export type ViewMode = 'list' | 'board' | 'timeline'

/** 界面偏好。按工作区存在本机，不参与同步，也不改变任务。 */
export interface Prefs {
  theme: 'light' | 'dark' | 'system'
  accent: string
  look?: string
  accents?: Record<string, string>
  density?: '紧凑' | '标准' | '宽松'
  reducedMotion?: boolean
  linkChecklist?: boolean
  checklistOverrides?: Record<string, boolean>
  sound?: boolean
  soundKind?: number
  volume?: number
  showCounts: boolean
  showCompleted: boolean
  showDescription: boolean
  fabLeft: boolean
  floatingAdd?: boolean
  groupBy: GroupBy
  sortBy: SortBy
  views: Partial<Record<Scope, ViewMode>>
  collapsed: Record<string, boolean>
  calendar: Record<string, unknown> // 由 calendar 模块定义
  timezone: string | null // 'system' 为使用本机系统时区。账号选定的时区在账号上，本地工作区选定的存在这里
  notifyInactiveContent: boolean // 非活跃账号的提醒是否显示任务内容，默认隐藏
}
export const defaultPrefs: Prefs = {
  theme: 'system', accent: '', showCounts: true, showCompleted: true, showDescription: false, fabLeft: false,
  groupBy: 'list', sortBy: 'date', views: {}, collapsed: {}, calendar: {}, timezone: null, notifyInactiveContent: false,
}

export type Anchor = DOMRect | null
export interface Panel { id: number; node: ReactNode; kind: 'sheet' | 'menu' | 'dialog'; anchor: Anchor; onClose?: () => void }
export interface Toast { id: number; text: string; undo?: () => void }

export interface AppState {
  repo: Repo | null
  info: WorkspaceInfo | null
  state: State
  prefs: Prefs
  timezone: string // 当前采用的时区
  today: string // 该时区的自然日，跨日自动更新
  sync: SyncStatus
  module: ModuleName
  scope: Scope
  selectedId: string | null
  multi: string[] | null // null 为未进入多选
  folded: boolean // 桌面清单栏收起
  panels: Panel[]
  toast: Toast | null
}

export const useApp = create<AppState>(() => ({
  repo: null, info: null, state: emptyState(), prefs: defaultPrefs, timezone: DEFAULT_ZONE, today: localNow(DEFAULT_ZONE).day, sync: localStatus,
  module: 'tasks', scope: 'today', selectedId: null, multi: null, folded: false, panels: [], toast: null,
}))
const { getState: get, setState: set } = useApp

/** 本机系统时区。只有用户选了“使用系统时区”才采用。 */
export function deviceZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return zone && zone !== 'Etc/Unknown' ? zone : DEFAULT_ZONE
}
// 旧版把设备时区写进了本地工作区的 info.timezone，所以本地工作区不看它。
const zoneOf = (info: WorkspaceInfo, prefs: Prefs) =>
  prefs.timezone === 'system' ? deviceZone() : info.kind === 'account' ? info.timezone : prefs.timezone ?? DEFAULT_ZONE
/** 时区或日期变了就更新。 */
export function refreshClock(): void {
  const { info, prefs, timezone, today } = get()
  if (!info) return
  const zone = zoneOf(info, prefs), { day } = localNow(zone)
  if (zone !== timezone || day !== today) set({ timezone: zone, today: day })
}

let seq = 0
let release: (() => void) | null = null

/** 激活一个工作区。先清空上一个工作区在内存中的任务、选中项、草稿和面板，迟到的旧结果不会写入新工作区。 */
export async function activate(repo: Repo): Promise<void> {
  deactivate()
  const [state, saved] = await Promise.all([repo.load(), repo.getMeta<Partial<Prefs>>('prefs')])
  release = repo.subscribe((changes) => {
    if (get().repo === repo) set({ state: mergeChanges(get().state, changes) })
  })
  const prefs = { ...defaultPrefs, ...saved }, timezone = zoneOf(repo.info, prefs)
  set({
    repo, info: repo.info, state, prefs, timezone, today: localNow(timezone).day,
    sync: { ...localStatus, phase: repo.info.kind === 'local' ? 'local' : 'offline' },
  })
}
export function deactivate(): void {
  release?.()
  release = null
  get().repo?.close()
  set({
    repo: null, info: null, state: emptyState(), prefs: defaultPrefs, sync: localStatus, module: 'tasks', scope: 'today',
    selectedId: null, multi: null, panels: [], toast: null,
  })
}

/**
 * 执行一条命令并落盘。落盘成功后才更新界面。失败时提示原因并返回 false，调用方保留草稿。
 * undo 为提示文字时显示可撤销反馈。
 */
export async function run(command: Mutation[] | ((s: State) => Mutation[]), undo?: string): Promise<boolean> {
  const { repo, info, state: before } = get()
  if (!repo) return false
  if (info?.migrated_to) {
    notify('这个工作区正在迁入或已迁入账号，请在账号工作区中编辑')
    return false
  }
  let mutations: Mutation[]
  try {
    mutations = typeof command === 'function' ? command(before) : command
    if (!mutations.length) return true
    const changes = await repo.commit(mutations)
    if (get().repo !== repo) return true
    const state = mergeChanges(get().state, changes)
    set({ state })
    const prefs=get().prefs
    if (prefs.sound !== false && changes.some(c=>c.entity==='task' && before.task[c.id]?.status==='todo' && state.task[c.id]?.status==='done')) playDone(prefs.volume ?? 30, prefs.soundKind)
  } catch (e) {
    notify(e instanceof RuleError ? e.message : '保存失败，内容仍保留在这里。请检查可用空间后重试')
    if (!(e instanceof RuleError)) console.error(e)
    return false
  }
  if (undo) {
    // 以落盘时的实际结果推导回退，期间他端改过的字段保持现值。
    notify(undo, () => void run((now) => undoMutations(before, now, mutations)))
  }
  return true
}

export function setPrefs(patch: Partial<Prefs>): void {
  const prefs = { ...get().prefs, ...patch }
  set({ prefs })
  void get().repo?.setMeta('prefs', prefs)
}
export function navigate(module: ModuleName, scope: Scope = get().scope): void {
  set({ module, scope, selectedId: null, multi: null, panels: [] })
}
export const select = (id: string | null): void => set({ selectedId: id })

export function notify(text: string, undo?: () => void): void {
  const id = ++seq
  set({ toast: { id, text, undo } })
  setTimeout(() => get().toast?.id === id && set({ toast: null }), 3300)
}

/** 面板成栈。关闭子面板回到下一层，草稿仍在。返回本层的关闭函数。 */
export function openPanel(node: ReactNode, opts: { kind?: Panel['kind']; anchor?: Element | DOMRect | null; onClose?: () => void } = {}): () => void {
  const id = ++seq
  const anchor = opts.anchor instanceof Element ? opts.anchor.getBoundingClientRect() : (opts.anchor ?? null)
  set({ panels: [...get().panels, { id, node, kind: opts.kind ?? 'sheet', anchor, onClose: opts.onClose }] })
  return () => closePanel(id)
}
/** 关闭指定面板及其上层。不传则关闭最上层。 */
export function closePanel(id = get().panels.at(-1)?.id): void {
  const at = get().panels.findIndex((p) => p.id === id)
  if (at < 0) return
  const closed = get().panels.slice(at)
  set({ panels: get().panels.slice(0, at) })
  closed.reverse().forEach((p) => p.onClose?.())
}
export const closeAllPanels = (): void => closePanel(get().panels[0]?.id)

/** 组件外按需预览改动结果，例如拖动时的占位。 */
export const preview = (mutations: Mutation[]): State => mergeChanges(get().state, applyLocal(get().state, mutations))
