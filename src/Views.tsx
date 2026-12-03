import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive, ArrowDownToLine, CircleHelp, Database, FileCode2, FileText, FolderOpen, GitPullRequest,
  History, Play, Plus, RefreshCw, Search, Server, Shield, SquareTerminal, Star, Terminal, Workflow,
} from 'lucide-react';
import { capabilities, modes, simulationFailures } from '../shared/options.js';
import type { Capability, ServerId } from '../shared/config.js';
import { sqlAtOffset } from '../server/db2.js';
import type { ClpResult, DdlTable } from '../server/db2.js';
import type { RemoteEntry } from '../server/remote.js';
import { api } from './api.js';
import { Action, Empty } from './components.js';
import type { FileRecord, Listing, Operation, Review, SettingsData } from './types.js';
import './views.css';

const Editor = lazy(() => import('./Editor.js'));
type Run = (work: () => Promise<void>) => Promise<void>;
type Begin = (input: { kind: string; [key: string]: unknown }, immediate?: boolean) => void;
type ServerProps = { server: ServerId; run: Run };
type ExecutionProps = ServerProps & { can: (cap: string, target?: ServerId) => boolean; begin: Begin };
type SqlIndex = { entries: { name: string; path: string; candidate: string }[]; timestamp: string | null; truncated: boolean };
type Favourite = { id: string; name: string; sql: string; category?: string };
type QueryHistory = { at: string; server: ServerId; sql: string; state: string };
type Ddl = { raw: string; tables: DdlTable[]; related: string[]; templates: string[]; incomplete: boolean };
const exampleSql = "SELECT ACCOUNT_ID, STATUS, BALANCE\nFROM DEMO.ACCOUNTS\nWHERE STATUS = 'OPEN';";
const sqlKeywords = ['SELECT', 'FROM', 'WHERE', 'JOIN', 'ORDER BY', 'GROUP BY', 'FETCH FIRST', 'WITH UR', 'COUNT'];

function exportCsv(table: ClpResult['tables'][number]) {
  const cell = (value: string | null) => {
    const safe = value && /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value ?? '';
    return `"${safe.replaceAll('"', '""')}"`;
  };
  const csv = [table.columns, ...table.rows].map(row => row.map(cell).join(',')).join('\r\n');
  const href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = href; link.download = 'bancs-query.csv'; link.click();
  setTimeout(() => URL.revokeObjectURL(href), 3000);
}

