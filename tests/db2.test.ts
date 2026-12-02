import { describe, expect, it } from 'vitest';
import { parseClp, parseDdl, parseSql, sqlAtOffset, unwrapDb2 } from '../server/db2.js';

describe('DB2 SQL input', () => {
  it('extracts one quoted DB2 argument without treating its contents as shell code', () => {
    expect(unwrapDb2(String.raw`db2 "SELECT \"ROW\" FROM T"`)).toBe('SELECT "ROW" FROM T');
    expect(() => parseSql('db2 "SELECT 1 FROM T"; whoami')).toThrow(/one quoted argument/u);
    expect(() => parseSql('db2 -x "SELECT 1 FROM T"')).toThrow(/single quoted/u);
  });

  it('splits a script around semicolons in comments, quoted identifiers and literals', () => {
    expect(parseSql('/* ; */ WITH X AS (VALUES \'a; it\'\'s\') SELECT * FROM X; -- ;\nSELECT "A;B" FROM SAMPLE')).toEqual([
      { text: "/* ; */ WITH X AS (VALUES 'a; it''s') SELECT * FROM X", classification: 'read', verb: 'WITH' },
      { text: '-- ;\nSELECT "A;B" FROM SAMPLE', classification: 'read', verb: 'SELECT' },
    ]);
    expect(parseSql('UPDATE SAMPLE SET ID = 5 WHERE ID = 4')[0].classification).toBe('mutation');
  });

  it('identifies the statement at the editor cursor without splitting quoted values', () => {
    const sql = "SELECT ';' FROM FIRST;\nSELECT * FROM SECOND;";
    expect(sqlAtOffset(sql, 9)).toBe("SELECT ';' FROM FIRST");
    expect(sqlAtOffset(sql, sql.indexOf('SECOND'))).toBe('SELECT * FROM SECOND');
    const wrapper = 'db2 "SELECT * FROM SAMPLE"';
    expect(sqlAtOffset(wrapper, 15)).toBe(wrapper);
  });

  it('rejects ambiguity, shell syntax and data-changing expressions inside reads', () => {
    for (const sql of [
      'SELECT * FROM FINAL TABLE (INSERT INTO T VALUES 1)', 'SELECT NEXT VALUE FOR SEQ FROM T',
      'SELECT C INTO TARGET FROM T', 'SELECT * FROM T FOR UPDATE', 'CONNECT TO PROD',
      'SELECT (VALUES 1; VALUES 2) FROM T', 'BEGIN ATOMIC DELETE FROM T; END', 'SELECT /* /* */ */ ID FROM T',
      "SELECT 'unfinished", 'WITH X AS (VALUES 1) DELETE FROM T',
    ]) expect(() => parseSql(sql), sql).toThrow();
  });
});

describe('DB2 CLP output', () => {
  const sample = [
    'ID          ID        BALANCE',
    '----------  --------  -------------------',
    '         1                     12345.6700',
    '         2  -         9999999999999999.99',
    '',
    '  2 record(s) selected.',
  ].join('\n');

  it('handles duplicate headings, blank values, null indicators and large numeric strings', () => {
    const parsed = parseClp(sample, '', 0);
    expect(parsed).toMatchObject({ status: 'success', rowCount: 2, structured: true, tables: [{ columns: ['ID', 'ID', 'BALANCE'], rows: [
      ['1', '', '12345.6700'], ['2', null, '9999999999999999.99'],
    ] }] });
  });

  it('handles multiple results, no data, warnings, errors and unstructured output', () => {
    const zero = 'ID\n---\n\n  0 record(s) selected.\n';
    expect(parseClp(zero, '', 1)).toMatchObject({ structured: true, status: 'noRows', rowCount: 0 });
    expect(parseClp(`${sample}\n\n${zero}`, 'SQL0445W  Value truncated. SQLSTATE=01004', 2)).toMatchObject({ status: 'warning', sqlState: '01004', rowCount: null, tables: [{ rowCount: 2 }, { rowCount: 0 }] });
    expect(parseClp('', 'SQL0104N  SQLCODE=-104 SQLSTATE=42601', 4)).toMatchObject({ status: 'error', sqlState: '42601', sqlCode: '-104', structured: false });
    expect(parseClp('localized header and data', '', 8)).toMatchObject({ status: 'systemError', structured: false });
    expect(parseClp(sample.replace('2 record(s)', '3 record(s)'), '', 0)).toMatchObject({ structured: false, rowCount: null });
  });

  it('reports row limits and never presents a partial transport as a full structured result', () => {
    const capped = parseClp(sample, '', 0, false, 1);
    expect(capped).toMatchObject({ truncated: true, structured: true, rowCount: 2 });
    expect(capped.tables[0].rows).toHaveLength(1);
    expect(parseClp(sample, '', 0, true)).toMatchObject({ truncated: true, structured: false, tables: [], rowCount: null });
  });
});

describe('DB2 DDL inspection', () => {
  it('extracts qualified names, type dimensions, nullability, defaults, constraints and related statements', () => {
    const ddl = `CREATE TABLE "APP".CUSTOMER (
      CUSTOMER_ID BIGINT NOT NULL,
      "NAME" VARCHAR(40) DEFAULT 'A,B',
      RATE DECIMAL(18, 4),
      CONSTRAINT ACCOUNT_PK PRIMARY KEY (CUSTOMER_ID)
    ); CREATE INDEX IX ON "APP".CUSTOMER ("NAME"); COMMENT ON TABLE "APP".CUSTOMER IS 'comment';`;
    const result = parseDdl(ddl);
    expect(result.tables[0]).toMatchObject({ qualifiedName: '"APP".CUSTOMER', columns: [
      { name: 'CUSTOMER_ID', nullable: false, dataType: 'BIGINT' },
      { name: '"NAME"', nullable: true, dataType: 'VARCHAR(40)', length: 40, defaultValue: "'A,B'" },
      { name: 'RATE', dataType: 'DECIMAL(18, 4)', precision: 18, scale: 4 },
    ], constraints: ['CONSTRAINT ACCOUNT_PK PRIMARY KEY (CUSTOMER_ID)'] });
    expect(result.related).toHaveLength(2);
    expect(result.templates[2]).toBe('SELECT COUNT(*) FROM "APP".CUSTOMER');
    expect(parseDdl('CREATE TABLE BROKEN (')).toMatchObject({ incomplete: true, tables: [] });
  });
});
