#!/usr/bin/env node
/**
 * Directus schema sync (read-only): compare Directus metadata + real Postgres
 * schema between a source (dev) and a dest (prod) via a git-mediated snapshot.
 *
 *   export    live source  -> exports/            (commit these files)
 *   compare   snapshot     vs live dest           (default)
 *   compare --live         live source vs live dest
 *   diff A B               two snapshot dirs, offline
 *
 * Never writes to any database. All reads run inside a READ ONLY transaction.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  snapshotDir: 'exports',
  excludeTables: ['directus_*'],
  includeIndexes: true,
  ignoreKeys: {
    directus_collections: ['sort'],
    directus_fields: ['id', 'sort'],
    directus_relations: ['id'],
  },
};

const SECTIONS = [
  { name: 'directus_collections', file: 'directus_collections.json', pretty: true, key: (r) => r.collection },
  { name: 'directus_fields', file: 'directus_fields.json', pretty: true, key: (r) => `${r.collection}.${r.field}` },
  { name: 'directus_relations', file: 'directus_relations.json', pretty: true, key: (r) => `${r.many_collection}.${r.many_field}` },
  { name: 'pg_columns', file: 'pg_columns.json', key: (r) => `${r.table}.${r.column}` },
  { name: 'pg_constraints', file: 'pg_constraints.json', key: (r) => `${r.table}.${r.name}` },
  { name: 'pg_indexes', file: 'pg_indexes.json', key: (r) => `${r.table}.${r.name}` },
];

function usage() {
  console.log(`schema-sync — Directus schema (collections/fields/relations + Postgres columns)

Package: directus-schema-sync/ (read-only, never writes to a DB)

Commands:
  export               Read source DB -> exports/ (commit these files)
  compare              Diff committed snapshot vs live dest (default)
  compare --live       Diff live source vs live dest (needs both)
  diff <dirA> <dirB>   Diff two snapshot directories (offline)
  help                 Show this help

Options:
  --config PATH        JSON config (default: schema.config.json)
  --snapshot DIR       Snapshot directory (default: exports); alias --out for export
  --strict             Exit 1 if drift is found
  --json               Print the diff as JSON instead of the text report

Legend:  - only in source/snapshot   + only in dest   ~ differs (source -> dest)

Config: copy schema.config.example.json -> schema.config.json (gitignored)
Docs:   README.md, docs/runbook.md`);
}

// ---------------------------------------------------------------- args/config
function parseArgs(argv) {
  const o = { cmd: '', config: null, snapshot: null, strict: false, json: false, live: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`, 2);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') o.cmd = o.cmd || 'help';
    else if (a === '--config') o.config = need();
    else if (a === '--snapshot' || a === '--out') o.snapshot = need();
    else if (a === '--strict') o.strict = true;
    else if (a === '--json') o.json = true;
    else if (a === '--live') o.live = true;
    else if (a.startsWith('--')) fail(`unknown option: ${a}`, 2);
    else if (!o.cmd) o.cmd = a;
    else o.rest.push(a);
  }
  return o;
}

function fail(msg, code = 1) {
  console.error(`ERROR: ${msg}`);
  process.exit(code);
}

function loadConfig(file) {
  const p = path.resolve(PKG_DIR, file || 'schema.config.json');
  if (!fs.existsSync(p)) {
    fail(`config not found: ${p}\nCopy schema.config.example.json -> schema.config.json and fill it in.`, 2);
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    fail(`invalid JSON in ${p}: ${e.message}`, 2);
  }
  return {
    ...DEFAULTS,
    ...cfg,
    ignoreKeys: { ...DEFAULTS.ignoreKeys, ...(cfg.ignoreKeys || {}) },
  };
}

// ----------------------------------------------------------------- connection
// Lenient URL parser: split credentials on the LAST '@' so an un-encoded '@' in
// the password still works (flows-sync URLs in the wild have this).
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

async function withReadOnlyClient(side, conf, fn) {
  if (!conf || !conf.databaseUrl) fail(`config.${side}.databaseUrl is missing`, 2);
  const schema = conf.schema || 'public';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) fail(`config.${side}.schema has unsafe characters: ${schema}`, 2);
  const client = new pg.Client({ ...parseDbUrl(conf.databaseUrl), connectionTimeoutMillis: 15000 });
  console.error(`Connecting to ${side}: ${describeTarget(conf.databaseUrl)} (schema ${schema}, read-only)`);
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    return await fn(client, schema);
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    await client.end();
  }
}

// ---------------------------------------------------------------- normalizing
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

function normRow(row, ignore = []) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (ignore.includes(k) || v === null || v === undefined) continue;
    out[k] = v instanceof Date ? v.toISOString() : sortKeys(v);
  }
  return sortKeys(out);
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function globToRe(g) {
  return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
}

function stripSchema(str, schema) {
  if (typeof str !== 'string') return str;
  return str.replace(new RegExp(`(^|[^\\w])("?)${schema}\\2\\.`, 'g'), '$1');
}

// ----------------------------------------------------------------- read live
async function readLive(client, schema, cfg) {
  const excl = (cfg.excludeTables || []).map(globToRe);
  const keep = (t) => !excl.some((re) => re.test(t));
  const q = (sql, params = []) => client.query(sql, params).then((r) => r.rows);

  const directus = {};
  for (const [name, orderBy] of [
    ['directus_collections', 'collection'],
    ['directus_fields', 'collection, field'],
    ['directus_relations', 'many_collection, many_field'],
  ]) {
    try {
      directus[name] = await q(`select * from "${schema}"."${name}" order by ${orderBy}`);
    } catch (e) {
      throw new Error(`cannot read ${schema}.${name}: ${e.message}`);
    }
  }

  const ign = cfg.ignoreKeys || {};
  const data = {};
  data.directus_collections = directus.directus_collections
    .filter((r) => keep(r.collection))
    .map((r) => normRow(r, ign.directus_collections));
  data.directus_fields = directus.directus_fields
    .filter((r) => keep(r.collection))
    .map((r) => normRow(r, ign.directus_fields));
  data.directus_relations = directus.directus_relations
    .filter((r) => keep(r.many_collection))
    .map((r) => normRow(r, ign.directus_relations));

  const cols = await q(
    `select c.table_name, c.column_name, c.data_type, c.udt_name, c.character_maximum_length,
            c.numeric_precision, c.numeric_scale, c.is_nullable, c.column_default,
            c.is_identity, c.identity_generation, c.is_generated, c.generation_expression
       from information_schema.columns c
       join information_schema.tables t
         on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema = $1`,
    [schema],
  );
  data.pg_columns = cols
    .filter((c) => keep(c.table_name))
    .map((c) => {
      const special = c.data_type === 'USER-DEFINED' || c.data_type === 'ARRAY';
      return normRow({
        table: c.table_name,
        column: c.column_name,
        data_type: c.data_type,
        udt_name: special ? c.udt_name : null,
        max_length: c.character_maximum_length,
        precision: c.data_type === 'numeric' ? c.numeric_precision : null,
        scale: c.data_type === 'numeric' ? c.numeric_scale : null,
        nullable: c.is_nullable === 'YES',
        default: stripSchema(c.column_default, schema),
        identity: c.is_identity === 'YES' ? c.identity_generation : null,
        generated: c.is_generated === 'ALWAYS' ? stripSchema(c.generation_expression, schema) : null,
      });
    });

  const cons = await q(
    `select cl.relname as table_name, con.conname, con.contype, pg_get_constraintdef(con.oid) as def
       from pg_constraint con
       join pg_class cl on cl.oid = con.conrelid
       join pg_namespace n on n.oid = cl.relnamespace
      where n.nspname = $1 and con.contype in ('p','u','f','c') and cl.relkind in ('r','p')`,
    [schema],
  );
  const ctype = { p: 'primary key', u: 'unique', f: 'foreign key', c: 'check' };
  data.pg_constraints = cons
    .filter((c) => keep(c.table_name))
    .map((c) => normRow({ table: c.table_name, name: c.conname, type: ctype[c.contype], def: stripSchema(c.def, schema) }));

  if (cfg.includeIndexes === false) {
    data.pg_indexes = [];
  } else {
    // indexes that back a PK/unique constraint are already covered by pg_constraints
    const idx = await q(
      `select i.tablename, i.indexname, i.indexdef
         from pg_indexes i
        where i.schemaname = $1
          and i.indexname not in (
            select ic.relname from pg_constraint con
              join pg_class ic on ic.oid = con.conindid
              join pg_namespace n on n.oid = ic.relnamespace
             where n.nspname = $1)`,
      [schema],
    );
    data.pg_indexes = idx
      .filter((i) => keep(i.tablename))
      .map((i) => normRow({ table: i.tablename, name: i.indexname, def: stripSchema(i.indexdef, schema) }));
  }

  for (const s of SECTIONS) data[s.name].sort((a, b) => cmp(s.key(a), s.key(b)));
  return data;
}

// ------------------------------------------------------------ snapshot files
function writeSnapshot(dir, data, meta) {
  fs.mkdirSync(dir, { recursive: true });
  for (const s of SECTIONS) {
    const rows = data[s.name];
    const body = s.pretty
      ? JSON.stringify(rows, null, 2) + '\n'
      : rows.length
        ? '[\n' + rows.map((r) => '  ' + JSON.stringify(r)).join(',\n') + '\n]\n'
        : '[]\n';
    fs.writeFileSync(path.join(dir, s.file), body);
  }
  const counts = Object.fromEntries(SECTIONS.map((s) => [s.name, data[s.name].length]));
  const tables = new Set(data.pg_columns.map((c) => c.table)).size;
  fs.writeFileSync(
    path.join(dir, 'MANIFEST.json'),
    JSON.stringify({ tool: 'directus-schema-sync', exportedAt: meta.exportedAt, schema: meta.schema, counts: { ...counts, pg_tables: tables } }, null, 2) + '\n',
  );
  return { counts, tables };
}

function readSnapshot(dir) {
  const abs = path.resolve(PKG_DIR, dir);
  const data = {};
  for (const s of SECTIONS) {
    const f = path.join(abs, s.file);
    if (!fs.existsSync(f)) fail(`snapshot file missing: ${f}\nRun 'export' first (or check --snapshot).`, 2);
    data[s.name] = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  return data;
}

// ----------------------------------------------------------------------- diff
const eq = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function propChanges(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => !eq(a[k], b[k])).map((k) => ({ prop: k, from: a[k], to: b[k] }));
}

function diffSection(s, A, B, skipA = () => false, skipB = () => false) {
  const ma = new Map(A.map((r) => [s.key(r), r]));
  const mb = new Map(B.map((r) => [s.key(r), r]));
  const res = { onlyA: [], onlyB: [], changed: [] };
  for (const [k, r] of ma) {
    if (skipA(r)) continue;
    if (!mb.has(k)) res.onlyA.push(r);
    else if (!eq(r, mb.get(k))) res.changed.push({ key: k, changes: propChanges(r, mb.get(k)), a: r, b: mb.get(k) });
  }
  for (const [k, r] of mb) {
    if (skipB(r)) continue;
    if (!ma.has(k)) res.onlyB.push(r);
  }
  res.changed.sort((x, y) => cmp(x.key, y.key));
  return res;
}

function diffAll(A, B) {
  const tablesA = new Set(A.pg_columns.map((c) => c.table));
  const tablesB = new Set(B.pg_columns.map((c) => c.table));
  const collA = new Set(A.directus_collections.map((c) => c.collection));
  const collB = new Set(B.directus_collections.map((c) => c.collection));
  const out = {
    tables: {
      onlyA: [...tablesA].filter((t) => !tablesB.has(t)).sort(),
      onlyB: [...tablesB].filter((t) => !tablesA.has(t)).sort(),
    },
    collections: {
      onlyA: [...collA].filter((t) => !collB.has(t)).sort(),
      onlyB: [...collB].filter((t) => !collA.has(t)).sort(),
    },
  };
  const bySec = Object.fromEntries(SECTIONS.map((s) => [s.name, s]));
  // table-level rows: skip tables that exist on only one side (reported once above)
  const tSkipA = (r) => !tablesB.has(r.table);
  const tSkipB = (r) => !tablesA.has(r.table);
  out.columns = diffSection(bySec.pg_columns, A.pg_columns, B.pg_columns, tSkipA, tSkipB);
  out.constraints = diffSection(bySec.pg_constraints, A.pg_constraints, B.pg_constraints, tSkipA, tSkipB);
  out.indexes = diffSection(bySec.pg_indexes, A.pg_indexes, B.pg_indexes, tSkipA, tSkipB);
  // directus: skip rows under collections that exist on one side only
  const cSkipA = (r) => !collB.has(r.collection ?? r.many_collection);
  const cSkipB = (r) => !collA.has(r.collection ?? r.many_collection);
  out.directusCollections = diffSection(bySec.directus_collections, A.directus_collections, B.directus_collections);
  out.fields = diffSection(bySec.directus_fields, A.directus_fields, B.directus_fields, cSkipA, cSkipB);
  out.relations = diffSection(bySec.directus_relations, A.directus_relations, B.directus_relations, cSkipA, cSkipB);
  out.drift = countDrift(out);
  return out;
}

function countDrift(d) {
  let n = d.tables.onlyA.length + d.tables.onlyB.length;
  for (const k of ['columns', 'constraints', 'indexes', 'directusCollections', 'fields', 'relations']) {
    n += d[k].onlyA.length + d[k].onlyB.length + d[k].changed.length;
  }
  return n;
}

// --------------------------------------------------------------------- report
function colDesc(c) {
  let t = c.udt_name || c.data_type;
  if (c.max_length != null) t += `(${c.max_length})`;
  else if (c.precision != null) t += `(${c.precision},${c.scale ?? 0})`;
  const bits = [t, c.nullable ? 'NULL' : 'NOT NULL'];
  if (c.default != null) bits.push(`default ${c.default}`);
  if (c.identity) bits.push(`identity ${c.identity}`);
  if (c.generated) bits.push(`generated ${c.generated}`);
  return bits.join(' ');
}

const fmtVal = (v) => (v === undefined ? '(unset)' : typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v));

function changeLine(c) {
  return `${c.prop}: ${fmtVal(c.from)} -> ${fmtVal(c.to)}`;
}

function report(d, labels) {
  const L = [];
  const section = (title, count) => L.push('', `== ${title}${count ? ` (${count})` : ''} ==`);
  const rowsOf = (x) => x.onlyA.length + x.onlyB.length + x.changed.length;

  L.push(`Schema diff   source: ${labels.a}   dest: ${labels.b}`);
  L.push('  - only in source   + only in dest   ~ differs (source -> dest)');

  const nt = d.tables.onlyA.length + d.tables.onlyB.length;
  if (nt) {
    section('Postgres tables', nt);
    d.tables.onlyA.forEach((t) => L.push(`- ${t}`));
    d.tables.onlyB.forEach((t) => L.push(`+ ${t}`));
  }
  if (rowsOf(d.columns)) {
    section('Postgres columns', rowsOf(d.columns));
    d.columns.onlyA.forEach((r) => L.push(`- ${r.table}.${r.column}  ${colDesc(r)}`));
    d.columns.onlyB.forEach((r) => L.push(`+ ${r.table}.${r.column}  ${colDesc(r)}`));
    d.columns.changed.forEach((r) => L.push(`~ ${r.key}  ${r.changes.map(changeLine).join('; ')}`));
  }
  if (rowsOf(d.constraints)) {
    section('Constraints (PK / unique / FK / check)', rowsOf(d.constraints));
    d.constraints.onlyA.forEach((r) => L.push(`- ${r.table}.${r.name}  ${r.type}: ${r.def}`));
    d.constraints.onlyB.forEach((r) => L.push(`+ ${r.table}.${r.name}  ${r.type}: ${r.def}`));
    d.constraints.changed.forEach((r) => L.push(`~ ${r.key}  ${r.changes.map(changeLine).join('; ')}`));
  }
  if (rowsOf(d.indexes)) {
    section('Indexes', rowsOf(d.indexes));
    d.indexes.onlyA.forEach((r) => L.push(`- ${r.table}.${r.name}  ${r.def}`));
    d.indexes.onlyB.forEach((r) => L.push(`+ ${r.table}.${r.name}  ${r.def}`));
    d.indexes.changed.forEach((r) => L.push(`~ ${r.key}  ${r.changes.map(changeLine).join('; ')}`));
  }

  const ncol = rowsOf(d.directusCollections);
  if (ncol) {
    section('Directus collections', ncol);
    d.directusCollections.onlyA.forEach((r) => L.push(`- ${r.collection}`));
    d.directusCollections.onlyB.forEach((r) => L.push(`+ ${r.collection}`));
    d.directusCollections.changed.forEach((r) => L.push(`~ ${r.key}  ${r.changes.map(changeLine).join('; ')}`));
  }
  if (rowsOf(d.fields)) {
    section('Directus fields', rowsOf(d.fields));
    d.fields.onlyA.forEach((r) => L.push(`- ${r.collection}.${r.field}${r.interface ? `  [${r.interface}]` : ''}`));
    d.fields.onlyB.forEach((r) => L.push(`+ ${r.collection}.${r.field}${r.interface ? `  [${r.interface}]` : ''}`));
    d.fields.changed.forEach((r) => L.push(`~ ${r.key}  ${r.changes.map(changeLine).join('; ')}`));
  }
  if (rowsOf(d.relations)) {
    section('Directus relations', rowsOf(d.relations));
    const rl = (r) => `${r.many_collection}.${r.many_field} -> ${r.one_collection ?? '?'}`;
    d.relations.onlyA.forEach((r) => L.push(`- ${rl(r)}`));
    d.relations.onlyB.forEach((r) => L.push(`+ ${rl(r)}`));
    d.relations.changed.forEach((r) => L.push(`~ ${r.key}  ${r.changes.map(changeLine).join('; ')}`));
  }

  L.push('');
  L.push(d.drift === 0 ? 'No drift: source and dest match.' : `Drift: ${d.drift} difference(s).`);
  return L.join('\n');
}

function emit(d, labels, opts) {
  if (opts.json) {
    const strip = (x) => (x && x.changed ? { ...x, changed: x.changed.map(({ key, changes }) => ({ key, changes })) } : x);
    const o = { ...d };
    for (const k of ['columns', 'constraints', 'indexes', 'directusCollections', 'fields', 'relations']) o[k] = strip(d[k]);
    console.log(JSON.stringify(o, null, 2));
  } else {
    console.log(report(d, labels));
  }
  if (opts.strict && d.drift > 0) process.exit(1);
}

// ------------------------------------------------------------------- commands
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts.cmd || 'compare';
  if (cmd === 'help') return usage();

  if (cmd === 'diff') {
    if (opts.rest.length !== 2) fail('usage: diff <dirA> <dirB>', 2);
    const [a, b] = opts.rest;
    return emit(diffAll(readSnapshot(a), readSnapshot(b)), { a, b }, opts);
  }

  const cfg = loadConfig(opts.config);
  const snapDir = opts.snapshot || cfg.snapshotDir;

  if (cmd === 'export') {
    const data = await withReadOnlyClient('source', cfg.source, (c, s) => readLive(c, s, cfg));
    const abs = path.resolve(PKG_DIR, snapDir);
    const { counts, tables } = writeSnapshot(abs, data, { exportedAt: new Date().toISOString(), schema: cfg.source.schema || 'public' });
    console.log(`Exported to ${abs}`);
    console.log(`  tables=${tables} columns=${counts.pg_columns} constraints=${counts.pg_constraints} indexes=${counts.pg_indexes}`);
    console.log(`  directus: collections=${counts.directus_collections} fields=${counts.directus_fields} relations=${counts.directus_relations}`);
    console.log('Next: review `git diff exports/`, then git add + commit + push.');
    return;
  }

  if (cmd === 'compare') {
    let A, labelA;
    if (opts.live) {
      A = await withReadOnlyClient('source', cfg.source, (c, s) => readLive(c, s, cfg));
      labelA = `live ${describeTarget(cfg.source.databaseUrl)}`;
    } else {
      A = readSnapshot(snapDir);
      labelA = `snapshot ${snapDir}`;
    }
    const B = await withReadOnlyClient('dest', cfg.dest, (c, s) => readLive(c, s, cfg));
    return emit(diffAll(A, B), { a: labelA, b: `live ${describeTarget(cfg.dest.databaseUrl)}` }, opts);
  }

  fail(`unknown command: ${cmd}`, 2);
}

main().catch((e) => {
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
});
