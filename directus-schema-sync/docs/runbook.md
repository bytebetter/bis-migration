# Directus schema sync runbook

## Flow

1. เครื่องที่ต่อ **dev (source)** ได้ → `export` → ตรวจ `git diff exports/` → commit + push
2. เครื่องที่ต่อ **prod (dest)** ได้ → `git pull` → `compare` อ่าน dest แล้วเทียบกับ snapshot

ทั้งสองขั้นอ่านอย่างเดียว ส่วน `apply` (ถ้าใช้) เขียนเฉพาะ dest ดูหัวข้อด้านล่าง

## Config

```json
{
  "source": { "databaseUrl": "postgresql://…", "schema": "bis_dev" },
  "dest":   { "databaseUrl": "postgresql://bis:…@127.0.0.1:5432/bisinfo", "schema": "public" },
  "snapshotDir": "exports",
  "excludeTables": ["directus_*"],
  "includeIndexes": true,
  "ignoreKeys": {
    "directus_collections": ["sort"],
    "directus_fields": ["id", "sort"],
    "directus_relations": ["id"]
  }
}
```

| Field | หมายเหตุ |
|-------|----------|
| `source.*` | ใช้ตอน `export` และ `compare --live` |
| `dest.*` | ใช้ตอน `compare`, `plan`, `apply` |
| `schema` | Postgres schema ที่ Directus ใช้ (dev Supabase = `bis_dev`, prod = `public`) ชื่อ schema ถูกตัดออกจาก snapshot จึงเทียบข้าม schema ได้ |
| `excludeTables` | glob ชื่อ table/collection ที่ข้ามจาก snapshot/compare (default ข้ามตารางระบบ `directus_*`) ตอน apply ยังเช็ค catalog ของ dest โดยตรงว่าตาราง/คอลัมน์ที่ FK อ้างถึง (เช่น `directus_users(id)`) มีอยู่และ type เข้ากัน |
| `includeIndexes` | `false` = ไม่เทียบ index |
| `ignoreKeys` | property ของแต่ละ section ที่ไม่เอามาเทียบ |
| `includePermissions` | `false` = ไม่อ่าน/ไม่เทียบ roles, policies, access, permissions (ต้องเป็น Directus 11) |

`sslmode=require` ใน URL จะต่อแบบ SSL โดยไม่ verify cert (เหมือน psql) ส่วน `verify-ca` / `verify-full` จะ verify

## ไฟล์ใน exports/

| ไฟล์ | เนื้อหา |
|------|---------|
| `directus_collections.json` | แถวจาก `directus_collections` |
| `directus_fields.json` | แถวจาก `directus_fields` (ตัด `id`, `sort`, ค่า null) |
| `directus_relations.json` | แถวจาก `directus_relations` (ตัด `id`) |
| `pg_columns.json` | column จาก `information_schema` หนึ่งบรรทัดต่อ column |
| `pg_constraints.json` | PK / unique / FK / check |
| `pg_indexes.json` | index (ไม่รวมตัวที่เป็นของ PK/unique) |
| `directus_roles.json` | role (parent เก็บเป็นชื่อ) ไม่มี id |
| `directus_policies.json` | policy และ flag (`admin_access`, `app_access`, `enforce_tfa`, `ip_access`) ไม่มี id |
| `directus_access.json` | link role/public → policy เก็บเป็นชื่อ (ไม่เอา user-level, ตัด `sort`) |
| `directus_permissions.json` | permission หนึ่งบรรทัดต่อแถว policy เป็นชื่อ, `fields` เรียงเป็น array, filter/validation/presets เรียง key (`{}` = ไม่มี) |
| `MANIFEST.json` | จำนวนแถว, schema, เวลา export |

เรียงตาม key และ key ใน JSON เรียงตัวอักษร export ซ้ำโดย schema ไม่เปลี่ยนจะได้ไฟล์เดิมทุกไบต์ (ยกเว้นเวลาใน `MANIFEST.json`) git diff จึงอ่านง่าย snapshot ไม่เก็บข้อมูลในตาราง และไม่มี credential

## Workflow ทยอย sync (plan -> apply)

ทำทีละ item เพื่อให้ตรวจผลได้ทุกก้าว

```bash
git pull
./scripts/sync.sh plan                                   # 1) ดูรายการ drift + id
./scripts/sync.sh apply field:appointment.mobile_location            # 2) dry-run อ่าน SQL
./scripts/sync.sh apply field:appointment.mobile_location --approve  # 3) รันจริง (หรือพิมพ์ yes ตอนถูกถาม)
# หรือ apply 'field:appointment.*' / 'permission:Office Front/*' — ขยายจาก plan, only-in-dest ถูกข้าม
# 4) restart Directus / clear cache
./scripts/sync.sh plan                                   # 5) ตรวจอีกรอบ item ต้องหายไป
```

