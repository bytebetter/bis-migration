#!/usr/bin/env node
/**
 * master-data-sync: ซิงก์ "ข้อมูล (row)" ของตารางกลุ่ม Master_Data จาก source (dev) ไป dest (prod)
 * เทียบตาม primary key  ไม่แตะ schema (ใช้ directus-schema-sync สำหรับ schema)
 *
 *   export               อ่าน source (dev) -> exports/ (snapshot ใน git)  เครื่องที่ต่อ dev ได้
 *   list                 แสดงรายชื่อตารางที่จะ sync
 *   diff   [tables...]   เทียบ source (snapshot หรือ --live) กับ dest (read-only)  insert / update / only-in-dest
 *   apply  [tables...]   พิมพ์ SQL ที่จะรัน (dry-run)  รันจริงเมื่อใส่ --approve หรือพิมพ์ yes
 *
 * list/diff/apply อ่าน source จาก snapshot (exports/) เป็นค่าเริ่มต้น ต่อแค่ dest  (prod เข้า dev ไม่ได้)
 * --live = อ่าน source สดจาก DB
 * list/diff อ่านอย่างเดียว (READ ONLY transaction)  เฉพาะ `apply --approve` เท่านั้นที่เขียน และเขียนแค่ dest
 * ไม่ลบแถวที่มีแค่ใน dest (only-in-dest แค่รายงาน)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SNAPSHOT_FORMAT = 1;
const DEFAULT_SNAPSHOT_DIR = 'exports';

const DEFAULTS = {
  snapshotDir: DEFAULT_SNAPSHOT_DIR,
  masterData: {
    // collection folder ใน Directus (directus_collections.group) ที่ถือเป็น master data  ไล่ลูกทุกชั้น
    group: 'Master_Data',
    // table ที่ไม่อยู่ใน folder แต่ต้อง sync ด้วย (glob ได้)  เช่น junction ของ m2m ที่ซ่อนอยู่
    // place อยู่ในกลุ่ม Center_Income ไม่ได้อยู่ใน Master_Data แต่เป็น lookup ของ center_income.location
    include: ['bx_options_bx_options', 'tab_exam_option_tab_exam_option', 'place'],
    // table ที่ไม่เอา (glob ได้)
    exclude: ['settings'],
    // ใช้กับ --tables-from-config: รายการตั้งเองแทนการดึงจาก group
    tables: [],
    // คอลัมน์ที่ไม่เอามาเทียบ/ไม่ update (audit)  ตอน insert คอลัมน์ที่ FK ไป directus_* จะเป็น NULL
    ignoreColumns: ['user_created', 'user_updated', 'date_created', 'date_updated'],
  },
};

// ---------------------------------------------------------------- args/config
function usage() {
  console.log(`master-data-sync: sync row ของตารางกลุ่ม Master_Data (source dev -> dest)

Commands:
  export                  อ่าน source (dev) -> exports/  (commit ไฟล์เหล่านี้)  อ่านอย่างเดียว
  list                    รายชื่อตารางที่จะ sync (จาก group ใน Directus + include - exclude)
  diff  [tables...]       เทียบ source กับ dest ตาม primary key (read-only)
  apply [tables...]       พิมพ์ SQL (dry-run)  รันจริงเมื่อใส่ --approve หรือพิมพ์ yes
                          1 transaction ต่อ table  backup แถวของ dest ที่จะถูกแก้ลง backups/<stamp>/ ก่อน
  help

tables: ชื่อหรือ glob เช่น 'tab_*'  (ต้องอยู่ในรายการของ list)
Options:
  --config PATH           config JSON (default: master-data.config.json)
  --snapshot DIR          โฟลเดอร์ snapshot (default: exports)
  --live                  อ่าน source สดจาก DB แทน snapshot (ต้องต่อ source ได้)
  --tables a,b,c          เหมือน positional
  --tables-from-config    ใช้ masterData.tables ใน config แทนการดึงจาก group
  --details               diff: แสดงรายแถวที่ต่าง  (--limit N แถวต่อ table, default 20)
  --insert-only           apply: เพิ่มแถวใหม่อย่างเดียว ไม่ update แถวที่ต่าง
  --strict                diff: exit 1 ถ้าเจอความต่าง
  --approve               รันจริง (apply)
`);
}

function fail(msg, code = 1) {
  console.error(`ERROR: ${msg}`);
  process.exit(code);
}

function parseArgs(argv) {
  const o = { cmd: '', config: null, snapshot: null, live: false, tables: [], fromConfig: false, details: false, limit: 20, insertOnly: false, strict: false, approve: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`, 2);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') o.cmd = o.cmd || 'help';
    else if (a === '--config') o.config = need();
    else if (a === '--snapshot') o.snapshot = need();
    else if (a === '--live') o.live = true;
    else if (a === '--tables') o.tables.push(...need().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--tables-from-config') o.fromConfig = true;
    else if (a === '--details') o.details = true;
    else if (a === '--limit') {
      o.limit = Number(need());
      if (!Number.isInteger(o.limit) || o.limit < 0) fail('--limit must be a non-negative integer', 2);
    } else if (a === '--insert-only') o.insertOnly = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--approve') o.approve = true;
    else if (a.startsWith('--')) fail(`unknown option: ${a}`, 2);
    else if (!o.cmd) o.cmd = a;
    else o.tables.push(a);
  }
  return o;
}

function loadConfig(file) {
  const p = path.resolve(PKG_DIR, file || 'master-data.config.json');
  if (!fs.existsSync(p)) {
    fail(`config not found: ${p}\nคัดลอก master-data.config.example.json -> master-data.config.json แล้วใส่ connection (หรือใช้ --config ../directus-schema-sync/schema.config.json)`, 2);
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    fail(`invalid JSON in ${p}: ${e.message}`, 2);
  }
  const masterData = { ...DEFAULTS.masterData, ...(cfg.masterData || {}) };
  // รวม include ของ default เข้าไปด้วย เพื่อให้ config เก่าที่ยังไม่มี place ยัง export/sync place ได้
  masterData.include = [...new Set([...(DEFAULTS.masterData.include || []), ...(masterData.include || [])])];
  return { ...cfg, masterData };
}

// ----------------------------------------------------------------- connection
// เหมือน directus-schema-sync: แยก credential ที่ '@' ตัวสุดท้าย รหัสผ่านมี '@' ได้
function parseDbUrl(url) {
  const m = /^postgres(?:ql)?:\/\/(.*)$/i.exec(url || '');
  if (!m) throw new Error('databaseUrl must start with postgresql://');
  let rest = m[1];
  let query = '';
  const qi = rest.indexOf('?');
  if (qi >= 0) {
    query = rest.slice(qi + 1);
    rest = rest.slice(0, qi);
  }
  const at = rest.lastIndexOf('@');
  const cred = at >= 0 ? rest.slice(0, at) : '';
  const hostPart = at >= 0 ? rest.slice(at + 1) : rest;
  const dec = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const ci = cred.indexOf(':');
  const user = dec(ci >= 0 ? cred.slice(0, ci) : cred);
  const password = ci >= 0 ? dec(cred.slice(ci + 1)) : undefined;
  const slash = hostPart.indexOf('/');
  const hostPort = slash >= 0 ? hostPart.slice(0, slash) : hostPart;
  const database = dec(slash >= 0 ? hostPart.slice(slash + 1) : '') || undefined;
  const pi = hostPort.lastIndexOf(':');
  const host = pi >= 0 ? hostPort.slice(0, pi) : hostPort;
  const port = pi >= 0 ? Number(hostPort.slice(pi + 1)) : 5432;
  const params = new URLSearchParams(query);
  const sslmode = (params.get('sslmode') || '').toLowerCase();
  let ssl = false;
  if (['require', 'prefer', 'allow', 'no-verify'].includes(sslmode)) ssl = { rejectUnauthorized: false };
  else if (['verify-ca', 'verify-full'].includes(sslmode)) ssl = true;
  return { host, port, user, password, database, ssl };
}

function describeTarget(url) {
  const c = parseDbUrl(url);
  return `${c.host}:${c.port}/${c.database || ''}`;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
function targetKey(conf) {
  if (!conf || !conf.databaseUrl) return '';
  const c = parseDbUrl(conf.databaseUrl);
  const host = LOCAL_HOSTS.has(c.host.toLowerCase()) ? 'localhost' : c.host.toLowerCase();
  return `${host}:${c.port}/${c.database || ''}#${conf.schema || 'public'}`;
}

function schemaOf(side, conf) {
  if (!conf || !conf.databaseUrl) fail(`config.${side}.databaseUrl is missing`, 2);
  const schema = conf.schema || 'public';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) fail(`config.${side}.schema has unsafe characters: ${schema}`, 2);
  return schema;
}

async function openClient(side, conf, { readOnly }) {
  const schema = schemaOf(side, conf);
  const client = new pg.Client({ ...parseDbUrl(conf.databaseUrl), connectionTimeoutMillis: 15000 });
  console.error(`Connecting to ${side}: ${describeTarget(conf.databaseUrl)} (schema ${schema}${readOnly ? ', read-only' : ', WRITE'})`);
  await client.connect();
  try {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query("SET LOCAL TimeZone = 'UTC'");
    const r = await client.query('SHOW standard_conforming_strings');
    if (r.rows[0].standard_conforming_strings !== 'on') throw new Error('standard_conforming_strings must be on');
  } catch (e) {
    await client.end().catch(() => {});
    throw e;
  }
  return { client, schema };
}

async function withReadOnly(side, conf, fn) {
  const { client, schema } = await openClient(side, conf, { readOnly: true });
  try {
    return await fn(client, schema);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

// -------------------------------------------------------------------- helpers
const qi = (x) => `"${String(x).replace(/"/g, '""')}"`;
const qt = (schema, t) => `${qi(schema)}.${qi(t)}`;
const ql = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const globToRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
const matchAny = (name, globs) => globs.some((g) => globToRe(g).test(name));
const isGlob = (s) => /[*?]/.test(s);
const short = (v, n = 80) => {
  if (v === null || v === undefined) return 'NULL';
  const s = String(v).replace(/\s+/g, ' ');
  return JSON.stringify(s.length > n ? `${s.slice(0, n)}…` : s);
};

// ------------------------------------------------------------ table resolution
// หา table ใน Master_Data: ไล่ directus_collections.group ลงไปทุกชั้น (table ที่เป็น group เองก็นับ)
export function collectGroupTables(rows, root) {
  const children = new Map();
  for (const r of rows) {
    if (!r.group) continue;
    if (!children.has(r.group)) children.set(r.group, []);
    children.get(r.group).push(r.collection);
  }
  const out = [];
  const seen = new Set([root]);
  const walk = (g) => {
    for (const c of (children.get(g) || []).sort()) {
      if (seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

export function resolveTables({ md, collections, sourceTables, fromConfig, requested }) {
  const warnings = [];
  let names;
  if (fromConfig) {
    if (!md.tables || !md.tables.length) throw new Error('--tables-from-config: masterData.tables ใน config ว่างอยู่');
    names = [...md.tables];
  } else {
    if (!collections.some((r) => r.collection === md.group)) {
      throw new Error(`ไม่พบ collection group "${md.group}" ใน directus_collections ของ source (ตั้ง masterData.group หรือใช้ --tables-from-config)`);
    }
    names = collectGroupTables(collections, md.group);
    for (const g of md.include || []) {
      const hit = sourceTables.filter((t) => globToRe(g).test(t));
      if (!hit.length) warnings.push(`include "${g}" ไม่ตรงกับ table ใดใน source`);
      names.push(...hit);
    }
  }
  names = [...new Set(names)].filter((n) => !matchAny(n, md.exclude || []));
  const srcSet = new Set(sourceTables);
  const folders = names.filter((n) => !srcSet.has(n));
  names = names.filter((n) => srcSet.has(n)).sort();
  if (fromConfig && folders.length) warnings.push(`ใน masterData.tables ไม่มี table ใน source: ${folders.join(', ')}`);
  if (requested && requested.length) {
    const pick = new Set();
    for (const p of requested) {
      const hit = names.filter((n) => (isGlob(p) ? globToRe(p).test(n) : n === p));
      if (!hit.length) {
        throw new Error(`"${p}" ไม่อยู่ในรายการ master data (ดู list)${isGlob(p) ? '' : ' ถ้าต้องการจริงให้เพิ่มใน masterData.include'}`);
      }
      hit.forEach((h) => pick.add(h));
    }
    names = names.filter((n) => pick.has(n));
  }
  return { names, warnings };
}

// เรียง table ตาม FK: ตารางที่ถูกอ้างถึงก่อน (self-FK ไม่นับ)
export function orderByFk(names, fks) {
  const set = new Set(names);
  const deps = new Map(names.map((n) => [n, new Set()]));
  for (const f of fks) if (set.has(f.table) && set.has(f.refTable) && f.table !== f.refTable) deps.get(f.table).add(f.refTable);
  const out = [];
  const done = new Set();
  const left = [...names];
  while (left.length) {
    const i = left.findIndex((n) => [...deps.get(n)].every((d) => done.has(d)));
    if (i < 0) throw new Error(`FK วนกันระหว่าง: ${left.join(', ')} (เลือก sync ทีละส่วนด้วย --tables)`);
    const [n] = left.splice(i, 1);
    done.add(n);
    out.push(n);
  }
  return out;
}

// -------------------------------------------------------------------- catalog
async function readCatalog(client, schema, table) {
  const colsR = await client.query(
    `SELECT column_name, data_type, is_nullable, column_default, is_generated, identity_generation
       FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
    [schema, table],
  );
  if (!colsR.rowCount) return null;
  const pkR = await client.query(
    `SELECT a.attname::text AS col
       FROM pg_index i
       JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE i.indisprimary AND n.nspname = $1 AND t.relname = $2 ORDER BY k.ord`,
    [schema, table],
  );
  const fkR = await client.query(
    `SELECT c.conname::text AS name,
            ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o) AS cols,
            rt.relname::text AS ref_table, rn.nspname::text AS ref_schema,
            ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o) AS ref_cols
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_class rt ON rt.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rt.relnamespace
      WHERE c.contype = 'f' AND n.nspname = $1 AND t.relname = $2 ORDER BY c.conname`,
    [schema, table],
  );
  return {
    table,
    columns: colsR.rows.map((r) => ({
      name: r.column_name,
      type: r.data_type,
      nullable: r.is_nullable === 'YES',
      hasDefault: r.column_default !== null,
      generated: r.is_generated === 'ALWAYS',
      identityAlways: r.identity_generation === 'ALWAYS',
    })),
    pk: pkR.rows.map((r) => r.col),
    fks: fkR.rows.map((r) => ({ table, name: r.name, cols: r.cols, refSchema: r.ref_schema, refTable: r.ref_table, refCols: r.ref_cols })),
    hasSerial: await hasSerialSequence(client, schema, table, pkR.rows.map((r) => r.col), colsR.rows),
  };
}

async function hasSerialSequence(client, schema, table, pk, cols) {
  if (pk.length !== 1) return false;
  const c = cols.find((x) => x.column_name === pk[0]);
  if (!c || !['integer', 'bigint', 'smallint'].includes(c.data_type)) return false;
  const r = await client.query('SELECT pg_get_serial_sequence($1, $2) AS name', [qt(schema, table), pk[0]]);
  return !!r.rows[0].name;
}

async function readRows(client, schema, cat, cols) {
  const type = new Map(cat.columns.map((c) => [c.name, c.type]));
  const sel = cols.map((c) => `${type.get(c) === 'json' ? `${qi(c)}::jsonb::text` : `${qi(c)}::text`} AS ${qi(c)}`).join(', ');
  const order = cat.pk.map(qi).join(', ');
  const r = await client.query(`SELECT ${sel} FROM ${qt(schema, cat.table)} ORDER BY ${order}`);
  return r.rows;
}

const keyOf = (pk, row) => JSON.stringify(pk.map((c) => row[c]));
const pkWhere = (pk, row) => pk.map((c) => `${qi(c)} = ${ql(row[c])}`).join(' AND ');

// ------------------------------------------------------------------- snapshot
// snapshot = ไฟล์ใน exports/ ที่เครื่องซึ่งต่อ dev ได้ export ออกมา  เครื่อง prod อ่านไฟล์นี้แทนการต่อ source
const SNAP_HINT = "รัน `./scripts/sync.sh export` บนเครื่องที่ต่อ dev (source) ได้ แล้ว commit + push exports/";

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const INT_RE = /^-?\d+$/;

export function sortRowsByPk(pk, rows) {
  const key = (r) => pk.map((c) => r[c]);
  const cmpKey = (a, b) => {
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (x === y) continue;
      if (x === null || x === undefined) return -1;
      if (y === null || y === undefined) return 1;
      if (INT_RE.test(x) && INT_RE.test(y)) {
        const a2 = BigInt(x);
        const b2 = BigInt(y);
        if (a2 !== b2) return a2 < b2 ? -1 : 1;
      }
      const c = cmpStr(x, y);
      if (c) return c;
    }
    return 0;
  };
  return [...rows].sort((a, b) => cmpKey(key(a), key(b)));
}

const sortObjKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

// catalog ที่เก็บใน snapshot: ตัด schema ออก (bis_dev -> public ใช้ได้)
export function catalogForSnapshot(cat) {
  return {
    columns: cat.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, hasDefault: c.hasDefault, generated: c.generated, identityAlways: c.identityAlways })),
    pk: cat.pk,
    fks: cat.fks.map((f) => ({ name: f.name, cols: f.cols, refTable: f.refTable, refCols: f.refCols })),
    hasSerial: !!cat.hasSerial,
  };
}

function formatTableFile(entry) {
  const cols = entry.catalog.columns.map((c) => `      ${JSON.stringify(c)}`).join(',\n');
  const fks = entry.catalog.fks.map((f) => `      ${JSON.stringify(f)}`).join(',\n');
  const rows = entry.rows.map((r) => `    ${JSON.stringify(sortObjKeys(r))}`).join(',\n');
  return `{
  "table": ${JSON.stringify(entry.table)},
  "catalog": {
    "columns": [${cols ? `\n${cols}\n    ` : ''}],
    "pk": ${JSON.stringify(entry.catalog.pk)},
    "fks": [${fks ? `\n${fks}\n    ` : ''}],
    "hasSerial": ${entry.catalog.hasSerial ? 'true' : 'false'}
  },
  "rows": [${rows ? `\n${rows}\n  ` : ''}]
}
`;
}

const snapTableFile = (t) => `tables/${t}.json`;

export function writeSnapshot(dir, data) {
  const tablesDir = path.join(dir, 'tables');
  fs.mkdirSync(tablesDir, { recursive: true });
  const keep = new Set(data.tables.map((t) => `${t.table}.json`));
  for (const f of fs.readdirSync(tablesDir)) if (f.endsWith('.json') && !keep.has(f)) fs.rmSync(path.join(tablesDir, f));
  for (const t of data.tables) fs.writeFileSync(path.join(tablesDir, `${t.table}.json`), formatTableFile({ ...t, rows: sortRowsByPk(t.catalog.pk, t.rows) }));
  const collections = [...data.collections].sort((a, b) => cmpStr(a.collection, b.collection)).map((c) => `    ${JSON.stringify({ collection: c.collection, group: c.group ?? null })}`);
  const tables = [...data.tables].sort((a, b) => cmpStr(a.table, b.table));
  const skipped = [...data.skipped].sort((a, b) => cmpStr(a.table, b.table)).map((k) => `    ${JSON.stringify(k)}`);
  const arr = (items, indent) => (items.length ? `[\n${items.join(',\n')}\n${indent}]` : '[]');
  const obj = (items) => (items.length ? `{\n${items.join(',\n')}\n  }` : '{}');
  const manifestText = `{
  "tool": "master-data-sync",
  "format": ${SNAPSHOT_FORMAT},
  "exportedAt": ${JSON.stringify(data.exportedAt)},
  "group": ${JSON.stringify(data.group)},
  "collections": ${arr(collections, '  ')},
  "sourceTables": ${JSON.stringify([...data.sourceTables].sort(cmpStr))},
  "tables": ${obj(tables.map((t) => `    ${JSON.stringify(t.table)}: ${JSON.stringify({ file: snapTableFile(t.table), rows: t.rows.length })}`))},
  "skipped": ${arr(skipped, '  ')}
}
`;
  fs.writeFileSync(path.join(dir, 'MANIFEST.json'), manifestText);
  return JSON.parse(manifestText);
}

function readJsonFile(f, what) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    throw new Error(`อ่าน ${what} ไม่ได้ (${f}): ${e.message}\n${SNAP_HINT}`);
  }
}

export function readSnapshot(dir) {
  const abs = path.resolve(PKG_DIR, dir);
  const mf = path.join(abs, 'MANIFEST.json');
  if (!fs.existsSync(mf)) throw new Error(`ไม่พบ snapshot: ${mf}\n${SNAP_HINT}\n(ถ้าเครื่องนี้ต่อ dev ได้ ใช้ --live เพื่ออ่าน source สด)`);
  const m = readJsonFile(mf, 'MANIFEST.json');
  if (m.tool !== 'master-data-sync' || m.format !== SNAPSHOT_FORMAT || !m.tables || !Array.isArray(m.collections) || !Array.isArray(m.sourceTables)) {
    throw new Error(`snapshot format ไม่ตรง (พบ tool=${m.tool} format=${m.format}, ต้องการ format=${SNAPSHOT_FORMAT}): ${mf}\n${SNAP_HINT}`);
  }
  const tables = new Map();
  for (const [name, info] of Object.entries(m.tables)) {
    const f = path.join(abs, info.file || snapTableFile(name));
    if (!fs.existsSync(f)) throw new Error(`snapshot ไม่ครบ: ไม่มีไฟล์ ${f}\n${SNAP_HINT}`);
    const e = readJsonFile(f, `table ${name}`);
    if (e.table !== name || !e.catalog || !Array.isArray(e.rows)) throw new Error(`snapshot เสีย: ${f}\n${SNAP_HINT}`);
    if (e.rows.length !== info.rows) throw new Error(`snapshot ไม่ตรงกัน: ${name} มี ${e.rows.length} แถว แต่ MANIFEST บอก ${info.rows}\n${SNAP_HINT}`);
    const cat = { table: name, columns: e.catalog.columns, pk: e.catalog.pk, fks: e.catalog.fks.map((f2) => ({ ...f2, table: name })), hasSerial: !!e.catalog.hasSerial };
    tables.set(name, { cat, rows: sortRowsByPk(cat.pk, e.rows.map((r) => { for (const k of Object.keys(r)) if (r[k] !== null && typeof r[k] !== 'string') r[k] = String(r[k]); return r; })) });
  }
  return { dir: abs, manifest: m, tables };
}

// แหล่ง source แบบเดียวกันสำหรับ live / snapshot:  listTables(), readGroup(), readTable(name, pk) -> { cat, rows }
function liveSource(cfg) {
  let h = null;
  const open = async () => {
    if (!h) h = await openClient('source', cfg.source, { readOnly: true });
    return h;
  };
  return {
    kind: 'live',
    label: 'live source',
    async listTables() {
      const { client, schema } = await open();
      return (await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`, [schema])).rows.map((r) => r.table_name);
    },
    async readGroup(group) {
      const { client, schema } = await open();
      try {
        return (await client.query(`SELECT collection, "group" FROM ${qt(schema, 'directus_collections')}`)).rows.map((r) => ({ collection: r.collection, group: r.group }));
      } catch (e) {
        throw new Error(`อ่าน directus_collections ของ source ไม่ได้ (${e.message}) ลอง --tables-from-config`);
      }
    },
    async readTable(name) {
      const { client, schema } = await open();
      const cat = await readCatalog(client, schema, name);
      if (!cat) return null;
      if (!cat.pk.length) return { cat, rows: null };
      const rows = await readRows(client, schema, cat, cat.columns.map((c) => c.name));
      return { cat, rows: sortRowsByPk(cat.pk, rows) };
    },
    async close() {
      if (!h) return;
      await h.client.query('ROLLBACK').catch(() => {});
      await h.client.end();
      h = null;
    },
  };
}

function snapshotSource(snap) {
  return {
    kind: 'snapshot',
    label: `snapshot ${snap.dir.startsWith(PKG_DIR + path.sep) ? path.relative(PKG_DIR, snap.dir) : snap.dir} (exported ${snap.manifest.exportedAt})`,
    snap,
    async listTables() {
      return snap.manifest.sourceTables;
    },
    async readGroup() {
      return snap.manifest.collections;
    },
    async readTable(name) {
      return snap.tables.get(name) || null;
    },
    async close() {},
  };
}

function snapshotDirOf(cfg, opts) {
  return opts.snapshot || cfg.snapshotDir || DEFAULT_SNAPSHOT_DIR;
}

// list/diff/apply: snapshot เป็นค่าเริ่มต้น, --live = source สด   export ใช้ source สดเสมอ
function openSource(cfg, opts) {
  if (opts.live) {
    if (opts.snapshot) fail('ใช้ --live กับ --snapshot พร้อมกันไม่ได้', 2);
    return liveSource(cfg);
  }
  let snap;
  try {
    snap = readSnapshot(snapshotDirOf(cfg, opts));
  } catch (e) {
    fail(e.message, 2);
  }
  return snapshotSource(snap);
}

// ------------------------------------------------------------------- planning
/**
 * เตรียมข้อมูลของ table หนึ่ง: คอลัมน์ที่ใช้ได้ทั้งสองฝั่ง, PK, คอลัมน์ที่ข้าม
 * คืน { skip: 'เหตุผล' } ถ้า sync ไม่ได้
 */
