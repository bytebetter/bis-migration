import test from 'node:test';
import assert from 'node:assert/strict';
import { collectGroupTables, resolveTables, orderByFk, diffRows, orderSelfFk, prepareTable, buildStatements, targetKey, DEFAULTS } from '../scripts/master-data-sync.mjs';

const collections = [
  { collection: 'Master_Data', group: null },
  { collection: 'Sub', group: 'Master_Data' },
  { collection: 'a', group: 'Sub' },
  { collection: 'b', group: 'Master_Data' },
  { collection: 'b_children', group: 'b' },
  { collection: 'other', group: null },
];

test('collectGroupTables ไล่ลูกทุกชั้น รวม table ที่เป็น group เอง', () => {
  assert.deepEqual(collectGroupTables(collections, 'Master_Data'), ['Sub', 'a', 'b', 'b_children']);
});

test('resolveTables: group + include - exclude และเลือกด้วย glob', () => {
  const md = { ...DEFAULTS.masterData, include: ['j_*'], exclude: ['b_children'] };
  const sourceTables = ['a', 'b', 'b_children', 'j_1', 'other'];
  const r = resolveTables({ md, collections, sourceTables, fromConfig: false, requested: [] });
  assert.deepEqual(r.names, ['a', 'b', 'j_1']);
  assert.deepEqual(resolveTables({ md, collections, sourceTables, fromConfig: false, requested: ['j_*', 'a'] }).names, ['a', 'j_1']);
  assert.throws(() => resolveTables({ md, collections, sourceTables, fromConfig: false, requested: ['other'] }), /ไม่อยู่ในรายการ/);
  assert.throws(() => resolveTables({ md: { ...md, group: 'Nope' }, collections, sourceTables, fromConfig: false, requested: [] }), /ไม่พบ collection group/);
});

test('DEFAULTS.include มี place และ resolveTables ดึง place ที่อยู่นอก Master_Data', () => {
  assert.ok(DEFAULTS.masterData.include.includes('place'));
  const cols = [
    { collection: 'Master_Data', group: null },
    { collection: 'locations', group: 'Master_Data' },
    { collection: 'Center_Income', group: null },
    { collection: 'place', group: 'Center_Income' },
  ];
  const sourceTables = ['locations', 'place', 'bx_options_bx_options', 'tab_exam_option_tab_exam_option'];
  const r = resolveTables({ md: DEFAULTS.masterData, collections: cols, sourceTables, fromConfig: false, requested: [] });
  assert.deepEqual(r.names, ['bx_options_bx_options', 'locations', 'place', 'tab_exam_option_tab_exam_option']);
  assert.deepEqual(resolveTables({ md: DEFAULTS.masterData, collections: cols, sourceTables, fromConfig: false, requested: ['place'] }).names, ['place']);
});

test('resolveTables: --tables-from-config', () => {
  const md = { ...DEFAULTS.masterData, tables: ['x', 'y', 'settings'] };
  const r = resolveTables({ md, collections: [], sourceTables: ['x', 'y', 'settings'], fromConfig: true, requested: [] });
  assert.deepEqual(r.names, ['x', 'y']);
  assert.throws(() => resolveTables({ md: { ...md, tables: [] }, collections: [], sourceTables: [], fromConfig: true, requested: [] }), /ว่าง/);
});

test('orderByFk: table ที่ถูกอ้างถึงมาก่อน, self-FK ไม่นับ, วนกัน = error', () => {
  const fks = [
    { table: 'item', refTable: 'cat' },
    { table: 'cat', refTable: 'cat' },
    { table: 'junction', refTable: 'item' },
  ];
  assert.deepEqual(orderByFk(['junction', 'item', 'cat'], fks), ['cat', 'item', 'junction']);
  assert.throws(() => orderByFk(['a', 'b'], [{ table: 'a', refTable: 'b' }, { table: 'b', refTable: 'a' }]), /FK วน/);
});

test('diffRows: insert / update / only-in-dest / same ตาม PK', () => {
  const src = [{ id: '1', n: 'a' }, { id: '2', n: 'B' }, { id: '3', n: 'c' }];
  const dst = [{ id: '1', n: 'a' }, { id: '2', n: 'b' }, { id: '9', n: 'z' }];
  const d = diffRows(['id'], ['id', 'n'], src, dst);
  assert.equal(d.same, 1);
  assert.deepEqual(d.insert.map((r) => r.id), ['3']);
  assert.deepEqual(d.update.map((u) => [u.row.id, u.changes]), [['2', [{ col: 'n', from: 'b', to: 'B' }]]]);
  assert.deepEqual(d.onlyDest.map((r) => r.id), ['9']);
});

test('diffRows: PK หลายคอลัมน์ และ NULL', () => {
  const d = diffRows(['a', 'b'], ['a', 'b', 'v'], [{ a: '1', b: '1', v: null }, { a: '1', b: '2', v: 'x' }], [{ a: '1', b: '1', v: null }, { a: '1', b: '2', v: null }]);
  assert.equal(d.same, 1);
  assert.equal(d.update.length, 1);
});

