import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, ChevronRight, RefreshCw, Search } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { api, errorText } from './api';
import './danke.css';

// Keys and option ordering correspond to the scores stored by Danke.
const ratings = {
  overall: ['总体评价', '特别差评', '差评', '中等', '好评', '特别好评'],
  content: ['课程风格', '非常容易', '容易', '中等', '较难', '硬核'],
  workload: ['工作量', '非常小', '较小', '中等', '较大', '非常大'],
  assessment: ['考核要求', '非常严格', '严格', '中等', '宽松', '非常宽松'],
};
type Rank = Record<keyof typeof ratings, number>;
type Vote = { id: number; vote: number; remark: number };
type Review = Vote & { title: string; content: string; rank: Rank | null; time_created: string | null };
type Offering = { id: number; teachers: string; year: number; semester: number; name?: string; review_list: Review[] };
type Group = { id: number; name: string; department: string; code: string; review_count: number | null };
type Detail = Group & { course_list: Offering[] };
type Pick = Review & { group_id: number; course: Offering };

function term(course: Offering) {
  return [course.teachers, course.year && `${course.year}–${course.year + 1} 学年`, ['', '秋季', '寒假', '春季', '暑假'][course.semester]].filter(Boolean).join(' · ') || `开课记录 #${course.id}`;
}