เรียงลำดับ id ตามที่ต้องพึ่งกัน: table -> collection -> column -> constraint -> index -> field -> relation (plan เรียงให้อยู่แล้ว) ใส่หลาย id ในคำสั่งเดียวได้ แต่แต่ละตัวยังแยก transaction

ตัวอย่าง dry-run ของ `field:appointment.mobile_location`:

```sql
BEGIN;
SET LOCAL search_path TO "public";
ALTER TABLE "public"."appointment" ADD COLUMN "mobile_location" integer;
ALTER TABLE "public"."appointment" ADD CONSTRAINT "appointment_mobile_location_foreign" FOREIGN KEY (mobile_location) REFERENCES mobile_location(id) ON DELETE SET NULL;
INSERT INTO "public"."directus_fields" ("collection", "field", "hidden", "interface", "readonly", "required", "special", "width")
VALUES ('appointment', 'mobile_location', false, 'select-dropdown-m2o', false, false, 'm2o', 'full');
COMMIT;
```

### กติกาความปลอดภัย

- dry-run เป็นค่าเริ่มต้น เขียนจริงเมื่อใส่ `--approve` หรือพิมพ์ `yes` เท่านั้น
- id ที่ไม่อยู่ใน plan (พิมพ์ผิด หรือ sync แล้ว) จะ error ก่อนทำอะไร
- ถ้า item ใดใน dry-run ถูก refuse จะไม่รันอะไรเลยทั้งคำสั่ง
- ถ้าต้อง `--live` ใช้ source live แทน snapshot
- ก่อนเขียนจะ backup ลง `backups/<YYYYMMDD_HHMMSS>/NN-<id>.json` (แถว directus ของ collection นั้น + โครงสร้าง table) และ `NN-<id>.ddl.sql` (DDL ของ table ก่อนเปลี่ยน อ้างอิงเท่านั้น) ยังไม่มีคำสั่ง restore ต้องย้อนเองจากไฟล์นี้
- error ระหว่างรัน = rollback item นั้นแล้วหยุด

### ที่ไม่ได้ทำ

| เรื่อง | สถานะ |
|--------|--------|
| drop (`only-in-dest`) | ไม่ implement, `apply` refuse, `--allow-drop` ใช้ไม่ได้ |
| สร้าง table ใหม่ | ทำได้ด้วย `apply table:X` (ดูหัวข้อ "สร้าง table ใหม่") column แบบ identity / generated สร้างให้ตาม source ส่วน trigger, partition, ข้อมูลในตาราง ไม่ได้ทำ |
| user-level access (`directus_access.user`) | ไม่ sync (user ต่างกันแต่ละ environment) |
| role/policy/permission ชื่อซ้ำ | ไม่เทียบ + เตือน, `apply` refuse |
| column แบบ generated / identity (เปลี่ยน) | refuse |
| default เป็น sequence (`nextval`) | ตอน add column แปลงเป็น `serial` ให้ ส่วน change refuse |
| cache ของ Directus (schema + permission) | ต้อง restart Directus / clear cache เอง |
| คอลัมน์บนตารางระบบที่มีแค่ใน source (เช่น `directus_policies.policy_code`) | ข้ามตอน apply + เตือน, ไม่ถือว่า fail ถ้าไม่เหลือ change อื่น |

## สร้าง table ใหม่

`plan` จะโชว์ `table:X` สำหรับ table ที่มีใน source แต่ไม่มีใน dest (รวม collection / field ของมันในแถวเดียว) และบอก `needs table:Y` ถ้ามี FK ไปหา table อื่นที่ก็ยังไม่มี

```bash
./scripts/sync.sh apply table:X                 # dry-run อ่าน SQL
./scripts/sync.sh apply table:X --approve
```

SQL ใน transaction เดียว: `CREATE TABLE` (column เรียงตาม source) -> sequence ของ serial -> PK / unique / check -> FK -> index -> `INSERT` `directus_collections` / `directus_fields` (ใส่ `--with-relation` เพื่อ insert `directus_relations` ด้วย)

```sql
BEGIN;
SET LOCAL search_path TO "public";
CREATE TABLE "public"."billing_discount" (
  "id" serial,
  "user_created" uuid,
  ...
  "discount_amount" numeric(10,5)
);
ALTER TABLE "public"."billing_discount" ADD CONSTRAINT "billing_discount_pkey" PRIMARY KEY (id);
ALTER TABLE "public"."billing_discount" ADD CONSTRAINT "billing_discount_user_created_foreign" FOREIGN KEY (user_created) REFERENCES directus_users(id);
INSERT INTO "public"."directus_collections" (...) VALUES ('all', true, 'open', 'billing_discount', 'Finance', ...);
INSERT INTO "public"."directus_fields" (...) VALUES ('billing_discount', 'id', ...);
...
COMMIT;
```

