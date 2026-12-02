import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution.js';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';

globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };
monaco.languages.register({ id: 'cobol' });
monaco.languages.setMonarchTokensProvider('cobol', {
  ignoreCase: true,
  keywords: ['IDENTIFICATION', 'ENVIRONMENT', 'DATA', 'PROCEDURE', 'WORKING-STORAGE', 'DIVISION', 'SECTION',
    'PROGRAM-ID', 'MOVE', 'DISPLAY', 'STOP', 'RUN', 'COPY', 'PIC', 'VALUE', 'PERFORM', 'IF', 'ELSE', 'END-IF',
    'EXEC', 'SQL', 'END-EXEC', 'GOBACK', 'TO', 'END-PERFORM', 'USING', 'CALL', 'WHEN', 'EVALUATE', 'END-EVALUATE'],
  tokenizer: { root: [
    [/^.{6}\*.*/, 'comment'], [/\*>.*/, 'comment'],
    [/"(?:[^"]|"")*"|'(?:[^']|'')*'/, 'string'],
    [/\b\d+(?:\.\d+)?\b/, 'number'],
    [/[a-zA-Z][\w-]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
  ] },
});
monaco.editor.defineTheme('bancs', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'keyword', foreground: '79B7F0' }, { token: 'string', foreground: 'A9DBA0' },
    { token: 'comment', foreground: '6E829D' }, { token: 'number', foreground: 'E7BA83' },
  ],
  colors: {
    'editor.background': '#0B111D', 'editor.foreground': '#CBD6E6', 'editorLineNumber.foreground': '#51657F',
    'editorLineNumber.activeForeground': '#A9BCD0', 'editor.lineHighlightBackground': '#111E2E',
    'editor.selectionBackground': '#1C3C53', 'editorCursor.foreground': '#41D3CB',
    'editorGutter.background': '#0B111D', 'editorIndentGuide.background1': '#1B283C', 'editorMinimap.background': '#0B111D',
  },
});

const common: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: 'bancs', automaticLayout: true, fontFamily: 'Cascadia Code, Consolas, monospace', fontSize: 13, lineHeight: 23,
  padding: { top: 12 }, scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9 },
  minimap: { enabled: false }, scrollBeyondLastLine: false, overviewRulerLanes: 0, tabSize: 4,
  fontLigatures: false, renderWhitespace: 'selection', folding: false, glyphMargin: false, wordWrap: 'off', editContext: false,
};

type Props = { value: string; language: string; readOnly?: boolean; original?: string; line?: number; onChange?: (value: string) => void;
  onSelection?: (text: string, offset: number) => void; suggestions?: string[] };

const modelSuggestions = new WeakMap<monaco.editor.ITextModel, string[]>();
monaco.languages.registerCompletionItemProvider('sql', {
  provideCompletionItems(model, position) {
    const word = model.getWordUntilPosition(position);
    const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
    const previous = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
    const qualifier = /([A-Z_][A-Z0-9_]*)\.$/iu.exec(previous)?.[1]?.toUpperCase();
    const prefix = word.word.toUpperCase();
    const vocabulary = (modelSuggestions.get(model) ?? []).map(label => qualifier && label.toUpperCase().startsWith(`${qualifier}.`) ? label.slice(qualifier.length + 1) : label);
    const suggestions = [...new Set(vocabulary)].filter(label => label.toUpperCase().startsWith(prefix)).slice(0, 100);
    return { suggestions: suggestions.map(label => ({ label, insertText: label, kind: monaco.languages.CompletionItemKind.Field, range })) };
  },
});

export default function Editor({ value, language, readOnly, original, line, onChange, onSelection, suggestions }: Props) {
  const element = useRef<HTMLDivElement>(null);
  const instance = useRef<monaco.editor.IStandaloneCodeEditor | monaco.editor.IStandaloneDiffEditor | null>(null);
  const liveChange = useRef(onChange);
  liveChange.current = onChange;
  const liveSelection = useRef(onSelection);
  liveSelection.current = onSelection;
  const initial = useRef({ value, original, line, readOnly, language });
  initial.current = { value, original, line, readOnly, language };
  const split = original !== undefined;
  useEffect(() => {
    if (!element.current) return;
    const captured = initial.current;
    const model = monaco.editor.createModel(captured.value, captured.language);
    const originalModel = split ? monaco.editor.createModel(captured.original ?? '', captured.language) : undefined;
    const editor = originalModel ? monaco.editor.createDiffEditor(element.current, {
      ...common, readOnly: true, renderSideBySide: true, ignoreTrimWhitespace: false, diffWordWrap: 'off',
    }) : monaco.editor.create(element.current, {
      ...common, model, readOnly: captured.readOnly, rulers: captured.language === 'cobol' ? [72] : [],
    });
    instance.current = editor;
    if (originalModel) (editor as monaco.editor.IStandaloneDiffEditor).setModel({ original: originalModel, modified: model });
    const subscription = model.onDidChangeContent(() => {
      if (model.getValue() !== initial.current.value) liveChange.current?.(model.getValue());
    });
    const selection = split ? undefined : (editor as monaco.editor.IStandaloneCodeEditor).onDidChangeCursorSelection(event => {
      const position = event.selection.getPosition();
      liveSelection.current?.(model.getValueInRange(event.selection), model.getOffsetAt(position));
    });
    return () => { selection?.dispose(); subscription.dispose(); editor.dispose(); originalModel?.dispose(); model.dispose(); instance.current = null; };
  }, [split, language, readOnly]);
  useEffect(() => {
    const editor = instance.current;
    if (!editor) return;
    const model = split ? (editor as monaco.editor.IStandaloneDiffEditor).getModifiedEditor().getModel()
      : (editor as monaco.editor.IStandaloneCodeEditor).getModel();
    if (model && model.getValue() !== value) model.setValue(value);
    if (split) {
      const left = (editor as monaco.editor.IStandaloneDiffEditor).getOriginalEditor().getModel();
      if (left && left.getValue() !== original) left.setValue(original ?? '');
    }
  }, [value, original, split]);
  useEffect(() => {
    if (!line || split) return;
    const editor = instance.current as monaco.editor.IStandaloneCodeEditor | null;
    if (!editor?.getModel()) return;
    editor.setPosition({ lineNumber: Math.min(line, editor.getModel()!.getLineCount()), column: 1 });
    editor.revealLineInCenter(line);
  }, [line, split, language, readOnly]);
  useEffect(() => {
    const model = !split && (instance.current as monaco.editor.IStandaloneCodeEditor | null)?.getModel();
    if (model) modelSuggestions.set(model, suggestions ?? []);
  }, [suggestions, split, language, readOnly]);
  return <div className="monaco-host" ref={element} aria-label={split ? 'Source comparison' : 'Source editor'} />;
}