export function prepareTable(table, srcCat, dstCat, md, extraIgnore = []) {
  if (!dstCat) return { skip: 'ไม่มี table นี้ใน dest (ให้ apply schema ด้วย directus-schema-sync ก่อน)' };
  if (!srcCat.pk.length) return { skip: 'source ไม่มี primary key' };
  if (srcCat.pk.join(',') !== dstCat.pk.join(',')) return { skip: `primary key ไม่ตรงกัน (source: ${srcCat.pk.join(',')}, dest: ${dstCat.pk.join(',') || 'ไม่มี'})` };
  const warnings = [];
  const dstCols = new Map(dstCat.columns.map((c) => [c.name, c]));
  const common = [];
  for (const c of srcCat.columns) {
    const d = dstCols.get(c.name);
    if (!d) warnings.push(`skipped column ${table}.${c.name} not in dest`);
    else if (d.generated) warnings.push(`skipped column ${table}.${c.name} is generated in dest`);
    else common.push(c.name);
  }
  for (const p of srcCat.pk) if (!common.includes(p)) return { skip: `คอลัมน์ PK ${p} ใช้ไม่ได้ใน dest` };
  // FK ไป directus_* (เช่น user_created -> directus_users): id ต่างกันทุก environment
  const directusRefs = new Set();
  for (const f of dstCat.fks) if (f.refTable.startsWith('directus_')) f.cols.forEach((c) => directusRefs.add(c));
  const ignore = new Set([...(md.ignoreColumns || []), ...extraIgnore, ...directusRefs]);
  for (const p of srcCat.pk) ignore.delete(p);
  const compareCols = common.filter((c) => !ignore.has(c));
  const insertCols = common.filter((c) => !directusRefs.has(c));
  const srcCols = new Set(srcCat.columns.map((c) => c.name));
  for (const d of dstCat.columns) {
    if (!srcCols.has(d.name) && !d.nullable && !d.hasDefault && !d.generated) warnings.push(`WARNING: dest.${table}.${d.name} NOT NULL ไม่มี default และไม่มีใน source: insert จะ fail`);
  }
  for (const c of directusRefs) {
    const d = dstCols.get(c);
    if (d && !d.nullable && !d.hasDefault) warnings.push(`WARNING: ${table}.${c} เป็น NOT NULL แต่ FK ไป directus_* จึงไม่ถูก copy: insert จะ fail`);
  }
  return { common, compareCols, insertCols, directusRefs: [...directusRefs], identityAlways: dstCat.columns.some((c) => c.identityAlways && insertCols.includes(c.name)), warnings: [...new Set(warnings)] };
}