test('orderSelfFk: แม่ก่อนลูก, ที่วนกันไป deferred', () => {
  const fk = [{ name: 'f', cols: ['parent'], refCols: ['id'] }];
  const rows = [{ id: '5', parent: '6' }, { id: '6', parent: '1' }, { id: '7', parent: '8' }, { id: '8', parent: '7' }];
  const r = orderSelfFk(['id'], fk, rows, [{ id: '1', parent: null }]);
  assert.deepEqual(r.ordered.map((x) => x.id), ['6', '5']);
  assert.deepEqual(r.deferred.map((x) => x.id), ['7', '8']);
});

const col = (name, o = {}) => ({ name, type: 'text', nullable: true, hasDefault: false, generated: false, identityAlways: false, ...o });
const cat = (table, columns, fks = [], pk = ['id']) => ({ table, columns, pk, fks });

test('prepareTable: ข้ามคอลัมน์ที่ dest ไม่มี, ไม่ copy FK ไป directus_*, ไม่เทียบ audit', () => {
  const src = cat('t', [col('id', { type: 'integer' }), col('name'), col('policy_code'), col('user_created'), col('date_updated')]);
  const dst = cat('t', [col('id', { type: 'integer' }), col('name'), col('user_created'), col('date_updated')], [{ table: 't', name: 'x', cols: ['user_created'], refTable: 'directus_users', refCols: ['id'] }]);
  const p = prepareTable('t', src, dst, DEFAULTS.masterData);
  assert.deepEqual(p.common, ['id', 'name', 'user_created', 'date_updated']);
  assert.deepEqual(p.compareCols, ['id', 'name']);
  assert.deepEqual(p.insertCols, ['id', 'name', 'date_updated']);
  assert.ok(p.warnings.includes('skipped column t.policy_code not in dest'));
});

test('prepareTable: ไม่มีใน dest / PK ไม่ตรง = skip', () => {
  const src = cat('t', [col('id')]);
  assert.match(prepareTable('t', src, null, DEFAULTS.masterData).skip, /ไม่มี table/);
  assert.match(prepareTable('t', src, cat('t', [col('id'), col('k')], [], ['k']), DEFAULTS.masterData).skip, /primary key ไม่ตรง/);
});

test('buildStatements: insert / update / setval และ escape เครื่องหมาย quote', () => {
  const c = cat('t', [col('id', { type: 'integer' }), col('name')]);
  const prep = prepareTable('t', c, c, DEFAULTS.masterData);
  const diff = diffRows(['id'], prep.compareCols, [{ id: '1', name: "o'k" }, { id: '2', name: 'new' }], [{ id: '1', name: 'old' }]);
  const stmts = buildStatements({ schema: 'public', cat: c, prep, diff, selfFks: [], dstRows: [{ id: '1', name: 'old' }], seq: { col: 'id', name: 'public.t_id_seq', current: 1n }, insertOnly: false });
  assert.deepEqual(stmts, [
    `INSERT INTO "public"."t" ("id", "name") VALUES\n  ('2', 'new');`,
    `UPDATE "public"."t" SET "name" = 'o''k' WHERE "id" = '1';`,
    `SELECT setval('public.t_id_seq', 2, true);`,
  ]);
  const only = buildStatements({ schema: 'public', cat: c, prep, diff, selfFks: [], dstRows: [], seq: null, insertOnly: true });
  assert.equal(only.length, 1);
});

test('targetKey: localhost เท่ากับ 127.0.0.1 และแยก schema', () => {
  const a = { databaseUrl: 'postgresql://u:p@localhost:5432/db', schema: 'public' };
  assert.equal(targetKey(a), targetKey({ databaseUrl: 'postgresql://u:p@127.0.0.1:5432/db', schema: 'public' }));
  assert.notEqual(targetKey(a), targetKey({ ...a, schema: 'other' }));
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sortRowsByPk, catalogForSnapshot, writeSnapshot, readSnapshot } from '../scripts/master-data-sync.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mds-snap-'));
const mkCat = (table) => ({
  table,
  columns: [
    { name: 'id', type: 'integer', nullable: false, hasDefault: true, generated: false, identityAlways: false },
    { name: 'name', type: 'text', nullable: true, hasDefault: false, generated: false, identityAlways: false },
  ],
  pk: ['id'],
  fks: [{ table, name: `${table}_user_created_fkey`, cols: ['user_created'], refSchema: 'bis_dev', refTable: 'directus_users', refCols: ['id'] }],
  hasSerial: true,
});

test('sortRowsByPk: ตัวเลขเรียงตามค่า (ไม่ใช่ตัวอักษร) และ bigint ไม่เสียความละเอียด', () => {
  const rows = [{ id: '10' }, { id: '2' }, { id: '9007199254740993' }, { id: '9007199254740992' }, { id: '-1' }];
  assert.deepEqual(sortRowsByPk(['id'], rows).map((r) => r.id), ['-1', '2', '10', '9007199254740992', '9007199254740993']);
  assert.deepEqual(sortRowsByPk(['a', 'b'], [{ a: 'x', b: '2' }, { a: 'x', b: '10' }, { a: 'w', b: '1' }]).map((r) => r.a + r.b), ['w1', 'x2', 'x10']);
});

