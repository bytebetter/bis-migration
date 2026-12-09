#!/usr/bin/env node
/**
 * Directus schema sync: compare Directus metadata + real Postgres
 * schema between a source (dev) and a dest (prod) via a git-mediated snapshot.
 *
 *   export    live source  -> exports/            (commit these files)
 *   compare   snapshot     vs live dest           (default)
 *   compare --live         live source vs live dest
 *   diff A B               two snapshot dirs, offline
 *   plan                   list drift items with stable ids (snapshot or --live source vs dest)
 *   apply <id|pattern>...  make dest match source for those items only (dry-run unless --approve;
 *                           * in an id is a glob against the current plan)
 *
 * export/compare/diff/plan never write to any database (READ ONLY transactions).
 * Only `apply --approve` (or typing yes) writes, and only to config.dest.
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
  includePermissions: true,
  ignoreKeys: {
    directus_collections: ['sort'],
    directus_fields: ['id', 'sort'],
    directus_relations: ['id'],
    directus_access: ['sort'],
  },
};

const SECTIONS = [
  { name: 'directus_collections', file: 'directus_collections.json', pretty: true, key: (r) => r.collection },
  { name: 'directus_fields', file: 'directus_fields.json', pretty: true, key: (r) => `${r.collection}.${r.field}` },
  { name: 'directus_relations', file: 'directus_relations.json', pretty: true, key: (r) => `${r.many_collection}.${r.many_field}` },
  { name: 'pg_columns', file: 'pg_columns.json', key: (r) => `${r.table}.${r.column}` },
  { name: 'pg_constraints', file: 'pg_constraints.json', key: (r) => `${r.table}.${r.name}` },
  { name: 'pg_indexes', file: 'pg_indexes.json', key: (r) => `${r.table}.${r.name}` },
  // roles / policies / permissions are matched by NAME (ids differ per environment)
  { name: 'directus_roles', file: 'directus_roles.json', pretty: true, auth: true, key: (r) => r.name },
  { name: 'directus_policies', file: 'directus_policies.json', pretty: true, auth: true, key: (r) => r.name },
  { name: 'directus_access', file: 'directus_access.json', auth: true, key: (r) => `${r.role ?? '(public)'}→${r.policy}` },
  { name: 'directus_permissions', file: 'directus_permissions.json', auth: true, key: (r) => `${r.policy}/${r.collection}/${r.action}` },
];
const AUTH_SECTIONS = SECTIONS.filter((s) => s.auth).map((s) => s.name);

function usage() {
  console.log(`schema-sync — Directus schema (collections/fields/relations + Postgres columns)

Package: directus-schema-sync/ (only 'apply --approve' writes, and only to dest)

Commands:
  export               Read source DB -> exports/ (commit these files)
  compare              Diff committed snapshot vs live dest (default)
  compare --live       Diff live source vs live dest (needs both)
  diff <dirA> <dirB>   Diff two snapshot directories (offline)
  plan                 List every drift item with a stable id (add / change / only-in-dest)
  apply <id|pattern>... Print the SQL that makes dest match source for those items (dry-run);
                       executes only with --approve or typing yes. One transaction per item,
                       dest rows/DDL backed up to backups/<stamp>/ first. Add/change only.
                       A * in an id is a glob against the current plan
                       (field:appointment.*, permission:Office Front/*, table:billing_*, or *).
                       only-in-dest (drops) are skipped; a pattern that matches nothing is an error.
                       Dry-run prints the expanded id list first. A bare * matches every type — review it.
  help                 Show this help

Options:
  --config PATH        JSON config (default: schema.config.json)
  --snapshot DIR       Snapshot directory (default: exports); alias --out for export
  --strict             Exit 1 if drift is found
  --json               Print the diff/plan as JSON instead of the text report
  --live               compare/plan/apply: read source live instead of the snapshot
  --type a,b           plan: only these item types (table,collection,column,constraint,index,field,relation,role,policy,access,permission)
  --approve            apply: execute without prompting (still prints the SQL first)
  --with-relation      apply field:X / table:X: also insert the Directus relation row(s)
  --defer-fks          apply table:X: skip FKs to tables still missing in dest (they stay as constraint: items)

Legend:  - only in source/snapshot   + only in dest   ~ differs (dest -> source, i.e. current dest -> new value)

Config: copy schema.config.example.json -> schema.config.json (gitignored)
Docs:   README.md, docs/runbook.md`);
}

// ---------------------------------------------------------------- args/config
function parseArgs(argv) {
  const o = { cmd: '', config: null, snapshot: null, strict: false, json: false, live: false, approve: false, withRelation: false, deferFks: false, allowDrop: false, type: null, rest: [] };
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
    else if (a === '--approve') o.approve = true;
    else if (a === '--with-relation') o.withRelation = true;
    else if (a === '--defer-fks') o.deferFks = true;
    else if (a === '--allow-drop') o.allowDrop = true;
    else if (a === '--type') o.type = need();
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
            c.is_identity, c.identity_generation, c.is_generated, c.generation_expression, c.ordinal_position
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

  // source column order (ordinal_position) so apply can CREATE TABLE faithfully; not part of the diff
  const orderMap = new Map();
  for (const c of [...cols].filter((x) => keep(x.table_name)).sort((x, y) => cmp(x.table_name, y.table_name) || x.ordinal_position - y.ordinal_position)) {
    if (!orderMap.has(c.table_name)) orderMap.set(c.table_name, []);
    orderMap.get(c.table_name).push(c.column_name);
  }
  data.pg_column_order = [...orderMap.entries()].map(([table, columns]) => ({ table, columns }));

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

  // Unfiltered dest catalog (includes directus_* system tables). Used only for
  // existence/type checks during apply — excludeTables still hides them from the snapshot/diff.
  data.catalog = {
    tables: [...new Set(cols.map((c) => c.table_name))].sort(),
    columns: cols.map((c) => ({
      table: c.table_name,
      column: c.column_name,
      data_type: c.data_type,
      udt_name: c.udt_name,
      nullable: c.is_nullable === 'YES',
    })),
    collections: directus.directus_collections.map((r) => r.collection),
  };

  for (const n of AUTH_SECTIONS) data[n] = [];
  if (cfg.includePermissions === false) {
    data.no_auth = true;
  } else {
    await readAuth(q, schema, ign, data);
  }

  for (const s of SECTIONS) data[s.name].sort((a, b) => cmp(s.key(a), s.key(b)) || cmp(JSON.stringify(a), JSON.stringify(b)));
  return data;
}

const emptyToNull = (v) => (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length ? null : v);

async function readAuth(q, schema, ign, data) {
  const T = (n) => qt(schema, n);
  let roles, policies, access, perms;
  try {
    roles = await q(`select r.*, pr.name as __parent_name from ${T('directus_roles')} r left join ${T('directus_roles')} pr on pr.id = r.parent`);
    policies = await q(`select * from ${T('directus_policies')}`);
    // role/public links only; user-level access differs per environment and is skipped
    access = await q(
      `select a.*, r.name as __role_name, p.name as __policy_name from ${T('directus_access')} a
         left join ${T('directus_roles')} r on r.id = a.role
         left join ${T('directus_policies')} p on p.id = a.policy
        where a."user" is null`,
    );
    perms = await q(`select pm.*, p.name as __policy_name from ${T('directus_permissions')} pm left join ${T('directus_policies')} p on p.id = pm.policy`);
  } catch (e) {
    throw new Error(`cannot read Directus roles/policies/permissions (Directus 11 model needed; set "includePermissions": false to skip): ${e.message}`);
  }
  data.directus_roles = roles.map((r) => {
    const { id, parent, __parent_name, ...rest } = r;
    return normRow({ ...rest, parent: __parent_name }, ign.directus_roles);
  });
  data.directus_policies = policies.map((r) => {
    const { id, ...rest } = r;
    return normRow(rest, ign.directus_policies);
  });
  data.directus_access = access
    .filter((r) => r.__policy_name != null)
    .map((r) => normRow({ role: r.__role_name, policy: r.__policy_name, sort: r.sort }, ign.directus_access));
  data.directus_permissions = perms
    .filter((r) => r.__policy_name != null)
    .map((r) => {
      const { id, policy, __policy_name, fields, permissions, validation, presets, ...rest } = r;
      const f = typeof fields === 'string' ? [...new Set(fields.split(',').map((x) => x.trim()).filter(Boolean))].sort() : null;
      return normRow(
        { ...rest, policy: __policy_name, fields: f && f.length ? f : null, permissions: emptyToNull(permissions), validation: emptyToNull(validation), presets: emptyToNull(presets) },
        ign.directus_permissions,
      );
    });
}

// ------------------------------------------------------------ snapshot files
function writeSnapshot(dir, data, meta) {
  fs.mkdirSync(dir, { recursive: true });
  for (const s of SECTIONS) {
    if (s.auth && data.no_auth) continue;
    const rows = data[s.name];
    const body = s.pretty
      ? JSON.stringify(rows, null, 2) + '\n'
      : rows.length
        ? '[\n' + rows.map((r) => '  ' + JSON.stringify(r)).join(',\n') + '\n]\n'
        : '[]\n';
    fs.writeFileSync(path.join(dir, s.file), body);
  }
  if (data.pg_column_order) {
    const rows = data.pg_column_order;
    fs.writeFileSync(path.join(dir, 'pg_column_order.json'), rows.length ? '[\n' + rows.map((r) => '  ' + JSON.stringify(r)).join(',\n') + '\n]\n' : '[]\n');
  }
  const counts = Object.fromEntries(SECTIONS.filter((s) => !(s.auth && data.no_auth)).map((s) => [s.name, data[s.name].length]));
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
    if (s.auth && !fs.existsSync(f)) {
      data[s.name] = [];
      data.no_auth = true;
      continue;
    }
    if (!fs.existsSync(f)) fail(`snapshot file missing: ${f}\nRun 'export' first (or check --snapshot).`, 2);
    data[s.name] = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  const of = path.join(abs, 'pg_column_order.json');
  data.pg_column_order = fs.existsSync(of) ? JSON.parse(fs.readFileSync(of, 'utf8')) : null;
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
  Object.assign(out, diffAuth(A, B, bySec));
  filterMissingDestCols(out, B);
  out.drift = countDrift(out);
  return out;
}

const EMPTY_DIFF = () => ({ onlyA: [], onlyB: [], changed: [] });

function diffAuth(A, B, bySec) {
  const out = { roles: EMPTY_DIFF(), policies: EMPTY_DIFF(), access: EMPTY_DIFF(), permissions: EMPTY_DIFF(), dupes: [], authSkipped: !!(A.no_auth || B.no_auth) };
  if (out.authSkipped) return out;
  // a key that appears twice on either side is ambiguous: report it and leave it out of the diff on both sides
  const dupKeys = {};
  for (const name of AUTH_SECTIONS) {
    dupKeys[name] = new Set();
    for (const [side, M] of [['source', A], ['dest', B]]) {
      const n = new Map();
      for (const r of M[name]) n.set(bySec[name].key(r), (n.get(bySec[name].key(r)) || 0) + 1);
      for (const [key, count] of n) {
        if (count > 1) {
          out.dupes.push({ section: name, side, key, count });
          dupKeys[name].add(key);
        }
      }
    }
  }
  const uniq = (name, rows) => rows.filter((r) => !dupKeys[name].has(bySec[name].key(r)));
  const names = (M, sec) => new Set(M[sec].map((r) => r.name));
  const polA = names(A, 'directus_policies');
  const polB = names(B, 'directus_policies');
  const roleA = names(A, 'directus_roles');
  const roleB = names(B, 'directus_roles');
  // rows under a policy/role that exists on one side only are covered by that policy/role item
  const accSkipA = (r) => !polB.has(r.policy) || (r.role != null && !roleB.has(r.role));
  const accSkipB = (r) => !polA.has(r.policy) || (r.role != null && !roleA.has(r.role));
  const permSkipA = (r) => !polB.has(r.policy);
  const permSkipB = (r) => !polA.has(r.policy);
  const u = (n) => [uniq(n, A[n]), uniq(n, B[n])];
  out.roles = diffSection(bySec.directus_roles, ...u('directus_roles'));
  out.policies = diffSection(bySec.directus_policies, ...u('directus_policies'));
  out.access = diffSection(bySec.directus_access, ...u('directus_access'), accSkipA, accSkipB);
  out.permissions = diffSection(bySec.directus_permissions, ...u('directus_permissions'), permSkipA, permSkipB);
  return out;
}

const DIFF_KEYS = ['columns', 'constraints', 'indexes', 'directusCollections', 'fields', 'relations', 'roles', 'policies', 'access', 'permissions'];

function countDrift(d) {
  let n = d.tables.onlyA.length + d.tables.onlyB.length;
  for (const k of DIFF_KEYS) {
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
  // from = source (the value apply writes), to = dest (current). Show current dest -> new value.
  return `${c.prop}: ${fmtVal(c.to)} -> ${fmtVal(c.from)}`;
}

function report(d, labels) {
  const L = [];
  const section = (title, count) => L.push('', `== ${title}${count ? ` (${count})` : ''} ==`);
  const rowsOf = (x) => x.onlyA.length + x.onlyB.length + x.changed.length;

  L.push(`Schema diff   source: ${labels.a}   dest: ${labels.b}`);
  L.push('  - only in source   + only in dest   ~ differs (dest -> source: current dest -> new value)');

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

  for (const [type, key, title] of [
    ['role', 'roles', 'Roles'],
    ['policy', 'policies', 'Policies'],
    ['access', 'access', 'Access (role → policy)'],
    ['permission', 'permissions', 'Permissions'],
  ]) {
    if (!rowsOf(d[key])) continue;
    section(title, rowsOf(d[key]));
    for (const i of itemsOfGroup(type, d[key])) {
      const sym = i.kind === 'add' ? '-' : i.kind === 'only-in-dest' ? '+' : '~';
      L.push(`${sym} ${i.key}  ${i.summary}`);
    }
  }
  if (d.authSkipped) L.push('', 'Note: roles/policies/permissions not compared (snapshot or dest has none; re-run export).');
  for (const x of d.dupes) L.push(`! duplicate ${x.section} key in ${x.side}: ${x.key} (x${x.count}); skipped, apply refuses it`);
  for (const w of d.colSkip || []) L.push(`! ${w}`);

  L.push('');
  L.push(d.drift === 0 ? 'No drift: source and dest match.' : `Drift: ${d.drift} difference(s).`);
  return L.join('\n');
}

function emit(d, labels, opts) {
  if (opts.json) {
    const strip = (x) => (x && x.changed ? { ...x, changed: x.changed.map(({ key, changes }) => ({ key, changes })) } : x);
    const o = { ...d };
    for (const k of DIFF_KEYS) o[k] = strip(d[k]);
    console.log(JSON.stringify(o, null, 2));
  } else {
    console.log(report(d, labels));
  }
  if (opts.strict && d.drift > 0) process.exit(1);
}

// ------------------------------------------------------------------ plan/apply
const TYPE_ORDER = ['table', 'collection', 'column', 'constraint', 'index', 'field', 'relation', 'role', 'policy', 'access', 'permission'];
// apply glob expansion uses this when a pattern spans types (permission before access)
const APPLY_TYPE_ORDER = ['table', 'collection', 'column', 'constraint', 'index', 'field', 'relation', 'role', 'policy', 'permission', 'access'];

function isGlob(s) {
  return s.includes('*');
}

function globToRegExp(pat) {
  let out = '^';
  for (const ch of pat) {
    if (ch === '*') out += '.*';
    else if (/[.+^${}()|[\]\\]/.test(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return new RegExp(out + '$');
}

function applyTypeRank(type) {
  const n = APPLY_TYPE_ORDER.indexOf(type);
  return n < 0 ? APPLY_TYPE_ORDER.length : n;
}

function sortApplyIds(ids, plan0) {
  return [...ids].sort((a, b) => {
    const ia = plan0.find((i) => i.id === a);
    const ib = plan0.find((i) => i.id === b);
    return applyTypeRank(ia && ia.type) - applyTypeRank(ib && ib.type) || cmp(a, b);
  });
}

function expandApplyIds(args, plan0) {
  const usedGlob = args.some(isGlob);
  const expanded = [];
  const seen = new Set();
  let skippedDrops = 0;
  const reports = [];
  for (const raw of args) {
    if (!isGlob(raw)) {
      if (!seen.has(raw)) {
        seen.add(raw);
        expanded.push(raw);
      }
      continue;
    }
    const re = globToRegExp(raw);
    const hits = plan0.filter((i) => re.test(i.id));
    const drops = hits.filter((i) => i.kind === 'only-in-dest');
    const keep = hits
      .filter((i) => i.kind !== 'only-in-dest')
      .sort((a, b) => applyTypeRank(a.type) - applyTypeRank(b.type) || cmp(a.id, b.id));
    if (!keep.length) {
      if (drops.length) {
        throw new Error(
          `pattern ${raw} matched only ${drops.length} only-in-dest (drop) item(s), which apply never executes.\nRun \`plan\` to see current ids.`,
        );
      }
      throw new Error(`pattern ${raw} matched nothing in the plan.\nRun \`plan\` to see current ids.`);
    }
    skippedDrops += drops.length;
    for (const i of keep) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      expanded.push(i.id);
    }
    const types = [...new Set(keep.map((i) => i.type))];
    reports.push({ pattern: raw, count: keep.length, types, skipped: drops.length });
  }
  return { ids: expanded, usedGlob, skippedDrops, reports };
}

function printExpansion(ids, skippedDrops, reports) {
  const dropNote = skippedDrops ? ` (skipped ${skippedDrops} only-in-dest)` : '';
  console.log(`\nExpanded to ${ids.length} item(s)${dropNote}:`);
  ids.forEach((id) => console.log(`  ${id}`));
  for (const r of reports) {
    if (r.pattern === '*') {
      console.log(
        `\nWARNING: pattern '*' matches every type in the plan (${r.types.join(', ')}; ${r.count} item(s)). Review the list above before approving.`,
      );
    } else if (r.types.length > 1) {
      console.log(`\nWARNING: pattern '${r.pattern}' spans types: ${r.types.join(', ')} (${r.count} item(s)).`);
    }
  }
}

const SECTION_OF = {
  column: 'pg_columns',
  constraint: 'pg_constraints',
  index: 'pg_indexes',
  collection: 'directus_collections',
  field: 'directus_fields',
  relation: 'directus_relations',
  role: 'directus_roles',
  policy: 'directus_policies',
  access: 'directus_access',
  permission: 'directus_permissions',
};
const SEC = Object.fromEntries(SECTIONS.map((s) => [s.name, s]));

const qi = (x) => `"${String(x).replace(/"/g, '""')}"`;
const qt = (schema, t) => `${qi(schema)}.${qi(t)}`;
const ql = (s) => `'${String(s).replace(/'/g, "''")}'`;
const raw = (sql) => ({ __sql: sql });
function lit(v) {
  if (v && typeof v === 'object' && v.__sql) return v.__sql;
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') return ql(JSON.stringify(v));
  return ql(v);
}

function itemId(type, key, row) {
  return type === 'index' ? `index:${row.name}` : `${type}:${key}`;
}

function makeItem(type, kind, row, other, changes) {
  const key = SEC[SECTION_OF[type]].key(row);
  return { id: itemId(type, key, row), type, kind, key, section: SECTION_OF[type], a: kind === 'only-in-dest' ? null : row, b: kind === 'only-in-dest' ? row : other || null, changes: changes || [], covers: [] };
}

function itemsOfGroup(type, g) {
  const out = [];
  g.onlyA.forEach((r) => out.push(makeItem(type, 'add', r)));
  g.onlyB.forEach((r) => out.push(makeItem(type, 'only-in-dest', r)));
  g.changed.forEach((c) => out.push(makeItem(type, 'change', c.a, c.b, c.changes)));
  out.forEach((i) => (i.summary = summarize(i)));
  return out;
}

function buildPlan(A, B) {
  const d = diffAll(A, B);
  const items = [];
  for (const t of d.tables.onlyA) items.push({ id: `table:${t}`, type: 'table', kind: 'add', key: t, a: null, b: null, changes: [], covers: [] });
  for (const t of d.tables.onlyB) items.push({ id: `table:${t}`, type: 'table', kind: 'only-in-dest', key: t, a: null, b: null, changes: [], covers: [] });
  const groups = [
    ['collection', d.directusCollections],
    ['column', d.columns],
    ['constraint', d.constraints],
    ['index', d.indexes],
    ['field', d.fields],
    ['relation', d.relations],
    ['role', d.roles],
    ['policy', d.policies],
    ['access', d.access],
    ['permission', d.permissions],
  ];
  for (const [type, g] of groups) items.push(...itemsOfGroup(type, g));
  // a new role/policy brings rows that are listed once it exists in dest
  for (const i of items) {
    if (i.kind !== 'add') continue;
    if (i.type === 'policy') i.extra = `${A.directus_permissions.filter((r) => r.policy === i.key).length} permission(s), ${A.directus_access.filter((r) => r.policy === i.key).length} access link(s) follow`;
    if (i.type === 'role') i.extra = `${A.directus_access.filter((r) => r.role === i.key).length} access link(s) follow`;
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  // a new field already carries its column and single-column FK: fold those into it
  for (const f of items.filter((i) => i.type === 'field' && i.kind === 'add')) {
    const colItem = byId.get(`column:${f.key}`);
    if (colItem && colItem.kind === 'add') f.covers.push(colItem);
    const fkRe = new RegExp(`^FOREIGN KEY \\("?${f.a.field}"?\\) REFERENCES `);
    for (const c of items) {
      if (c.type === 'constraint' && c.kind === 'add' && c.a.table === f.a.collection && c.a.type === 'foreign key' && fkRe.test(c.a.def)) f.covers.push(c);
    }
  }
  // a missing table carries its collection row (fields/columns/constraints/indexes are suppressed in the diff)
  const missing = new Set(items.filter((i) => i.type === 'table' && i.kind === 'add').map((i) => i.key));
  const deps = tableDeps(A, missing);
  for (const t of items.filter((i) => i.type === 'table' && i.kind === 'add')) {
    const coll = byId.get(`collection:${t.key}`);
    if (coll && coll.kind === 'add') t.covers.push(coll);
    const cols = A.pg_columns.filter((c) => c.table === t.key).length;
    const fks = A.pg_constraints.filter((c) => c.table === t.key && c.type === 'foreign key').length;
    const idx = A.pg_indexes.filter((c) => c.table === t.key).length;
    const fields = A.directus_fields.filter((f) => f.collection === t.key).length;
    const need = [...(deps.get(t.key) || [])].sort().map((x) => `table:${x}`);
    t.deps = need;
    t.extra = [`${cols} column(s), ${fks} FK, ${idx} index(es)`, coll ? `collection + ${fields} field(s)` : `${fields} field(s)`, need.length ? `needs ${need.join(', ')}` : ''].filter(Boolean).join('; ');
  }
  const covered = new Set(items.flatMap((i) => i.covers.map((c) => c.id)));
  for (const i of items) i.summary = summarize(i);
  const out = items.filter((i) => !covered.has(i.id));
  out.dupes = d.dupes;
  out.authSkipped = d.authSkipped;
  out.colSkip = d.colSkip || [];
  out.sort((x, y) => TYPE_ORDER.indexOf(x.type) - TYPE_ORDER.indexOf(y.type) || cmp(x.id, y.id));
  // tables that depend on each other: show them in apply order
  const tIdx = out.map((i, n) => (i.type === 'table' && i.kind === 'add' ? n : -1)).filter((n) => n >= 0);
  if (tIdx.length > 1) {
    const { order, cyclic } = depOrder(tIdx.map((n) => out[n].key), A, true);
    const byKey = new Map(tIdx.map((n) => [out[n].key, out[n]]));
    tIdx.forEach((n, k) => (out[n] = byKey.get(order[k])));
    for (const key of cyclic) {
      const it = byKey.get(key);
      it.summary += '; circular FK (needs --defer-fks)';
    }
  }
  return out;
}

// FK dependencies between tables (tables in `set` only; self references ignored)
function tableDeps(A, set) {
  const deps = new Map();
  for (const c of A.pg_constraints) {
    if (c.type !== 'foreign key' || !set.has(c.table)) continue;
    const ref = fkRefTable(c.def);
    if (!ref || ref === c.table || !set.has(ref)) continue;
    if (!deps.has(c.table)) deps.set(c.table, new Set());
    deps.get(c.table).add(ref);
  }
  return deps;
}

// dependency order (referenced tables first); ties alphabetical. cyclic = tables left in a cycle.
function depOrder(tables, A, allowCycle) {
  const set = new Set(tables);
  const deps = tableDeps(A, set);
  const done = [];
  const left = new Set(tables);
  for (;;) {
    const ready = [...left].filter((t) => [...(deps.get(t) || [])].every((d) => !left.has(d))).sort();
    if (!ready.length) break;
    for (const t of ready) {
      done.push(t);
      left.delete(t);
    }
  }
  const cyclic = [...left].sort();
  if (cyclic.length && !allowCycle) throw new Error(`circular FK dependency between: ${cyclic.join(', ')}; use --defer-fks (FKs to not-yet-created tables are then applied later as constraint: items)`);
  return { order: [...done, ...cyclic], cyclic };
}

function summarize(i) {
  const ch = () => i.changes.map(changeLine).join('; ');
  const extra = () => i.covers.map((c) => (c.type === 'column' ? `+ column ${colDesc(c.a)}` : `+ FK ${c.a.def.replace(/^FOREIGN KEY \([^)]*\) /, '')}`)).join('; ');
  switch (i.type) {
    case 'table':
      return i.kind === 'add' ? i.extra || 'table missing in dest' : 'table only in dest';
    case 'collection':
      return i.kind === 'change' ? ch() : i.kind === 'add' ? `collection meta${i.a.group ? ` (group ${i.a.group})` : ''}` : 'collection only in dest';
    case 'column':
      return i.kind === 'change' ? ch() : colDesc(i.kind === 'add' ? i.a : i.b);
    case 'constraint': {
      const r = i.kind === 'only-in-dest' ? i.b : i.a;
      return i.kind === 'change' ? ch() : `${r.type}: ${r.def}`;
    }
    case 'index':
      return i.kind === 'change' ? ch() : (i.kind === 'add' ? i.a : i.b).def;
    case 'field': {
      if (i.kind === 'change') return ch();
      const r = i.kind === 'add' ? i.a : i.b;
      const base = [r.special, r.interface ? `[${r.interface}]` : ''].filter(Boolean).join(' ') || 'field meta';
      return i.kind === 'add' && i.covers.length ? `${base}; ${extra()}` : base;
    }
    case 'relation': {
      if (i.kind === 'change') return ch();
      const r = i.kind === 'add' ? i.a : i.b;
      return `-> ${r.one_collection ?? '?'}${r.one_field ? ` (o2m ${r.one_field})` : ''}`;
    }
    case 'role': {
      if (i.kind === 'change') return ch();
      const r = i.kind === 'add' ? i.a : i.b;
      return [r.icon ? `icon ${r.icon}` : '', r.parent ? `parent ${r.parent}` : '', i.extra].filter(Boolean).join('; ') || (i.kind === 'add' ? 'role missing in dest' : 'role only in dest');
    }
    case 'policy': {
      const r = i.kind === 'add' ? i.a : i.kind === 'only-in-dest' ? i.b : i.a;
      const admin = r.admin_access || (i.b && i.b.admin_access) ? '[ADMIN] ' : '';
      if (i.kind === 'change') return admin + ch();
      const flags = ['admin_access', 'app_access', 'enforce_tfa'].filter((f) => r[f]).concat(r.ip_access ? ['ip_access'] : []);
      return admin + [flags.join(', ') || 'no flags', i.extra].filter(Boolean).join('; ');
    }
    case 'access': {
      const r = i.kind === 'only-in-dest' ? i.b : i.a;
      return i.kind === 'change' ? ch() : `${r.role ? `role "${r.role}"` : 'public'} <- policy "${r.policy}"`;
    }
    case 'permission': {
      const r = i.kind === 'only-in-dest' ? i.b : i.a;
      if (i.kind !== 'change') return permDesc(r);
      return permChange(i);
    }
  }
  return '';
}

const listCap = (arr, n = 8) => (arr.length > n ? `${arr.slice(0, n).join(',')},+${arr.length - n} more` : arr.join(','));

function permDesc(r) {
  const bits = [r.fields ? `fields ${listCap(r.fields)}` : 'fields none'];
  if (r.permissions) bits.push('filter');
  if (r.validation) bits.push('validation');
  if (r.presets) bits.push('presets');
  return bits.join('; ');
}

// what apply will do to dest: + added, - removed
function permChange(i) {
  const bits = [];
  for (const c of i.changes) {
    if (c.prop === 'fields') {
      const from = c.from || [];
      const to = c.to || [];
      const add = from.filter((x) => !to.includes(x));
      const rem = to.filter((x) => !from.includes(x));
      bits.push(`fields ${[add.length ? `+${listCap(add)}` : '', rem.length ? `-${listCap(rem)}` : ''].filter(Boolean).join(' ')}`);
    } else if (['permissions', 'validation', 'presets'].includes(c.prop)) {
      const name = c.prop === 'permissions' ? 'filter(permissions)' : c.prop;
      bits.push(c.from === undefined ? `${name} JSON cleared` : c.to === undefined ? `${name} JSON set` : `${name} JSON changed`);
    } else bits.push(changeLine(c));
  }
  return bits.join('; ');
}

function printPlan(items, labels, opts) {
  if (opts.json) {
    console.log(JSON.stringify(items.map(({ id, type, kind, summary, covers }) => ({ id, type, kind, summary, includes: covers.map((c) => c.id) })), null, 2));
    return;
  }
  console.log(`Plan   source: ${labels.a}   dest: ${labels.b}`);
  const notes = () => {
    if (items.authSkipped) console.log('\nNote: roles/policies/permissions not compared (snapshot or dest has none; re-run export).');
    for (const x of items.dupes || []) console.log(`! duplicate ${x.section} key in ${x.side}: ${x.key} (x${x.count}); skipped, apply refuses it`);
    for (const w of items.colSkip || []) console.log(`! ${w}`);
  };
  if (!items.length) {
    console.log('\nNothing to do: dest matches source.');
    notes();
    return;
  }
  const w1 = Math.max(2, ...items.map((i) => i.id.length));
  console.log(`\n${'ID'.padEnd(w1)}  ${'KIND'.padEnd(12)}  SUMMARY`);
  for (const i of items) console.log(`${i.id.padEnd(w1)}  ${i.kind.padEnd(12)}  ${i.summary}`);
  const n = (k) => items.filter((i) => i.kind === k).length;
  console.log(`\n${items.length} item(s): ${n('add')} add, ${n('change')} change, ${n('only-in-dest')} only-in-dest`);
  notes();
  console.log('permission/fields: "+x" = apply adds x to dest, "-x" = apply removes x from dest. [ADMIN] = touches an admin_access policy.');
  console.log('apply handles add/change only (table:X creates the table). only-in-dest (drops) are refused.');
  console.log('Next: ./scripts/sync.sh apply <id>   (dry-run first; --approve to execute)');
}

// ---- SQL generation
function colType(c) {
  if (c.data_type === 'USER-DEFINED') return qi(c.udt_name);
  if (c.data_type === 'ARRAY') return `${c.udt_name.replace(/^_/, '')}[]`;
  if (c.max_length != null && /char/.test(c.data_type)) return `${c.data_type}(${c.max_length})`;
  if (c.data_type === 'numeric' && c.precision != null) return `numeric(${c.precision},${c.scale ?? 0})`;
  return c.data_type;
}

const SERIAL = { smallint: 'smallserial', integer: 'serial', bigint: 'bigserial' };

function colDefinition(c, warnings) {
  const m = c.default != null ? /^nextval\('[^']+'::regclass\)$/.exec(c.default) : null;
  if (m && SERIAL[c.data_type]) {
    warnings.push(`default ${c.default} -> created as ${SERIAL[c.data_type]} (new sequence <table>_<col>_seq)`);
    return SERIAL[c.data_type];
  }
  if (m) throw new Error(`column default ${c.default} (sequence) on type ${c.data_type} is not supported`);
  let s = colType(c);
  if (c.generated) s += ` GENERATED ALWAYS AS (${c.generated}) STORED`;
  else if (c.identity) s += ` GENERATED ${c.identity} AS IDENTITY`;
  if (!c.nullable) s += ' NOT NULL';
  if (c.default != null && !c.generated && !c.identity) s += ` DEFAULT ${c.default}`;
  return s;
}

function getColumn(M, table, column) {
  const cat = M.catalog && M.catalog.columns && M.catalog.columns.find((c) => c.table === table && c.column === column);
  if (cat) return cat;
  return (M.pg_columns || []).find((c) => c.table === table && c.column === column) || null;
}
const hasTable = (M, t) =>
  (M.catalog && M.catalog.tables && M.catalog.tables.includes(t)) || (M.pg_columns || []).some((c) => c.table === t);
const hasColumn = (M, t, c) => !!getColumn(M, t, c);
// System collections (directus_users, directus_files, …) are excluded from the snapshot but exist as tables.
const hasCollection = (M, c) =>
  (M.directus_collections || []).some((r) => r.collection === c) ||
  (M.catalog && M.catalog.collections && M.catalog.collections.includes(c)) ||
  hasTable(M, c);

function noteCatalogColumn(M, col) {
  if (!M.catalog) M.catalog = { tables: [], columns: [], collections: [] };
  if (!M.catalog.tables.includes(col.table)) M.catalog.tables.push(col.table);
  const i = M.catalog.columns.findIndex((c) => c.table === col.table && c.column === col.column);
  const row = { table: col.table, column: col.column, data_type: col.data_type, udt_name: col.udt_name, nullable: col.nullable };
  if (i >= 0) M.catalog.columns[i] = { ...M.catalog.columns[i], ...row };
  else M.catalog.columns.push(row);
}

const ROW_TABLE = {
  collection: 'directus_collections',
  field: 'directus_fields',
  relation: 'directus_relations',
  role: 'directus_roles',
  policy: 'directus_policies',
  access: 'directus_access',
  permission: 'directus_permissions',
};
const ROW_DIFF_TABLE = {
  directusCollections: 'directus_collections',
  fields: 'directus_fields',
  relations: 'directus_relations',
  roles: 'directus_roles',
  policies: 'directus_policies',
  access: 'directus_access',
  permissions: 'directus_permissions',
};

function destColSet(B, table) {
  if (!B || !B.catalog || !B.catalog.columns) return null;
  const cols = B.catalog.columns.filter((c) => c.table === table).map((c) => c.column);
  return cols.length ? new Set(cols) : null;
}

function skipColMsg(table, col) {
  return `skipped column ${table}.${col}: not in dest (ADD COLUMN it on dest if needed)`;
}

function filterRowToDest(table, row, B, warnings) {
  const cols = destColSet(B, table);
  if (!cols || !row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k.startsWith('__') || cols.has(k)) out[k] = v;
    else if (warnings) warnings.push(skipColMsg(table, k));
  }
  return out;
}

function filterChangesToDest(table, changes, B, warnings) {
  const cols = destColSet(B, table);
  if (!cols) return changes;
  const keep = [];
  for (const c of changes) {
    if (cols.has(c.prop)) keep.push(c);
    else if (warnings) warnings.push(skipColMsg(table, c.prop));
  }
  return keep;
}

function uniqueSkipWarnings(warnings) {
  const seen = new Set();
  const out = [];
  for (const w of warnings) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

// When dest's live catalog is available, drop properties whose column is missing
// in dest (custom columns on directus_* are not in the snapshot schema). A change
// that only consisted of those properties is removed from the diff / plan.
function filterMissingDestCols(d, B) {
  const warnings = [];
  for (const [key, table] of Object.entries(ROW_DIFF_TABLE)) {
    const g = d[key];
    if (!g) continue;
    const cols = destColSet(B, table);
    if (!cols) continue;
    g.changed = g.changed.filter((c) => {
      const keep = [];
      for (const ch of c.changes) {
        if (cols.has(ch.prop)) keep.push(ch);
        else warnings.push(skipColMsg(table, ch.prop));
      }
      if (!keep.length) return false;
      c.changes = keep;
      return true;
    });
    for (const r of g.onlyA || []) {
      for (const k of Object.keys(r)) {
        if (!k.startsWith('__') && !cols.has(k)) warnings.push(skipColMsg(table, k));
      }
    }
  }
  d.colSkip = uniqueSkipWarnings(warnings);
  return d;
}

function insertSql(schema, table, row, B, warnings) {
  if (B) row = filterRowToDest(table, row, B, warnings);
  const keys = Object.keys(row);
  return `INSERT INTO ${qt(schema, table)} (${keys.map(qi).join(', ')})\nVALUES (${keys.map((k) => lit(row[k])).join(', ')});`;
}

function updateSql(schema, table, changes, where, valFn = (c) => lit(c.from)) {
  const sets = changes.map((c) => `${qi(c.prop)} = ${valFn(c)}`).join(', ');
  return `UPDATE ${qt(schema, table)} SET ${sets}\nWHERE ${where};`;
}

function addColumnSql(schema, c, warnings) {
  if (!c.nullable && c.default == null && !c.identity && !c.generated) {
    warnings.push(`${c.table}.${c.column} is NOT NULL without default: fails if ${c.table} already has rows`);
  }
  return `ALTER TABLE ${qt(schema, c.table)} ADD COLUMN ${qi(c.column)} ${colDefinition(c, warnings)};`;
}

function fkRefTable(def) {
  const m = /REFERENCES\s+"?([\w]+)"?\s*\(/.exec(def);
  return m ? m[1] : null;
}

function fkRefColumn(def) {
  const m = /REFERENCES\s+"?[\w]+"?\s*\(\s*"?([\w]+)"?\s*\)/.exec(def);
  return m ? m[1] : null;
}

function typeKey(c) {
  if (!c) return '';
  if (c.data_type === 'ARRAY' || (c.udt_name && String(c.udt_name).startsWith('_'))) return `${String(c.udt_name).replace(/^_/, '')}[]`;
  if (c.data_type === 'USER-DEFINED' && c.udt_name) return c.udt_name;
  const aliases = {
    'character varying': 'varchar',
    varchar: 'varchar',
    character: 'char',
    'timestamp without time zone': 'timestamp',
    'timestamp with time zone': 'timestamptz',
    'time without time zone': 'time',
    integer: 'int4',
    int4: 'int4',
    bigint: 'int8',
    int8: 'int8',
    smallint: 'int2',
    boolean: 'bool',
    bool: 'bool',
  };
  const t = (c.data_type || c.udt_name || '').toLowerCase();
  return aliases[t] || t;
}

function typesCompatible(a, b) {
  return typeKey(a) === typeKey(b);
}

function checkFk(c, B, localCol) {
  if (c.type && c.type !== 'foreign key') return;
  const refTable = fkRefTable(c.def);
  if (!refTable) return;
  const refCol = fkRefColumn(c.def);
  if (!hasTable(B, refTable)) {
    throw new Error(`${c.name} references table ${refTable}, which dest does not have (create it first)`);
  }
  if (refCol && !hasColumn(B, refTable, refCol)) {
    throw new Error(`${c.name} references ${refTable}.${refCol}, which dest does not have`);
  }
  if (localCol && refCol) {
    const destCol = getColumn(B, refTable, refCol);
    if (destCol && !typesCompatible(localCol, destCol)) {
      throw new Error(
        `${c.name}: column type ${typeKey(localCol) || colType(localCol)} is not compatible with ${refTable}.${refCol} (${typeKey(destCol) || destCol.data_type})`,
      );
    }
  }
}

function addConstraintSql(schema, c, B, localCol) {
  if (c.type === 'foreign key') checkFk(c, B, localCol);
  return `ALTER TABLE ${qt(schema, c.table)} ADD CONSTRAINT ${qi(c.name)} ${c.def};`;
}

// Returns { statements, warnings, covers }; throws Error('...') to refuse the item.
function genItem(item, A, B, schema, o = {}) {
  const st = [];
  const warnings = [];
  const covers = [item, ...item.covers];
  if (item.kind === 'only-in-dest') {
    throw new Error('drops (only-in-dest) are not implemented; remove it in dest manually if you really want it gone');
  }
  const rowTable = ROW_TABLE[item.type];
  if (rowTable && item.kind === 'change') {
    item = { ...item, changes: filterChangesToDest(rowTable, item.changes, B, warnings) };
    if (!item.changes.length) return { statements: [], warnings: uniqueSkipWarnings(warnings), covers };
  }
  if (rowTable && item.kind === 'add' && item.a) {
    item = { ...item, a: filterRowToDest(rowTable, item.a, B, warnings) };
  }
  const a = item.a;
  switch (item.type) {
    case 'table':
      genTable(item, A, B, schema, st, warnings, covers, o);
      break;
    case 'collection': {
      if (item.kind === 'add') {
        if (hasTable(A, a.collection) && !hasTable(B, a.collection)) {
          throw new Error(`table "${a.collection}" does not exist in dest; apply table:${a.collection} first (it also creates this collection row)`);
        }
        if (a.group && !hasCollection(B, a.group)) throw new Error(`parent group "${a.group}" is missing in dest; apply collection:${a.group} first`);
        st.push(insertSql(schema, 'directus_collections', a, B, warnings));
      } else {
        st.push(updateSql(schema, 'directus_collections', item.changes, `collection = ${ql(a.collection)}`));
      }
      break;
    }
    case 'column': {
      if (item.kind === 'add') {
        if (!hasTable(B, a.table)) throw new Error(`table "${a.table}" does not exist in dest (create it first)`);
        st.push(addColumnSql(schema, a, warnings));
      } else {
        const b = item.b;
        const props = new Set(item.changes.map((c) => c.prop));
        if (props.has('identity') || props.has('generated')) throw new Error('changing identity/generated columns is not supported');
        const target = `ALTER TABLE ${qt(schema, a.table)} ALTER COLUMN ${qi(a.column)}`;
        const typeProps = ['data_type', 'udt_name', 'max_length', 'precision', 'scale'];
        const typeChanged = typeProps.some((p) => props.has(p));
        if (typeChanged) {
          warnings.push(`!! TYPE CHANGE ${a.table}.${a.column}: ${colType(b)} -> ${colType(a)}. This rewrites the table, can fail or truncate data, and takes a lock. Check the data and take a DB backup first.`);
          if (b.default != null) st.push(`${target} DROP DEFAULT;`);
          st.push(`${target} TYPE ${colType(a)} USING ${qi(a.column)}::${colType(a)};`);
          if (a.default != null) {
            if (/nextval\(/.test(a.default)) throw new Error('default nextval(...) is not supported in a change');
            st.push(`${target} SET DEFAULT ${a.default};`);
          }
        } else if (props.has('default')) {
          if (a.default == null) st.push(`${target} DROP DEFAULT;`);
          else if (/nextval\(/.test(a.default)) throw new Error('default nextval(...) is not supported in a change');
          else st.push(`${target} SET DEFAULT ${a.default};`);
        }
        if (props.has('nullable')) {
          if (a.nullable) st.push(`${target} DROP NOT NULL;`);
          else {
            warnings.push(`SET NOT NULL on ${a.table}.${a.column} fails if there are NULL rows`);
            st.push(`${target} SET NOT NULL;`);
          }
        }
      }
      break;
    }
    case 'constraint': {
      if (!hasTable(B, a.table)) throw new Error(`table "${a.table}" does not exist in dest`);
      if (item.kind === 'change') {
        warnings.push(`constraint ${a.name} is dropped and re-added (validates existing rows)`);
        st.push(`ALTER TABLE ${qt(schema, a.table)} DROP CONSTRAINT ${qi(a.name)};`);
      }
      {
        const m = /FOREIGN KEY\s*\(([^)]+)\)/.exec(a.def || '');
        const cols = m ? m[1].split(',').map((x) => x.replace(/"/g, '').trim()).filter(Boolean) : [];
        const localCol = cols.length === 1 ? getColumn(A, a.table, cols[0]) || getColumn(B, a.table, cols[0]) : null;
        st.push(addConstraintSql(schema, a, B, localCol));
      }
      break;
    }
    case 'index': {
      if (!hasTable(B, a.table)) throw new Error(`table "${a.table}" does not exist in dest`);
      if (item.kind === 'change') {
        warnings.push(`index ${a.name} is dropped and rebuilt (takes a lock on ${a.table})`);
        st.push(`DROP INDEX ${qt(schema, a.name)};`);
      }
      st.push(`${a.def};`);
      break;
    }
    case 'field': {
      if (item.kind === 'change') {
        st.push(updateSql(schema, 'directus_fields', item.changes, `collection = ${ql(a.collection)} AND field = ${ql(a.field)}`));
        break;
      }
      if (!hasCollection(B, a.collection) && hasCollection(A, a.collection)) throw new Error(`collection "${a.collection}" is missing in dest; apply collection:${a.collection} first`);
      const srcCol = A.pg_columns.find((c) => c.table === a.collection && c.column === a.field);
      if (srcCol && !hasColumn(B, a.collection, a.field)) {
        if (!hasTable(B, a.collection)) throw new Error(`table "${a.collection}" does not exist in dest (create it first)`);
        st.push(addColumnSql(schema, srcCol, warnings));
        for (const c of item.covers.filter((x) => x.type === 'constraint')) st.push(addConstraintSql(schema, c.a, B, srcCol));
      }
      st.push(insertSql(schema, 'directus_fields', a, B, warnings));
      // relations that mention this field
      const rels = A.directus_relations.filter(
        (r) => (r.many_collection === a.collection && r.many_field === a.field) || (r.one_collection === a.collection && r.one_field === a.field),
      );
      const missing = rels.filter((r) => !B.directus_relations.some((x) => x.many_collection === r.many_collection && x.many_field === r.many_field));
      if (missing.length) {
        const ids = missing.map((r) => `relation:${r.many_collection}.${r.many_field}`);
        if (o.withRelation) {
          for (const r of missing) {
            checkRelation(r, B, [a]);
            st.push(insertSql(schema, 'directus_relations', r, B, warnings));
            covers.push({ type: 'relation', section: 'directus_relations', a: r, id: `relation:${r.many_collection}.${r.many_field}`, covers: [] });
          }
        } else {
          warnings.push(`this field has relation(s) in source: ${ids.join(', ')} (separate item). Add --with-relation to include now, or apply them next.`);
        }
      }
      break;
    }
    case 'role':
    case 'policy':
    case 'access':
    case 'permission':
      genAuth(item, A, B, schema, st, warnings);
      break;
    case 'relation': {
      if (item.kind === 'change') {
        st.push(updateSql(schema, 'directus_relations', item.changes, `many_collection = ${ql(a.many_collection)} AND many_field = ${ql(a.many_field)}`));
      } else {
        checkRelation(a, B, []);
        st.push(insertSql(schema, 'directus_relations', a, B, warnings));
        const fk = A.pg_constraints.find((c) => c.table === a.many_collection && c.type === 'foreign key' && new RegExp(`^FOREIGN KEY \\("?${a.many_field}"?\\) `).test(c.def));
        if (fk && !B.pg_constraints.some((c) => c.table === fk.table && c.name === fk.name)) {
          warnings.push(`source has FK ${fk.name} but dest does not; this item only inserts the Directus relation row (see constraint:${fk.table}.${fk.name})`);
        }
      }
      break;
    }
  }
  return { statements: st, warnings, covers };
}

// ---- roles / policies / access / permissions (matched by name; ids resolved by sub-select)
const GEN_UUID = raw('gen_random_uuid()');
const countName = (M, sec, name) => M[sec].filter((r) => r.name === name).length;
const subPolicy = (schema, name) => raw(`(SELECT id FROM ${qt(schema, 'directus_policies')} WHERE name = ${ql(name)})`);
const subRole = (schema, name) => raw(`(SELECT id FROM ${qt(schema, 'directus_roles')} WHERE name = ${ql(name)})`);

function needNamed(kind, sec, name, A, B) {
  if (countName(A, sec, name) > 1) throw new Error(`${kind} name "${name}" is duplicated in source; names must be unique to sync by name`);
  if (countName(B, sec, name) > 1) throw new Error(`${kind} name "${name}" is duplicated in dest; names must be unique to sync by name`);
  if (countName(B, sec, name) === 0) {
    const inSrc = countName(A, sec, name) === 1;
    throw new Error(`${kind} "${name}" does not exist in dest${inSrc ? `; apply ${kind}:${name} first` : ''}`);
  }
}

const isAdminPolicy = (name, A, B) => [...A.directus_policies, ...B.directus_policies].some((p) => p.name === name && p.admin_access === true);

function adminWarn(name, A, B, warnings, what) {
  if (isAdminPolicy(name, A, B)) warnings.push(`!! ADMIN POLICY "${name}" (admin_access = true): ${what}. This can change what full-admin users can do; double-check before --approve.`);
}

function genAuth(item, A, B, schema, st, warnings) {
  const a = item.a;
  const T = (n) => qt(schema, n);
  switch (item.type) {
    case 'role': {
      if (a.parent) needNamed('role', 'directus_roles', a.parent, A, B);
      const val = (c) => (c.prop === 'parent' ? (c.from == null ? 'NULL' : lit(subRole(schema, c.from))) : lit(c.from));
      if (item.kind === 'add') {
        const row = { id: GEN_UUID, ...a, ...(a.parent ? { parent: subRole(schema, a.parent) } : {}) };
        st.push(insertSql(schema, 'directus_roles', row, B, warnings));
      } else {
        needNamed('role', 'directus_roles', a.name, A, B);
        st.push(updateSql(schema, 'directus_roles', item.changes, `name = ${ql(a.name)}`, val));
      }
      break;
    }
    case 'policy': {
      const dangerous = (props) => props.some((p) => ['admin_access', 'app_access', 'enforce_tfa', 'ip_access'].includes(p));
      if (item.kind === 'add') {
        if (countName(B, 'directus_policies', a.name) > 0) throw new Error(`policy "${a.name}" already exists in dest`);
        if (a.admin_access) warnings.push(`!! ADMIN POLICY "${a.name}": creating a policy with admin_access = true`);
        st.push(insertSql(schema, 'directus_policies', { id: GEN_UUID, ...a }, B, warnings));
      } else {
        needNamed('policy', 'directus_policies', a.name, A, B);
        const flip = item.changes.find((c) => c.prop === 'admin_access');
        if (flip) warnings.push(`!! admin_access on "${a.name}" will become ${flip.from === undefined ? 'false' : flip.from}. This grants or removes FULL ADMIN rights.`);
        else adminWarn(a.name, A, B, warnings, 'changing an admin policy');
        if (dangerous(item.changes.map((c) => c.prop))) warnings.push(`security-related flag(s) change on policy "${a.name}" (${item.changes.map((c) => c.prop).join(', ')})`);
        st.push(updateSql(schema, 'directus_policies', item.changes, `name = ${ql(a.name)}`));
      }
      break;
    }
    case 'access': {
      needNamed('policy', 'directus_policies', a.policy, A, B);
      if (a.role) needNamed('role', 'directus_roles', a.role, A, B);
      adminWarn(a.policy, A, B, warnings, `${a.role ? `role "${a.role}"` : 'public'} would be linked to it`);
      if (!a.role) warnings.push(`public (unauthenticated) access gets policy "${a.policy}"`);
      const where = `${a.role ? `role = ${lit(subRole(schema, a.role))}` : 'role IS NULL'} AND policy = ${lit(subPolicy(schema, a.policy))} AND "user" IS NULL`;
      if (item.kind === 'add') {
        const { role, policy, ...rest } = a;
        st.push(insertSql(schema, 'directus_access', { id: GEN_UUID, ...(role ? { role: subRole(schema, role) } : {}), policy: subPolicy(schema, policy), ...rest }, B, warnings));
      } else {
        st.push(updateSql(schema, 'directus_access', item.changes, where));
      }
      break;
    }
    case 'permission': {
      needNamed('policy', 'directus_policies', a.policy, A, B);
      adminWarn(a.policy, A, B, warnings, `permission ${a.collection}/${a.action}`);
      if (!hasCollection(B, a.collection) && !hasTable(B, a.collection)) {
        warnings.push(`collection "${a.collection}" does not exist in dest yet; the permission would point at nothing`);
      }
      const dbVal = (k, v) => (k === 'fields' ? (Array.isArray(v) ? v.join(',') : v == null ? null : v) : v);
      const where = `policy = ${lit(subPolicy(schema, a.policy))} AND collection = ${ql(a.collection)} AND action = ${ql(a.action)}`;
      if (item.kind === 'add') {
        const row = {};
        for (const [k, v] of Object.entries(a)) row[k] = k === 'policy' ? subPolicy(schema, v) : dbVal(k, v);
        st.push(insertSql(schema, 'directus_permissions', row, B, warnings));
      } else {
        st.push(updateSql(schema, 'directus_permissions', item.changes, where, (c) => lit(dbVal(c.prop, c.from))));
      }
      break;
    }
  }
}

// ---- create table (table:X also carries the collection row, all its fields, constraints and indexes)
function orderedColumns(A, table, warnings) {
  const rows = A.pg_columns.filter((c) => c.table === table);
  const ord = A.pg_column_order && A.pg_column_order.find((r) => r.table === table);
  if (!ord) {
    warnings.push(`snapshot has no column order for ${table} (columns created alphabetically); re-run export to record the source order`);
    return rows;
  }
  const pos = (c) => {
    const i = ord.columns.indexOf(c.column);
    return i < 0 ? 1e9 : i;
  };
  return [...rows].sort((x, y) => pos(x) - pos(y) || cmp(x.column, y.column));
}

function genTable(item, A, B, schema, st, warnings, covers, o) {
  const X = item.key;
  if (hasTable(B, X)) throw new Error(`table "${X}" already exists in dest`);
  const cols = orderedColumns(A, X, warnings);
  if (!cols.length) throw new Error(`source has no columns for table "${X}"`);

  // 1) CREATE TABLE (serial when the sequence has the default name, otherwise explicit sequence OWNED BY the column)
  const defs = [];
  const post = [];
  for (const c of cols) {
    const m = c.default != null ? /^nextval\('([^']+)'::regclass\)$/.exec(c.default) : null;
    if (m) {
      if (!SERIAL[c.data_type]) throw new Error(`column ${X}.${c.column}: default ${c.default} on type ${c.data_type} is not supported`);
      const seq = m[1].replace(/^"|"$/g, '');
      if (seq === `${X}_${c.column}_seq`) {
        defs.push(`${qi(c.column)} ${SERIAL[c.data_type]}`);
      } else {
        defs.push(`${qi(c.column)} ${colType(c)}${c.nullable ? '' : ' NOT NULL'}`);
        post.push(`CREATE SEQUENCE ${qt(schema, seq)} AS ${colType(c)} OWNED BY ${qt(schema, X)}.${qi(c.column)};`);
        post.push(`ALTER TABLE ${qt(schema, X)} ALTER COLUMN ${qi(c.column)} SET DEFAULT ${c.default};`);
      }
    } else {
      defs.push(`${qi(c.column)} ${colDefinition(c, [])}`);
    }
  }
  st.push(`CREATE TABLE ${qt(schema, X)} (\n  ${defs.join(',\n  ')}\n);`);
  st.push(...post);
  covers.push(...cols.map((c) => ({ id: `column:${X}.${c.column}`, type: 'column', section: 'pg_columns', a: c, covers: [] })));

  // 2) constraints: PK, unique, check first, FKs last
  const cons = A.pg_constraints.filter((c) => c.table === X);
  const rank = { 'primary key': 0, unique: 1, check: 2, 'foreign key': 3 };
  cons.sort((x, y) => rank[x.type] - rank[y.type] || cmp(x.name, y.name));
  const deferred = [];
  for (const c of cons) {
    if (c.type === 'foreign key') {
      const ref = fkRefTable(c.def);
      if (ref === X) {
        st.push(`ALTER TABLE ${qt(schema, X)} ADD CONSTRAINT ${qi(c.name)} ${c.def};`);
      } else if (ref && !hasTable(B, ref) && o.deferFks) {
        deferred.push(c);
        continue;
      } else if (ref && !hasTable(B, ref)) {
        throw new Error(`${c.name} references table ${ref}, which dest does not have; apply table:${ref} first (or use --defer-fks to create ${X} without this FK)`);
      } else {
        const m = /FOREIGN KEY\s*\(([^)]+)\)/.exec(c.def);
        const lc = m ? m[1].split(',').map((x) => x.replace(/"/g, '').trim()) : [];
        st.push(addConstraintSql(schema, c, B, lc.length === 1 ? cols.find((x) => x.column === lc[0]) : null));
      }
    } else {
      st.push(`ALTER TABLE ${qt(schema, X)} ADD CONSTRAINT ${qi(c.name)} ${c.def};`);
    }
    covers.push({ id: `constraint:${X}.${c.name}`, type: 'constraint', section: 'pg_constraints', a: c, covers: [] });
  }
  if (deferred.length) warnings.push(`--defer-fks: ${deferred.length} FK(s) skipped, they remain as items: ${deferred.map((c) => `constraint:${X}.${c.name}`).join(', ')}`);

  // 3) indexes
  for (const ix of A.pg_indexes.filter((i) => i.table === X)) {
    st.push(`${ix.def};`);
    covers.push({ id: `index:${ix.name}`, type: 'index', section: 'pg_indexes', a: ix, covers: [] });
  }

  // 4) Directus: collection row + every field (including alias fields without a column)
  const collRow = A.directus_collections.find((r) => r.collection === X);
  if (collRow && !hasCollectionRow(B, X)) {
    if (collRow.group && !hasCollection(B, collRow.group)) throw new Error(`parent group "${collRow.group}" is missing in dest; apply collection:${collRow.group} first`);
    st.push(insertSql(schema, 'directus_collections', collRow, B, warnings));
    covers.push({ id: `collection:${X}`, type: 'collection', section: 'directus_collections', a: collRow, covers: [] });
  } else if (collRow) {
    warnings.push(`dest already has a directus_collections row for "${X}"; it is left as is`);
  }
  const newFields = A.directus_fields.filter((f) => f.collection === X && !B.directus_fields.some((b) => b.collection === X && b.field === f.field));
  for (const f of newFields) {
    st.push(insertSql(schema, 'directus_fields', f, B, warnings));
    covers.push({ id: `field:${X}.${f.field}`, type: 'field', section: 'directus_fields', a: f, covers: [] });
  }
  if (!collRow) warnings.push(`source has no directus_collections row for "${X}" (table only; Directus will not show it)`);

  // 5) relations that mention this table
  const rels = A.directus_relations.filter(
    (r) => (r.many_collection === X || r.one_collection === X) && !B.directus_relations.some((b) => b.many_collection === r.many_collection && b.many_field === r.many_field),
  );
  if (rels.length) {
    const ids = rels.map((r) => `relation:${r.many_collection}.${r.many_field}`);
    if (o.withRelation) {
      for (const r of rels) {
        try {
          checkRelation(r, B, newFields.map((f) => ({ collection: f.collection, field: f.field })).concat(cols.map((c) => ({ collection: X, field: c.column }))), [X]);
        } catch (e) {
          const later = r.many_collection !== X && hasTable(A, r.many_collection) && !hasTable(B, r.many_collection);
          warnings.push(`relation:${r.many_collection}.${r.many_field} not inserted now (${later ? `comes with table:${r.many_collection}, apply it too` : e.message}); ${later ? 'use --with-relation there' : 'apply it later'}`);
          continue;
        }
        st.push(insertSql(schema, 'directus_relations', r, B, warnings));
        covers.push({ id: `relation:${r.many_collection}.${r.many_field}`, type: 'relation', section: 'directus_relations', a: r, covers: [] });
      }
    } else {
      warnings.push(`${rels.length} relation(s) mention this table and stay separate items: ${listCap(ids, 6)}. Add --with-relation to insert them now, or apply them after (see plan).`);
    }
  }
  const perms = A.directus_permissions.filter((p) => p.collection === X).length;
  warnings.push(perms ? `${perms} permission(s) for "${X}" exist in source; they are separate permission: items (see plan after this) - apply them next if needed` : `no permissions for "${X}" in source`);
}

const hasCollectionRow = (M, c) => (M.directus_collections || []).some((r) => r.collection === c) || !!(M.catalog && M.catalog.collections && M.catalog.collections.includes(c));

function checkRelation(r, B, pendingFields, pendingCollections = []) {
  if (!hasTable(B, r.many_collection) && !hasCollection(B, r.many_collection) && !pendingCollections.includes(r.many_collection)) throw new Error(`collection "${r.many_collection}" is missing in dest`);
  const pend = pendingFields.some((f) => f.collection === r.many_collection && f.field === r.many_field);
  if (!pend && !hasColumn(B, r.many_collection, r.many_field)) throw new Error(`column ${r.many_collection}.${r.many_field} is missing in dest; apply field:${r.many_collection}.${r.many_field} first`);
  if (r.one_collection && !hasCollection(B, r.one_collection) && !hasTable(B, r.one_collection) && !pendingCollections.includes(r.one_collection)) throw new Error(`related collection "${r.one_collection}" is missing in dest`);
}

// put the source rows of an applied item into an in-memory dest model (dry-run chaining)
function applyToModel(B, covers) {
  for (const c of covers) {
    if (!c.section || !c.a) continue;
    const s = SEC[c.section];
    const k = s.key(c.a);
    B[c.section] ||= [];
    const arr = B[c.section];
    const idx = arr.findIndex((r) => s.key(r) === k);
    if (idx >= 0) arr[idx] = c.a;
    else arr.push(c.a);
    if (c.section === 'pg_columns') noteCatalogColumn(B, c.a);
    if (c.section === 'directus_collections' && B.catalog) {
      if (!B.catalog.collections.includes(c.a.collection)) B.catalog.collections.push(c.a.collection);
    }
  }
}

// ---- backup
async function backupAuthItem(client, schema, item, stamp, n, statements) {
  const dir = path.resolve(PKG_DIR, 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  const row = item.a || item.b;
  const policy = item.type === 'role' ? null : item.type === 'policy' ? row.name : row.policy;
  const role = item.type === 'role' ? row.name : item.type === 'access' ? row.role || null : null;
  const q = (sql, p) => client.query(sql, p).then((r) => r.rows);
  const T = (x) => qt(schema, x);
  const rows = { directus_roles: [], directus_policies: [], directus_access: [], directus_permissions: [] };
  if (policy != null) {
    const sub = `(select id from ${T('directus_policies')} where name = $1)`;
    rows.directus_policies = await q(`select * from ${T('directus_policies')} where name = $1`, [policy]);
    rows.directus_permissions = await q(`select * from ${T('directus_permissions')} where policy in ${sub}`, [policy]);
    rows.directus_access = await q(`select * from ${T('directus_access')} where policy in ${sub}`, [policy]);
  }
  if (role != null) {
    rows.directus_roles = await q(`select * from ${T('directus_roles')} where name = $1`, [role]);
    const acc = await q(`select * from ${T('directus_access')} where role in (select id from ${T('directus_roles')} where name = $1)`, [role]);
    rows.directus_access = [...rows.directus_access, ...acc.filter((x) => !rows.directus_access.some((y) => y.id === x.id))];
  }
  const base = `${String(n).padStart(2, '0')}-${item.id.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
  const file = path.join(dir, `${base}.json`);
  fs.writeFileSync(file, JSON.stringify({ item: item.id, kind: item.kind, scope: { policy, role }, dest_rows: rows, statements }, null, 2) + '\n');
  return file;
}

async function backupItem(client, schema, item, B, stamp, n, statements) {
  if (['role', 'policy', 'access', 'permission'].includes(item.type)) return backupAuthItem(client, schema, item, stamp, n, statements);
  const dir = path.resolve(PKG_DIR, 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  const t = item.type === 'collection' ? item.key : item.type === 'relation' ? item.a?.many_collection : item.key.split('.')[0];
  const table = item.type === 'index' ? item.a.table : item.type === 'constraint' ? item.a.table : t;
  const q = (sql, p) => client.query(sql, p).then((r) => r.rows);
  const rows = {
    directus_collections: await q(`select * from ${qt(schema, 'directus_collections')} where collection = $1`, [table]),
    directus_fields: await q(`select * from ${qt(schema, 'directus_fields')} where collection = $1`, [table]),
    directus_relations: await q(`select * from ${qt(schema, 'directus_relations')} where many_collection = $1 or one_collection = $1`, [table]),
  };
  const pgm = {
    columns: B.pg_columns.filter((c) => c.table === table),
    constraints: B.pg_constraints.filter((c) => c.table === table),
    indexes: B.pg_indexes.filter((c) => c.table === table),
  };
  const base = `${String(n).padStart(2, '0')}-${item.id.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
  fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify({ item: item.id, kind: item.kind, table, dest_rows: rows, dest_structure: pgm, table_exists_in_dest: pgm.columns.length > 0, statements }, null, 2) + '\n');
  const ddl = [`-- dest structure of ${schema}.${table} before ${item.id} (best effort, for reference)`];
  if (pgm.columns.length) {
    ddl.push(`CREATE TABLE ${qt(schema, table)} (`);
    ddl.push(pgm.columns.map((c) => `  ${qi(c.column)} ${colType(c)}${c.nullable ? '' : ' NOT NULL'}${c.default != null ? ` DEFAULT ${c.default}` : ''}`).join(',\n'));
    ddl.push(');');
  } else ddl.push('-- (table does not exist in dest)');
  pgm.constraints.forEach((c) => ddl.push(`ALTER TABLE ${qt(schema, table)} ADD CONSTRAINT ${qi(c.name)} ${c.def};`));
  pgm.indexes.forEach((c) => ddl.push(`${c.def};`));
  fs.writeFileSync(path.join(dir, `${base}.ddl.sql`), ddl.join('\n') + '\n');
  return path.join(dir, `${base}.json`);
}

// ---- commands
const targetKey = (c) => (c && c.databaseUrl ? `${describeTarget(c.databaseUrl)}#${c.schema || 'public'}` : '');

async function loadSource(opts, cfg, snapDir) {
  if (opts.live) {
    const A = await withReadOnlyClient('source', cfg.source, (c, s) => readLive(c, s, cfg));
    return { A, label: `live ${describeTarget(cfg.source.databaseUrl)}` };
  }
  return { A: readSnapshot(snapDir), label: `snapshot ${snapDir}` };
}

const readDest = (cfg) => withReadOnlyClient('dest', cfg.dest, (c, s) => readLive(c, s, cfg));

async function cmdPlan(opts, cfg, snapDir) {
  const { A, label } = await loadSource(opts, cfg, snapDir);
  const B = await readDest(cfg);
  let items = buildPlan(A, B);
  if (opts.type) {
    const types = opts.type.split(',');
    const { dupes, authSkipped } = items;
    items = items.filter((i) => types.includes(i.type));
    items.dupes = (dupes || []).filter((x) => types.some((t) => x.section === SECTION_OF[t]));
    items.authSkipped = authSkipped;
  }
  printPlan(items, { a: label, b: `live ${describeTarget(cfg.dest.databaseUrl)}` }, opts);
  if (opts.strict && items.length) process.exit(1);
}

async function confirm(msg) {
  if (!process.stdin.isTTY) return false;
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  let ans = '';
  try {
    ans = await rl.question(`${msg} (type yes): `);
  } catch {
    /* EOF / Ctrl+D counts as no */
  }
  rl.close();
  return ans.trim().toLowerCase() === 'yes';
}