เรื่องที่ต้องรู้:

- `collection:X` ของ table ที่ยังไม่มีใน dest ใช้แทน `table:X` ได้ ส่วน folder (ไม่มี table) apply เป็น `collection:X` แล้ว insert แถวเดียว
- FK ไป table ที่ยังไม่มี: refuse ให้ `apply table:Y` ก่อน หรือใส่หลาย table พร้อมกัน ระบบเรียงตาม FK ให้ ถ้า FK วนกัน ใช้ `--defer-fks` แล้ว apply `constraint:` ที่เหลือตามมา
- FK จาก table อื่นที่มีอยู่แล้ว และ `relation:` ที่ไม่ได้ใส่ `--with-relation` เป็น item แยก
- permission ของ collection ใหม่เป็น `permission:` แยก ต้องดู `plan --type permission` แล้ว apply ต่อ
- sequence: ถ้าชื่อไม่ใช่ `<table>_<col>_seq` จะสร้างด้วยชื่อเดิม ถ้าใน dest มีชื่อนี้อยู่แล้วจะ fail แล้ว rollback ทั้ง table
- backup: `NN-table_X.json` มี `table_exists_in_dest: false` และแถว directus เดิมของ collection นั้น ยังไม่มีคำสั่ง restore ถ้าต้องย้อนให้ `DROP TABLE` เองและลบแถว directus ของ collection นั้น
- ลำดับ column มาจาก `exports/pg_column_order.json` ถ้า snapshot ไม่มีไฟล์นี้ให้ `export` ใหม่
- ไม่ได้สร้าง: trigger, partition, ข้อมูลในตาราง

## สิทธิ์ (permissions)

เทียบด้วยชื่อทั้งหมด (id ต่างกันแต่ละ environment): role = ชื่อ, policy = ชื่อ, access = `role→policy`, permission = `policy/collection/action` ตอน `apply` จะหา id ใน dest จากชื่อด้วย sub-select เช่น

```sql
INSERT INTO "public"."directus_permissions" ("action", "collection", "fields", "policy")
VALUES ('read', 'appointment', '*', (SELECT id FROM "public"."directus_policies" WHERE name = 'Office Front'));
```

ตัวอย่าง: ให้ Front เห็น `appointment.mobile_location`

1. `plan --type field,relation,permission` ดูว่าขาดอะไร (ปกติ field ก่อน แล้วค่อย permission)
2. `apply field:appointment.mobile_location --with-relation` (dry-run) แล้วใส่ `--approve`
3. `apply "permission:Office Front/appointment/read"` (dry-run) ดู SQL ว่า fields เปลี่ยนเป็นอะไร แล้วใส่ `--approve`
4. restart Directus (หรือ clear cache) แล้ว `plan` ซ้ำ

กติกา: policy / role ที่ไม่มีใน dest จะ refuse ให้ apply `policy:X` / `role:X` ก่อน, ชื่อซ้ำใน source หรือ dest = ไม่เทียบและ refuse, policy ที่ `admin_access = true` ติดป้าย `[ADMIN]` และเตือนแรง (เช่นเปลี่ยน flag ของ policy Administrator), id ใน `access:` พิมพ์ `->` แทน `→` ได้ และต้องใส่เครื่องหมายคำพูดเมื่อมีเว้นวรรค

backup ของ item กลุ่มนี้ (`backups/<stamp>/NN-<id>.json`) เก็บแถว policy นั้น + permission + access ทั้งหมดของมัน (และ role ถ้ามี) จาก dest ก่อนเขียน

## Exit code

| Code | ความหมาย |
|------|----------|
| 0 | ปกติ (หรือเจอ drift แต่ไม่ใส่ `--strict`) |
| 1 | `--strict` แล้วเจอ drift หรือ error ระหว่างทำงาน |
| 2 | config / argument ผิด |

## Troubleshooting

- `'pg' not installed` → รัน `npm ci` ที่ root ของ repo
- `cannot read …directus_collections` → `schema` ใน config ไม่ใช่ schema ของ Directus
- Connection timeout → ต้องอยู่ในเครือข่ายที่เข้า DB ได้ (prod มักเข้าได้จากเครื่อง prod เท่านั้น)

## Future work

drop แบบมี `--allow-drop`, restore จาก `backups/`, sync user-level access