/** เทียบ row ตาม PK: คืน insert / update / onlyDest / same */
export function diffRows(pk, compareCols, srcRows, dstRows) {
  const dst = new Map(dstRows.map((r) => [keyOf(pk, r), r]));
  const srcKeys = new Set();
  const insert = [];
  const update = [];
  let same = 0;
  for (const s of srcRows) {
    const k = keyOf(pk, s);
    srcKeys.add(k);
    const d = dst.get(k);
    if (!d) {
      insert.push(s);
      continue;
    }
    const changes = compareCols.filter((c) => !pk.includes(c) && s[c] !== d[c]).map((c) => ({ col: c, from: d[c], to: s[c] }));
    if (changes.length) update.push({ row: s, dest: d, changes });
    else same++;
  }
  const onlyDest = dstRows.filter((r) => !srcKeys.has(keyOf(pk, r)));
  return { insert, update, onlyDest, same };
}

/** เรียงแถวที่จะ insert ให้แถวแม่ (self-FK) ไปก่อนลูก แถวที่วนกันคืนใน cyclic (insert แบบ NULL แล้ว update ตามหลัง) */
export function orderSelfFk(pk, selfFks, insertRows, dstRows) {
  const single = selfFks.filter((f) => f.cols.length === 1 && f.refCols.length === 1);
  if (!single.length) return { ordered: insertRows, deferred: [] };
  const have = new Set();
  const refKey = (f, row) => row[f.refCols[0]];
  for (const f of single) for (const r of dstRows) if (r[f.refCols[0]] != null) have.add(`${f.name}:${r[f.refCols[0]]}`);
  const ordered = [];
  let left = [...insertRows];
  let progress = true;
  while (left.length && progress) {
    progress = false;
    const next = [];
    for (const r of left) {
      const ok = single.every((f) => r[f.cols[0]] == null || have.has(`${f.name}:${r[f.cols[0]]}`));
      if (ok) {
        ordered.push(r);
        for (const f of single) have.add(`${f.name}:${refKey(f, r)}`);
        progress = true;
      } else next.push(r);
    }
    left = next;
  }
  return { ordered, deferred: left };
}

