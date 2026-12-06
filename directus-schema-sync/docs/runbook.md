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
| `excludeTables` | glob ชื่อ table/collection ที่ข้าม (default ข้ามตารางระบบ `directus_*`) |
| `includeIndexes` | `false` = ไม่เทียบ index |
| `ignoreKeys` | property ของแต่ละ section ที่ไม่เอามาเทียบ |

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
| `MANIFEST.json` | จำนวนแถว, schema, เวลา export |

เรียงตาม key และ key ใน JSON เรียงตัวอักษร export ซ้ำโดย schema ไม่เปลี่ยนจะได้ไฟล์เดิมทุกไบต์ (ยกเว้นเวลาใน `MANIFEST.json`) git diff จึงอ่านง่าย snapshot ไม่เก็บข้อมูลในตาราง และไม่มี credential

## Workflow ทยอย sync (plan -> apply)

ทำทีละ item เพื่อให้ตรวจผลได้ทุกก้าว

```bash
git pull
./scripts/sync.sh plan                                   # 1) ดูรายการ drift + id
./scripts/sync.sh apply field:appointment.mobile_location            # 2) dry-run อ่าน SQL
./scripts/sync.sh apply field:appointment.mobile_location --approve  # 3) รันจริง (หรือพิมพ์ yes ตอนถูกถาม)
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
| สร้าง table / collection ใหม่ | refuse ให้สร้างก่อนด้วย Directus/migration แล้ว plan ใหม่ |
| permissions / policies | ไม่ sync ต้องให้สิทธิ์ role เอง เช่น Front -> `appointment.mobile_location` |
| column แบบ generated / identity (เปลี่ยน) | refuse |
| default เป็น sequence (`nextval`) | ตอน add column แปลงเป็น `serial` ให้ ส่วน change refuse |
| cache ของ Directus | ต้อง restart Directus / clear cache เอง |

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

สร้าง table/collection ใหม่, drop แบบมี `--allow-drop`, restore จาก `backups/`, sync permissions