function ResultTable({ table, canExport, run }: { table: ClpResult['tables'][number]; canExport: boolean; run: Run }) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<{ position: number; direction: number }>();
  const [selected, setSelected] = useState<number[]>([]);
  const rows = table.rows.map((data, id) => ({ data, id })).filter(({ data }) => data.some(cell => (cell ?? 'NULL').toLowerCase().includes(filter.toLowerCase())));
  if (sort) rows.sort((a, b) => (a.data[sort.position] ?? '').localeCompare(b.data[sort.position] ?? '') * sort.direction);
  const clipboardRows = rows.filter(row => !selected.length || selected.includes(row.id));
  const copyTsv = () => {
    const asTsvCell = (value: string | null) => {
      const text = value ?? 'NULL';
      return /[\t\n\r"]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    return navigator.clipboard.writeText([table.columns, ...clipboardRows.map(row => row.data)].map(row => row.map(asTsvCell).join('\t')).join('\n'));
  };
  return <div className="table-pane">
    <div className="result-tools">
      <input aria-label="Filter query results" placeholder="Filter retrieved rows" value={filter} onChange={event => setFilter(event.target.value)} />
      <Action disabled={!rows.length} onClick={() => void run(copyTsv)}>{selected.length ? 'Copy selected TSV' : 'Copy TSV'}</Action>
      <Action icon={ArrowDownToLine} disabled={!canExport} title="Requires the approved download capability" onClick={() => exportCsv(table)}>Export spreadsheet-safe CSV</Action>
    </div>
    <table><thead><tr><th scope="col">Row</th>{table.columns.map((column, n) =>
      <th scope="col" key={n} aria-sort={sort?.position === n ? sort.direction > 0 ? 'ascending' : 'descending' : 'none'}>
        <div className="result-column"><button type="button" onClick={() => setSort({ position: n, direction: sort?.position === n ? -sort.direction : 1 })}>{column}</button></div>
      </th>)}</tr></thead>
      <tbody>{rows.map(({ data, id }) => <tr key={id}><td><input type="checkbox" aria-label={`Select query row ${id + 1}`} checked={selected.includes(id)}
        onChange={event => setSelected(previous => event.target.checked ? [...previous, id] : previous.filter(value => value !== id))} /></td>
        {data.map((cell, c) => <td key={c} title="Double-click to copy this cell" onDoubleClick={() => void run(() => navigator.clipboard.writeText(cell ?? 'NULL'))}>
          {cell === null ? <em className="muted">NULL</em> : cell}</td>)}</tr>)}</tbody></table>
    {!rows.length && <p className="muted">No rows match the filter.</p>}
  </div>;
}

export function SqlView({ server, can, run, begin, operation }: ExecutionProps & { operation?: Operation }) {
  const [tabs, setTabs] = useState([{ id: 'query-1', sql: exampleSql }]);
  const [selectedTab, setSelectedTab] = useState('query-1');
  const position = useRef({ text: '', offset: 0 });
  const [index, setIndex] = useState<SqlIndex | null>(null);
  const [ddl, setDdl] = useState<Ddl | null>(null);
  const [schemaFilter, setSchemaFilter] = useState('');
  const [raw, setRaw] = useState(false);
  const [favourites, setFavourites] = useState<Favourite[]>([]);
  const [favouriteName, setFavouriteName] = useState('');
  const [history, setHistory] = useState<QueryHistory[]>([]);
  const supported = server.endsWith('be') && can('sql.read');
  const schemaSupported = server.endsWith('be') && can('remote.list');
  const sql = tabs.find(tab => tab.id === selectedTab)?.sql ?? '';
  const setSql = (value: string) => setTabs(previous => previous.map(tab => tab.id === selectedTab ? { ...tab, sql: value } : tab));
  const setTab = (id: string) => { position.current = { text: '', offset: 0 }; setSelectedTab(id); };
  const current = operation?.kind === 'sql' && operation.server === server ? operation : undefined;
  const read = () => {
    const statement = position.current.text.trim() || sqlAtOffset(sql, position.current.offset);
    if (statement.trim()) begin({ kind: 'sql', server, sql: statement }, true);
  };
  useEffect(() => {
    setDdl(null); setIndex(null);
    if (!schemaSupported) return;
    let active = true;
    void api<SqlIndex>('/schema/list', { server }).then(value => { if (active) setIndex(value); }).catch(() => {});
    return () => { active = false; };
  }, [server, schemaSupported]);
  useEffect(() => {
    if (!supported) return;
    let active = true;
    void api<Favourite[]>('/sql/favourites').then(value => { if (active) setFavourites(value); }).catch(() => {});
    void api<QueryHistory[]>('/sql/history').then(value => { if (active) setHistory(value); }).catch(() => {});
    return () => { active = false; };
  }, [server, supported, current?.state]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && supported && sql.trim() && (event.target as HTMLElement | null)?.closest('.sql-main')) {
        event.preventDefault(); read();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });
  const suggestions = useMemo(() => [...new Set([...sqlKeywords, ...(index?.entries.map(entry => entry.candidate) ?? []),
    ...(ddl?.tables.flatMap(table => [table.qualifiedName, ...table.columns.map(column => column.name)]) ?? [])])].slice(0, 3000), [index, ddl]);
  return <div className="module-grid sql-grid">
    <aside className="module-side">
      <div className="section-head"><span>DB2 SCHEMA</span><Action icon={RefreshCw} title="Build schema index" disabled={!schemaSupported} onClick={() => void run(async () => {
        setIndex(await api<SqlIndex>('/schema/sync', { server }));
      })} /></div>
      <div className="module-sidebar-body">
        <div className="input-icon"><Search size={14} /><input aria-label="Filter schema" placeholder="Filter tables and files" value={schemaFilter} onChange={event => setSchemaFilter(event.target.value)} /></div>
        {!index?.entries?.length && <p className="muted">Build the index to discover DDL files under the SQL root.</p>}
        {index?.timestamp && <p className="muted">{index.entries.length} files · {index.truncated ? 'Partial index' : 'Indexed'} · {new Date(index.timestamp).toLocaleString()}</p>}
        {index?.entries?.filter(row => row.name.toLowerCase().includes(schemaFilter.toLowerCase())).slice(0, 500).map(row =>
          <button className="tree-item" key={row.path} disabled={!can('remote.read')} onClick={() => void run(async () => setDdl(await api<Ddl>('/schema/ddl', { server, path: row.path })))}><FileCode2 size={15} /><span>{row.name}</span></button>)}
        <div className="subheading">Favourite queries</div>
        {favourites.map(item => <div className="row" key={item.id}><Action icon={Star} onClick={() => setSql(item.sql)}>{item.name}</Action>
          <Action icon={Archive} title="Delete favourite" onClick={() => void run(async () => { await api('/sql/favourites/remove', { id: item.id }); setFavourites(await api<Favourite[]>('/sql/favourites')); })} /></div>)}
        <form className="stack" onSubmit={event => { event.preventDefault(); void run(async () => {
          await api('/sql/favourites', { name: favouriteName, sql }); setFavourites(await api<Favourite[]>('/sql/favourites')); setFavouriteName('');
        }); }}>
          <input aria-label="Favourite name" placeholder="Query name" value={favouriteName} onChange={event => setFavouriteName(event.target.value)} maxLength={100} />
          <button type="submit" className="action" disabled={!supported || !sql.trim() || !favouriteName.trim()}><Star size={14} />Save favourite</button>
        </form>
        {history.some(item => item.server === server) && <><div className="subheading">Recent simulated queries</div>
          {history.filter(item => item.server === server).slice(0, 10).map(item => <button key={`${item.at}:${item.sql}`} type="button" className="tree-item" title={item.sql}
            onClick={() => setSql(item.sql)}><History size={14} /><span>{item.sql.split('\n')[0]}</span></button>)}</>}
      </div>
    </aside>
    <section className="module-main sql-main">
      <div className="module-head"><Database size={19} /><h1>SQL Studio</h1><span className="target">{server.toUpperCase()} · DB2</span>
        <Action icon={Play} className="primary-action" title="Run the selection or current read-only statement (Ctrl+Enter)" disabled={!supported || !sql.trim()} onClick={read}>Run statement</Action>
        <Action icon={Shield} title="Review every statement before execution" disabled={!supported || !sql.trim()} onClick={() => begin({ kind: 'sql', server, sql })}>Review script</Action>
      </div>
      <div className="query-tabs" role="group" aria-label="SQL editor tabs">{tabs.map((tab, index) => <div className="row" key={tab.id}>
        <Action className={tab.id === selectedTab ? 'selected' : ''} aria-pressed={tab.id === selectedTab} onClick={() => setTab(tab.id)}>Query {index + 1}</Action>
        {tabs.length > 1 && <Action title={`Close query ${index + 1}`} onClick={() => { if (tab.id === selectedTab) setTab(tabs.find(other => other.id !== tab.id)!.id); setTabs(previous => previous.filter(other => other.id !== tab.id)); }}>×</Action>}
      </div>)}<Action icon={Plus} title="New SQL tab" disabled={tabs.length >= 8} onClick={() => {
        const id = crypto.randomUUID(); setTabs(previous => [...previous, { id, sql: '' }]); setTab(id);
      }} /></div>
      <div className="sql-editor"><Suspense fallback={<Empty title="Loading SQL editor" />}><Editor key={selectedTab} value={sql} language="sql" onChange={setSql}
        onSelection={(text, offset) => { position.current = { text, offset }; }} suggestions={suggestions} /></Suspense></div>
      <div className="section-head"><span>QUERY RESULTS</span><Action icon={Terminal} disabled={!current} onClick={() => setRaw(!raw)}>{raw ? 'Result grid' : 'Raw output'}</Action></div>
      <div className="result-pane">{!current ? <Empty title="No query results" icon={Database}>Run a read-only statement to populate the result grid.</Empty>
        : raw ? <pre>{[current.stdout, current.stderr].filter(Boolean).join('\n') || current.state}</pre>
          : current.result?.results?.length ? current.result.results.map((result, index) => <div className="result-set" key={index}>
            <div className="row"><strong>{result.rowCount ?? '—'} rows</strong><span className="muted">{result.status}{result.sqlState && ` · SQLSTATE ${result.sqlState}`}{result.truncated && ' · truncated'}</span></div>
            {result.note && <p className="muted">{result.note}</p>}{result.messages.map((message, i) => <p key={i}>{message}</p>)}
            {result.tables.map((table, i) => <ResultTable key={`${current.id}:${i}`} table={table} canExport={can('remote.download')} run={run} />)}
          </div>) : <Empty title={current.state} icon={Database}>{current.details ?? current.error}</Empty>}</div>
    </section>
    {ddl && <aside className="module-inspect"><div className="section-head"><span>DDL INSPECTOR</span><Action onClick={() => setDdl(null)}>Close</Action></div>
      {ddl.incomplete && <p className="inline-note">Inspect the source DDL for definitions outside the supported parser.</p>}
      {ddl.tables.map(table => <section className="ddl-table" key={table.qualifiedName}><strong>{table.qualifiedName}</strong>
        <dl>{table.columns.map(column => <div key={column.name}><dt>{column.name}</dt><dd>{column.dataType} {column.nullable ? 'NULL' : 'NOT NULL'}{column.defaultValue ? ` DEFAULT ${column.defaultValue}` : ''}</dd></div>)}</dl>
        {table.constraints.map(constraint => <p className="mono" key={constraint}>{constraint}</p>)}</section>)}
      {ddl.templates.map((query, index) => <Action key={index} onClick={() => setSql(query)}>{query.startsWith('SELECT COUNT') ? 'Insert COUNT query' : query.startsWith('SELECT *') ? 'Insert limited SELECT' : 'Insert column query'}</Action>)}
      <pre>{ddl.raw}</pre></aside>}
  </div>;
}

