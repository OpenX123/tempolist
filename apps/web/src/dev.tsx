// 开发页 /dev.html：内存数据，不经过登录和持久化。
import '@tempolist/workspace/styles.css'
import { createRoot } from 'react-dom/client'
import { Workspace } from '../../../packages/workspace/src/App'
import { memoryRepo, seed } from '../../../packages/workspace/src/dev'
import { activate } from '../../../packages/workspace/src/store'

await activate(memoryRepo(new URLSearchParams(location.search).has('empty') ? undefined : seed()))
import { useTheme } from '../../../packages/workspace/src/settings/theme'
function Preview() {
  useTheme()
  return <Workspace />
}
createRoot(document.getElementById('root')!).render(<Preview />)
