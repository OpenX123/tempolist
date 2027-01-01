import { RuleError, addDays, addMonths, diffDays, checkSchedule, fromMinutes, toMinutes, weekday } from '@tempolist/domain'
import type { Repeat, Schedule } from '@tempolist/domain'
import { useRef, useState } from 'react'
import type { IconName } from '../icons'
import { NotificationAccess } from '../reminders/NotificationAccess'
import { notify, openPanel, useApp } from '../store'
import { Icon, IconButton, useMobile } from '../ui'
import { REPEATS, fullDate, lunarDay, remindLabel } from './format'
import './quick.css'

type Apply = (s: Schedule) => void | boolean | Promise<boolean | void>
const AHEAD = [0, 5, 10, 15, 30, 60]
const SHORTCUTS: [IconName, string, number][] = [['sun', '今天', 0], ['sunrise', '明天', 1], ['calendarplus', '下周', 7], ['moon', '今晚', 0]]

/** 时刻输入。手机上未设置时系统控件是空白，改为显示文字。外层结构不变，选到一半时控件不会被重建。 */
function TimeInput({ label, value, unset = '无', onChange }: { label: string; value: string; unset?: string; onChange: (v: string) => void }) {
  const empty = useMobile() && !value
  return (
    <span className={`timeBox ${empty ? 'unsetHour' : ''}`}>
      {empty && <>{unset}<Icon name="chevronsupdown" size={14} /></>}
      <input type="time" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
    </span>
  )
}