const batches = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

/** สร้าง SQL ของ table หนึ่ง (ยังไม่รัน) */
export function buildStatements({ schema, cat, prep, diff, selfFks, dstRows, seq, insertOnly }) {
  const stmts = [];
  const t = qt(schema, cat.table);
  const { ordered, deferred } = orderSelfFk(cat.pk, selfFks, diff.insert, dstRows);
  const selfCols = new Set(selfFks.flatMap((f) => f.cols));
  const deferredSet = new Set(deferred);
  const cols = prep.insertCols;
  const over = prep.identityAlways ? ' OVERRIDING SYSTEM VALUE' : '';
  const rowsSql = (r) => `(${cols.map((c) => (deferredSet.has(r) && selfCols.has(c) && !cat.pk.includes(c) ? 'NULL' : ql(r[c]))).join(', ')})`;
  for (const b of batches([...ordered, ...deferred], 100)) {
    stmts.push(`INSERT INTO ${t} (${cols.map(qi).join(', ')})${over} VALUES\n  ${b.map(rowsSql).join(',\n  ')};`);
  }
  for (const r of deferred) {
    const sets = [...selfCols].filter((c) => cols.includes(c) && r[c] != null).map((c) => `${qi(c)} = ${ql(r[c])}`);
    if (sets.length) stmts.push(`UPDATE ${t} SET ${sets.join(', ')} WHERE ${pkWhere(cat.pk, r)};`);
  }
  if (!insertOnly) {
    for (const u of diff.update) stmts.push(`UPDATE ${t} SET ${u.changes.map((c) => `${qi(c.col)} = ${ql(c.to)}`).join(', ')} WHERE ${pkWhere(cat.pk, u.row)};`);
  }
  if (seq && diff.insert.length) {
    const ids = [...diff.insert.map((r) => r[seq.col]), ...dstRows.map((r) => r[seq.col])].filter((v) => v != null).map((v) => BigInt(v));
    if (ids.length) {
      const max = ids.reduce((a, b) => (a > b ? a : b));
      if (max > seq.current) stmts.push(`SELECT setval(${ql(seq.name)}, ${max}, true);`);
    }
  }
  return stmts;
}