type BatchResult = { submitted: boolean; completion: string; inventoryIncomplete: boolean; candidates: (RemoteEntry & { new: boolean; nameMatch: boolean })[] };

export function BatchView({ server, can, run, begin, operation }: ExecutionProps & { operation?: Operation }) {
  const [jobs, setJobs] = useState<Listing | null>(null);
  const [filter, setFilter] = useState('');
  const [selection, setSelection] = useState('');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<{ path: string; text: string }>();
  const [candidate, setCandidate] = useState<{ path: string; text: string }>();
  const batch = operation?.kind === 'batch' && operation.server === server ? operation.result as unknown as BatchResult | undefined : undefined;
  useEffect(() => { setJobs(null); setSelection(''); setPreview(undefined); setCandidate(undefined); }, [server]);
  const statusFor = (target: ServerId) => operation?.kind === 'status' && operation.server === target
    ? (operation.result as unknown as { status?: string } | undefined)?.status ?? operation.state : 'UNKNOWN';
  return <div className="module-grid">
    <aside className="module-side"><div className="section-head"><span>CAT JOBS · {server.toUpperCase()}</span><Action icon={RefreshCw} title="Load CAT jobs" disabled={!server.endsWith('be') || !can('remote.list')} onClick={() => void run(async () => setJobs(await api<Listing>('/batch', { server })))} /></div>
      <div className="module-sidebar-body"><div className="input-icon"><Search size={14} /><input aria-label="Filter CAT jobs" placeholder="Find a CAT job" value={filter} onChange={event => setFilter(event.target.value)} /></div>
        {jobs?.entries.filter(job => job.name.toLowerCase().includes(filter.toLowerCase())).map(job =>
          <button className={`tree-item ${selection === job.path ? 'active' : ''}`} key={job.path} onClick={() => { setSelection(job.path); setPreview(undefined); }}><Workflow size={15} /><span>{job.name}</span></button>)}
        {!jobs && <p className="muted">Load the configured CAT directory.</p>}</div>
    </aside>
    <section className="module-main">
      <div className="module-head"><Workflow size={19} /><h1>Batch & Server Ops</h1><span className="target">{server.toUpperCase()}</span></div>
      <div className="module-scroll">
        <div className="form-section"><h2>CAT execution</h2>{selection ? <p className="mono">{selection}</p> : <p className="muted">Select an executable job from the CAT directory.</p>}
          <div className="row"><Action icon={Play} className="primary-action" title="CAT execution requires D1 and the batch capability" disabled={!selection || server !== 'd1be' || !can('batch.execute')} onClick={() => begin({ kind: 'batch', server, path: selection })}>Review job</Action>
            <Action icon={FileText} disabled={!selection || !can('remote.read')} title="Requires approved file read access" onClick={() => void run(async () => {
              const result = await api<{ source: { text: string } | null }>('/files/read', { server, path: selection });
              setPreview({ path: selection, text: result.source?.text ?? 'The job uses an unsupported text encoding.' });
            })}>Inspect script</Action></div>
          {preview?.path === selection && <pre className="batch-preview">{preview.text}</pre>}
          {batch && <div className="stack"><p>{batch.submitted ? 'Submission returned successfully' : 'Submission failed'} · completion unverified</p>
            <strong>Candidate spool and sysout files</strong>{batch.inventoryIncomplete && <span className="warning">The output inventory is incomplete.</span>}
            {!batch.candidates.length && <span className="muted">No candidate files appeared during the observation window.</span>}
            {batch.candidates.map(entry => <div className="row" key={entry.path}><Action icon={FileText} disabled={!can('logs.read')}
              title={entry.path} onClick={() => void run(async () => {
                const result = await api<{ text: string }>('/logs', { server, path: entry.path, lines: 300, direction: 'tail' });
                setCandidate({ path: entry.path, text: result.text });
              })}>{entry.name}</Action><span className="muted">{entry.new ? 'New' : 'Modified'}{entry.nameMatch ? ' · Job name match' : ''}</span></div>)}
            {candidate && <pre className="batch-preview" aria-label={candidate.path}>{candidate.text}</pre>}</div>}</div>
        <div className="form-section"><h2>Frontend application servers</h2>{(['d1fe', 'd2fe'] as const).map(target =>
          <div className="operation-row" key={target}><Server size={16} /><strong>{target.toUpperCase()}</strong><span className="muted">{statusFor(target)}</span>
            <Action disabled={!can('frontend.status', target)} onClick={() => begin({ kind: 'status', server: target }, true)}>Check status</Action>
            <Action disabled={!can('frontend.start', target)} onClick={() => begin({ kind: 'frontendStart', server: target })}>Review startup</Action></div>)}</div>
        <div className="form-section"><h2>D1 backend restart</h2>
          <label>Reason for restart<input value={reason} onChange={event => setReason(event.target.value)} maxLength={400} placeholder="Describe the operational reason" /></label>
          <div className="row"><Action icon={Shield} title="Requires the guarded restart capability and a target-specific phrase" disabled={!can('backend.restart', 'd1be') || reason.trim().length < 5} onClick={() => begin({ kind: 'restart', server: 'd1be', reason })}>Review restart</Action>
            <Action title="Run the approved backend health check" disabled={!can('remote.list')} onClick={() => begin({ kind: 'status', server: 'd1be' }, true)}>Check D1 health</Action>
            <span className="muted">{statusFor('d1be')}</span></div></div>
      </div>
    </section>
  </div>;
}

