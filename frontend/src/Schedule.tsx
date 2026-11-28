import { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Clock3, MapPin, Plus, RefreshCw, BookOpen, GraduationCap, List, CalendarRange } from 'lucide-react';
import { Modal } from './Modal';
import { api, errorText } from './api';
import { addDays, monday, occurrences, today } from './schedule-data';
import type { AcademicSystem, ScheduleData, ScheduleEvent } from './schedule-data';

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const timeLabel = (event: ScheduleEvent) => `${event.start.slice(11, 16)}–${event.end.slice(11, 16)}`;
const minutes = (value: string) => Number(value.slice(11, 13)) * 60 + Number(value.slice(14, 16));

export function Schedule() {
  const [data, setData] = useState<ScheduleData>({ events: [], sync: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [anchor, setAnchor] = useState(today);
  const [view, setView] = useState<'week' | 'list'>('week');
  const [filter, setFilter] = useState<'all' | 'course' | 'exam'>('all');
  const [editor, setEditor] = useState<ScheduleEvent | 'new' | null>(null);
  const [selected, setSelected] = useState<ScheduleEvent | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const start = monday(anchor);
  const days = Array.from({ length: 7 }, (_, index) => addDays(start, index));
  const events = occurrences(data.events, start, days[6]).filter(event => filter === 'all' || event.kind === filter);
  const displayStart = Math.min(7, ...events.map(event => Math.floor(minutes(event.start) / 60)));
  const displayEnd = Math.max(23, ...events.map(event => event.end.slice(0, 10) > event.start.slice(0, 10) ? 24 : Math.ceil(minutes(event.end) / 60)));
  const hours = Array.from({ length: displayEnd - displayStart }, (_, i) => i + displayStart);
  async function load() {
    setLoading(true); setError('');
    try { setData(await api<ScheduleData>('/api/schedule')); }
    catch (cause) { setError(errorText(cause)); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 760px)');
    const reset = () => { if (scroller.current) scroller.current.scrollTop = view === 'week' && !narrow.matches ? 36 : 0; };
    reset(); narrow.addEventListener('change', reset);
    return () => narrow.removeEventListener('change', reset);
  }, [start, view, loading]);
  function openEvent(event: ScheduleEvent) { setSelected(event); setDeleting(false); setError(''); }
  async function remove() {
    if (!selected || working) return;
    setWorking(true); setError('');
    try { setData(await api<ScheduleData>(`/api/schedule/events/${selected.id}`, 'DELETE')); setSelected(null); setNotice('日程已删除。'); }
    catch (cause) { setError(errorText(cause)); }
    finally { setWorking(false); }
  }
  return <main className="schedule-page" aria-label="日程表">
    <header className="schedule-heading"><h1>日程</h1><div className="schedule-actions"><button onClick={() => setSyncOpen(true)}><RefreshCw />教务同步</button><button className="schedule-primary" disabled={loading} onClick={() => setEditor('new')}><Plus />添加日程</button></div></header>
    <div className="schedule-toolbar">
      <div className="schedule-date-nav"><button aria-label="上一周" onClick={() => setAnchor(addDays(anchor, -7))}><ChevronLeft /></button><button aria-label="下一周" onClick={() => setAnchor(addDays(anchor, 7))}><ChevronRight /></button><button className="today-button" onClick={() => setAnchor(today())}>今天</button><label className="schedule-date-label"><span>{start.replaceAll('-', '.')} — {days[6].slice(5).replace('-', '.')}</span><input type="date" aria-label="跳转日期" value={anchor} onChange={event => { if (event.target.value) setAnchor(event.target.value); }} /></label></div>
      <div className="schedule-options"><select aria-label="日程类型筛选" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}><option value="all">全部日程</option><option value="course">仅课表</option><option value="exam">仅考试</option></select><div className="schedule-view-switch" aria-label="显示方式"><button aria-label="周视图" aria-pressed={view === 'week'} onClick={() => setView('week')}><CalendarRange /><span>周</span></button><button aria-label="列表视图" aria-pressed={view === 'list'} onClick={() => setView('list')}><List /><span>列表</span></button></div></div>
    </div>
    {error && !selected && <div className="schedule-feedback inline-error" role="alert">{error}<button onClick={() => void load()}>重新加载</button></div>}
    {notice && <p className="schedule-feedback" role="status">{notice}</p>}
    {loading ? <div className="schedule-empty" role="status"><RefreshCw /><h2>正在读取日程</h2></div> : <>
      <div className={`schedule-calendar ${view === 'list' ? 'is-list' : ''}`} ref={scroller}>
        <div className="week-calendar">
          <div className="week-header"><span className="time-zone">时间</span>{days.map((day, index) => <div key={day} className={day === today() ? 'is-today' : ''}><span>{weekdays[index]}</span><strong>{Number(day.slice(-2))}</strong></div>)}</div>
          <div className="week-body" style={{ height: hours.length * 56 }}><div className="hour-labels">{hours.map(hour => <div key={hour}>{String(hour).padStart(2, '0')}:00</div>)}</div>
            {days.map(day => {
              const items = events.filter(event => event.start.startsWith(day));
              const lanes: number[] = [];
              const positioned = items.map(event => {
                let lane = lanes.findIndex(end => end <= minutes(event.start));
                if (lane < 0) lane = lanes.length;
                lanes[lane] = event.end.slice(0, 10) > day ? 1440 : minutes(event.end);
                return { event, lane };
              });
              return <div key={day} className={`week-day ${day === today() ? 'is-today' : ''}`}>
                {positioned.map(({ event, lane }) => <button key={`${event.id}-${event.start}`} className={`calendar-event ${event.kind}`} style={{ top: (minutes(event.start) - displayStart * 60) / 60 * 56, height: Math.max(28, ((event.end.slice(0, 10) > day ? 1440 : minutes(event.end)) - minutes(event.start)) / 60 * 56 - 3), left: `calc(${lane / lanes.length * 100}% + 3px)`, width: `calc(${100 / lanes.length}% - 6px)` }} onClick={() => openEvent(event)} title={`${event.title} ${timeLabel(event)} ${event.location}`}><strong>{event.title}</strong><span>{timeLabel(event)}</span>{event.location && <span>{event.location}</span>}</button>)}
              </div>;
            })}
          </div>
        </div>
        <div className="schedule-list">
          {!events.length && <div className="schedule-empty"><CalendarDays /><h2>这一周暂无{filter === 'exam' ? '考试' : filter === 'course' ? '课程' : '日程'}</h2></div>}
          {days.map((day, index) => {
            const items = events.filter(event => event.start.startsWith(day));
            return items.length > 0 && <section key={day}><h2>{day.slice(5).replace('-', '月')}日 <span>{weekdays[index]}{day === today() ? ' · 今天' : ''}</span></h2>{items.map(event => <button className={`schedule-list-event ${event.kind}`} key={`${event.id}-${event.start}`} onClick={() => openEvent(event)}><span className="event-time">{timeLabel(event)}</span>{event.kind === 'course' ? <BookOpen /> : <GraduationCap />}<span className="event-description"><strong>{event.title}</strong><small>{event.location || '地点待定'}{event.teacher && ` · ${event.teacher}`}</small></span><span className="event-kind">{event.kind === 'course' ? '课程' : '考试'}</span></button>)}</section>;
          })}
        </div>
      </div>
    </>}
    {selected && <Modal title={deleting ? '删除日程' : selected.kind === 'exam' ? '考试安排' : '课程详情'} close={() => setSelected(null)} locked={working}>
      <div className="event-details"><h3>{selected.title}</h3>{deleting ? <p>确认删除这项日程{selected.repeat_until ? '及其全部每周重复安排' : ''}？此操作无法撤销。</p> : <><p><Clock3 />{selected.start.slice(0, 10)}　{timeLabel(selected)}</p><p><MapPin />{selected.location || '地点待定'}</p>{selected.teacher && <p>教师：{selected.teacher}</p>}{selected.notes && <p className="event-notes">{selected.notes}</p>}{selected.repeat_until && <p>每周重复至 {selected.repeat_until}</p>}<small>{selected.source === 'academic' ? '来自教务同步，重新同步可更新。' : '手动添加'}</small></>}{error && <p role="alert" className="inline-error">{error}</p>}</div>
      {selected.source === 'manual' && <div className="modal-actions">{deleting ? <><button disabled={working} onClick={() => setDeleting(false)}>取消</button><button className="danger" disabled={working} onClick={() => void remove()}>{working ? '删除中…' : '确认删除'}</button></> : <><button className="danger" onClick={() => setDeleting(true)}>删除</button><button className="primary" onClick={() => { setEditor(data.events.find(item => item.id === selected.id)!); setSelected(null); }}>编辑日程</button></>}</div>}
    </Modal>}
    {editor && <EventEditor event={editor === 'new' ? undefined : editor} date={anchor} close={() => setEditor(null)} saved={value => { setData(value); setEditor(null); setNotice('日程已保存。'); }} />}
    {syncOpen && <SyncDialog current={data} close={() => setSyncOpen(false)} saved={value => { setData(value); setNotice('同步完成。'); }} />}
  </main>;
}