async function readSeq(client, schema, cat) {
  if (cat.pk.length !== 1) return null;
  const col = cat.pk[0];
  const c = cat.columns.find((x) => x.name === col);
  if (!c || !['integer', 'bigint', 'smallint'].includes(c.type)) return null;
  const r = await client.query('SELECT pg_get_serial_sequence($1, $2) AS name', [qt(schema, cat.table), col]);
  const name = r.rows[0].name;
  if (!name) return null;
  const s = await client.query(`SELECT last_value::text AS v, is_called FROM ${name}`);
  const last = BigInt(s.rows[0].v);
  return { col, name, current: s.rows[0].is_called ? last : last - 1n };
}

// FK ไป table นอกชุดที่ sync (ไม่ใช่ directus_*): ค่าที่จะเขียนต้องมีใน dest แล้ว
async function checkExternalFks(client, schema, cat, prep, rows, runSet) {
  const problems = [];
  for (const f of cat.fks) {
    if (f.refTable.startsWith('directus_') || runSet.has(f.refTable) || f.refTable === cat.table) continue;
    if (f.cols.length !== 1) continue;
    const col = f.cols[0];
    if (!prep.insertCols.includes(col)) continue;
    const vals = [...new Set(rows.map((r) => r[col]).filter((v) => v != null))];
    if (!vals.length) continue;
    const r = await client.query(`SELECT ${qi(f.refCols[0])}::text AS v FROM ${qt(f.refSchema === schema ? schema : f.refSchema, f.refTable)} WHERE ${qi(f.refCols[0])}::text = ANY($1)`, [vals]);
    const ok = new Set(r.rows.map((x) => x.v));
    const missing = vals.filter((v) => !ok.has(v));
    if (missing.length) problems.push(`${cat.table}.${col} -> ${f.refTable}: ไม่มีใน dest ${missing.length} ค่า (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''})`);
  }
  return problems;
}