export function LogsView({ server, settings, run }: ServerProps & { settings: SettingsData | null }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [current, setCurrent] = useState('');
  const [text, setText] = useState('');
  const [filter, setFilter] = useState('');
  const [direction, setDirection] = useState<'head' | 'tail'>('tail');
  const [truncated, setTruncated] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [following, setFollowing] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [logError, setLogError] = useState('');
  const [logNotice, setLogNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const logPane = useRef<HTMLPreElement>(null);
  const last = useRef<{ entry: RemoteEntry; text: string; direction: 'head' | 'tail' } | null>(null);
  const requestedPreview = useRef('');
  const canRead = !!settings && !settings.disabled && (settings.mode === 'simulation' || settings.enabled.includes('logs.read'));
  const canList = !!settings && !settings.disabled && (settings.mode === 'simulation' || settings.enabled.includes('remote.list'));
  useEffect(() => { setListing(null); setCurrent(''); setText(''); setLogError(''); setLogNotice(''); setFollowing(false); last.current = null; requestedPreview.current = ''; }, [server]);
  useEffect(() => {
    if (!current || !canRead) return;
    const key = JSON.stringify([server, current, direction, refresh]);
    if (!following && requestedPreview.current === key) {
      setLoading(false);
      return;
    }
    requestedPreview.current = key;
    const controller = new AbortController();
    let next: number | undefined;
    const poll = async (first: boolean) => {
      if (first) { setLoading(true); setLogError(''); }
      try {
        const result = await api<{ entry: RemoteEntry; text: string; truncated: boolean }>('/logs', { server, path: current, lines: 500, direction }, controller.signal);
        if (controller.signal.aborted) return;
        const previous = last.current;
        if (previous?.entry.path === result.entry.path && previous.direction === direction && result.text !== previous.text && result.entry.size <= previous.entry.size) {
          setLogNotice('The file shrank or was rewritten. It may have rotated.');
        }
        last.current = { ...result, direction };
        setText(result.text); setTruncated(result.truncated);
        if (following) next = window.setTimeout(() => void poll(false), 5000);
      } catch (error) {
        if (!controller.signal.aborted) setLogError(error instanceof Error ? error.message : 'The log could not be refreshed.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void poll(true);
    return () => { controller.abort(); window.clearTimeout(next); };
  }, [server, current, direction, refresh, following, canRead]);
  useEffect(() => { if (following && autoScroll && logPane.current) logPane.current.scrollTop = logPane.current.scrollHeight; }, [text, following, autoScroll]);
  const roots = settings?.servers[server].logRoots ?? [];
  const visible = filter ? text.split('\n').filter(line => caseSensitive ? line.includes(filter) : line.toLowerCase().includes(filter.toLowerCase())).join('\n') : text;
  return <div className="module-grid">
    <aside className="module-side"><div className="section-head"><span>OUTPUT DIRECTORIES</span><FolderOpen size={15} /></div><div className="module-sidebar-body">
      {roots.map(root => <Action key={root} icon={FolderOpen} title={root} disabled={!canList} className={listing?.path === root ? 'selected' : ''} onClick={() => void run(async () => {
        setListing(await api<Listing>('/files/list', { server, path: root, refresh: true }));
      })}>{root.split('/').at(-1)}</Action>)}
      {listing?.entries.filter(entry => entry.type === 'file').sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).map(entry =>
        <button key={entry.path} disabled={!canRead} title={`${entry.size} bytes · ${entry.modifiedAt}`} className={`tree-item ${current === entry.path ? 'active' : ''}`} onClick={() => {
          last.current = null; setLogNotice(''); setText(''); setCurrent(entry.path); setRefresh(value => value + 1);
        }}><FileText size={15} /><span>{entry.name}</span></button>)}
      {!roots.length && <p className="muted">Configure log roots for this server.</p>}</div></aside>
    <section className="module-main"><div className="module-head"><Terminal size={19} /><h1>Logs & Spool</h1><span className="target">{server.toUpperCase()}</span>
      <select aria-label="Output range" value={direction} onChange={event => {
        setDirection(event.target.value as 'head' | 'tail'); setFollowing(false);
      }}><option value="tail">Last 500 lines</option><option value="head">First 500 lines</option></select>
      <Action icon={RefreshCw} disabled={!current || !canRead} onClick={() => setRefresh(value => value + 1)}>Refresh</Action>
      <Action icon={Terminal} disabled={!current || !canRead || direction !== 'tail'} onClick={() => {
        if (logError && following) setRefresh(value => value + 1);
        else if (following) setFollowing(false);
        else setFollowing(true);
      }}>{logError && following ? 'Reconnect' : following ? 'Pause following' : 'Follow tail'}</Action></div>
      {current ? <><div className="editor-toolbar log-tools"><span className="mono" title={current}>{current}</span><input aria-label="Filter output" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Filter loaded lines" />
        <label className="row"><input type="checkbox" checked={caseSensitive} onChange={event => setCaseSensitive(event.target.checked)} />Match case</label>
        <label className="row"><input type="checkbox" checked={wrap} onChange={event => setWrap(event.target.checked)} />Wrap</label>
        <label className="row"><input type="checkbox" checked={autoScroll} onChange={event => setAutoScroll(event.target.checked)} />Auto-scroll</label>
        <Action disabled={!visible} onClick={() => void run(() => navigator.clipboard.writeText(visible))}>Copy</Action>
        <Action disabled={!text} onClick={() => setText('')}>Clear display</Action></div>
        {loading && <p role="status" className="inline-note">Loading log preview…</p>}
        {logError && <p role="status" className="inline-note warning">{logError}</p>}
        {logNotice && <p role="status" className="inline-note warning">{logNotice}</p>}
        {truncated && <div className="inline-note warning">The output preview is bounded.</div>}
        <pre ref={logPane} className={`output-pane${wrap ? ' wrapped' : ''}`}>{visible}</pre></>
        : <Empty title="No output selected" icon={SquareTerminal}>Choose a directory and open a log or spool file.</Empty>}
    </section>
  </div>;
}

type ChangeSet = { id: string; name: string; ticket: string; description: string; notes: string; fileIds: string[]; archived: boolean };
type HistoryData = { pushes: { id: string; fileId: string; path: string; state: string; completedAt?: string; description: string }[]; checkpoints: { id: string; timestamp: string; reason: string }[] };
export function HistoryView({ workspace, run, refresh, writable, review, report }: {
  workspace: FileRecord[]; run: Run; refresh: () => Promise<void>; writable: boolean;
  review: (title: string, data: Review, confirm: (phrase: string) => Promise<void>) => void; report: (notice: string) => void;
}) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [ticket, setTicket] = useState('');
  const [data, setData] = useState<HistoryData | null>(null);
  const [sets, setSets] = useState<ChangeSet[]>([]);
  const [recovery, setRecovery] = useState<{ id: string; path: string; state: string }[]>([]);
  const [selectedSet, setSelectedSet] = useState('');
  const reload = async (fileId: string) => {
    const query = fileId ? `?id=${encodeURIComponent(fileId)}` : '';
    const [history, changeSets, operations] = await Promise.all([
      api<HistoryData>(`/history${query}`), api<ChangeSet[]>('/changesets'), api<typeof recovery>('/recovery'),
    ]);
    setData(history); setSets(changeSets); setRecovery(operations);
  };
  useEffect(() => { void run(() => reload(id)); }, [id, run]);
  const file = workspace.find(record => record.id === id);
  const set = sets.find(value => value.id === selectedSet);
  const modified = set?.fileIds.filter(fileId => workspace.some(record => record.id === fileId && record.modified)) ?? [];
  const reviewQueue = () => void run(async () => {
    const description = window.prompt('Describe the changes for this ordered push.');
    if (!description?.trim() || !set) return;
    const result = await api<{ token?: string; errors: { id: string; message: string }[]; reviews: Review[] }>('/push/queue/prepare',
      { ids: modified, description, changeSetId: set.id });
    if (!result.token) throw new Error(result.errors.map(item => `${workspace.find(file => file.id === item.id)?.name ?? item.id}: ${item.message}`).join(' · '));
    review('Review ordered change-set push', {
      token: result.token, expiresAt: result.reviews[0].expiresAt, server: 'd1be',
      target: set.name, description, reviews: result.reviews,
    }, async () => {
      const confirmed = await api<{ completed: unknown[]; failed?: { message: string }; pending: string[] }>('/push/queue/confirm', { token: result.token });
      await refresh(); await reload(id);
      report(`${confirmed.completed.length} file(s) verified.${confirmed.failed ? ` Queue stopped: ${confirmed.failed.message} ${confirmed.pending.length} pending.` : ''}`);
    });
  });
  return <div className="module-grid">
    <aside className="module-side"><div className="section-head"><span>CHANGE SETS</span><GitPullRequest size={15} /></div><div className="module-sidebar-body">
      <form className="stack" onSubmit={event => { event.preventDefault(); void run(async () => {
        const result = await api<ChangeSet>('/changesets', { name, ticket }); setName(''); setTicket(''); setSelectedSet(result.id); await reload(id);
      }); }}><input aria-label="Change set name" value={name} onChange={event => setName(event.target.value)} placeholder="Change set name" />
        <input aria-label="Ticket reference" value={ticket} onChange={event => setTicket(event.target.value)} placeholder="Ticket (optional)" />
        <button type="submit" className="action" disabled={!name.trim()}><Plus size={14} />Create change set</button></form>
      {sets.map(value => <button key={value.id} className={`tree-item ${value.id === selectedSet ? 'active' : ''}`} onClick={() => setSelectedSet(value.id)}><GitPullRequest size={15} /><span>{value.name}</span></button>)}
      {set && <div className="stack">
        <p className="muted">{set.fileIds.length} files · {set.archived ? 'Archived' : 'Open'}</p>
        <Action disabled={!id || set.archived} onClick={() => void run(async () => {
          const fileIds = set.fileIds.includes(id) ? set.fileIds.filter(fileId => fileId !== id) : [...set.fileIds, id];
          await api('/changesets', { ...set, fileIds, updatedAt: undefined }); await reload(id); await refresh();
        })}>{set.fileIds.includes(id) ? 'Remove selected file' : 'Add selected file'}</Action>
        <Action icon={Archive} onClick={() => void run(async () => {
          await api('/changesets', { ...set, archived: !set.archived, updatedAt: undefined }); await reload(id);
        })}>{set.archived ? 'Reopen change set' : 'Archive change set'}</Action>
        <Action icon={GitPullRequest} disabled={!writable || set.archived || !modified.length} title="Review modified files in change-set order" onClick={reviewQueue}>Review change-set push</Action></div>}
    </div></aside>
    <section className="module-main"><div className="module-head"><History size={19} /><h1>Revision history</h1>
      <select aria-label="History file" value={id} onChange={event => setId(event.target.value)}><option value="">All pushed files</option>
        {workspace.map(file => <option key={file.id} value={file.id}>{file.name}</option>)}</select>
      <Action icon={RefreshCw} onClick={() => void run(() => reload(id))}>Refresh</Action></div>
      <div className="module-scroll">
        {recovery.filter(item => ['unknown', 'verified'].includes(item.state)).map(item => <div className="form-section" key={item.id}><h2>Recovery required</h2><p className="mono">{item.path}</p>
          <Action icon={Shield} onClick={() => void run(async () => { await api('/recovery', { id: item.id }); await reload(id); await refresh(); })}>Reconcile outcome</Action></div>)}
        <div className="form-section"><h2>Verified pushes</h2>{!data?.pushes.length && <p className="muted">Verified pushes will appear here.</p>}
          {data?.pushes.map(row => <div className="operation-row" key={row.id}><span className="mono">{row.path}</span><span>{row.description}</span><span className="muted">{row.state}</span>
            <Action disabled={!writable || row.state !== 'completed'} title="Review restoring the remote bytes from before this revision" onClick={() => void run(async () => {
              const description = window.prompt('Describe the reason for the rollback.');
              if (!description?.trim()) return;
              const pending = await api<Review>('/push/prepare', { id: row.fileId, rollbackRevision: row.id, description });
              review('Review simulation rollback', pending, async () => {
                await api('/push/confirm', { token: pending.token }); await reload(id); await refresh(); report('Rollback verified against the simulation server.');
              });
            })}>Review rollback</Action></div>)}</div>
        {id && <div className="form-section"><h2>Local checkpoints</h2>{data?.checkpoints.map(row => <div className="operation-row" key={row.id}><span>{row.reason}</span><span className="muted">{new Date(row.timestamp).toLocaleString()}</span>
          <Action disabled={!file} onClick={() => void run(async () => {
            if (!window.confirm('Restore this checkpoint to the working copy?')) return;
            await api('/history/restore', { id, revision: row.id, expectedHash: file?.localHash ?? null }); await refresh(); await reload(id);
          })}>Restore locally</Action></div>)}</div>}
      </div>
    </section>
  </div>;
}

const modeNames: Record<SettingsData['mode'], string> = {
  simulation: 'Simulation', 'read-only': 'Live read-only', development: 'Live development', operations: 'Live operations',
};
export function SettingsView({ settings, server, run, update }: ServerProps & { settings: SettingsData | null; update: (config: SettingsData) => void }) {
  const [form, setForm] = useState<SettingsData['pending'] | null>(null);
  const [diagnostics, setDiagnostics] = useState<unknown>(null);
  const [remote, setRemote] = useState<unknown>(null);
  const [aliasName, setAliasName] = useState('');
  const [aliasPath, setAliasPath] = useState('');
  const [scenario, setScenario] = useState<typeof simulationFailures[number]>('authentication-failure');
  const [armed, setArmed] = useState('');
  const [cleanup, setCleanup] = useState<'explorer' | 'schema' | 'query-history'>('explorer');
  const [cleared, setCleared] = useState('');
  useEffect(() => { if (settings) setForm(settings.pending); }, [settings]);
  useEffect(() => { setCleanup('explorer'); setCleared(''); }, [server]);
  if (!settings || !form) return <Empty title="Waiting for local session" icon={Shield} />;
  const activeServer = settings.servers[server];
  return <div className="settings-view">
    <div className="module-head"><Shield size={19} /><h1>Settings & Diagnostics</h1><span className="target">{modeNames[settings.mode]}</span></div>
    <div className="settings-body">
      <section className="form-section"><h2>Local setup</h2><dl><dt>Vault</dt><dd className="mono">{settings.vault}</dd><dt>Trusted configuration</dt><dd className="mono">{settings.vault}\config.json</dd></dl>
        <p>Use the Environment selector in the top bar to open Live D1 editing.</p>
        <details><summary>Advanced startup settings</summary>
        <form className="stack" onSubmit={event => { event.preventDefault(); void run(async () => update(await api<SettingsData>('/config', form))); }}>
          <label>Operating mode<select value={form.mode} onChange={event => setForm({ ...form, mode: event.target.value as SettingsData['mode'] })}>
            {modes.map(mode => <option key={mode} value={mode}>{modeNames[mode]}</option>)}</select></label>
          <label className="check"><input type="checkbox" checked={form.storageApproved} onChange={event => setForm({ ...form, storageApproved: event.target.checked })} />
            Local storage and live usage are authorised by my organisation.</label>
          <label className="check"><input type="checkbox" checked={form.retention.schemaIndex} onChange={event =>
            setForm({ ...form, retention: { ...form.retention, schemaIndex: event.target.checked } })} />Persist schema index metadata</label>
          <label className="check"><input type="checkbox" checked={form.retention.simulationSqlHistory} onChange={event =>
            setForm({ ...form, retention: { ...form.retention, simulationSqlHistory: event.target.checked } })} />Keep simulated SQL history until exit</label>
          {form.mode !== 'simulation' && <div className="capabilities">{capabilities.map((cap: Capability) => {
            const gated = ['remote.push', 'remote.create', 'remote.rollback', 'sql.mutate', 'sql.persistentSession'].includes(cap);
            return <label className="check mono" key={cap} title={gated ? 'Gated pending live validation' : undefined}><input type="checkbox" disabled={gated}
              checked={form.enabled.includes(cap) && !gated} onChange={event => setForm({ ...form, enabled: event.target.checked ? [...form.enabled, cap] : form.enabled.filter(item => item !== cap) })} />{cap}{gated && ' · gated'}</label>;
          })}</div>}
          <div className="row"><button className="action primary-action" type="submit" disabled={form.mode !== 'simulation' && !form.storageApproved}>Save for next launch</button>
            {settings.requiresRestart && <span className="warning">Restart to apply these settings.</span>}</div>
        </form>
        </details>
        {settings.mode !== 'simulation' && <Action icon={Shield} className="danger" disabled={settings.disabled} onClick={() => void run(async () => update(await api<SettingsData>('/config/disable-live', {})))}>Disable live access</Action>}
        <div className="form-section">
          <h2>Directory shortcuts · {server.toUpperCase()}</h2>
          <form className="stack" onSubmit={event => { event.preventDefault(); void run(async () => {
            update(await api<SettingsData>('/config/aliases', { server, name: aliasName, path: aliasPath }));
            setAliasName(''); setAliasPath('');
          }); }}>
            <div className="row"><input aria-label="Shortcut name" value={aliasName} onChange={event => setAliasName(event.target.value)} placeholder="Shortcut name" required />
              <input aria-label="Shortcut POSIX path" value={aliasPath} onChange={event => setAliasPath(event.target.value)} placeholder="/approved/directory" required /></div>
            <button type="submit" className="action" disabled={!aliasName.trim() || !aliasPath.startsWith('/')}>Save shortcut for next launch</button>
          </form>
          <details className="shortcut-list"><summary>Configured shortcuts</summary>
            {Object.entries(settings.pendingAliases[server]).map(([name, path]) => <div className="row" key={name}>
              <button type="button" className="text-link" onClick={() => { setAliasName(name); setAliasPath(path); }}>{name}</button>
              <span className="mono muted">{path}</span>
            </div>)}
          </details>
        </div>
        <div className="form-section">
          <h2>Local cache cleanup</h2><p>Clear rebuildable caches and in-memory query history.</p>
          <div className="row"><select aria-label="Cache to clear" value={cleanup} onChange={event => setCleanup(event.target.value as typeof cleanup)}>
            <option value="explorer">Explorer · {server.toUpperCase()}</option>
            {server.endsWith('be') && <option value="schema">Schema · {server.toUpperCase()}</option>}
            <option value="query-history">Query history · active mode</option>
          </select><Action title="Clear the selected local cache" onClick={() => void run(async () => {
            if (!window.confirm('Clear the selected local cache?')) return;
            await api('/vault/clear-cache', { server, scope: cleanup }); setCleared(`Cleared ${cleanup.replaceAll('-', ' ')}.`);
          })}>Clear cache</Action></div>
          {cleared && <p role="status">{cleared}</p>}
        </div>
      </section>
      <section className="form-section"><h2>Tool and server diagnostics</h2><div className="row">
        <Action icon={CircleHelp} onClick={() => void run(async () => setDiagnostics(await api('/diagnostics/local')))}>Check Windows tools</Action>
        <Action icon={Server} disabled={settings.disabled || (settings.mode !== 'simulation' && !settings.enabled.includes('remote.list'))}
          onClick={() => void run(async () => setRemote(await api('/diagnostics/remote', { server })))}>Diagnose {server.toUpperCase()}</Action></div>
        <dl><dt>SSH alias</dt><dd className="mono">{activeServer.alias}</dd><dt>Allowed roots</dt><dd className="mono">{activeServer.allowedRoots.join(', ')}</dd>
          <dt>Profile</dt><dd>{activeServer.profile}</dd><dt>Transfer preference</dt><dd>{activeServer.transfer}</dd></dl>
        {diagnostics != null && <pre>{JSON.stringify(diagnostics, null, 2)}</pre>}{remote != null && <pre>{JSON.stringify(remote, null, 2)}</pre>}
        {settings.mode === 'simulation' && <div className="form-section">
          <h2>Simulation scenarios</h2><p>Inject a controlled result into the next compatible simulated action.</p>
          <div className="row"><select aria-label="Simulation scenario" value={scenario} onChange={event => setScenario(event.target.value as typeof scenario)}>
            {simulationFailures.map(value => <option key={value}>{value}</option>)}
          </select><Action title="Apply simulation scenario to the next matching action" onClick={() => void run(async () => {
            await api('/simulation/scenario', { scenario }); setArmed(scenario);
          })}>Arm scenario</Action></div>
          {armed && <p role="status" className="warning">Last armed · {armed}</p>}
        </div>}
      </section>
    </div>
  </div>;
}
