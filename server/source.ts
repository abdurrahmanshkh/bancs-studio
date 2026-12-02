import { createTwoFilesPatch, diffArrays, diffLines } from 'diff';
import iconv from 'iconv-lite';
import { AppError } from '../shared/contracts.js';

export type Encoding = 'utf8' | 'utf16le' | 'utf16be' | 'latin1' | 'windows1252';
export type LineEnding = 'LF' | 'CRLF' | 'CR' | 'mixed' | 'none';
export type SourceProfile = 'fixed' | 'extended' | 'free' | 'copybook' | 'pco' | 'sql' | 'cat' | 'card' | 'plain';

export interface SourceText {
  text: string;
  encoding: Encoding;
  bom: boolean;
  lineEnding: LineEnding;
  finalNewline: boolean;
}

const boms: Partial<Record<Encoding, Buffer>> = {
  utf8: Buffer.from([0xef, 0xbb, 0xbf]),
  utf16le: Buffer.from([0xff, 0xfe]),
  utf16be: Buffer.from([0xfe, 0xff]),
};
const lineRecords = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g;

function boundedComparison(...values: string[]): boolean {
  let characters = 0;
  let lines = 0;
  for (const text of values) {
    characters += text.length;
    if (characters > 4 * 1024 * 1024) return false;
    for (const _line of text.matchAll(/\r\n|\r|\n/g)) {
      lines += 1;
      if (lines > 60_000) return false;
    }
  }
  return true;
}

function invalidEncoding(message = 'This file is binary or its text encoding is unknown. Select a verified encoding to edit it.'): never {
  throw new AppError(message, 422, 'UNSUPPORTED_ENCODING');
}

export function describeSource(text: string) {
  let lineEnding: LineEnding = 'none';
  for (const [ending] of text.matchAll(/\r\n|\r|\n/g)) {
    const current = ending === '\r\n' ? 'CRLF' : ending === '\n' ? 'LF' : 'CR';
    if (lineEnding !== 'none' && lineEnding !== current) {
      lineEnding = 'mixed';
      break;
    }
    lineEnding = current;
  }
  return { lineEnding, finalNewline: /[\r\n]$/.test(text) };
}

export function decodeSource(bytes: Buffer, override?: Encoding): SourceText {
  const detected = (Object.keys(boms) as Encoding[]).find((name) => {
    const prefix = boms[name];
    return prefix && bytes.subarray(0, prefix.length).equals(prefix);
  });
  if (override && detected && override !== detected) invalidEncoding('The selected encoding conflicts with the file’s byte-order mark.');
  if (bytes.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0, 0])) ||
      bytes.subarray(0, 4).equals(Buffer.from([0, 0, 0xfe, 0xff]))) {
    invalidEncoding('UTF-32 source is unsupported.');
  }
  const encoding = detected ?? override ?? 'utf8';
  const body = bytes.subarray(detected ? boms[detected]?.length : 0);
  let text: string;
  try {
    if (encoding === 'latin1') text = body.toString('latin1');
    else if (encoding === 'windows1252') {
      text = iconv.decode(body, 'windows1252', { stripBOM: false });
      if (!iconv.encode(text, 'windows1252').equals(body)) invalidEncoding();
    }
    else {
      const label = { utf8: 'utf-8', utf16le: 'utf-16le', utf16be: 'utf-16be' }[encoding];
      text = new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(body);
    }
  } catch {
    invalidEncoding();
  }
  // A text source can contain tabs, line breaks, form feeds and carriage returns.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text)) invalidEncoding();
  return { text, encoding, bom: Boolean(detected), ...describeSource(text) };
}

export function encodeSource(text: string, encoding: Encoding, bom = false): Buffer {
  let body: Buffer;
  if (encoding === 'windows1252') {
    body = iconv.encode(text, 'windows1252');
  } else {
    body = Buffer.from(text, encoding === 'utf16be' ? 'utf16le' : encoding);
    if (encoding === 'utf16be') body.swap16();
  }
  const prefix = boms[encoding];
  const result = bom && prefix ? Buffer.concat([prefix, body]) : body;
  if (decodeSource(result, encoding).text !== text) invalidEncoding('The edited text cannot be encoded without data loss.');
  return result;
}

export function sourceProfile(path: string): SourceProfile {
  switch (path.split('.').at(-1)?.toLowerCase()) {
    case 'cob':
    case 'cbl': return 'fixed';
    case 'cpy': return 'copybook';
    case 'pco': return 'pco';
    case 'sql':
    case 'ddl': return 'sql';
    case 'cat': return 'cat';
    case 'card': return 'card';
    default: return 'plain';
  }
}

