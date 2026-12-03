import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity, ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUp, Braces, ChevronDown, ChevronRight, Circle,
  Code2, Columns2, Database, FileCode2, FileText, Files, Folder, FolderOpen, GitCompareArrows, GitPullRequest,
  History, Info, Keyboard, PanelRightClose, PanelRightOpen, RefreshCw, Search, Server, Settings2, Terminal,
  Upload, Workflow, X,
} from 'lucide-react';
import { serverIds, shortcutNames } from '../shared/options.js';
import type { ServerId } from '../shared/config.js';
import { api, connect, download, watchEvents } from './api.js';
import type { FileDetail, FileRecord, Listing, Operation, Preview, Review, SearchHit, SettingsData } from './types.js';
import { BatchView, HistoryView, LogsView, SettingsView, SqlView } from './Views.js';
import { Action, Empty } from './components.js';

const Editor = lazy(() => import('./Editor.js'));
const views = [
  { id: 'code', label: 'Code & Diff', icon: Code2 },
  { id: 'sql', label: 'SQL Studio', icon: Database },
  { id: 'batch', label: 'Batch & Ops', icon: Workflow },
  { id: 'logs', label: 'Logs & Spool', icon: Terminal },
  { id: 'history', label: 'History', icon: History },
  { id: 'settings', label: 'Settings', icon: Settings2 },
] as const;
type View = typeof views[number]['id'];
type Side = 'files' | 'search' | 'changes';
type OpenFile = { preview: Preview; detail?: FileDetail; value: string; line?: number };
type Comparison = { title: string; left: string; right: string };
const modeLabel: Record<SettingsData['mode'], string> = {
  simulation: 'Simulation', 'read-only': 'Live read-only', development: 'Live development', operations: 'Live operations',
};
const baseName = (path: string) => path.split('/').at(-1) || '/';
const connectionLabel = (settings: SettingsData | null, events: boolean) =>
  settings?.mode === 'simulation' ? 'Simulation active' : events ? 'Local session active' : 'Reconnecting';
const isWorking = (state: string) => ['QUEUED', 'RUNNING', 'PREPARING', 'CANCELLATION_REQUESTED'].includes(state);
const language = (name: string) => /\.(cbl|cob|cpy|pco)$/i.test(name) ? 'cobol' : /\.sql$/i.test(name) ? 'sql' : 'plaintext';
const bytes = (n: number) => n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
const readLocal = (key: string, fallback: string) => localStorage.getItem(`bancs.${key}`) ?? fallback;