// ------------------------------------------------------------------- commands
function checkDistinct(cfg, source) {
  // snapshot mode: source เป็นไฟล์ ไม่ใช่ DB จึงไม่มีทางเป็น DB เดียวกับ dest
  if (source.kind !== 'live') return;
  if (targetKey(cfg.source) && targetKey(cfg.source) === targetKey(cfg.dest)) fail('source กับ dest ชี้ที่ database/schema เดียวกัน ไม่ทำต่อ', 2);
}

async function resolveFromSource(cfg, opts, source) {
  const collections = opts.fromConfig ? [] : await source.readGroup(cfg.masterData.group);
  const tables = await source.listTables();
  try {
    return resolveTables({ md: cfg.masterData, collections, sourceTables: tables, fromConfig: opts.fromConfig, requested: opts.tables });
  } catch (e) {
    fail(e.message, 2);
  }
}


async function planOne(ctx, name) {
  const { source, dc, ds, md, runSet, insertOnly } = ctx;
  const st = await source.readTable(name);
  const dstCat = await readCatalog(dc, ds, name);
  if (!st) return { name, skip: source.kind === 'snapshot' ? 'ไม่มีใน snapshot (ถูก export ตอนนั้นไม่ได้ ดู MANIFEST.skipped หรือ export ใหม่)' : 'ไม่มี table นี้ใน source' };
  if (st.rows === null) return { name, skip: 'source ไม่มี primary key' };
  const srcCat = st.cat;
  const prep = prepareTable(name, srcCat, dstCat, md);
  if (prep.skip) return { name, skip: prep.skip };
  const srcRows = st.rows;
  const dstRows = await readRows(dc, ds, dstCat, prep.common);
  return finishPlan({ name, srcCat, dstCat, prep, srcRows, dstRows, seq: await readSeq(dc, ds, dstCat), dc, ds, runSet, insertOnly });
}

async function finishPlan({ name, srcCat, dstCat, prep, srcRows, dstRows, seq, dc, ds, runSet, insertOnly }) {
  const diff = diffRows(dstCat.pk, prep.compareCols, srcRows, dstRows);
  const selfFks = dstCat.fks.filter((f) => f.refTable === name);
  const toWrite = [...diff.insert, ...(insertOnly ? [] : diff.update.map((u) => u.row))];
  const problems = await checkExternalFks(dc, ds, dstCat, prep, toWrite, runSet);
  const stmts = toWrite.length ? buildStatements({ schema: ds, cat: dstCat, prep, diff, selfFks, dstRows, seq, insertOnly }) : [];
  return { name, srcCat, dstCat, prep, srcRows, dstRows, diff, seq, stmts, problems, insertOnly };
}

async function planAll(cfg, opts, names, source) {
  checkDistinct(cfg, source);
  const dst = await openClient('dest', cfg.dest, { readOnly: true });
  try {
    const fks = [];
    for (const n of names) {
      const c = await readCatalog(dst.client, dst.schema, n);
      if (c) fks.push(...c.fks);
    }
    let order;
    try {
      order = orderByFk(names, fks);
    } catch (e) {
      fail(e.message, 2);
    }
    const ctx = { source, dc: dst.client, ds: dst.schema, md: cfg.masterData, runSet: new Set(names), insertOnly: opts.insertOnly };
    const plans = [];
    for (const n of order) plans.push(await planOne(ctx, n));
    return plans;
  } finally {
    await dst.client.query('ROLLBACK').catch(() => {});
    await dst.client.end();
  }
}

function skipWarn(w) {
  return w.startsWith('skipped column ') ? `! ${w}` : w.startsWith('WARNING') ? w : `! ${w}`;
}

function printSummary(plans, opts) {
  let ins = 0;
  let upd = 0;
  let onlyDest = 0;
  const w = Math.max(...plans.map((p) => p.name.length), 5);
  console.log(`${'table'.padEnd(w)}  ${'source'.padStart(6)} ${'dest'.padStart(6)}  ${'+insert'.padStart(7)} ${'~update'.padStart(7)} ${'=same'.padStart(6)} ${'only-in-dest'.padStart(12)}`);
  for (const p of plans) {
    if (p.skip) {
      console.log(`${p.name.padEnd(w)}  SKIPPED: ${p.skip}`);
      continue;
    }
    const d = p.diff;
    ins += d.insert.length;
    upd += d.update.length;
    onlyDest += d.onlyDest.length;
    console.log(`${p.name.padEnd(w)}  ${String(p.srcRows.length).padStart(6)} ${String(p.dstRows.length).padStart(6)}  ${String(d.insert.length).padStart(7)} ${String(d.update.length).padStart(7)} ${String(d.same).padStart(6)} ${String(d.onlyDest.length).padStart(12)}`);
  }
  console.log(`\nรวม: insert ${ins}, update ${upd}, only-in-dest ${onlyDest} (ไม่ลบ แค่รายงาน)`);
  const warns = [...new Set(plans.flatMap((p) => (p.prep && p.prep.warnings) || []))];
  if (warns.length) {
    console.log('');
    warns.forEach((x) => console.log(skipWarn(x)));
  }
  return { ins, upd, onlyDest };
}