export function validateSource(text: string, profile: SourceProfile, baseline?: string) {
  const warnings: Array<{ line: number; message: string; severity: 'warning' | 'error' }> = [];
  const fixed = ['fixed', 'extended', 'copybook', 'pco'].includes(profile);
  const physicalWidth = profile === 'extended' ? 255 : 80;
  let lineNumber = 0;
  let mergeMarker = false;
  const warn = (line: number, message: string) => {
    if (warnings.length < 200) warnings.push({ line, message, severity: 'warning' });
  };
  for (const record of text.matchAll(lineRecords)) {
    lineNumber += 1;
    const line = record[0].replace(/[\r\n]+$/u, '');
    if (!mergeMarker && /^[ \t]*(?:<{7}|={7}|>{7})(?:\s|$)/u.test(line)) {
      warnings.unshift({ line: lineNumber, message: 'Unresolved merge marker.', severity: 'error' });
      mergeMarker = true;
    }
    if (!fixed || warnings.length >= 200) continue;
    if (line.includes('\t')) warn(lineNumber, 'A tab makes fixed-format columns ambiguous.');
    if (/[^\x20-\x7e\t]/u.test(line)) warn(lineNumber, 'Non-ASCII characters may occupy different byte and character columns.');
    if (line.length > physicalWidth) warn(lineNumber, `The line exceeds the configured physical width of ${physicalWidth} columns.`);
    if (line.length >= 7 && !' */-Dd'.includes(line[6])) warn(lineNumber, 'Unexpected fixed-format indicator in column 7.');
  }
  if (baseline !== undefined) {
    const before = describeSource(baseline);
    const after = describeSource(text);
    if (before.finalNewline !== after.finalNewline) warn(Math.max(1, lineNumber), 'The final-newline convention changed.');
    if (before.lineEnding !== after.lineEnding) warn(1, `Line endings changed from ${before.lineEnding} to ${after.lineEnding}.`);
    if (fixed && warnings.length < 200 && before.lineEnding === after.lineEnding && boundedComparison(baseline, text)) {
      const base = records(baseline);
      let shift = 0;
      for (const change of hunks(base, records(text)) ?? []) {
        if (change.end - change.start === change.lines.length) {
          change.lines.forEach((after, offset) => {
            const prior = base[change.start + offset].replace(/[\r\n]+$/u, '');
            const current = after.replace(/[\r\n]+$/u, '');
            const line = change.start + shift + offset + 1;
            if (prior.slice(0, 6) !== current.slice(0, 6) ||
                (profile !== 'extended' && prior.slice(72, 80) !== current.slice(72, 80))) {
              warn(line, 'Protected sequence or identification columns changed.');
            }
            if ((prior.match(/ +$/u)?.[0].length ?? 0) !== (current.match(/ +$/u)?.[0].length ?? 0)) {
              warn(line, 'Trailing spaces changed.');
            }
          });
        }
        shift += change.lines.length - (change.end - change.start);
      }
    }
  }
  return warnings;
}

export function textDiff(before: string, after: string, path: string) {
  if (!boundedComparison(before, after)) return { added: null, removed: null, patch: '' };
  const left = before.replace(/\r\n|\r/g, '\n');
  const right = after.replace(/\r\n|\r/g, '\n');
  let added = 0;
  let removed = 0;
  const differences = diffLines(left, right, { timeout: 1_500 });
  if (!differences) return { added: null, removed: null, patch: '' };
  for (const change of differences) {
    if (change.added) added += change.count;
    if (change.removed) removed += change.count;
  }
  const patch = createTwoFilesPatch(path, path, left, right, 'before', 'after', { timeout: 1_500 });
  return patch === undefined ? { added: null, removed: null, patch: '' } : { added, removed, patch };
}

function records(text: string): string[] {
  return text.match(lineRecords) ?? [];
}

type Hunk = { start: number; end: number; lines: string[] };

function hunks(before: string[], after: string[]): Hunk[] | undefined {
  const changes = diffArrays(before, after, { timeout: 1_500 });
  if (!changes) return;
  const result: Hunk[] = [];
  let cursor = 0;
  let current: Hunk | undefined;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      current = undefined;
      cursor += change.count;
      continue;
    }
    if (!current) {
      current = { start: cursor, end: cursor, lines: [] };
      result.push(current);
    }
    if (change.added) current.lines.push(...change.value);
    if (change.removed) {
      cursor += change.count;
      current.end = cursor;
    }
  }
  return result;
}