export function App() {
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [view, setView] = useState<View>('code');
  const [server, setServer] = useState<ServerId>('d1be');
  const serverRef = useRef<ServerId>('d1be');
  const browseRequest = useRef(0);
  const [side, setSide] = useState<Side>('files');
  const [listing, setListing] = useState<Listing | null>(null);
  const [workspace, setWorkspace] = useState<FileRecord[]>([]);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [tabs, setTabs] = useState<OpenFile[]>([]);
  const [active, setActive] = useState('');
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [directoryComparison, setDirectoryComparison] = useState<{ name: string; status: string }[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [socket, setSocket] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [selectedOp, setSelectedOp] = useState('');
  const [operationDetail, setOperationDetail] = useState<Operation | null>(null);
  const [inspector, setInspector] = useState(readLocal('inspector', 'true') === 'true');
  const [query, setQuery] = useState('');
  const [searchKind, setSearchKind] = useState<'name' | 'content'>('name');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const searchRequest = useRef<AbortController | null>(null);
  const [results, setResults] = useState<SearchHit[] | null>(null);
  const [palette, setPalette] = useState(false);
  const [paletteText, setPaletteText] = useState('');
  const [pathText, setPathText] = useState('');
  const [review, setReview] = useState<{ title: string; data: Review; confirm: (phrase: string) => Promise<void> } | null>(null);
  const [phrase, setPhrase] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [description, setDescription] = useState('');
  const [pushDialog, setPushDialog] = useState(false);
  const [pushCompile, setPushCompile] = useState(false);
  const [encoding, setEncoding] = useState('');
  const [tag, setTag] = useState('');
  const [tagged, setTagged] = useState<{ text: string; hash: string } | null>(null);
  const [merge, setMerge] = useState<{ text: string; localHash: string; remoteHash: string; conflicts: { line: number; message: string }[] } | null>(null);
  const current = tabs.find(file => file.preview.entry.path === active);
  const currentLocal = current?.detail;
  const dirty = current?.value !== (currentLocal?.text ?? current?.preview.source?.text);
  const can = (cap: string, target = server) => settings !== null && !settings.disabled &&
    settings.availability[target].includes(cap as SettingsData['enabled'][number]);
  const editable = server === 'd1be' && can('workspace.edit');
  const checkoutAllowed = server === 'd1be' && can('workspace.checkout');
  const environment = settings?.mode === 'simulation' || !settings ? 'simulation' :
    settings.mode === 'development' && !settings.disabled && ['remote.list', 'remote.read', 'workspace.checkout', 'workspace.edit']
      .every(cap => settings.availability.d1be.includes(cap as SettingsData['enabled'][number])) ? 'd1be' : 'custom';
  const writable = server === 'd1be' && settings?.mode === 'simulation' && can('remote.push');
  const compilable = server === 'd1be' && /\.(cbl|cob|pco)$/i.test(active) && can('compiler.execute');
  const run = useCallback(async (fn: () => Promise<void>) => {
    setError('');
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : 'The action failed.'); }
  }, []);
  const reloadSettings = useCallback(async () => setSettings(await api<SettingsData>('/config')), []);
  const reloadWorkspace = useCallback(async () => setWorkspace(await api<FileRecord[]>('/workspace').catch(() => [])), []);
  const reloadOperations = useCallback(async () => setOperations(await api<Operation[]>('/operations')), []);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    let active = true;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    void run(async () => {
      await connect();
      if (!active) return;
      await Promise.all([reloadSettings(), reloadWorkspace(), reloadOperations()]);
      cleanup = watchEvents(event => {
        if (event.environmentChanged) {
          setError('The environment changed. Reload this tab to use the selected workspace.');
          return;
        }
        if ((event.type === 'RESYNC' || event.type.startsWith('OPERATION_')) && !scheduled) scheduled = setTimeout(() => {
          scheduled = undefined; void reloadOperations().catch(() => {});
        }, 100);
        if (/^RESYNC$|^WORKSPACE_|^FILE_STATUS|^CHANGESET/.test(event.type)) void reloadWorkspace();
        if (event.type === 'CONFIG_UPDATED') void reloadSettings().catch(() => {});
      }, setSocket);
    });
    return () => { active = false; clearTimeout(scheduled); cleanup?.(); };
  }, [run, reloadSettings, reloadWorkspace, reloadOperations]);

  const browse = useCallback(async (which: ServerId, path: string, refresh = false, base?: string) => {
    const request = ++browseRequest.current;
    setLoading(true);
    try {
      const response = await api<Listing>('/files/list', { server: which, path, refresh, base });
      if (request === browseRequest.current && which === serverRef.current) {
        setListing(response); setPathText(response.path); setDirectoryComparison(null);
      }
      return response;
    } finally { if (request === browseRequest.current) setLoading(false); }
  }, []);
  const openRemote = useCallback(async (which: ServerId, path: string, line?: number, override?: string) => {
    const response = await api<Preview>('/files/read', { server: which, path, encoding: override || undefined });
    if (which !== serverRef.current) return;
    setTabs(previous => {
      const exists = previous.find(file => file.preview.entry.path === response.entry.path);
      if (exists && !override) return line ? previous.map(file => file === exists ? { ...file, line } : file) : previous;
      return [...previous.filter(file => file.preview.entry.path !== response.entry.path),
        { preview: response, value: response.source?.text ?? '', line }];
    });
    setActive(response.entry.path); setComparison(null); setDirectoryComparison(null);
  }, []);
  useEffect(() => {
    if (!settings || settings.disabled || (settings.mode !== 'simulation' && !settings.enabled.includes('remote.list'))) return;
    setTabs([]); setActive(''); setListing(null); setComparison(null);
    void run(async () => {
      const listing = await browse(server, settings.servers[server].aliases.src ?? settings.servers[server].home);
      if (settings.mode === 'simulation' && server.endsWith('be')) {
        const example = listing.entries.find(entry => entry.name === 'ACCTDEMO.cbl');
        if (example) await openRemote(server, example.path);
      }
    });
  }, [server, settings?.mode, settings?.disabled, settings?.enabled.join(','), Boolean(settings), browse, openRemote, run]);
  const selectServer = (id: ServerId) => {
    if (tabs.some(file => file.detail && file.value !== file.detail.text) && !window.confirm('Discard unsaved browser edits and change server?')) return;
    serverRef.current = id;
    searchRequest.current?.abort();
    setServer(id); setResults(null); setEncoding('');
  };
  async function switchEnvironment(live: boolean) {
    const dirtySource = tabs.some(file => file.detail && file.value !== file.detail.text);
    if (dirtySource) {
      setError('Save or close your edited source tabs before switching environments.');
      return;
    }
    const alias = settings?.servers.d1be.alias ?? 'd1be';
    const message = live ? `Connect using ssh ${alias} and allow checked-out source to be saved on this laptop?` : 'Switch to the simulation workspace?';
    if (!window.confirm(message + (view === 'sql' ? ' Open SQL drafts will close.' : ''))) return;
    setConnecting(true);
    setError('');
    try {
      await api('/environment', { environment: live ? 'd1be' : 'simulation' });
      window.location.reload();
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Connection failed.';
      setError(live ? `${detail} Check that ssh ${alias} works in PowerShell on your office network, then try Live D1 again.` : detail);
      setConnecting(false);
    }
  }
  const applyDetail = (detail: FileDetail) => {
    setTabs(previous => {
      const found = previous.find(file => file.preview.entry.path === detail.path);
      const preview = found?.preview ?? {
        entry: { name: detail.name, path: detail.path, type: 'file' as const, size: 0, modifiedAt: '' }, source: null, truncated: false,
      };
      const next = { preview, detail, value: detail.text ?? '' };
      return found ? previous.map(file => file === found ? next : file) : [...previous, next];
    });
    setActive(detail.path); setComparison(null); setDirectoryComparison(null);
  };
  const save = () => void run(async () => {
    if (!currentLocal?.localHash || !current || !dirty) return;
    applyDetail(await api<FileDetail>('/workspace/save', { id: currentLocal.id, expectedHash: currentLocal.localHash, text: current.value }));
    setNotice('Saved to the local workspace.');
  });
  const openWorking = (id: string, fresh = false) => void run(async () => {
    if (currentLocal?.id === id && dirty && !window.confirm('Discard unsaved browser edits and reload the working copy?')) return;
    applyDetail(await api<FileDetail>('/workspace/detail', { id, fresh }));
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setPalette(false); setPushDialog(false); setMerge(null); if (!reviewBusy) setReview(null); }
      if (event.key === 'F5' && view === 'code' && listing && !loading && can('remote.list')) {
        event.preventDefault(); void run(async () => { await browse(server, listing.path, true); });
      }
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.key.toLowerCase() === 'k') { event.preventDefault(); setPalette(true); }
      if (event.key.toLowerCase() === 'p') { event.preventDefault(); setView('code'); setSide('search'); setSearchKind('name'); }
      if (event.shiftKey && event.key.toLowerCase() === 'f') { event.preventDefault(); setView('code'); setSide('search'); setSearchKind('content'); }
      if (event.key.toLowerCase() === 's' && view === 'code' && currentLocal) { event.preventDefault(); save(); }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  });

  const showReview = (title: string, data: Review, confirm: (phrase: string) => Promise<void>) => {
    setPhrase(''); setReview({ title, data, confirm });
  };
  const reviewOperation = async (input: { kind: string; [key: string]: unknown }) => {
    const result = await api<Review>('/operations/prepare', input);
    showReview(`Review ${input.kind === 'frontendStart' ? 'frontend startup' : input.kind}`, result, async phrase => {
      const operation = await api<Operation>('/operations/confirm', { token: result.token, phrase });
      setSelectedOp(operation.id); setConsoleOpen(true); await reloadOperations();
    });
  };
  const beginOperation = (input: { kind: string; [key: string]: unknown }, immediate = false) => void run(async () => {
    if (immediate) {
      const result = await api<Operation>('/operations/start', input);
      setSelectedOp(result.id); setConsoleOpen(true); await reloadOperations();
      return;
    }
    await reviewOperation(input);
  });
  const compare = (path: string) => void run(async () => {
    const result = await api<{ kind: string; left: string; right: string; leftText: string; rightText: string; entries: { name: string; status: string }[] }>('/files/compare', { server, path });
    if (result.kind === 'directory') { setDirectoryComparison(result.entries); setComparison(null); }
    else { setComparison({ title: `${baseName(result.left)} · ${server.toUpperCase()} / ${server === 'd1be' ? 'D2BE' : 'D1BE'}`, left: result.leftText, right: result.rightText }); setDirectoryComparison(null); }
  });
  async function preparePush(event: FormEvent) {
    event.preventDefault();
    if (!currentLocal) return;
    await run(async () => {
      const data = await api<Review>('/push/prepare', { id: currentLocal.id, description });
      setPushDialog(false);
      showReview('Review source push', data, async () => {
        await api('/push/confirm', { token: data.token });
        applyDetail(await api<FileDetail>('/workspace/detail', { id: currentLocal.id, fresh: true }));
        setNotice('Push verified against the simulation server.');
        await reloadWorkspace();
        if (pushCompile) {
          try { await reviewOperation({ kind: 'compile', server, path: currentLocal.path, revision: data.candidateHash }); }
          catch (error) { setError(error instanceof Error ? error.message : 'The compilation review could not be prepared.'); }
        }
      });
    });
  }
  async function performSearch(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) return;
    const controller = new AbortController();
    searchRequest.current?.abort();
    searchRequest.current = controller;
    setLoading(true);
    await run(async () => {
      const response = await api<{ hits: SearchHit[] }>('/files/search', {
        server, path: listing?.path ?? 'src', text: query, kind: searchKind, caseSensitive, wholeWord, regex,
      }, controller.signal).catch(error => {
        if (controller.signal.aborted) return null;
        throw error;
      });
      if (response && server === serverRef.current) setResults(response.hits);
    });
    if (searchRequest.current === controller) { searchRequest.current = null; setLoading(false); }
  }

  const activeSummary = operations.find(op => op.id === selectedOp) ?? operations[0];
  const activeOperation = operationDetail?.id === activeSummary?.id ? operationDetail ?? activeSummary : activeSummary;
  const compileResult = activeOperation?.kind === 'compile' ? activeOperation.result as unknown as {
    build?: string; revision?: string; path?: string; cwd?: string; diagnostics?: { line: number; message: string }[];
  } | undefined : undefined;
  useEffect(() => {
    if (!activeSummary) return;
    const controller = new AbortController();
    void api<Operation>(`/operations/${activeSummary.id}`, undefined, controller.signal).then(setOperationDetail).catch(() => {});
    return () => controller.abort();
  }, [activeSummary]);
  const selected = settings?.servers[server];
  const running = operations.filter(op => isWorking(op.state)).length;
  const modified = workspace.filter(file => file.modified).length;
  const serverWorkspace = workspace.filter(file => file.server === server);
  const setTabValue = (value: string) => setTabs(previous => previous.map(file => file.preview.entry.path === active ? { ...file, value } : file));
  const navigate = (path: string) => void run(async () => { await browse(server, path, false, listing?.path); setSide('files'); });
  const trimTabs = (path: string) => {
    const leaving = tabs.find(file => file.preview.entry.path === path);
    if (leaving?.detail && leaving.value !== leaving.detail.text && !window.confirm('Discard unsaved browser edits?')) return;
    const next = tabs.filter(file => file.preview.entry.path !== path);
    setTabs(next); if (active === path) setActive(next.at(-1)?.preview.entry.path ?? '');
  };

  return <div className="shell">
    <header className="topbar">
      <button className="brand" onClick={() => setView('code')}><span className="brand-symbol"><Braces size={19} /></span><span>BaNCS <b>Studio</b><small>DEVELOPER WORKBENCH</small></span></button>
      <label className="server-select"><Server size={15} /><select aria-label="Active server" value={server} onChange={event => selectServer(event.target.value as ServerId)}>
        {serverIds.map(id => <option key={id} value={id}>{settings?.servers[id]?.name ?? id.toUpperCase()}</option>)}
      </select><ChevronDown size={12} /></label>
      <nav className="primary" aria-label="Workbench views">{views.map(({ id, label, icon: Icon }) =>
        <button key={id} className={view === id ? 'active' : ''} onClick={() => setView(id)} title={label}><Icon size={15} /><span>{label}</span></button>)}</nav>
      <Action className="shortcut" icon={Search} title="Command palette" onClick={() => setPalette(true)}><kbd>Ctrl K</kbd></Action>
      <label className={`mode environment-select ${settings?.mode === 'simulation' ? 'sim' : ''}`} title="Environment"><i />
        {connecting ? 'Switching…' : <select aria-label="Environment" title="Switch between Simulation and Live D1 editing"
          disabled={!settings} value={environment}
          onChange={event => void switchEnvironment(event.target.value === 'd1be')}>
          <option value="simulation">Simulation</option><option value="d1be">Live D1 editing</option>
          {settings && environment === 'custom' && <option value="custom">{modeLabel[settings.mode]} · custom</option>}
        </select>}</label>
    </header>
    <div className="quickbar">
      <span className="quicklabel"><FolderOpen size={15} /> Shortcuts</span>
      {selected && [...new Set([...shortcutNames, ...Object.keys(selected.aliases)])].filter(name => selected.aliases[name]).map(name =>
        <button key={name} className={listing?.path === selected?.aliases[name] ? 'selected' : ''} onClick={() => { setView('code'); navigate(name); }}>{name}</button>)}
      <span className="quick-separator" />
      <span className="quickpath" title={listing?.path}>{listing?.path ?? selected?.home ?? 'Local workspace'}</span>
      <span className="quick-right">{server === 'd2be' ? 'READ ONLY' : server.endsWith('fe') ? 'OPERATIONS' : 'BACKEND'}</span>
    </div>
    {error && <div className="banner error" role="alert"><Info size={15} />{error}<Action icon={X} title="Dismiss error" onClick={() => setError('')} /></div>}
    {notice && <div className="banner notice" role="status"><Info size={15} />{notice}<Action icon={X} title="Dismiss message" onClick={() => setNotice('')} /></div>}
    {view === 'code' ? <main className={`desk ${inspector ? 'inspector-open' : ''}`}>
      <aside className="activity" aria-label="Code panels">
        {([{ id: 'files', title: 'Explorer', icon: Files }, { id: 'search', title: 'Search', icon: Search }, { id: 'changes', title: 'Workspace changes', icon: GitPullRequest }] as const).map(item =>
          <Action key={item.id} icon={item.icon} className={side === item.id ? 'active' : ''} title={item.title} onClick={() => setSide(item.id)} />)}
        <Action icon={Settings2} title="Settings and diagnostics" className="activity-bottom" onClick={() => setView('settings')} />
      </aside>
      <aside className="filepanel">
        <div className="section-head"><span>{side === 'files' ? 'EXPLORER' : side === 'search' ? 'SEARCH' : 'WORKSPACE'}</span>
          {side === 'files' && <Action icon={RefreshCw} title="Refresh directory" disabled={!listing || loading} onClick={() => void run(async () => { await browse(server, listing!.path, true); })} />}
        </div>
        {side === 'files' ? <>
          <div className="tree-root"><ChevronDown size={14} /><Server size={14} /><strong>{selected?.name ?? server.toUpperCase()}</strong><span>{listing?.entries.length ?? 0}</span></div>
          <form className="path-form" onSubmit={event => { event.preventDefault(); navigate(pathText); }}>
            <Action icon={ArrowUp} title="Parent directory" disabled={!listing || listing.path === selected?.root} onClick={() => navigate(listing!.path.split('/').slice(0, -1).join('/') || '/')} />
            <input aria-label="Remote path" value={pathText} onChange={event => setPathText(event.target.value)} placeholder="Remote path" />
          </form>
          {listing?.stale && <div className="inline-note warning">Cached directory · server unavailable</div>}
          <div className="tree-list">
            {loading && <div className="inline-note">Loading directory…</div>}
            {!loading && listing?.entries.length === 0 && <div className="inline-note">This directory is empty.</div>}
            {!loading && !listing && <div className="inline-note">Run connection diagnostics or enable remote listing in Settings.</div>}
            {listing?.entries.map(entry => {
              const local = serverWorkspace.find(file => file.path === entry.path);
              const Icon = entry.type === 'directory' ? Folder : /\.(cbl|cpy|sql|pco)$/.test(entry.name) ? FileCode2 : FileText;
              return <button className={`tree-item ${active === entry.path ? 'active' : ''}`} title={entry.path} key={entry.path} disabled={entry.type !== 'directory' && entry.type !== 'file'}
                onClick={() => entry.type === 'directory' ? navigate(entry.path) : local ? openWorking(local.id) : void run(() => openRemote(server, entry.path))}>
                {entry.type === 'directory' ? <ChevronRight size={12} /> : <span className="tree-indent" />}
                <Icon size={15} className={entry.type === 'directory' ? 'folder-icon' : 'file-icon'} /><span>{entry.name}</span>{local?.modified && <i title="Local modifications" />}</button>;
            })}
          </div>
          {listing && <div className="filepanel-bottom"><Action icon={GitCompareArrows} disabled={!server.endsWith('be')} title="Compare this directory with the other region" onClick={() => compare(listing.path)}>Compare directory</Action></div>}
        </> : side === 'search' ? <>
          <form className="search-form" onSubmit={performSearch}>
            <select aria-label="Search type" value={searchKind} onChange={event => setSearchKind(event.target.value as 'name' | 'content')}><option value="name">File names</option><option value="content">Source content</option></select>
            <input autoFocus aria-label="Search query" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search current directory" />
            <div className="search-options">
              <label><input type="checkbox" checked={caseSensitive} onChange={event => setCaseSensitive(event.target.checked)} />Case</label>
              <label><input type="checkbox" checked={wholeWord} onChange={event => setWholeWord(event.target.checked)} />Word</label>
              <label title="Only bounded regular expressions are supported"><input type="checkbox" checked={regex} onChange={event => setRegex(event.target.checked)} />Regex</label>
            </div>
            <button className="action primary-action" type="submit" disabled={!query.trim() || loading || !can('remote.search')}><Search size={14} />{loading ? 'Searching…' : 'Search'}</button>
            {loading && searchRequest.current && <Action onClick={() => searchRequest.current?.abort()}>Cancel search</Action>}
          </form>
          <div className="tree-list">{results?.length === 0 && <div className="inline-note">No matches in this directory.</div>}{results?.map((hit, index) =>
            <button className="search-hit" key={`${hit.path}:${hit.line}:${index}`} onClick={() => void run(() => openRemote(server, hit.path, hit.line))}><strong>{baseName(hit.path)}{hit.line ? `:${hit.line}` : ''}</strong><small>{hit.text}</small></button>)}</div>
        </> : <div className="tree-list">{serverWorkspace.length === 0 && <div className="inline-note">Working copies are available on D1 Backend.</div>}
          {serverWorkspace.length > 0 && <div className="filepanel-bottom"><Action icon={FolderOpen} onClick={() => void run(async () => {
            await api('/workspace/open-folder', {}); setNotice('Opened the managed workspace in VS Code.');
          })}>Open workspace in VS Code</Action></div>}
          {serverWorkspace.map(file => <button key={file.id} className={`tree-item ${active === file.path ? 'active' : ''}`} onClick={() => openWorking(file.id)}>
            <FileCode2 size={15} /><span>{file.name}</span>{file.modified && <i title="Local modifications" />}</button>)}</div>}
      </aside>
      <section className="editor-panel" aria-label="Code and diff">
        <div className="tabs">
          {tabs.map(file => <div key={file.preview.entry.path} className={`tab ${active === file.preview.entry.path ? 'active' : ''}`}>
            <button onClick={() => { setActive(file.preview.entry.path); setComparison(null); setDirectoryComparison(null); }}>
              <FileCode2 size={14} />{file.preview.entry.name}{file.detail && file.value !== file.detail.text && <Circle size={7} fill="currentColor" />}</button>
            <Action icon={X} title={`Close ${file.preview.entry.name}`} onClick={() => trimTabs(file.preview.entry.path)} />
          </div>)}
          <Action title={inspector ? 'Hide inspector' : 'Show inspector'} className="inspector-toggle" icon={inspector ? PanelRightClose : PanelRightOpen} onClick={() => { localStorage.setItem('bancs.inspector', String(!inspector)); setInspector(!inspector); }} />
        </div>
        <div className="editor-toolbar">
          <span className="breadcrumbs"><span>{server.toUpperCase()}</span><ChevronRight size={12} />{baseName(listing?.path ?? '')}<ChevronRight size={12} /><strong>{comparison?.title ?? current?.preview.entry.name ?? 'Workspace'}</strong></span>
          {current && currentLocal && dirty && <Action onClick={save} title="Save local changes (Ctrl+S)">Save local</Action>}
          {current && !currentLocal && checkoutAllowed && current.preview.source && !current.preview.truncated && <Action className="primary-action" icon={ArrowDownToLine} title="Create a local working copy" onClick={() => void run(async () => {
            const file = await api<FileRecord>('/workspace/checkout', { server, path: active, encoding: encoding || undefined });
            applyDetail(await api<FileDetail>('/workspace/detail', { id: file.id })); await reloadWorkspace();
          })}>{settings?.mode === 'simulation' ? 'Checkout' : 'Edit working copy'}</Action>}
          {currentLocal && <Action icon={Code2} title="Open working copy in VS Code" onClick={() => void run(async () => { await api('/workspace/open', { id: currentLocal.id }); setNotice('Opened the working copy in VS Code.'); })}>VS Code</Action>}
          {current && <Action icon={GitCompareArrows} title="Compare file with the other region" disabled={!server.endsWith('be')} onClick={() => compare(active)}>Compare</Action>}
        </div>
        <div className="editor-content">
          {directoryComparison ? <div className="table-pane"><div className="pane-title">Directory comparison</div><table><thead><tr><th>Entry</th><th>Comparison</th></tr></thead><tbody>{directoryComparison.map(row => <tr key={row.name}><td>{row.name}</td><td>{row.status}</td></tr>)}</tbody></table></div>
            : comparison ? <Suspense fallback={<Empty title="Loading diff editor" />}><Editor value={comparison.right} original={comparison.left} language={language(current?.preview.entry.name ?? '')} /></Suspense>
            : current && (currentLocal?.text !== undefined || current.preview.source) ? <Suspense fallback={<Empty title="Loading editor" />}>
              <Editor key={active} value={current.value} line={current.line} language={language(current.preview.entry.name)}
                readOnly={!currentLocal || !editable || currentLocal.lineEnding === 'mixed'} onChange={setTabValue} />
            </Suspense> : current ? <Empty title="Text preview unavailable" icon={FileText}>Select a source encoding in the inspector or download the original bytes.</Empty>
              : <Empty title="Open a source file">Choose a file in Explorer or search the selected directory.</Empty>}
        </div>
      </section>
      {inspector && <aside className="inspector">
        <div className="section-head"><span>INSPECTOR</span><Info size={14} /></div>
        {current ? <>
          <div className="file-name"><div className="file-square"><FileCode2 size={18} /></div><div><strong>{current.preview.entry.name}</strong><small>{currentLocal ? 'Local working copy' : 'Remote source'}</small></div></div>
          <div className="inspect-section"><h3>File properties</h3><dl>
            <dt>Server</dt><dd>{selected?.name}</dd><dt>Path</dt><dd title={active}>{active}</dd>
            <dt>Size</dt><dd>{bytes(current.preview.entry.size)}</dd>
            <dt>Encoding</dt><dd>{currentLocal?.encoding ?? current.preview.source?.encoding ?? 'Unknown'}</dd>
            <dt>Line endings</dt><dd>{currentLocal?.lineEnding ?? current.preview.source?.lineEnding ?? 'Unknown'}</dd>
            <dt>Access</dt><dd>{currentLocal ? 'Local editing' : 'Read-only preview'}</dd>
          </dl></div>
          <div className="inspect-section"><h3>Source actions</h3>
            {current.preview.truncated && <p className="inline-note warning">Preview capped at 512 KiB.</p>}
            {!currentLocal && <label className="encoding-option">Display encoding<select value={encoding} onChange={event => {
              const value = event.target.value; setEncoding(value); void run(() => openRemote(server, active, undefined, value || 'utf8'));
            }}><option value="">Automatic</option><option value="utf8">UTF-8</option><option value="latin1">Latin-1</option><option value="windows1252">Windows-1252</option><option value="utf16le">UTF-16 LE</option><option value="utf16be">UTF-16 BE</option></select></label>}
            <Action icon={ArrowDownToLine} disabled={!can('remote.download')} title="Download original bytes" onClick={() => void run(() => download(server, active, current.preview.entry.name))}>Download original</Action>
            {server === 'd1be' && /\.(cbl|cob|pco)$/i.test(active) && <Action icon={Workflow} disabled={!compilable} title="Review the exact remote source to compile" onClick={() => beginOperation({ kind: 'compile', server, path: active })}>Review remote compile</Action>}
            {currentLocal && <>
              {currentLocal.lineEnding === 'mixed' && <div className="inline-note warning">Use VS Code to preserve mixed line endings.</div>}
              <Action icon={RefreshCw} title="Refresh working copy and verify its live status" onClick={() => openWorking(currentLocal.id, true)}>Verify remote</Action>
              <Action icon={Columns2} title="Compare the working copy with its baseline" onClick={() => void run(async () => {
                const diff = await api<{ original: string; modified: string }>('/workspace/diff', { id: currentLocal.id });
                setComparison({ title: 'Baseline / Working copy', left: diff.original, right: diff.modified });
              })}>Compare with baseline</Action>
              <Action icon={Code2} title="Open the baseline and working copy in the VS Code diff editor" onClick={() => void run(async () => {
                await api('/workspace/open-diff', { id: currentLocal.id }); setNotice('Opened the comparison in VS Code.');
              })}>Diff in VS Code</Action>
              <Action icon={Upload} disabled={!writable || dirty} title={!writable ? 'Live replacement is gated pending compatibility validation' : dirty ? 'Save browser edits first' : 'Review source push'}
                onClick={() => { setPushCompile(false); setPushDialog(true); setDescription(''); }}>Review push</Action>
              {compilable && <Action icon={Workflow} disabled={!writable || dirty} title="Review and verify the push before reviewing compilation"
                onClick={() => { setPushCompile(true); setPushDialog(true); setDescription(''); }}>Push and compile</Action>}
              <Action icon={GitPullRequest} disabled={dirty || !editable} title="Load baseline, local and current remote text for merge"
                onClick={() => void run(async () => {
                  const data = await api<{ text: string | null; local: string; localHash: string; remoteHash: string; conflicts: { line: number; message: string }[] }>('/workspace/merge', { id: currentLocal.id });
                  setMerge({ ...data, text: data.text ?? data.local });
                })}>Review merge</Action>
              <div className="inline-note">Status · {currentLocal.status.replaceAll('_', ' ').toLowerCase()}</div>
              {currentLocal.profile === 'fixed' && <form className="tag-form" onSubmit={event => {
                event.preventDefault(); void run(async () => {
                  const payload = { id: currentLocal.id, tag, expectedHash: tagged?.hash };
                  if (tagged) { applyDetail(await api<FileDetail>('/workspace/tag', payload)); setTagged(null); }
                  else setTagged(await api<{ text: string; hash: string }>('/workspace/tag', payload));
                });
              }}><input aria-label="Developer tag" placeholder="Developer tag" value={tag} onChange={event => { setTag(event.target.value); setTagged(null); }} />
                <button type="submit" className="action" disabled={dirty || !tag}>{tagged ? 'Apply tag' : 'Preview tag'}</button>
                {tagged && <Action onClick={() => setComparison({ title: 'Developer tag preview', left: current.value, right: tagged.text })}>Show diff</Action>}</form>}
            </>}
          </div>
          {currentLocal?.dependencies?.length ? <div className="inspect-section"><h3>Dependencies</h3>{currentLocal.dependencies.map(dep =>
            <button className="text-link" key={`${dep.line}:${dep.name}`} onClick={() => { setSide('search'); setSearchKind('name'); setQuery(dep.name); }}>{dep.name}</button>)}</div> : null}
        </> : <div className="inline-note">File metadata appears here when a source file is open.</div>}
      </aside>}
    </main> : <main className="view-area">
      {view === 'sql' && <SqlView server={server} can={can} run={run} begin={beginOperation} operation={activeOperation} />}
      {view === 'batch' && <BatchView server={server} can={can} run={run} begin={beginOperation} operation={activeOperation} />}
      {view === 'logs' && <LogsView server={server} settings={settings} run={run} />}
      {view === 'history' && <HistoryView workspace={workspace} run={run} refresh={reloadWorkspace} writable={settings?.mode === 'simulation'}
        review={showReview} report={setNotice} />}
      {view === 'settings' && <SettingsView settings={settings} server={server} run={run} update={setSettings} />}
    </main>}
    <section className={`console ${consoleOpen ? '' : 'collapsed'}`} aria-label="Execution console">
      <div className="console-head"><Action icon={Terminal} onClick={() => setConsoleOpen(!consoleOpen)}>Execution Console</Action>
        <span className="console-count">{running} active</span>
        {operations.length > 0 && <select value={activeOperation?.id ?? ''} onChange={event => setSelectedOp(event.target.value)} aria-label="Console operation">
          {operations.map(operation => <option value={operation.id} key={operation.id}>{operation.kind} · {operation.state}</option>)}</select>}
        {activeOperation && isWorking(activeOperation.state) && <Action onClick={() => void run(async () => { await api('/operations/cancel', { id: activeOperation.id }); await reloadOperations(); })}>Cancel</Action>}
        <Action icon={consoleOpen ? ChevronDown : ArrowUp} title={consoleOpen ? 'Collapse console' : 'Expand console'} onClick={() => setConsoleOpen(!consoleOpen)} className="collapse" /></div>
      {consoleOpen && <div className="console-body">{activeOperation ? <>
        <div className="console-meta"><span>{activeOperation.kind} · {activeOperation.server.toUpperCase()}</span><span>{activeOperation.state}</span>
          {activeOperation.startedAt && <span>{new Date(activeOperation.startedAt).toLocaleTimeString()}</span>}
          {activeOperation.startedAt && activeOperation.endedAt && <span>{Math.max(0, Date.parse(activeOperation.endedAt) - Date.parse(activeOperation.startedAt))} ms</span>}
          {activeOperation.exitCode !== undefined && <span>Exit {activeOperation.exitCode}</span>}
          {activeOperation.truncated && <span className="warning">Truncated</span>}</div>
        {compileResult && <details><summary>Compiler verification · {compileResult.build ?? 'Unknown'}</summary>
          <div>{compileResult.cwd}</div><div>{compileResult.revision}</div>
          {compileResult.diagnostics?.map((item, index) => <button type="button" className="text-link" key={index}
            disabled={!compileResult.path || activeOperation.server !== server}
            onClick={() => { setView('code'); void run(() => openRemote(server, compileResult.path!, item.line)); }}>Line {item.line} · {item.message}</button>)}</details>}
        <pre>{[activeOperation.stdout, activeOperation.stderr, activeOperation.error, activeOperation.details].filter(Boolean).join('\n') || 'Waiting for operation output.'}</pre>
        {['RECOVERY_REQUIRED', 'OUTCOME_UNKNOWN'].includes(activeOperation.state) && !activeOperation.acknowledgedAt && <Action title="Record the verified outcome after checking the target independently"
          onClick={() => void run(async () => {
            const reason = window.prompt('Record how you verified the remote outcome.');
            if (!reason?.trim()) return;
            await api('/operations/acknowledge', { id: activeOperation.id, reason }); await reloadOperations();
          })}>Record outcome verification</Action>}
      </> : <><div className="console-meta"><span><i />{connectionLabel(settings, socket)}</span></div><p>Compilation, SQL, and batch output will appear here.</p></>}</div>}
    </section>
    <footer className="status"><span><i className={socket ? 'green' : ''} />{connectionLabel(settings, socket)}</span><span><Server size={12} />{server.toUpperCase()}</span>
      <span><GitPullRequest size={12} />{modified} modified</span>
      <span className="status-right"><Activity size={12} />{running} running</span>
      {current && <span>{(currentLocal?.encoding ?? current.preview.source?.encoding ?? 'Unknown').toUpperCase()} <span className="muted">{currentLocal?.lineEnding ?? current.preview.source?.lineEnding}</span></span>}
      <button onClick={() => setPalette(true)} title="Keyboard shortcuts"><Keyboard size={13} /></button>
    </footer>
    {palette && <div className="overlay" onClick={() => setPalette(false)}><section role="dialog" aria-modal="true" aria-label="Command palette" className="dialog palette" onClick={event => event.stopPropagation()}>
      <div className="palette-input"><Search size={16} /><input autoFocus placeholder="Search commands" value={paletteText} onChange={event => setPaletteText(event.target.value)} /><kbd>Esc</kbd></div>
      {views.filter(item => item.label.toLowerCase().includes(paletteText.toLowerCase())).map(({ id, label, icon: Icon }) => <button key={id} onClick={() => { setView(id); setPalette(false); setPaletteText(''); }}><Icon size={16} />{label}<ArrowRight size={14} /></button>)}
    </section></div>}
    {pushDialog && <div className="overlay"><form className="dialog" onSubmit={preparePush}><div className="dialog-title">{pushCompile ? 'Prepare push and compile' : 'Prepare source push'}<Action icon={X} title="Cancel" onClick={() => setPushDialog(false)} /></div>
      <p>{active}</p><label>Change description<input autoFocus value={description} onChange={event => setDescription(event.target.value)} required maxLength={500} /></label>
      <div className="dialog-actions"><button type="submit" className="action primary-action">Verify and review</button></div></form></div>}
    {review && <div className="overlay"><section role="dialog" aria-modal="true" aria-label={review.title} className="dialog review-dialog">
      <div className="dialog-title">{review.title}<Action icon={X} title="Cancel review" disabled={reviewBusy} onClick={() => setReview(null)} /></div>
      <p>{review.data.server?.toUpperCase()} · {review.data.target ?? review.data.path ?? active}</p>
      {review.data.description && <p>{review.data.description}</p>}
      {review.data.patch !== undefined && <dl>
        <dt>Local file</dt><dd className="mono">{review.data.localPath}</dd>
        <dt>Changes</dt><dd>{review.data.added ?? 0} added, {review.data.removed ?? 0} removed</dd>
        <dt>Encoding</dt><dd>{review.data.originalEncoding} → {review.data.proposedEncoding}</dd>
        <dt>Line endings</dt><dd>{review.data.originalLineEnding} → {review.data.proposedLineEnding}</dd>
        <dt>Verified</dt><dd>{review.data.checkedAt ? new Date(review.data.checkedAt).toLocaleString() : 'Pending'}</dd>
        <dt>Candidate SHA-256</dt><dd className="mono">{review.data.candidateHash}</dd>
      </dl>}
      {review.data.patch !== undefined && <pre>{review.data.patch || 'No text diff.'}</pre>}
      {review.data.reviews?.map((item, index) => <details key={item.path ?? index}>
        <summary>{index + 1}. {item.path} · {item.added ?? 0} added, {item.removed ?? 0} removed</summary>
        <p className="mono">{item.candidateHash}</p><pre>{item.patch || 'No text diff.'}</pre>
        {item.warnings?.map((warning, warningIndex) => <p className="warning" key={warningIndex}>Line {warning.line} · {warning.message}</p>)}
      </details>)}
      {review.data.details && <pre>{review.data.details}</pre>}
      {!!review.data.running?.length && <ul className="review-operations">{review.data.running.map((item, index) =>
        <li key={index}>{item.kind} · {item.state} · {item.target}</li>)}</ul>}
      {review.data.warnings?.map((warning, index) => <p key={index} className="warning">Line {warning.line} · {warning.message}</p>)}
      {review.data.phrase && <label>Type <code>{review.data.phrase}</code> to confirm<input autoFocus value={phrase} onChange={event => setPhrase(event.target.value)} /></label>}
      <div className="dialog-actions"><Action icon={ArrowLeft} disabled={reviewBusy} onClick={() => setReview(null)}>Cancel</Action><Action className="primary-action" disabled={reviewBusy || Boolean(review.data.phrase && phrase !== review.data.phrase)}
        onClick={() => void run(async () => { setReviewBusy(true); try { await review.confirm(phrase); setReview(previous => previous === review ? null : previous); } finally { setReviewBusy(false); } })}>{reviewBusy ? 'Confirming…' : 'Confirm operation'}</Action></div>
      {error && <div className="inline-note warning">{error}</div>}
    </section></div>}
    {merge && currentLocal && <div className="overlay"><section role="dialog" aria-modal="true" aria-label="Resolve working copy merge" className="dialog review-dialog">
      <div className="dialog-title">Review merge<Action icon={X} title="Close merge review" onClick={() => setMerge(null)} /></div>
      {merge.conflicts.length ? <p className="warning">{merge.conflicts.length} overlapping change(s). Edit the resolution before accepting the new baseline.</p>
        : <p>The changes merge cleanly. Review the result before accepting the new baseline.</p>}
      <textarea className="merge-editor" aria-label="Resolved source" value={merge.text} onChange={event => setMerge({ ...merge, text: event.target.value })} />
      <div className="dialog-actions"><Action onClick={() => setMerge(null)}>Cancel</Action><Action className="primary-action" onClick={() => void run(async () => {
        applyDetail(await api<FileDetail>('/workspace/rebase', { id: currentLocal.id, localHash: merge.localHash, remoteHash: merge.remoteHash, text: merge.text }));
        setMerge(null); await reloadWorkspace(); setNotice('Working copy and baseline updated locally.');
      })}>Accept local resolution</Action></div>
      {error && <div className="inline-note warning">{error}</div>}
    </section></div>}
  </div>;
}