test('catalogForSnapshot: ตัด schema ออก', () => {
  const c = catalogForSnapshot(mkCat('t'));
  assert.deepEqual(c.fks, [{ name: 't_user_created_fkey', cols: ['user_created'], refTable: 'directus_users', refCols: ['id'] }]);
  assert.equal(c.hasSerial, true);
});

test('writeSnapshot/readSnapshot: ไป-กลับได้, ไฟล์เดิมที่ไม่อยู่ในรายการถูกลบ, เรียงแถวตาม PK', () => {
  const dir = tmp();
  const data = {
    exportedAt: '2026-01-01T00:00:00.000Z',
    group: 'Master_Data',
    collections: [{ collection: 'b', group: 'Master_Data' }, { collection: 'a', group: null }],
    sourceTables: ['b', 'a'],
    tables: [
      { table: 't', catalog: catalogForSnapshot(mkCat('t')), rows: [{ id: '10', name: 'ten' }, { id: '2', name: null }] },
      { table: 'u', catalog: catalogForSnapshot(mkCat('u')), rows: [] },
    ],
    skipped: [],
  };
  const m = writeSnapshot(dir, data);
  assert.deepEqual(Object.keys(m.tables), ['t', 'u']);
  assert.deepEqual(m.collections.map((c) => c.collection), ['a', 'b']);
  const txt = fs.readFileSync(path.join(dir, 'tables', 't.json'), 'utf8');
  assert.ok(txt.indexOf('"id":"2"') < txt.indexOf('"id":"10"'));
  const snap = readSnapshot(dir);
  assert.deepEqual(snap.tables.get('t').rows.map((r) => r.id), ['2', '10']);
  assert.deepEqual(snap.tables.get('t').cat.pk, ['id']);
  assert.deepEqual(snap.tables.get('u').rows, []);
  // export ใหม่ที่ไม่มี u แล้ว -> ไฟล์ u.json ถูกลบ
  writeSnapshot(dir, { ...data, tables: [data.tables[0]] });
  assert.ok(!fs.existsSync(path.join(dir, 'tables', 'u.json')));
});

test('readSnapshot: ไม่มี / format ผิด / ไฟล์หาย / จำนวนแถวไม่ตรง = error ที่บอกให้ export', () => {
  assert.throws(() => readSnapshot(path.join(tmp(), 'none')), /ไม่พบ snapshot.*export/s);
  const dir = tmp();
  const data = { exportedAt: 'x', group: 'g', collections: [], sourceTables: [], tables: [{ table: 't', catalog: catalogForSnapshot(mkCat('t')), rows: [{ id: '1', name: 'a' }] }], skipped: [] };
  writeSnapshot(dir, data);
  const mf = path.join(dir, 'MANIFEST.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  fs.writeFileSync(mf, JSON.stringify({ ...m, format: 99 }));
  assert.throws(() => readSnapshot(dir), /format ไม่ตรง/);
  fs.writeFileSync(mf, JSON.stringify(m));
  const tf = path.join(dir, 'tables', 't.json');
  const body = fs.readFileSync(tf, 'utf8');
  fs.rmSync(tf);
  assert.throws(() => readSnapshot(dir), /snapshot ไม่ครบ/);
  fs.writeFileSync(tf, body.replace(/\{\"id\":\"1\".*\},?\n/, ''));
  assert.throws(() => readSnapshot(dir), /ไม่ตรงกัน/);
});

import { splitExcluded } from '../scripts/master-data-sync.mjs';

test('splitExcluded: export ไม่เก็บ table ที่อยู่ใน exclude (glob ได้)', () => {
  assert.deepEqual(splitExcluded(['a', 'settings', 'tab_x'], ['settings', 'tab_*']), { keep: ['a'], excluded: ['settings', 'tab_x'] });
  assert.deepEqual(splitExcluded(['a'], []), { keep: ['a'], excluded: [] });
});

test('writeSnapshot: excluded ถูกบันทึกใน MANIFEST.skipped และไม่มีไฟล์ table', () => {
  const dir = tmp();
  writeSnapshot(dir, { exportedAt: 'x', group: 'g', collections: [], sourceTables: ['settings', 't'], tables: [{ table: 't', catalog: catalogForSnapshot(mkCat('t')), rows: [] }], skipped: [{ table: 'settings', reason: 'excluded (masterData.exclude)' }] });
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8'));
  assert.deepEqual(m.skipped, [{ table: 'settings', reason: 'excluded (masterData.exclude)' }]);
  assert.deepEqual(Object.keys(m.tables), ['t']);
  assert.ok(!fs.existsSync(path.join(dir, 'tables', 'settings.json')));
});