export function mergeSource(baseline: string, local: string, remote: string) {
  if (local === remote) return { text: local, conflicts: [] };
  if (!boundedComparison(baseline, local, remote)) return { text: null, conflicts: [{ line: 1, message: 'These versions exceed the automatic merge limit.' }] };
  const base = records(baseline);
  const mine = hunks(base, records(local));
  const theirs = hunks(base, records(remote));
  if (!mine || !theirs) return { text: null, conflicts: [{ line: 1, message: 'Merge diff exceeded the comparison limit.' }] };
  const combined = [...mine, ...theirs].sort((a, b) => a.start - b.start || a.end - b.end);
  const accepted: Hunk[] = [];
  for (const hunk of combined) {
    const prior = accepted.at(-1);
    if (prior && prior.start === hunk.start && prior.end === hunk.end && prior.lines.join('') === hunk.lines.join('')) continue;
    if (prior && (prior.end > hunk.start || prior.start === hunk.start)) {
      return { text: null, conflicts: [{ line: hunk.start + 1, message: 'Both versions change this area.' }] };
    }
    accepted.push(hunk);
  }
  let cursor = 0;
  const merged: string[] = [];
  for (const hunk of accepted) {
    merged.push(base.slice(cursor, hunk.start).join(''), hunk.lines.join(''));
    cursor = hunk.end;
  }
  merged.push(base.slice(cursor).join(''));
  return { text: merged.join(''), conflicts: [] };
}

export function previewTag(baseline: string, local: string, tag: string, selected?: number[]) {
  if (!/^[A-Za-z0-9]{6}$/.test(tag)) throw new AppError('Developer tag must contain six ASCII letters or digits.');
  if (!boundedComparison(baseline, local)) throw new AppError('These versions exceed the developer tag comparison limit.');
  const lines = records(local);
  const changed = diffArrays(records(baseline), lines, { timeout: 1_500 });
  if (!changed) throw new AppError('Developer tag preview exceeded the comparison limit.');
  let offset = 0;
  const tagged: number[] = [];
  const skipped: number[] = [];
  const selection = selected ? new Set(selected) : undefined;
  for (const chunk of changed) {
    if (chunk.removed) continue;
    if (chunk.added) {
      for (let index = offset; index < offset + chunk.count; index++) {
        if (selection && !selection.has(index + 1)) continue;
        const line = lines[index];
        if (!/^ {7}[^\r\n\t]/u.test(line) || !line.trim() || line.includes('\t')) {
          skipped.push(index + 1);
          continue;
        }
        lines[index] = tag + line.slice(6);
        tagged.push(index + 1);
      }
    }
    offset += chunk.count;
  }
  return { text: lines.join(''), tagged, skipped };
}

export function sourceDependencies(text: string, profile?: SourceProfile) {
  const dependencies = new Map<string, { kind: string; name: string; line: number }>();
  const paragraphReserved = new Set(['CONTINUE', 'GOBACK', 'EXIT', 'END-IF', 'END-EVALUATE', 'END-PERFORM', 'END-READ', 'END-EXEC']);
  const add = (kind: string, name: string, line: number) => {
    const key = `${kind}:${name}`;
    if (dependencies.size < 400 && !dependencies.has(key)) dependencies.set(key, { kind, name, line });
  };
  let embeddedSql = false;
  let nextProgramId = false;
  let number = 0;
  for (const record of text.matchAll(lineRecords)) {
    number += 1;
    const line = record[0].replace(/[\r\n]+$/u, '');
    if (/^\s*(?:\*>|--)/u.test(line) || (profile !== 'sql' && /^.{6}[*/]/u.test(line))) continue;
    for (const match of line.matchAll(/\b(PROGRAM-ID\s*\.|COPY|CALL|INCLUDE)\s*["']?([A-Z][A-Z0-9_-]*(?:\.[A-Z][A-Z0-9_-]*)?)/gi)) {
      const kind = /^PROGRAM-ID/iu.test(match[1]) ? 'PROGRAM-ID' : match[1].toUpperCase();
      add(kind, match[2].toUpperCase(), number);
    }
    if (nextProgramId) {
      const identifier = line.match(/^\s*([A-Z][A-Z0-9_-]*)\s*\./iu)?.[1];
      if (identifier) add('PROGRAM-ID', identifier.toUpperCase(), number);
      if (line.trim()) nextProgramId = false;
    }
    if (/\bPROGRAM-ID\s*\.\s*$/iu.test(line)) nextProgramId = true;
    if (/\bEXEC\s+SQL\b/iu.test(line)) {
      embeddedSql = true;
      add('EXEC SQL', 'Embedded statement', number);
    }
    if (embeddedSql || profile === 'sql') {
      for (const match of line.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+([A-Z][A-Z0-9_-]*(?:\.[A-Z][A-Z0-9_-]*)?)/gi)) {
        add('TABLE', match[1].toUpperCase(), number);
      }
    } else if (profile && ['fixed', 'extended', 'copybook', 'pco', 'free'].includes(profile)) {
      const paragraph = line.match(/^.{6}[ ] {0,3}([A-Z][A-Z0-9_-]*)\.[ ]*$/iu)?.[1]?.toUpperCase();
      if (paragraph && !paragraphReserved.has(paragraph) && !/\bPROGRAM-ID\s*\./iu.test(line)) add('PARAGRAPH', paragraph, number);
    }
    if (/\bEND-EXEC\b/iu.test(line)) embeddedSql = false;
    if (dependencies.size >= 400) break;
  }
  return [...dependencies.values()];
}
