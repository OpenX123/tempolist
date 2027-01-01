import { Fragment } from 'react'
import sprout from './sprout.svg'
import { Icon } from './ui'

const line = (width: string, height = 12) => <i aria-hidden="true" style={{ width, height }} />

export function Loading({ message = '正在整理你的任务', sidebar = false }: { message?: string; sidebar?: boolean }) {
  return <section className="sk-work" aria-busy="true">
    {sidebar && <aside>
      <div className="wordmark"><img src={sprout} alt=""/>时序清单</div>
      {[64,39,35,44,58,42,53,61,38].map((w,i) => <Fragment key={i}>
        {(i === 4 || i === 7) && <hr/>}
        <div className="sk-nav">{line('16px',16)}{line(w + '%')}</div>
      </Fragment>)}
    </aside>}
    <div className="sk-main">
      <header><Icon name="panelleft" size={18}/><strong>今天</strong></header>
      <div className="sk-body">
        <div className="sk-note" role="status"><img className="sprout" src={sprout} alt=""/>{message}<div className="pips"><b/><b/><b/></div></div>
        {[19,24,15,17,26,19,24,17,21].map((w,i) => <Fragment key={i}>
          {[0,3,6,8].includes(i) && <div className="sk-group">{line('85px',14)}</div>}
          <div className="sk-line">{line('16px',16)}{line(w + '%')}<span style={{flex:1}}/>{line('48px',10)}</div>
        </Fragment>)}
      </div>
    </div>
  </section>
}
