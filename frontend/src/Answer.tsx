import { useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, Link, MessagesSquare, RotateCcw, X } from 'lucide-react';
import type { Message, Source } from './api';
import { RunProgress } from './RunProgress';
import { CampusImage } from './CampusImage';

type MarkdownNode = { type: string; value?: string; url?: string; children?: MarkdownNode[] };
// Transform plain text citations only; never rewrite code or an existing link.
function citations() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || ['link', 'code', 'inlineCode', 'image'].includes(node.type)) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== 'text') { visit(child); return [child]; }
        const text = child.value || '';
        const parts: MarkdownNode[] = [];
        let offset = 0;
        for (const match of text.matchAll(/[\[［]([WwCc][1-9][0-9]*)[\]］]/g)) {
          const id = match[1].toUpperCase();
          parts.push({ type: 'text', value: text.slice(offset, match.index) });
          parts.push({ type: 'link', url: `#citation-${id}`, children: [{ type: 'text', value: id }] });
          offset = match.index! + match[0].length;
        }
        parts.push({ type: 'text', value: text.slice(offset) });
        return parts;
      });
    };
    visit(tree);
  };
}

function webUrl(url?: string) {
  try { const value = new URL(url || ''); return ['https:', 'http:'].includes(value.protocol) ? value.href : undefined; }
  catch { return undefined; }
}

// Stable renderers preserve image loading/error state when the chat layout resizes.
const sourceComponents: Components = {
  img: ({ src, alt }) => <CampusImage src={src} alt={alt} />,
  a: ({ href, children }) => {
    const safe = webUrl(href);
    return safe ? <a href={safe} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>;
  },
  table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
};

export function Answer({ message, index, onRetry, disabled }: { message: Message; index: number; onRetry?: () => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const sources = message.sources || [];
  function showSources(id?: string, trigger?: HTMLElement) {
    returnTo.current = trigger || null;
    setSelected(id); setOpen(true);
    requestAnimationFrame(() => {
      const target = id ? panel.current?.querySelector<HTMLElement>(`[data-source="${id}"]`) : panel.current;
      target?.scrollIntoView({ block: 'nearest' }); target?.focus({ preventScroll: true });
    });
  }
  function closeSources() {
    setOpen(false);
    // Markdown renderers may replace an inline citation node during state changes.
    requestAnimationFrame(() => {
      const target = selected ? article.current?.querySelector<HTMLElement>(`[data-citation="${selected}"]`) : returnTo.current;
      target?.focus({ preventScroll: true }); target?.scrollIntoView({ block: 'nearest' });
    });
  }
  async function copy() {
    try { await navigator.clipboard.writeText(message.content); setCopied(true); setCopyError(''); }
    catch { setCopyError('无法自动复制，请选中回答后复制。'); }
  }
  return <article className="message assistant" ref={article}>
    <div className="assistant-label"><img src="/danta-logo.webp" alt="" />问问旦挞</div>
    {message.progress && <RunProgress progress={message.progress} />}
    <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm, citations]} skipHtml components={{
      a: ({ href, children }) => {
        const id = href?.match(/^#citation-([WC]\d+)$/)?.[1];
        if (id) return sources.some(source => source.id === id)
          ? <button type="button" className="citation" data-citation={id} aria-label={`查看引用 ${id}`} onClick={event => showSources(id, event.currentTarget)}>{children}</button>
          : <span>[{children}]</span>;
        const safe = webUrl(href);
        return safe ? <a href={safe} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>;
      },
      img: ({ alt }) => <span>{alt ? `[图片：${alt}]` : '[图片]'}</span>,
      table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
    }}>{message.content}</ReactMarkdown></div>
    {message.end_reason === 'budget' && <p className="notice">本轮已达到处理时限，仍有未核实的信息。</p>}
    {message.warnings?.some(warning => !message.content.includes(warning)) && <p className="notice">{[...new Set(message.warnings)].filter(warning => !message.content.includes(warning)).join(' ')}</p>}
    <div className="answer-actions"><button type="button" onClick={() => void copy()} aria-label={copied ? '已复制回答' : '复制回答'} title="复制回答">{copied ? <Check /> : <Copy />}<span>{copied ? '已复制' : '复制'}</span></button>
      {message.status === 'incomplete' && onRetry && <button type="button" disabled={disabled} onClick={onRetry}><RotateCcw />重新发送</button>}
      {!!sources.length && <button type="button" aria-expanded={open} aria-controls={`sources-${index}`} onClick={event => open ? closeSources() : showSources(undefined, event.currentTarget)}><Link />来源 {sources.length}</button>}</div>
    {copyError && <p role="status" className="notice">{copyError}</p>}
    {open && <div className="answer-sources" id={`sources-${index}`} ref={panel} tabIndex={-1} aria-label="本回答引用来源"><div className="source-heading"><strong>本回答的依据</strong><button type="button" aria-label="收起来源并返回回答" onClick={closeSources}><X /></button></div><SourceList sources={sources} selected={selected} /></div>}
  </article>;
}

const campusDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

function SourceList({ sources, selected }: { sources: Source[]; selected?: string }) {
  const groups: Source[][] = [];
  const threads = new Map<number, Source[]>();
  for (const source of sources) {
    const group = source.source === 'campus' && source.hole_id != null ? threads.get(source.hole_id) : undefined;
    if (group) {
      group.push(source);
    } else {
      const items = [source];
      groups.push(items);
      if (source.source === 'campus' && source.hole_id != null) threads.set(source.hole_id, items);
    }
  }
  return groups.map(items => {
    const first = items[0];
    if (first.review_id != null) return <section key={first.id} className={`source-card ${selected === first.id ? 'selected' : ''}`} data-source={first.id} tabIndex={-1}>
      <div className="source-kind">{first.id} · 蛋壳课评 #{first.review_id}{first.overall != null && ` · 总评 ${first.overall}/5`}</div>
      <strong>{first.title}</strong><p>{first.snippet}</p>{first.truncated && <small>内容已截断</small>}
    </section>;
    if (first.source !== 'campus') return <SourceCard key={first.id} source={first} selected={selected === first.id} />;
    return <section className="campus-thread" key={first.id}>
      <header className="campus-thread-head"><MessagesSquare size={16} aria-hidden="true" />
        <strong>树洞{first.hole_id != null && ` #${first.hole_id}`}</strong>
      </header>
      {items.filter(source => source.ai_summary).map(source => <section key={source.id} data-source={source.id} tabIndex={-1}
        className={`source-card campus-floor campus-summary ${selected === source.id ? 'selected' : ''}`}>
        <header className="campus-floor-meta"><span className="campus-citation">{source.id}</span><strong>DanXi AI 摘要</strong></header>
        <p>{source.ai_summary!.summary}</p>
        {!!source.ai_summary!.branches.length && <details><summary>讨论分支（{source.ai_summary!.branches.length}）</summary>
          <ul>{source.ai_summary!.branches.map((branch, index) => <li key={index}><strong>{branch.label}</strong> {branch.content}</li>)}</ul>
        </details>}
        {!!source.ai_summary!.keywords.length && <small>关键词：{source.ai_summary!.keywords.join('、')}</small>}
      </section>)}
      {items.filter(source => !source.ai_summary).map(source => <CampusFloor key={source.id} source={source} selected={selected === source.id} />)}
      {items.some(source => !source.ai_summary) && <footer>个人经验 · 仅展示本次引用的片段</footer>}
    </section>;
  });
}

function CampusFloor({ source, selected }: { source: Source; selected: boolean }) {
  const date = source.published_at ? new Date(source.published_at) : undefined;
  return <section className={`source-card campus-floor ${selected ? 'selected' : ''}`} data-source={source.id} tabIndex={-1}>
    <header className="campus-floor-meta">
      <span className="campus-citation">{source.id}</span>
      {source.floor_id != null && <span title={`楼层 ID ${source.floor_id}`}>##{source.floor_id}</span>}
      {date && Number.isFinite(date.getTime())
        ? <time dateTime={source.published_at!} title="上海时间">{campusDate.format(date)}</time>
        : <span className="campus-date-unknown">日期未知</span>}
    </header>
    <div className="markdown source-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={sourceComponents}>{source.snippet}</ReactMarkdown></div>
    {(source.truncated || source.redacted || source.is_mock) && <small>{[source.is_mock && '合成样例', source.truncated && '内容已截断', source.redacted && '已做基础脱敏'].filter(Boolean).join(' · ')}</small>}
  </section>;
}

function SourceCard({ source, selected }: { source: Source; selected: boolean }) {
  const url = !source.is_mock ? webUrl(source.url) : undefined;
  return <section className={`source-card ${selected ? 'selected' : ''}`} data-source={source.id} tabIndex={-1}>
    <div className="source-kind">{source.id} · {source.is_mock ? '合成样例' : '公开网页'} · {source.published_at || '日期未知'}</div>
    <strong>{url ? <a href={url} target="_blank" rel="noreferrer noopener">{source.title}</a> : source.title}</strong>
    <p>{source.snippet}</p>
    <small>{source.page_read ? source.page_truncated ? '已读取部分网页正文。' : '已读取网页文本。' : '当前依据为搜索摘要。'}{source.truncated ? ' 内容已截断。' : ''}{source.redacted ? ' 已做基础脱敏。' : ''}</small>
  </section>;
}
