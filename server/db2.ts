import { AppError } from '../shared/contracts.js';

type Token = {
  kind: 'word' | 'identifier' | 'literal' | 'symbol';
  text: string;
  start: number;
  end: number;
  depth: number;
};

export type SqlStatement = { text: string; verb: string; classification: 'read' | 'mutation' };

function invalidSql(message: string): never {
  throw new AppError(message, 400, 'INVALID_SQL');
}

function scanSql(sql: string): Token[] {
  const tokens: Token[] = [];
  let offset = 0;
  let depth = 0;
  while (offset < sql.length) {
    const start = offset;
    const character = sql[offset++];
    if (/\s/u.test(character)) continue;
    if (character === '-' && sql[offset] === '-') {
      while (offset < sql.length && !/[\r\n]/u.test(sql[offset])) offset++;
      continue;
    }
    if (character === '/' && sql[offset] === '*') {
      offset++;
      const close = sql.indexOf('*/', offset);
      const nested = sql.indexOf('/*', offset);
      if (close < 0) invalidSql('Close the block comment before running SQL.');
      if (nested >= 0 && nested < close) invalidSql('Nested block comments are unavailable in reviewed SQL.');
      offset = close + 2;
      continue;
    }
    if (character === '"' || character === "'") {
      let closed = false;
      while (offset < sql.length) {
        if (sql[offset++] !== character) continue;
        if (sql[offset] === character) {
          offset++;
          continue;
        }
        closed = true;
        break;
      }
      if (!closed) invalidSql('Close every quoted string or identifier before running SQL.');
      tokens.push({ kind: character === '"' ? 'identifier' : 'literal', text: sql.slice(start, offset), start, end: offset, depth });
      continue;
    }
    if (/[\p{L}\p{N}_@$#]/u.test(character)) {
      while (offset < sql.length && /[\p{L}\p{N}_@$#]/u.test(sql[offset])) offset++;
      tokens.push({ kind: 'word', text: sql.slice(start, offset).toUpperCase(), start, end: offset, depth });
      continue;
    }
    if (character === ')') depth--;
    if (depth < 0) invalidSql('SQL has an unmatched closing parenthesis.');
    tokens.push({ kind: 'symbol', text: character, start, end: offset, depth });
    if (character === '(') depth++;
  }
  if (depth !== 0) invalidSql('SQL has an unmatched opening parenthesis.');
  return tokens;
}

export function unwrapDb2(input: string): string {
  const sql = input.trim();
  const prefix = /^db2[\t ]+/iu.exec(sql);
  if (!prefix) return sql;
  const quote = sql[prefix[0].length];
  if (quote !== '"' && quote !== "'") invalidSql('Paste SQL or a single quoted db2 command argument.');
  let result = '';
  for (let i = prefix[0].length + 1; i < sql.length; i++) {
    const character = sql[i];
    if (quote === '"' && character === '\\' && /["\\]/u.test(sql[i + 1] ?? '')) {
      result += sql[++i];
    } else if (character === quote) {
      if (sql.slice(i + 1).trim()) invalidSql('The db2 wrapper must contain one quoted argument.');
      return result.trim();
    } else {
      result += character;
    }
  }
  return invalidSql('The db2 wrapper has an unclosed quote.');
}

const mutationVerbs = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE', 'GRANT', 'REVOKE', 'CALL', 'COMMENT', 'RENAME']);
const readVerbs = new Set(['SELECT', 'VALUES', 'WITH']);
const clpVerbs = new Set(['CONNECT', 'TERMINATE', 'ATTACH', 'IMPORT', 'EXPORT', 'LOAD', 'COMMIT', 'ROLLBACK', 'BEGIN', 'SET']);

function splitParts(sql: string, tokens: Token[]): { text: string; tokens: Token[]; end: number }[] {
  const result: { text: string; tokens: Token[]; end: number }[] = [];
  let start = 0;
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.kind === 'symbol' && token.text === ';' && token.depth === 0) {
      if (current.length) result.push({ text: sql.slice(start, token.start).trim(), tokens: current, end: token.start });
      current = [];
      start = token.end;
    } else {
      current.push(token);
    }
  }
  if (current.length) result.push({ text: sql.slice(start).trim(), tokens: current, end: sql.length });
  return result;
}

export function sqlAtOffset(input: string, offset: number): string {
  if (/^\s*db2[\t ]+/iu.test(input) || input.length > 128_000) return input;
  try {
    const parts = splitParts(input, scanSql(input));
    return (parts.find(part => offset <= part.end) ?? parts.at(-1))?.text ?? input;
  } catch {
    return input;
  }
}

export function parseSql(input: string): SqlStatement[] {
  // eslint-disable-next-line no-control-regex
  if (input.length > 128_000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(input)) {
    invalidSql('SQL exceeds the input limit or contains unsupported control characters.');
  }
  const sql = unwrapDb2(input);
  const parts = splitParts(sql, scanSql(sql));
  if (!parts.length) invalidSql('Enter a SQL statement.');
  if (parts.length > 20) invalidSql('An approved script can contain up to 20 statements.');
  return parts.map(({ text, tokens }) => {
    const verb = tokens[0].kind === 'word' ? tokens[0].text : '';
    if (tokens.some(token => token.kind === 'symbol' && [';', '\\', '`'].includes(token.text))) {
      invalidSql('Compound statements and CLP control syntax are unavailable.');
    }
    if (mutationVerbs.has(verb)) {
      const unsupportedBody = tokens.some((token, index) => token.kind === 'word' && index > 0 && clpVerbs.has(token.text) && token.text !== 'SET');
      if (unsupportedBody) invalidSql('The mutating statement contains unsupported compound or connection syntax.');
      return { text, verb, classification: 'mutation' };
    }
    if (!readVerbs.has(verb)) invalidSql('Only recognised DB2 SQL statements can run. CLP commands are unavailable.');
    const sideEffect = tokens.some((token, index) => {
      if (token.kind !== 'word') return false;
      const next = tokens[index + 1];
      return mutationVerbs.has(token.text) || clpVerbs.has(token.text) || token.text === 'INTO' ||
        (token.text === 'NEXT' && next?.kind === 'word' && next.text === 'VALUE');
    });
    if (sideEffect) invalidSql('The query contains syntax with possible side effects and cannot be approved as read-only.');
    if (verb === 'WITH' && !tokens.some(token => token.depth === 0 && token.kind === 'word' && ['SELECT', 'VALUES'].includes(token.text))) {
      invalidSql('A supported WITH clause must end in a SELECT or VALUES query.');
    }
    return { text, verb, classification: 'read' };
  });
}

type ClpTable = { columns: string[]; rows: (string | null)[][]; rowCount: number | null };
export type ClpResult = {
  status: 'success' | 'noRows' | 'warning' | 'error' | 'systemError';
  tables: ClpTable[];
  messages: string[];
  sqlState: string | null;
  sqlCode: string | null;
  truncated: boolean;
  structured: boolean;
  note?: string;
  rowCount: number | null;
};

const records = /^\s*([\d,]+)\s+record\(s\)\s+selected\.?\s*$/iu;
const diagnostic = /^(?:SQL\d{3,5}[NWIC]\b|DB2\d{4,5}[EINW]\b)/iu;

function parseTable(lines: string[], separator: number, rowLimit: number): { table: ClpTable; limited: boolean; end: number } | undefined {
  const runs = [...lines[separator].matchAll(/-+/gu)].map(match => ({ start: match.index, end: match.index + match[0].length }));
  const heading = lines[separator - 1];
  const columns = runs.map(({ start, end }) => heading.slice(start, end).trim());
  if (!runs.length || columns.some(column => !column) || heading.slice(runs.at(-1)?.end).trim()) return undefined;
  const rows: ClpTable['rows'] = [];
  let count = 0;
  for (let cursor = separator + 1; cursor < lines.length; cursor++) {
    const line = lines[cursor];
    const footer = records.exec(line);
    if (footer) {
      const rowCount = Number(footer[1].replaceAll(',', ''));
      if (!Number.isSafeInteger(rowCount) || rowCount !== count) return undefined;
      return { table: { columns, rows, rowCount }, limited: count > rows.length, end: cursor };
    }
    if (line === '') continue;
    if (diagnostic.test(line.trim()) || line.slice(runs.at(-1)?.end).trim()) return undefined;
    if (runs.some(({ end }, index) => index + 1 < runs.length && line.slice(end, runs[index + 1].start).trim())) return undefined;
    count++;
    if (rows.length < rowLimit) {
      rows.push(runs.map(({ start, end }) => {
        const field = line.slice(start, end);
        if (field.trim() === '-') return null;
        if (/^[+-]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?$/u.test(field.trim())) return field.trim();
        return field.trimEnd();
      }));
    }
  }
  return undefined;
}

export function parseClp(stdout: string, stderr: string, exitCode: number, outputTruncated = false, rowLimit = 1000): ClpResult {
  const raw = `${stdout}\n${stderr}`;
  const messages = raw.split(/\r?\n/u).map(line => line.trim()).filter(line => diagnostic.test(line));
  const sqlCode = /\bSQLCODE\s*[=:]\s*([+-]?\d+)/iu.exec(raw)?.[1] ?? /\b(SQL\d{3,5}[NWIC])\b/iu.exec(raw)?.[1] ?? null;
  const sqlState = /\bSQLSTATE\s*[=:]\s*([\dA-Z]{5})\b/iu.exec(raw)?.[1]?.toUpperCase() ?? null;
  const status: ClpResult['status'] = exitCode < 0 || exitCode >= 8 ? 'systemError'
    : (exitCode & 4) || messages.some(message => /^SQL\d+N\b/iu.test(message)) ? 'error'
      : (exitCode & 2) || messages.some(message => /^SQL\d+W\b/iu.test(message)) ? 'warning'
        : (exitCode & 1) ? 'noRows' : 'success';
  const tables: ClpTable[] = [];
  let limited = false;
  const lines = stdout.split(/\r?\n/u);
  for (let line = 1; line < lines.length; line++) {
    if (!/^-{1,}(?: +-{1,})*\s*$/u.test(lines[line])) continue;
    const parsed = parseTable(lines, line, rowLimit);
    if (!parsed) continue;
    tables.push(parsed.table);
    limited ||= parsed.limited;
    line = parsed.end;
  }
  const structured = tables.length > 0 && !outputTruncated;
  const note = outputTruncated ? 'The output limit was reached. The raw output is incomplete.'
    : limited ? 'The grid shows the first rows up to the configured display limit.'
      : structured ? 'CLP fixed-width display data. Formatting can obscure original whitespace or NULL markers.'
        : 'A complete supported CLP table was unavailable. Inspect the raw output.';
  return {
    status, messages, sqlState, sqlCode, tables: outputTruncated ? [] : tables,
    rowCount: outputTruncated ? null : tables.length === 1 ? tables[0].rowCount : status === 'noRows' ? 0 : null,
    truncated: outputTruncated || limited, structured, note,
  };
}

type DdlColumn = { name: string; dataType: string; nullable: boolean; defaultValue?: string; length?: number; precision?: number; scale?: number };
export type DdlTable = { schema?: string; name: string; qualifiedName: string; columns: DdlColumn[]; constraints: string[]; definition: string };

function textFor(sql: string, tokens: Token[]): string {
  return tokens.length ? sql.slice(tokens[0].start, tokens[tokens.length - 1].end).trim() : '';
}

function identifier(token?: Token): boolean {
  return token?.kind === 'word' || token?.kind === 'identifier';
}

const columnClauses = new Set(['NOT', 'NULL', 'DEFAULT', 'WITH', 'PRIMARY', 'UNIQUE', 'REFERENCES', 'CHECK', 'GENERATED', 'CONSTRAINT']);
const tableConstraints = new Set(['PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'CONSTRAINT']);

function addDefinition(sql: string, table: DdlTable, entry: Token[]): boolean {
  if (entry[0]?.kind === 'word' && tableConstraints.has(entry[0].text)) {
    table.constraints.push(textFor(sql, entry));
    return true;
  }
  if (!identifier(entry[0]) || !identifier(entry[1])) return false;
  const tail = entry.slice(1);
  const clause = tail.findIndex(token => token.depth === 1 && token.kind === 'word' && columnClauses.has(token.text));
  const dataType = textFor(sql, clause < 0 ? tail : tail.slice(0, clause));
  const typeDimensions = /\(\s*(\d{1,5})(?:\s*,\s*(\d{1,5}))?\s*\)/u.exec(dataType);
  const clauses = clause < 0 ? [] : tail.slice(clause);
  const nullable = !clauses.some((token, index) => token.depth === 1 && token.kind === 'word' && token.text === 'NOT' && clauses[index + 1]?.text === 'NULL');
  const defaultIndex = clauses.findIndex(token => token.kind === 'word' && token.text === 'DEFAULT' && token.depth === 1);
  const afterDefault = defaultIndex < 0 ? [] : clauses.slice(defaultIndex + 1);
  const afterDefaultClause = afterDefault.findIndex((token, index) => index > 0 && token.depth === 1 && token.kind === 'word' && columnClauses.has(token.text));
  const defaultValue = textFor(sql, afterDefaultClause < 0 ? afterDefault : afterDefault.slice(0, afterDefaultClause));
  const name = textFor(sql, [entry[0]]);
  const numeric = /^(?:DEC|DECIMAL|NUMERIC|DECFLOAT)\b/iu.test(dataType);
  table.columns.push({ name, dataType, nullable, ...(defaultValue ? { defaultValue } : {}), ...(typeDimensions ? numeric
    ? { precision: Number(typeDimensions[1]), ...(typeDimensions[2] ? { scale: Number(typeDimensions[2]) } : {}) }
    : { length: Number(typeDimensions[1]) } : {}) });
  const constraintOffset = clauses.findIndex(token => token.kind === 'word' && (tableConstraints.has(token.text) || token.text === 'REFERENCES'));
  if (constraintOffset >= 0) table.constraints.push(`${name} ${textFor(sql, clauses.slice(constraintOffset))}`);
  return true;
}

export function parseDdl(raw: string): { tables: DdlTable[]; related: string[]; incomplete: boolean; templates: string[] } {
  const tables: DdlTable[] = [];
  const related: string[] = [];
  let incomplete = false;
  try {
    for (const { tokens, text } of splitParts(raw, scanSql(raw))) {
      if (tokens[0]?.text !== 'CREATE' || tokens[1]?.text !== 'TABLE') {
        if (['CREATE', 'COMMENT', 'ALTER', 'LABEL'].includes(tokens[0]?.text)) related.push(text);
        incomplete = true;
        continue;
      }
      const qualified = tokens[3]?.text === '.';
      const nameToken = tokens[qualified ? 4 : 2];
      const open = qualified ? 5 : 3;
      if (!identifier(nameToken) || !identifier(tokens[2]) || tokens[open]?.text !== '(') {
        incomplete = true;
        continue;
      }
      const name = textFor(raw, [nameToken]);
      const schema = qualified ? textFor(raw, [tokens[2]]) : undefined;
      const table: DdlTable = { name, schema, qualifiedName: schema ? `${schema}.${name}` : name, columns: [], constraints: [], definition: text };
      let start = open + 1;
      for (let index = start; index < tokens.length; index++) {
        const token = tokens[index];
        if ((token.text === ',' && token.depth === 1) || (token.text === ')' && token.depth === 0)) {
          if (!addDefinition(raw, table, tokens.slice(start, index))) incomplete = true;
          if (token.depth === 0) break;
          start = index + 1;
        }
      }
      tables.push(table);
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    incomplete = true;
  }
  return { tables, related, incomplete: incomplete || !tables.length, templates: tables.flatMap(table => [
    `SELECT * FROM ${table.qualifiedName} FETCH FIRST 100 ROWS ONLY`,
    ...(table.columns.length ? [`SELECT ${table.columns.map(column => column.name).join(', ')} FROM ${table.qualifiedName}`] : []),
    `SELECT COUNT(*) FROM ${table.qualifiedName}`,
  ]) };
}
