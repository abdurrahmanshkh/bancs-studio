import { describe, expect, it } from 'vitest';
import { decodeSource, encodeSource, mergeSource, previewTag, sourceDependencies, validateSource } from '../server/source.js';

describe('source encoding and formatting', () => {
  it('preserves BOMs, line endings, trailing whitespace and missing final newlines', () => {
    for (const encoding of ['utf8', 'utf16le', 'utf16be'] as const) {
      const input = '       DISPLAY "café".  \r\n           STOP RUN. ';
      const bytes = encodeSource(input, encoding, true);
      expect(decodeSource(bytes)).toEqual({ text: input, encoding, bom: true, lineEnding: 'CRLF', finalNewline: false });
      expect(encodeSource(input, encoding, true)).toEqual(bytes);
    }
  });

  it('rejects unknown or nonrepresentable text and permits deliberate Windows-1252 decoding', () => {
    expect(() => decodeSource(Buffer.from([0x41, 0xe9]))).toThrow(/encoding/i);
    expect(() => decodeSource(Buffer.from([0x41, 0, 0x42]), 'latin1')).toThrow(/encoding/i);
    expect(decodeSource(Buffer.from([0x80, 0x20, 0xe9]), 'windows1252').text).toBe('€ é');
    expect(encodeSource('€ é', 'windows1252')).toEqual(Buffer.from([0x80, 0x20, 0xe9]));
    expect(() => encodeSource('€', 'latin1')).toThrow();
    expect(() => encodeSource('\ud800', 'utf8')).toThrow();
  });

  it('allows the fixed-format identification area and warns about ambiguous columns', () => {
    const valid = '       DISPLAY X.'.padEnd(72, ' ') + 'ABCDEF01';
    expect(validateSource(valid, 'fixed')).toEqual([]);
    expect(validateSource(valid + 'Q', 'fixed')).toContainEqual(expect.objectContaining({ message: expect.stringContaining('80 columns') }));
    expect(validateSource('      Z\tDISPLAY X.', 'fixed')).toHaveLength(2);
    expect(validateSource('<<<<<<< CURRENT', 'free')[0].severity).toBe('error');
  });

  it('stamps only selected eligible changed lines and preserves position and record bytes', () => {
    const tag = 'DEV001';
    const kept = '       DISPLAY KEEP.   \r\n';
    const changed = '       DISPLAY NEW.'.padEnd(72, ' ') + 'ID000001\r\n';
    const comment = '      *A new comment\r\n';
    const preexisting = 'SEQ001 DISPLAY UPDATED.';
    const baseline = kept + '       DISPLAY OLD.\r\nSEQ001 DISPLAY OLD.';
    const result = previewTag(baseline, kept + changed + comment + preexisting, tag, [2, 3, 4]);
    expect(result).toEqual({ text: kept + tag + changed.slice(6) + comment + preexisting, tagged: [2], skipped: [3, 4] });
  });

  it('merges independent edits and preserves CRLF records while rejecting overlapping changes', () => {
    expect(mergeSource('a\r\nb\r\nc', 'a mine\r\nb\r\nc', 'a\r\nb\r\nc theirs'))
      .toEqual({ text: 'a mine\r\nb\r\nc theirs', conflicts: [] });
    expect(mergeSource('a\nb\nc\n', 'a\nb mine\nc\n', 'a\nb theirs\nc\n'))
      .toMatchObject({ text: null, conflicts: [{ line: 2 }] });
  });

  it('locates fixed-format symbols and embedded SQL references without treating COBOL INTO as a table', () => {
    const input = [
      '       PROGRAM-ID. SAMPLE.',
      '       MAIN-PARAGRAPH.',
      '           COPY FORM.',
      '           READ FILE INTO RECORD-DATA',
      '           EXEC SQL',
      '             SELECT ID FROM DEMO.ACCOUNTS',
      '           END-EXEC.',
    ].join('\n');
    expect(sourceDependencies(input, 'fixed')).toEqual([
      { kind: 'PROGRAM-ID', name: 'SAMPLE', line: 1 },
      { kind: 'PARAGRAPH', name: 'MAIN-PARAGRAPH', line: 2 },
      { kind: 'COPY', name: 'FORM', line: 3 },
      { kind: 'EXEC SQL', name: 'Embedded statement', line: 5 },
      { kind: 'TABLE', name: 'DEMO.ACCOUNTS', line: 6 },
    ]);
  });
});
