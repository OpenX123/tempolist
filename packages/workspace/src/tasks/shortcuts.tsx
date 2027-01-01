import { openSearch } from './Search'
import { useEffect } from 'react'
import { openQuickAdd } from '../quick/QuickAdd'
import { closePanel, openPanel, useApp } from '../store'
import { IconButton } from '../ui'
import { moveSelection } from './actions'

const KEYS = [
  ['新建任务', 'N'], ['搜索和命令', '⌘ / Ctrl + K'], ['今天', 'T'], ['上一页 / 下一页', '← / →'],
  ['日 / 周 / 月 / 年 / 日程', 'D / W / M / Y / A'], ['编辑任务', 'Enter'], ['撤销', '⌘ / Ctrl + Z'],
  ['比较日历布局', '⌥ / Alt + P'], ['关闭', 'Esc'],
]

export function openHelp() {
  openPanel(
    <div className="plainForm shortcutHelp">
      <h2>快捷键<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <dl className="keys">{KEYS.map(([text, key]) => <div key={key}><dt>{text}</dt><dd><kbd>{key}</kbd></dd></div>)}</dl>
      <details>
        <summary>更多操作</summary>
        <p>Ctrl / ⌘ + F 搜索，↑ ↓ 选择任务，按住 Ctrl / ⌘ 点击多选，按住 Shift 点击连续选择。按 ? 查看快捷键。</p>
        <p>右键任务打开菜单，拖到清单、标签或日期入口可直接归类。</p>
      </details>
    </div>,
  )
}

export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.isComposing && !e.defaultPrevented && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ['k','f'].includes(e.key.toLowerCase()) && !useApp.getState().panels.length && !(e.target as Element).closest?.('input,textarea,select,[contenteditable]')) {
        e.preventDefault()
        return openSearch()
      }
      const app = useApp.getState()
      if (!e.isComposing && !e.defaultPrevented && !app.panels.length && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && app.toast?.undo &&
          !(e.target as Element).closest?.('input,textarea,select,[contenteditable]')) {
        e.preventDefault()
        const undo = app.toast.undo
        useApp.setState({ toast: null })
        return undo()
      }
      if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || useApp.getState().panels.length) return
      if ((e.target as Element).closest?.('input,textarea,select,[contenteditable]')) return
      if (app.module !== 'calendar' && e.key.toLowerCase() === 't') useApp.setState({module:'tasks', scope:'today', selectedId:null, multi:null})
      else if (e.key === 'n' || e.key === 'N') openQuickAdd()
      else if (e.key === '?' || e.key === '？') openHelp()
      else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && useApp.getState().module === 'tasks' && !useApp.getState().multi) moveSelection(e.key === 'ArrowDown' ? 1 : -1)
      else return
      e.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
}
