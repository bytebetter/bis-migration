# Directus schema sync

เทียบ schema ของ Directus ระหว่าง dev กับ prod ผ่าน snapshot ใน git (ไม่ต้อง SSH ไป prod) ใช้แนวเดียวกับ `directus-flows-sync/`

สิ่งที่เทียบ:

- Directus: `directus_collections`, `directus_fields`, `directus_relations`
- Postgres จริง: table, column (type, nullable, default, ความยาว), constraint (PK / unique / FK / check) และ index

**อ่านอย่างเดียว** ไม่มีคำสั่งไหนเขียน DB (ทุก query รันใน `READ ONLY` transaction) ยังไม่มี `apply`

## Layout

| Path | Git? | หน้าที่ |
|------|------|------|
| `scripts/sync.sh` | commit | CLI (wrapper เรียก Node) |
| `scripts/schema-sync.mjs` | commit | ตัวทำงานจริง (ใช้ `pg` จาก root) |
| `schema.config.example.json` | commit | ตัวอย่าง config |
| `schema.config.json` | **ignore** | secrets (connection string) |
| `exports/` | **commit** | snapshot จาก source (dev) |
| `docs/runbook.md` | commit | รายละเอียดเพิ่มเติม |

## Quick start

```bash
npm ci                                   # ที่ root ของ bis-migration (ครั้งเดียว)
cd directus-schema-sync
cp schema.config.example.json schema.config.json
# ใส่ source.* (เครื่อง export) และ/หรือ dest.* (เครื่องที่เข้า prod ได้)

./scripts/sync.sh export                 # ต้องมี source
git diff exports/                        # ดูว่าอะไรเปลี่ยน
git add exports/ && git commit && git push

# เครื่องที่เข้า prod DB ได้:
git pull
./scripts/sync.sh compare                # snapshot เทียบกับ dest (live)
./scripts/sync.sh compare --strict       # เจอ drift แล้ว exit 1
./scripts/sync.sh compare --live         # source (live) เทียบ dest (live) ต้องมีทั้งสองฝั่ง
./scripts/sync.sh diff exports other/    # เทียบ snapshot สองโฟลเดอร์ (offline)
```

ต้องการ JSON แทนรายงาน: `--json` / ใช้ config อื่น: `--config PATH` / snapshot อื่น: `--snapshot DIR`

## ตัวอย่างรายงาน

```
== Postgres columns (4) ==
- access_key.secret  text NULL
+ access_key.new_col  text NULL
~ access_key.name  max_length: 255 -> 100

== Directus fields (2) ==
~ patient_info.appointments  interface: "list-o2m" -> "input-code"
```

`-` มีแค่ใน source/snapshot, `+` มีแค่ใน dest, `~` ต่างกัน (source -> dest) ถ้า table หรือ collection หายทั้งก้อน จะแจ้งครั้งเดียวที่ระดับ table/collection ไม่ไล่ทีละ column

## หมายเหตุ

- ใช้ Node + `pg` ต่อ DB ตรง ไม่ต้องมี `psql`, `jq` หรือ Docker ถ้า Postgres อยู่ใน Docker แล้ว publish พอร์ต 5432 ชี้ `127.0.0.1` ได้เลย
- `directus_*` (ตารางระบบ) ไม่ถูกเทียบ ปรับได้ที่ `excludeTables`
- `sort` ของ field/collection และ `id` ของ field/relation ถูกข้าม เพราะต่างกันตาม environment อยู่แล้ว ปรับได้ที่ `ignoreKeys`
- Password ที่มี `@` ใส่ใน URL ตรง ๆ ได้ แต่ถ้ามี `%` ให้ encode
- compare ไม่ได้ดูข้อมูลในตาราง และไม่ได้เทียบ flows (ใช้ `directus-flows-sync/`)

รายละเอียดเพิ่ม: [docs/runbook.md](docs/runbook.md)