async function cmdApply(opts, cfg, snapDir) {
  let ids = opts.rest.map((x) => x.replaceAll('->', '→'));
  if (!ids.length) fail('usage: apply <id|pattern> [<id|pattern>...]  (ids come from `plan`; * is a glob)', 2);
  if (opts.allowDrop) fail('--allow-drop is not implemented: drops are never executed by this tool', 2);
  if (!cfg.dest || !cfg.dest.databaseUrl) fail('config.dest.databaseUrl is missing', 2);
  if (targetKey(cfg.source) && targetKey(cfg.source) === targetKey(cfg.dest)) fail('source and dest point at the same database/schema; refusing to apply', 2);
  const schema = cfg.dest.schema || 'public';

  const { A } = await loadSource(opts, cfg, snapDir);
  const B0 = await readDest(cfg);
  const plan0 = buildPlan(A, B0);
  const allIds = new Set(plan0.flatMap((i) => [i.id, ...i.covers.map((c) => c.id)]));
  const dupIds = new Map((plan0.dupes || []).map((x) => [`${Object.keys(SECTION_OF).find((t) => SECTION_OF[t] === x.section)}:${x.key}`, x]));
  for (const id of ids) {
    if (!isGlob(id) && dupIds.has(id)) {
      const x = dupIds.get(id);
      fail(`${id} is ambiguous: ${x.section} key appears ${x.count}x in ${x.side}; names must be unique to sync by name. Fix the duplicate first.`, 2);
    }
  }
  let usedGlob = false;
  let skippedDrops = 0;
  let reports = [];
  try {
    const exp = expandApplyIds(ids, plan0);
    ids = exp.ids;
    usedGlob = exp.usedGlob;
    skippedDrops = exp.skippedDrops;
    reports = exp.reports;
  } catch (e) {
    fail(e.message, 2);
  }
  // collection:X of a missing table is part of table:X
  ids = [
    ...new Set(
      ids.map((id) => {
        if (plan0.some((i) => i.id === id)) return id;
        const owner = plan0.find((i) => i.type === 'table' && i.covers.some((c) => c.id === id && c.type === 'collection'));
        if (!owner) return id;
        console.log(`Note: ${id} is part of ${owner.id}; applying ${owner.id} (creates the table and the collection row).`);
        return owner.id;
      }),
    ),
  ];
  const unknown = ids.filter((id) => !allIds.has(id));
  if (unknown.length) fail(`not in the plan (already in sync, or typo): ${unknown.join(', ')}\nRun \`plan\` to see current ids.`, 2);
  for (const id of ids) {
    const top = plan0.find((i) => i.id === id);
    if (!top) fail(`${id} is folded into another item (the new field that owns the column/FK); apply that field instead`, 2);
  }

  if (usedGlob) ids = sortApplyIds(ids, plan0);

  // several tables in one run: referenced tables first
  const tableIds = ids.filter((id) => plan0.some((i) => i.id === id && i.type === 'table'));
  if (tableIds.length > 1) {
    let sorted;
    try {
      sorted = depOrder(tableIds.map((id) => id.slice(6)), A, opts.deferFks).order.map((t) => `table:${t}`);
    } catch (e) {
      fail(e.message, 2);
    }
    const slots = ids.map((id, n) => (tableIds.includes(id) ? n : -1)).filter((n) => n >= 0);
    slots.forEach((n, k) => (ids[n] = sorted[k]));
  }

  console.log(`Dest: ${describeTarget(cfg.dest.databaseUrl)} (schema ${schema})`);
  console.log(opts.approve ? 'Mode: APPROVED (will execute after the dry-run below)' : 'Mode: DRY-RUN (nothing is executed)');
  if (usedGlob) printExpansion(ids, skippedDrops, reports);

  // pass 1: dry-run against a virtual dest, so chained ids (field then relation) validate
  const V = JSON.parse(JSON.stringify(B0));
  const gens = [];
  let refused = false;
  for (const id of ids) {
    const item = buildPlan(A, V).find((i) => i.id === id);
    console.log(`\n## ${id}`);
    if (!item) {
      console.log('-- already satisfied by an earlier item in this run; skipped');
      continue;
    }
    console.log(`-- ${item.kind}: ${item.summary}`);
    let g;
    try {
      g = genItem(item, A, V, schema, { withRelation: opts.withRelation, deferFks: opts.deferFks });
    } catch (e) {
      console.log(`REFUSED: ${e.message}`);
      refused = true;
      break;
    }
    g.warnings.forEach((w) => console.log(w.startsWith('skipped column ') ? `! ${w}` : `WARNING: ${w}`));
    if (!g.statements.length) {
      console.log('-- nothing to apply');
      continue;
    }
    console.log('BEGIN;');
    console.log(`SET LOCAL search_path TO ${qi(schema)};`);
    g.statements.forEach((s) => console.log(s));
    console.log('COMMIT;');
    gens.push({ id, g });
    applyToModel(V, g.covers);
  }
  const postNote = () => console.log('\nREMINDER: Directus caches the schema and permissions. Restart Directus (or clear its cache) after applying.\nUser-level access (directus_access.user) is not synced.\nNew table/collection: its permissions are separate permission: items; check plan and apply them if needed.');
  if (refused) {
    console.log('\nStopped: nothing was executed. Fix the refused item (or apply its prerequisites first).');
    process.exit(1);
  }
  if (!gens.length) return console.log('\nNothing to apply.');
  if (!opts.approve) {
    if (!(await confirm(`\nExecute ${gens.length} item(s) on ${describeTarget(cfg.dest.databaseUrl)}, each in its own transaction?`))) {
      console.log('\nDRY-RUN only: nothing was executed. Re-run with --approve to execute.');
      return postNote();
    }
  }

  // pass 2: execute, one transaction per item, re-reading dest each time
  const now = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}_${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  let n = 0;
  for (const { id } of gens) {
    n++;
    const Bnow = await readDest(cfg);
    const item = buildPlan(A, Bnow).find((i) => i.id === id);
    if (!item) {
      console.log(`\n[${id}] already in sync now; skipped`);
      continue;
    }
    let g;
    try {
      g = genItem(item, A, Bnow, schema, { withRelation: opts.withRelation, deferFks: opts.deferFks });
    } catch (e) {
      console.error(`\n[${id}] REFUSED at execution time: ${e.message}`);
      process.exit(1);
    }
    if (!g.statements.length) {
      g.warnings.forEach((w) => console.log(w.startsWith('skipped column ') ? `! ${w}` : `WARNING: ${w}`));
      console.log(`\n[${id}] nothing to apply; no transaction`);
      continue;
    }
    const client = new pg.Client({ ...parseDbUrl(cfg.dest.databaseUrl), connectionTimeoutMillis: 15000 });
    await client.connect();
    try {
      const file = await backupItem(client, schema, item, Bnow, stamp, n, g.statements);
      console.log(`\n[${id}] backup: ${path.relative(process.cwd(), file)}`);
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO ${qi(schema)}`);
      for (const s of g.statements) {
        const r = await client.query(s);
        if (/^(INSERT|UPDATE)/.test(s) && r.rowCount !== 1) throw new Error(`expected 1 row affected, got ${r.rowCount}`);
        console.log(`  ok: ${s.split('\n')[0].slice(0, 110)}${r.rowCount != null && /^(INSERT|UPDATE)/.test(s) ? `  (${r.rowCount} row)` : ''}`);
      }
      await client.query('COMMIT');
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      console.error(`[${id}] FAILED, rolled back: ${e.message}`);
      console.error('Stopped; later ids were not applied.');
      await client.end();
      process.exit(1);
    }
    await client.end();
    const after = buildPlan(A, await readDest(cfg));
    const left = [...new Set([id, ...g.covers.map((c) => c.id)])].filter((x) => after.some((i) => i.id === x || i.covers.some((c) => c.id === x)));
    console.log(left.length ? `[${id}] committed, but still differs: ${left.join(', ')} (run plan)` : `[${id}] committed; no longer in plan`);
  }
  console.log(`\nBackups: backups/${stamp}/`);
  postNote();
  console.log('Next: restart Directus, then run `plan` again.');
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
    if (data.no_auth) console.log('  permissions: skipped (includePermissions=false)');
    else console.log(`  access control: roles=${counts.directus_roles} policies=${counts.directus_policies} access(role/public links)=${counts.directus_access} permissions=${counts.directus_permissions}`);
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

  if (cmd === 'plan') return cmdPlan(opts, cfg, snapDir);
  if (cmd === 'apply') return cmdApply(opts, cfg, snapDir);

  fail(`unknown command: ${cmd}`, 2);
}

export { isGlob, globToRegExp, expandApplyIds, sortApplyIds, applyTypeRank, APPLY_TYPE_ORDER, changeLine, fmtVal, destColSet, filterRowToDest, filterChangesToDest, filterMissingDestCols, uniqueSkipWarnings, diffAll, buildPlan, genItem, skipColMsg };

const invokedAsCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  });
}