function Picker({ value, onApply, close }: { value: Schedule; onApply: Apply; close: () => void }) {
  const today = useApp((s) => s.today)
  const timezone = useApp((s) => s.timezone)
  const mobile = useMobile()
  const [day, setDay] = useState(value.due_date ?? today)
  const [month, setMonth] = useState(day.slice(0, 7) + '-01')
  const [until, setUntil] = useState(value.end_date ?? '')
  const [range, setRange] = useState(!!value.end_time)
  const [start, setStart] = useState(value.start_time ?? '')
  const [end, setEnd] = useState(value.end_time ?? '')
  const [ahead, setAhead] = useState(value.remind_before)
  const [remindAt, setRemindAt] = useState(value.remind_time) // null 为不提醒，空串为选了“指定时刻”还没填
  const [repeat, setRepeat] = useState(value.repeat)
  const busy = useRef(false)

  const pick = (d: string) => {
    if (until) setUntil(addDays(d, diffDays(until, day)))
    setDay(d); setMonth(d.slice(0, 7) + '-01') }
  const changeStart = (v: string) => {
    if (v && !start && ahead === null) setAhead(0)
    if (!v) setAhead(null)
    setStart(v)
  }
  const toggleRange = (on: boolean) => {
    setRange(on)
    if (!on) return setEnd('')
    const from = start || '09:00'
    if (!start) changeStart(from)
    if (!end) setEnd(fromMinutes(Math.min(toMinutes(from) + 60, 1439)))
  }
  async function apply(next: Schedule) {
    if (busy.current) return
    busy.current = true
    const ok = await onApply(next)
    busy.current = false
    if (ok !== false) close()
  }
  function confirm() {
    try {
      if (range && !(start && end)) throw new RuleError('range', '请填写有效的起止时刻')
      if (!start && remindAt === '') throw new RuleError('remind', '请选择提醒时刻')
      const same = (start || null) === value.start_time && remindAt === value.remind_time // 没改时刻就保持原时区
      const next = checkSchedule({
        due_date: day, end_date: until && until !== day ? until : null, start_time: start || null, end_time: range ? end : null, timezone: same ? value.timezone : timezone, remind_before: ahead, remind_time: remindAt, repeat,
        repeat_anchor: day === value.due_date && repeat === value.repeat ? value.repeat_anchor : null,
      })
      void apply(next)
    } catch (e) {
      if (!(e instanceof RuleError)) throw e
      notify(e.message)
    }
  }

  const first = addDays(month, -((weekday(month) + 6) % 7))
  const choices = ahead === null || AHEAD.includes(ahead) ? AHEAD : [...AHEAD, ahead].sort((a, b) => a - b)
  return (
    <div className="picker">
      <div className="dateTop">
        {mobile && <IconButton icon="x" label="关闭日期面板" onClick={close} />}
        <div className="rangeSwitch">
          <button type="button" className={range ? '' : 'on'} aria-pressed={!range} onClick={() => toggleRange(false)}>日期</button>
          <button type="button" className={range ? 'on' : ''} aria-pressed={range} onClick={() => toggleRange(true)}>时间段</button>
        </div>
        {mobile && <IconButton icon="check" label="确定" size={22} className="confirmDate" onClick={confirm} />}
      </div>
      {!mobile && <div className="dateShortcuts">{SHORTCUTS.map(([icon, label, n]) =>
        <IconButton key={label} icon={icon} label={label} size={20} onClick={() => {
          pick(addDays(today, n))
          if (label === '今晚') { setRange(false); setEnd(''); setStart('20:00'); setAhead(0) }
        }} />)}</div>}
      <div className="moLine">
        <b>{month.slice(0, 4)}年{Number(month.slice(5, 7))}月</b>
        <button type="button" data-d="" onClick={() => pick(today)}>今天</button>
        <button type="button" data-m="-1" aria-label="上个月" onClick={() => setMonth(addMonths(month, -1))}><Icon name="chevronleft" size={16} /></button>
        <button type="button" data-m="1" aria-label="下个月" onClick={() => setMonth(addMonths(month, 1))}><Icon name="chevronright" size={16} /></button>
      </div>
      <div className="dates">
        {[...'一二三四五六日'].map((x) => <span key={x}>{x}</span>)}
        {Array.from({ length: 42 }, (_, i) => {
          const d = addDays(first, i)
          return (
            <button type="button" key={d} aria-label={fullDate(d, today)} aria-pressed={d === day} onClick={() => pick(d)}
              className={d === day ? 'chosen' : d === today ? 'now' : d.slice(0, 7) === month.slice(0, 7) ? '' : 'off'}>
              {Number(d.slice(8))}{mobile && <small>{lunarDay(d)}</small>}
            </button>
          )
        })}
      </div>
      <label><Icon name="calendardays" size={17}/>结束日期
        <input type="date" aria-label="结束日期" min={day} value={until || day} onChange={e => setUntil(e.target.value)} />
      </label>
      <label><Icon name="clock" size={17} /> 时间
        <TimeInput label="开始时间" value={start} onChange={changeStart} />
        {range && <>至 <TimeInput label="结束时间" value={end} onChange={setEnd} /></>}
      </label>
      <label><Icon name="alarmclock" size={17} /> 提醒
        {start ? (
          <select aria-label="提醒" value={ahead ?? ''} onChange={(e) => setAhead(e.target.value === '' ? null : Number(e.target.value))}>
            <option value="">无</option>
            {choices.map((n) => <option key={n} value={n}>{remindLabel(n)}</option>)}
          </select>
        ) : <>
          <select aria-label="提醒" value={remindAt === null ? '' : 'at'} onChange={(e) => setRemindAt(e.target.value ? '' : null)}>
            <option value="">无</option>
            <option value="at">指定时刻</option>
          </select>
          {remindAt !== null && <TimeInput label="提醒时刻" unset="选择" value={remindAt} onChange={setRemindAt} />}
        </>}
      </label>
      {(start ? ahead !== null : remindAt !== null) && <NotificationAccess compact />}
      <label><Icon name="repeat" size={17} /> 重复
        <select aria-label="重复" value={repeat ?? ''} onChange={(e) => setRepeat((e.target.value || null) as Repeat | null)}>
          <option value="">无</option>
          {Object.entries(REPEATS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <div className="actions">
        <button type="button" onClick={() => void apply(checkSchedule({ ...value, due_date: null, end_date: null, start_time: null, end_time: null }))}>清除</button>
        {!mobile && <button type="button" className="primary" onClick={confirm}>确定</button>}
      </div>
    </div>
  )
}

/** 日期、时段、提醒、重复面板。取消只丢弃本次临时修改。onApply 返回 false 时面板保持打开。 */
export function openDatePicker(value: Schedule, onApply: Apply, anchor?: Element | DOMRect): void {
  const close = openPanel(<Picker value={value} onApply={onApply} close={() => close()} />, { kind: 'menu', anchor })
}
