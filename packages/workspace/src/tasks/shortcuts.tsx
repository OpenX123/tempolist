import { useEffect } from 'react'
import { openQuickAdd } from '../quick/QuickAdd'
import { closePanel, openPanel, useApp } from '../store'
import { IconButton } from '../ui'
import { moveSelection } from './actions'

const KEYS = [['N', '添加任务'], ['↑ ↓', '选择上一项、下一项任务'], ['Esc', '关闭最上层面板，再退出选择'], ['Ctrl / ⌘ + 点击', '多选任务'], ['Shift + 点击', '连选任务'], ['?', '查看快捷键']]

function openHelp() {
  openPanel(
    <div className="settings">
      <h2>快捷键<IconButton icon="x" label="关闭" autoFocus onClick={() => closePanel()} /></h2>
      <dl className="keys">{KEYS.map(([key, text]) => <div key={key}><dt>{key}</dt><dd>{text}</dd></div>)}</dl>
      <p>右键任务打开菜单，拖到清单、标签或日期入口可直接归类和改期。</p>
    </div>)
}
/** 焦点不在输入框、没有打开面板时生效。 */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || useApp.getState().panels.length) return
      if ((e.target as Element).closest?.('input,textarea,select,[contenteditable]')) return
      if (e.key === 'n' || e.key === 'N') openQuickAdd()
      else if (e.key === '?' || e.key === '？') openHelp()
      else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && useApp.getState().module === 'tasks' && !useApp.getState().multi) moveSelection(e.key === 'ArrowDown' ? 1 : -1)
      else return
      e.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
}
