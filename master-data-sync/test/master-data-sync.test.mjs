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