function ReviewCard({ review, course, onVote }: { review: Review; course: Offering; onVote: (value: Vote) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  async function vote(up: boolean) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    // DanXi toggles the current vote off before a change of direction.
    const upvote = review.vote ? review.vote > 0 : up;
    try {
      onVote(await api<Vote>(`/api/danke/reviews/${review.id}/vote`, 'PATCH', { upvote }, 90_000));
    } catch (cause) { setError(errorText(cause)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <article className="danke-review">
    <small>{term(course)}</small>
    <h3>{review.title}</h3>
    {review.rank && <dl>{(Object.keys(ratings) as (keyof Rank)[]).map(key =>
      <div key={key}><dt>{ratings[key][0]}</dt><dd data-level={key === 'content' || key === 'workload' ? 6 - review.rank![key] : review.rank![key]}>{ratings[key][review.rank![key]]}</dd></div>)}</dl>}
    <div className="markdown"><ReactMarkdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>{review.content}</ReactMarkdown></div>
    <div className="danke-vote" role="group" aria-label="课评投票">
      <button type="button" aria-label="赞同" aria-pressed={review.vote === 1} disabled={busy} onClick={() => void vote(true)}><ChevronUp size={18} /></button>
      <output aria-label="课评净票数">{review.remark ?? 0}</output>
      <button type="button" aria-label="反对" aria-pressed={review.vote === -1} disabled={busy} onClick={() => void vote(false)}><ChevronDown size={18} /></button>
    </div>
    {error && <p role="alert">{error} 请重新打开课评核对投票状态。</p>}
  </article>;
}

function Editor({ courses, initial, saved, cancel }: { courses: Offering[]; initial: string; saved: (course: number, review: Review) => void; cancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current) return;
    const data = new FormData(event.currentTarget);
    const course = Number(data.get('course'));
    const title = String(data.get('title')).trim();
    const content = String(data.get('content')).trim();
    if (!title || !content) { setError('请填写标题和正文。'); return; }
    const rank = Object.fromEntries(Object.keys(ratings).map(key => [key, Number(data.get('rank-' + key))]));
    lock.current = true; setBusy(true); setError('');
    try {
      const review = await api<Review>(`/api/danke/courses/${course}/reviews`, 'POST', { title, content, rank }, 90_000);
      saved(course, review);
    } catch (cause) { setError(`${errorText(cause)} 请先核对课程下是否已有这条课评，再决定是否重新发布。`); }
    finally { lock.current = false; setBusy(false); }
  }
  return <form onSubmit={submit} className="danke-editor"><fieldset disabled={busy}><legend>写课评</legend>
    <label>开课记录<select name="course" required defaultValue={initial}><option value="">选择教师和学期</option>{courses.map(c => <option key={c.id} value={c.id}>{term(c)}</option>)}</select></label>
    <label>标题<input name="title" required maxLength={300} /></label>
    <div className="danke-ratings">{Object.entries(ratings).map(([key, [label, ...options]]) => <label key={key}>{label}<select required name={'rank-' + key} defaultValue=""><option value="">请选择</option>{options.map((v, i) => <option key={v} value={i + 1}>{v}</option>)}</select></label>)}</div>
    <label>正文<textarea name="content" required rows={5} maxLength={30000} /></label>
    {error && <p role="alert">{error}</p>}
    <div className="danke-actions"><button type="button" onClick={cancel}>取消</button><button className="primary">{busy ? '正在发布…' : '发布到蛋壳'}</button></div>
  </fieldset></form>;
}

export function Danke({ ready, login }: { ready: boolean; login: () => void }) {
  const [query, setQuery] = useState('');
  const [list, setList] = useState<{ items: Group[]; query: string; page: number }>();
  const [pick, setPick] = useState<Pick>();
  const [group, setGroup] = useState<Detail>();
  const [filter, setFilter] = useState('');
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const seq = useRef(0);
  async function load<T>(path: string, apply: (data: T) => void) {
    const id = ++seq.current;
    setBusy(true); setError(''); setNotice('');
    try {
      const data = await api<T>(path, 'GET', undefined, 90_000);
      if (id === seq.current) apply(data);
    } catch (cause) { if (id === seq.current) setError(errorText(cause)); }
    finally { if (id === seq.current) setBusy(false); }
  }
  function random() { void load<Pick>('/api/danke/random', setPick); }
  useEffect(() => {
    if (ready) random();
    return () => { seq.current++; };
  }, [ready]);
  function search(q: string, page: number) {
    if (!q.trim()) { setGroup(undefined); setList(undefined); random(); return; }
    void load<{ items: Group[] }>(`/api/danke/groups?query=${encodeURIComponent(q.trim())}&page=${page}`, data => { setList({ ...data, query: q.trim(), page }); setGroup(undefined); });
  }
  function openGroup(id: number) {
    void load<Detail>(`/api/danke/groups/${id}`, data => { setGroup(data); setFilter(''); setWriting(false); });
  }
  function updateVote(value: Vote) {
    setPick(prev => prev?.id === value.id ? { ...prev, ...value } : prev);
    setGroup(prev => prev && ({ ...prev, course_list: prev.course_list.map(c => ({
      ...c, review_list: c.review_list.map(r => r.id === value.id ? { ...r, ...value } : r),
    })) }));
  }
  const courses = group?.course_list || [];
  const visible = courses.filter(c => !filter || String(c.id) === filter);
  return <>
    <aside className="sidebar danke-sidebar" aria-label="课程浏览">
      <h1 className="shell-title">蛋壳课评</h1>
      <form className="danke-search" role="search" onSubmit={e => { e.preventDefault(); if (!writing && ready) search(query, 1); }}>
        <input aria-label="搜索课程" placeholder="课程名、代码或教师" maxLength={160} disabled={!ready || writing} value={query} onChange={e => setQuery(e.target.value)} />
        <button type="submit" aria-label="搜索" title="搜索" disabled={!ready || writing || busy}><Search size={17} aria-hidden="true" /></button>
      </form>
      <div className="danke-results">
        {list && <>
          <h2>搜索结果</h2>
          {!list.items.length && <p>没有找到课程，可更换关键词。</p>}
          {list.items.map(g => <button className="danke-result" key={g.id} aria-current={group?.id === g.id ? 'true' : undefined} disabled={busy || writing} onClick={() => openGroup(g.id)}>
            <strong>{g.name}</strong><small>{[g.department, g.code, g.review_count != null && `${g.review_count} 条课评`].filter(Boolean).join(' · ')}</small>
          </button>)}
          {(list.page > 1 || list.items.length >= 12) && <div className="danke-pager"><button disabled={busy || writing || list.page === 1} onClick={() => search(list.query, list.page - 1)}>上一页</button><small>第 {list.page} 页</small><button disabled={busy || writing || list.items.length < 12} onClick={() => search(list.query, list.page + 1)}>下一页</button></div>}
        </>}
        {ready && <button className="danke-discover" disabled={busy || writing} onClick={() => { setList(undefined); setGroup(undefined); setQuery(''); random(); }}><RefreshCw size={15} />随机课评</button>}
        {busy && <p role="status">正在读取…</p>}
        {error && <div role="alert">{error} <button onClick={login}>账号设置</button></div>}
      </div>
    </aside>
    <main className="danke-page" aria-label="课评详情">
      <div className="danke-scroll" key={group?.id ?? 'discovery'}><div className="danke-body">
      {!ready ? <section><h2>登录后浏览和发布课评</h2><button className="primary" onClick={login}>登录树洞账号</button></section>
      : group ? <>
      <section><small>{[group.department, group.code].filter(Boolean).join(' · ')}</small><h2>{group.name}</h2>
        {writing ? <Editor courses={courses} initial={filter} cancel={() => setWriting(false)} saved={(courseId, review) => {
          setGroup({ ...group, course_list: courses.map(c => c.id === courseId ? { ...c, review_list: [review, ...c.review_list] } : c) });
          setFilter(String(courseId)); setWriting(false); setNotice('课评已发布。');
          setList(prev => prev && ({ ...prev, items: prev.items.map(item => item.id === group.id && item.review_count != null ? { ...item, review_count: item.review_count + 1 } : item) }));
        }} /> : <div className="danke-actions"><select aria-label="筛选开课记录" value={filter} onChange={e => setFilter(e.target.value)}><option value="">全部教师和学期</option>{courses.map(c => <option key={c.id} value={c.id}>{term(c)}</option>)}</select><button className="primary" disabled={!courses.length} onClick={() => { setWriting(true); setNotice(''); }}>写课评</button></div>}
      </section>
      {notice && <p role="status">{notice}</p>}
      {!visible.some(c => c.review_list.length) && <p>当前开课记录暂无课评。</p>}
      {visible.flatMap(c => c.review_list.map(r => <ReviewCard key={r.id} course={c} review={r} onVote={updateVote} />))}
      </> : list ? <p className="danke-placeholder">{list.items.length ? '选择课程，查看教师、学期和课评。' : '暂无课程详情'}</p>
      : <section><div className="danke-heading"><h2>随机课评</h2><button disabled={busy} onClick={random}><RefreshCw size={15} />换一条</button></div>
        {pick && <><button className="danke-row" disabled={busy} onClick={() => openGroup(pick.group_id)}><strong>{pick.course.name || '查看课程'}</strong><ChevronRight size={16} /></button><ReviewCard key={pick.id} course={pick.course} review={pick} onVote={updateVote} /></>}
      </section>}
      </div></div>
    </main>
  </>;
}