function EventEditor({ event, date, close, saved }: { event?: ScheduleEvent; date: string; close: () => void; saved: (data: ScheduleData) => void }) {
  const [title, setTitle] = useState(event?.title || '');
  const [kind, setKind] = useState(event?.kind || 'course');
  const [start, setStart] = useState(event?.start.slice(0, 16) || date + 'T08:00');
  const [end, setEnd] = useState(event?.end.slice(0, 16) || date + 'T08:45');
  const [location, setLocation] = useState(event?.location || '');
  const [teacher, setTeacher] = useState(event?.teacher || '');
  const [notes, setNotes] = useState(event?.notes || '');
  const [repeat, setRepeat] = useState(!!event?.repeat_until);
  const [until, setUntil] = useState(event?.repeat_until || addDays(date, 112));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    if (busy) return;
    const duration = new Date(end).getTime() - new Date(start).getTime();
    if (!(duration > 0) || start.slice(0, 10) !== end.slice(0, 10)) { setError('开始与结束需在同一天，且结束时间晚于开始时间。'); return; }
    if (repeat && (until < start.slice(0, 10) || until > addDays(start.slice(0, 10), 366))) { setError('重复结束日期需在开始日期之后的一年内。'); return; }
    setBusy(true); setError('');
    try { saved(await api<ScheduleData>(`/api/schedule/events${event ? '/' + event.id : ''}`, event ? 'PUT' : 'POST', { title, kind, start, end, location, teacher, notes, repeat_until: repeat ? until : null })); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <Modal title={event ? '编辑日程' : '添加日程'} close={close} locked={busy} className="schedule-modal"><form onSubmit={e => { e.preventDefault(); void save(); }}>
    <fieldset disabled={busy} className="schedule-fields"><label>名称<input autoFocus required maxLength={120} value={title} onChange={e => setTitle(e.target.value)} placeholder="课程或考试名称" /></label><label>类型<select value={kind} onChange={e => setKind(e.target.value as typeof kind)}><option value="course">课程</option><option value="exam">考试</option></select></label>
      <div className="schedule-field-pair"><label>开始时间<input type="datetime-local" required value={start} onChange={e => setStart(e.target.value)} /></label><label>结束时间<input type="datetime-local" required value={end} onChange={e => setEnd(e.target.value)} /></label></div>
      <div className="schedule-field-pair"><label>地点<input maxLength={200} value={location} onChange={e => setLocation(e.target.value)} placeholder="选填" /></label><label>教师<input maxLength={120} value={teacher} onChange={e => setTeacher(e.target.value)} placeholder="选填" /></label></div>
      <label className="schedule-checkbox"><input type="checkbox" checked={repeat} onChange={e => setRepeat(e.target.checked)} />每周重复</label>{repeat && <label>重复至<input type="date" required min={start.slice(0, 10)} max={addDays(start.slice(0, 10), 366)} value={until} onChange={e => setUntil(e.target.value)} /><small>编辑或删除时，会作用于整组重复日程。</small></label>}
      <label>备注<textarea rows={2} maxLength={2000} value={notes} onChange={e => setNotes(e.target.value)} /></label></fieldset>
    {error && <p className="inline-error" role="alert">{error}</p>}<div className="modal-actions"><button type="button" disabled={busy} onClick={close}>取消</button><button className="primary" type="submit" disabled={busy || !title.trim()}>{busy ? '保存中…' : '保存日程'}</button></div>
  </form></Modal>;
}

function SyncDialog({ current, close, saved }: { current: ScheduleData; close: () => void; saved: (data: ScheduleData) => void }) {
  const [system, setSystem] = useState<AcademicSystem>((current.sync?.system as AcademicSystem) || 'undergraduate');
  const [first, setFirst] = useState(current.sync?.semester_start || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [clear, setClear] = useState(false);
  async function action(kind: 'login' | 'sync' | 'logout' | 'clear') {
    if (busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      if (kind === 'clear') { saved(await api<ScheduleData>('/api/schedule/imported', 'DELETE')); setClear(false); setMessage('已移除教务日程，手动日程已保留。'); return; }
      if (!window.academic) throw new Error('请在 Ask Danta 桌面版中连接教务系统。网页版支持查看和手动管理日程。');
      if (kind === 'sync') {
        if (system !== 'undergraduate' && (!first || new Date(first + 'T12:00:00').getDay() !== 1)) throw new Error('请选择学期第一周的周一日期。');
        const result = await window.academic.sync({ system, semester_start: first || undefined });
        if (result.error || !result.data) throw new Error(result.error || '同步失败。');
        saved(result.data); setMessage(`同步完成，共 ${result.data.events.filter(item => item.source === 'academic').length} 项安排。`);
      } else {
        const result = kind === 'login' ? await window.academic.login(system) : await window.academic.logout();
        if (result.error) throw new Error(result.error);
        setMessage(kind === 'login' ? '请在教务窗口完成登录，进入课表页面后返回此处同步。' : '已退出教务登录，本地日程仍保留。');
      }
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <Modal title="教务同步" close={close} locked={busy} className="schedule-modal">
    {current.sync && <p className="schedule-sync-time">上次同步 {current.sync.updated_at.slice(0, 16).replace('T', ' ')}</p>}
    <fieldset disabled={busy} className="schedule-fields"><label>教务系统<select value={system} onChange={e => { setSystem(e.target.value as AcademicSystem); setMessage(''); setError(''); }}><option value="undergraduate">本科生教务系统</option><option value="postgraduate">研究生选课系统</option><option value="postgraduate_backup">研究生选课系统（备用入口）</option></select></label>
      {system !== 'undergraduate' && <><label>学期第一周的周一<input type="date" required value={first} onChange={e => setFirst(e.target.value)} /></label><p className="notice">研究生系统仅同步课表，考试安排请手动添加。</p></>}
    </fieldset>
    <details className="schedule-privacy"><summary>同步说明</summary><p>重新同步会替换教务日程，保留手动日程。更换账号前请退出教务登录。日程仅保存在本机，不发送给问答模型。</p></details>
    {!window.academic && <p className="notice">教务登录需要使用桌面版；网页版可查看和手动管理日程。</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}{message && <p role="status">{message}</p>}{current.sync?.warnings.map(text => <p className="notice" key={text}>{text}</p>)}
    <div className="modal-actions"><button disabled={busy || !window.academic} onClick={() => void action('login')}>打开教务登录</button><button className="primary" disabled={busy || !window.academic} onClick={() => void action('sync')}>{busy ? '处理中…' : '登录完成，开始同步'}</button></div>
    <div className="schedule-sync-footer"><button disabled={busy || !window.academic} onClick={() => void action('logout')}>退出教务登录</button>{current.sync && <button className="danger" disabled={busy} onClick={() => setClear(true)}>移除已同步日程</button>}</div>
    {clear && <div className="schedule-clear"><p>移除本机已同步的全部课表与考试？手动日程会保留。</p><button disabled={busy} onClick={() => setClear(false)}>取消</button><button className="danger" disabled={busy} onClick={() => void action('clear')}>确认移除</button></div>}
  </Modal>;
}