function printDetails(plans, opts) {
  const lim = opts.limit;
  const cap = (arr) => (lim === 0 ? arr : arr.slice(0, lim));
  for (const p of plans) {
    if (p.skip) continue;
    const d = p.diff;
    if (!d.insert.length && !d.update.length && !d.onlyDest.length) continue;
    const pk = p.dstCat.pk;
    const label = (r) => pk.map((c) => `${c}=${r[c]}`).join(',');
    console.log(`\n== ${p.name} ==`);
    for (const r of cap(d.insert)) console.log(`+ ${label(r)}  ${p.prep.compareCols.filter((c) => !pk.includes(c)).slice(0, 4).map((c) => `${c}=${short(r[c], 30)}`).join(' ')}`);
    if (lim && d.insert.length > lim) console.log(`  … +${d.insert.length - lim} insert`);
    for (const u of cap(d.update)) {
      console.log(`~ ${label(u.row)}`);
      u.changes.forEach((c) => console.log(`    ${c.col}: ${short(c.from)} -> ${short(c.to)}`));
    }
    if (lim && d.update.length > lim) console.log(`  … +${d.update.length - lim} update`);
    for (const r of cap(d.onlyDest)) console.log(`- ${label(r)}  (มีแค่ใน dest ไม่ลบ)`);
    if (lim && d.onlyDest.length > lim) console.log(`  … +${d.onlyDest.length - lim} only-in-dest`);
  }
}

// ------------------------------------------------------------------- commands
// ครอบ source ให้ปิด connection เสมอ
async function withSource(cfg, opts, fn, { live = false } = {}) {
  const source = live ? liveSource(cfg) : openSource(cfg, opts);
  try {
    return await fn(source);
  } finally {
    await source.close();
  }
}

function printSourceLabel(source) {
  console.error(`Source: ${source.label}`);
}

// เครื่องที่ต่อ dev (source) ได้: เขียน exports/
// แยก table ที่ export ตาม exclude (glob ได้)
export function splitExcluded(names, exclude) {
  return { keep: names.filter((n) => !matchAny(n, exclude)), excluded: names.filter((n) => matchAny(n, exclude)) };
}

async function cmdExport(cfg, opts) {
  if (opts.live) fail('export อ่าน source สดเสมอ ไม่ต้องใส่ --live', 2);
  const dir = path.resolve(PKG_DIR, snapshotDirOf(cfg, opts));
  return withSource(cfg, opts, async (source) => {
    let collections = [];
    try {
      collections = await source.readGroup(cfg.masterData.group);
    } catch (e) {
      if (!(cfg.masterData.tables || []).length) throw e;
      console.error(`WARNING: ${e.message} (export เฉพาะ masterData.tables)`);
    }
    const sourceTables = await source.listTables();
    // เก็บ table ใน group + include + masterData.tables  แล้วตัด table ที่อยู่ใน exclude ออก (บันทึกไว้ใน MANIFEST.skipped)
    let names;
    try {
      names = resolveTables({ md: { ...cfg.masterData, exclude: [] }, collections, sourceTables, fromConfig: false, requested: [] }).names;
    } catch (e) {
      if (!(cfg.masterData.tables || []).length) fail(e.message, 2);
      names = [];
    }
    names = [...new Set([...names, ...(cfg.masterData.tables || [])])].filter((n) => sourceTables.includes(n)).sort();
    const { keep, excluded } = splitExcluded(names, cfg.masterData.exclude || []);
    names = keep;
    const tables = [];
    const skipped = excluded.map((n) => ({ table: n, reason: 'excluded (masterData.exclude)' }));
    for (const n of names) {
      const t = await source.readTable(n);
      if (!t) skipped.push({ table: n, reason: 'ไม่มี table' });
      else if (t.rows === null) skipped.push({ table: n, reason: 'ไม่มี primary key' });
      else tables.push({ table: n, catalog: catalogForSnapshot(t.cat), rows: t.rows });
    }
    const manifest = writeSnapshot(dir, { exportedAt: new Date().toISOString(), group: cfg.masterData.group, collections, sourceTables, tables, skipped });
    console.log(`Exported to ${dir}`);
    console.log(`  tables=${tables.length} rows=${tables.reduce((a, t) => a + t.rows.length, 0)} skipped=${skipped.length}`);
    for (const k of skipped) console.log(`  skipped ${k.table}: ${k.reason}`);
    console.log('Next: review `git diff exports/`, then git add + commit + push.');
  }, { live: true });
}

async function cmdList(cfg, opts) {
  return withSource(cfg, opts, async (source) => {
    printSourceLabel(source);
    const { names, warnings } = await resolveFromSource(cfg, opts, source);
    warnings.forEach((x) => console.error(`WARNING: ${x}`));
    const counts = {};
    for (const n of names) {
      const t = await source.readTable(n);
      counts[n] = t && t.rows ? t.rows.length : null;
    }
    const w = Math.max(...names.map((n) => n.length), 5);
    for (const n of names) console.log(`${n.padEnd(w)}  ${counts[n] === null ? '     -' : String(counts[n]).padStart(6)} rows${counts[n] === null ? '  (ไม่มีใน snapshot)' : ''}`);
    console.log(`\n${names.length} tables  (${opts.fromConfig ? 'masterData.tables' : `group ${cfg.masterData.group}`}${opts.fromConfig ? '' : ` + include - exclude`})`);
  });
}

async function cmdDiff(cfg, opts) {
  return withSource(cfg, opts, async (source) => {
    printSourceLabel(source);
    const { names, warnings } = await resolveFromSource(cfg, opts, source);
    warnings.forEach((x) => console.error(`WARNING: ${x}`));
    const plans = await planAll(cfg, opts, names, source);
    console.log('');
    const t = printSummary(plans, opts);
    if (opts.details) printDetails(plans, opts);
    const probs = plans.flatMap((p) => p.problems || []);
    if (probs.length) {
      console.log('');
      probs.forEach((x) => console.log(`REFUSED: ${x}`));
    }
    if (opts.strict && (t.ins || t.upd || t.onlyDest || probs.length)) process.exitCode = 1;
  });
}

async function confirm(msg) {
  if (!process.stdin.isTTY) return false;
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  let ans = '';
  try {
    ans = await rl.question(`${msg} (type yes): `);
  } catch {
    /* EOF counts as no */
  }
  rl.close();
  return ans.trim().toLowerCase() === 'yes';
}

