# Directus schema sync runbook

## Flow

1. เครื่องที่ต่อ **dev (source)** ได้ → `export` → ตรวจ `git diff exports/` → commit + push
2. เครื่องที่ต่อ **prod (dest)** ได้ → `git pull` → `compare` อ่าน dest แล้วเทียบกับ snapshot

ทั้งสองขั้นอ่านอย่างเดียว ไม่เคยเขียน DB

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
| `dest.*` | ใช้ตอน `compare` |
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

`apply` (สร้าง migration หรือ snapshot ของ Directus สำหรับ prod) ยังไม่ทำ ตอนนี้ใช้ report ไปแก้เองหรือทำ migration แยก