const stampNow = () => {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

export function backupFor(plan, ds, stamp, target) {
  const { dstCat, diff, prep, insertOnly } = plan;
  const pk = dstCat.pk;
  const updated = insertOnly ? [] : diff.update;
  const json = {
    table: plan.name,
    dest: target,
    schema: ds,
    stamp,
    note: 'dest rows ก่อนถูกแก้ (updated) และ key ของแถวที่ insert เพิ่ม (inserted); sequence ไม่ได้ถูกย้อนกลับ',
    updated: updated.map((u) => u.dest),
    inserted: diff.insert.map((r) => Object.fromEntries(pk.map((c) => [c, r[c]]))),
  };
  const t = qt(ds, plan.name);
  const sql = ['-- rollback ของ master-data-sync (ตรวจก่อนรัน): ลบแถวที่ insert แล้วคืนค่าของแถวที่ update', 'BEGIN;'];
  // แถวที่ self-FK วนกัน (deferred) ต้องเคลียร์ FK เป็น NULL ก่อนลบ ไม่งั้นลบไม่ได้
  const selfFks = dstCat.fks.filter((f) => f.refTable === plan.name);
  const { ordered, deferred } = orderSelfFk(pk, selfFks, diff.insert, plan.dstRows);
  const selfCols = [...new Set(selfFks.flatMap((f) => f.cols))].filter((c) => !pk.includes(c));
  if (selfCols.length) for (const r of deferred) sql.push(`UPDATE ${t} SET ${selfCols.map((c) => `${qi(c)} = NULL`).join(', ')} WHERE ${pkWhere(pk, r)};`);
  for (const r of [...ordered, ...deferred].reverse()) sql.push(`DELETE FROM ${t} WHERE ${pkWhere(pk, r)};`);
  for (const u of updated) sql.push(`UPDATE ${t} SET ${u.changes.map((c) => `${qi(c.col)} = ${ql(c.from)}`).join(', ')} WHERE ${pkWhere(pk, u.dest)};`);
  sql.push('COMMIT;');
  void prep;
  return { json, sql: sql.join('\n') + '\n' };
}

async function cmdApply(cfg, opts) {
  if (!cfg.dest || !cfg.dest.databaseUrl) fail('config.dest.databaseUrl is missing', 2);
  return withSource(cfg, opts, (source) => applyWithSource(cfg, opts, source));
}

async function applyWithSource(cfg, opts, source) {
  printSourceLabel(source);
  const { names, warnings } = await resolveFromSource(cfg, opts, source);
  warnings.forEach((x) => console.error(`WARNING: ${x}`));
  const plans = await planAll(cfg, opts, names, source);
  console.log('');
  const t = printSummary(plans, opts);
  const probs = plans.flatMap((p) => p.problems || []);
  probs.forEach((x) => console.log(`REFUSED: ${x}`));
  const todo = plans.filter((p) => !p.skip && p.stmts.length);
  if (opts.insertOnly) console.log('(--insert-only: ไม่ update แถวที่ต่าง)');
  for (const p of todo) {
    console.log(`\n## ${p.name}  (+${p.diff.insert.length} insert${opts.insertOnly ? '' : `, ~${p.diff.update.length} update`})`);
    console.log('BEGIN;');
    p.stmts.forEach((s) => console.log(s));
    console.log('COMMIT;');
  }
  if (probs.length) {
    console.log('\nStopped: nothing was executed. แก้ที่ REFUSED ก่อน');
    process.exitCode = 1;
    return;
  }
  if (!todo.length) return console.log('\nNothing to apply.');
  if (t.onlyDest) console.log(`\nหมายเหตุ: only-in-dest ${t.onlyDest} แถว ไม่ถูกลบ`);
  const target = `${describeTarget(cfg.dest.databaseUrl)}#${cfg.dest.schema || 'public'}`;
  if (!opts.approve) {
    if (!(await confirm(`\nExecute ${todo.length} table(s) on ${target}, one transaction each?`))) {
      console.log('\nDRY-RUN only: nothing was executed. Re-run with --approve to execute.');
      return;
    }
  }
  const stamp = stampNow();
  const dir = path.join(PKG_DIR, 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const done = [];
  for (const p of todo) {
    n++;
    const { client, schema } = await openClient('dest', cfg.dest, { readOnly: false });
    try {
      await client.query(`LOCK TABLE ${qt(schema, p.name)} IN SHARE ROW EXCLUSIVE MODE`);
      // อ่าน dest ใน transaction แล้วคำนวณใหม่ ต้องได้ SQL เดิมที่เห็นตอน dry-run
      const dstRows = await readRows(client, schema, p.dstCat, p.prep.common);
      const cur = await finishPlan({ name: p.name, srcCat: p.srcCat, dstCat: p.dstCat, prep: p.prep, srcRows: p.srcRows, dstRows, seq: await readSeq(client, schema, p.dstCat), dc: client, ds: schema, runSet: new Set(names), insertOnly: opts.insertOnly });
      if (cur.problems.length || JSON.stringify(cur.stmts) !== JSON.stringify(p.stmts)) {
        throw new Error(`dest ของ ${p.name} เปลี่ยนไปตั้งแต่ dry-run (SQL ไม่ตรงกับที่แสดง) ไม่รัน: ให้รันใหม่`);
      }
      const b = backupFor(cur, schema, stamp, target);
      const base = path.join(dir, `${String(n).padStart(2, '0')}-${p.name}`);
      fs.writeFileSync(`${base}.json`, JSON.stringify(b.json, null, 2));
      fs.writeFileSync(`${base}.rollback.sql`, b.sql);
      for (const s of p.stmts) await client.query(s);
      await client.query('COMMIT');
      done.push(p.name);
      console.log(`\n[${p.name}] applied: +${p.diff.insert.length} insert${opts.insertOnly ? '' : `, ~${p.diff.update.length} update`}  (backup backups/${stamp}/${path.basename(base)}.json)`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`\n[${p.name}] FAILED, rolled back: ${e.message}`);
      console.error(`applied แล้ว: ${done.length ? done.join(', ') : '(ไม่มี)'}  ที่เหลือไม่ถูกรัน`);
      process.exitCode = 1;
      return;
    } finally {
      await client.end().catch(() => {});
    }
  }
  console.log(`\nDone: ${done.length} table(s). backup: backups/${stamp}/ (มี .rollback.sql ต่อ table)`);
  console.log('REMINDER: Directus cache อาจยังเป็นข้อมูลเก่า ถ้าไม่เห็นข้อมูลใหม่ให้ clear cache / restart Directus');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.cmd || opts.cmd === 'help') return usage();
  if (!['export', 'list', 'diff', 'apply'].includes(opts.cmd)) fail(`unknown command: ${opts.cmd}`, 2);
  const cfg = loadConfig(opts.config);
  if (opts.cmd === 'export') return cmdExport(cfg, opts);
  if (opts.cmd === 'list') return cmdList(cfg, opts);
  if (opts.cmd === 'diff') return cmdDiff(cfg, opts);
  return cmdApply(cfg, opts);
}

export { DEFAULTS, parseArgs, targetKey, readCatalog, readRows, readSeq, planOne, finishPlan, planAll, qi, qt, ql, snapshotDirOf };

const invokedAsCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  });
}
