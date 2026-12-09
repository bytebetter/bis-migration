# Directus schema sync

เทียบ schema ของ Directus ระหว่าง dev กับ prod ผ่าน snapshot ใน git (ไม่ต้อง SSH ไป prod) ใช้แนวเดียวกับ `directus-flows-sync/`

สิ่งที่เทียบ:

- Directus: `directus_collections`, `directus_fields`, `directus_relations`
- Postgres จริง: table, column (type, nullable, default, ความยาว), constraint (PK / unique / FK / check) และ index
- สิทธิ์: `directus_roles`, `directus_policies`, link role → policy (`directus_access`) และ `directus_permissions` เทียบด้วย **ชื่อ** (role name, policy name, policy + collection + action) ไม่ใช้ id เพราะ id ต่างกันทุก environment

`export`, `compare`, `diff` และ `plan` **อ่านอย่างเดียว** (รันใน `READ ONLY` transaction) มีแค่ `apply --approve` ที่เขียน และเขียนเฉพาะ `dest` ทีละ item เท่านั้น

## Layout

| Path | Git? | หน้าที่ |
|------|------|------|
| `scripts/sync.sh` | commit | CLI (wrapper เรียก Node) |
| `scripts/schema-sync.mjs` | commit | ตัวทำงานจริง (ใช้ `pg` จาก root) |
| `schema.config.example.json` | commit | ตัวอย่าง config |
| `schema.config.json` | **ignore** | secrets (connection string) |
| `exports/` | **commit** | snapshot จาก source (dev) |
| `backups/` | **ignore** | backup ของ dest ก่อน `apply` |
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

## ทยอย sync ทีละ item (`plan` / `apply`)

```bash
./scripts/sync.sh plan                                  # รายการ drift พร้อม id
./scripts/sync.sh apply field:appointment.mobile_location               # dry-run: แค่พิมพ์ SQL
./scripts/sync.sh apply field:appointment.mobile_location --approve     # รันจริง
# restart Directus (หรือ clear cache) แล้ว
./scripts/sync.sh plan                                  # ตรวจอีกรอบว่า item หายไปแล้ว
```

`plan` แสดง id ที่คงที่ทุกครั้ง kind (`add` / `change` / `only-in-dest`) และสรุปหนึ่งบรรทัด

| id | ตัวอย่าง |
|----|---------|
| `field:<collection>.<field>` | `field:appointment.mobile_location` |
| `relation:<many_collection>.<many_field>` | `relation:appointment.mobile_location` |
| `collection:<name>` | `collection:mobile_location` |
| `column:<table>.<column>` | `column:address.patient_info` |
| `constraint:<table>.<name>` | `constraint:address.address_patient_info_foreign` |
| `index:<name>` | `index:idx_address_patient_info` |
| `table:<name>` | `table:underlying_diseases` (table ที่ยังไม่มีใน dest) |
| `role:<name>` | `role:Office Front` |
| `policy:<name>` | `policy:Office Front` |
| `access:<role>→<policy>` | `access:Office Front→Office General` (พิมพ์ `->` แทน `→` ได้) |
| `permission:<policy>/<collection>/<action>` | `permission:Office Front/appointment/read` |

id ที่มีเว้นวรรคต้องใส่เครื่องหมายคำพูด เช่น `apply "permission:Office Front/appointment/read"` กรองประเภทได้ด้วย `plan --type permission,policy,access`

`apply` รับได้ทั้ง id ตรงๆ และ pattern ที่มี `*` ผสมกันได้ ระบบขยายจากรายการใน `plan` ณ ตอนนั้น ของที่เป็น only-in-dest จะถูกข้าม (แล้วบอกจำนวนที่ข้าม) ถ้าไม่ตรงเลยจะ error ตอน dry-run จะพิมพ์รายการที่ขยายได้และจำนวนก่อน SQL ถ้าใส่ `*` เปล่าๆ จะเตือนว่าครอบคลุมทุกประเภท ให้ดูรายการก่อน

```bash
./scripts/sync.sh apply 'field:appointment.*'
./scripts/sync.sh apply 'permission:Office Front/*'
./scripts/sync.sh apply 'table:billing_*' 'field:exam.*'
```

`apply <id|pattern> [<id|pattern>...]` ทำให้ dest ตรงกับ source เฉพาะ item ที่ระบุ

1. พิมพ์ SQL ที่จะรันก่อนเสมอ แล้วหยุดแค่นั้น (dry-run) ถ้าไม่ใส่ `--approve` และรันใน terminal จะถามให้พิมพ์ `yes`
2. ทุก id ถูกตรวจ (dry-run) ให้ผ่านหมดก่อนเริ่มรันตัวแรก ถ้ามีตัวไหนถูก refuse จะไม่รันอะไรเลย
3. รันทีละ item ใน transaction ของตัวเอง ถ้า error จะ rollback แล้วหยุด id ที่เหลือไม่ถูกรัน
4. ก่อนเขียน backup แถวของ collection นั้นใน `directus_collections/fields/relations` และโครงสร้าง table (column, constraint, index) ของ dest ลง `backups/<เวลา>/` (gitignore)
5. หลังรันเทียบใหม่ แล้วบอกว่า item หายจาก plan หรือยัง

สิ่งที่ `apply` ทำให้

| item | SQL |
|------|-----|
| `field` add | `ALTER TABLE ADD COLUMN` (type / nullable / default ตาม source) + FK ของ column นั้น (ถ้า source มี) + `INSERT directus_fields` |
| `field` / `collection` / `relation` change | `UPDATE` เฉพาะ property ที่ต่าง |
| `table` add | `CREATE TABLE` ครบทุก column + PK/unique/check + index + FK + `INSERT directus_collections` / `directus_fields` (ดู "สร้าง table ใหม่") |
| `collection` / `relation` add | `INSERT` แถว meta (table ต้องมีอยู่ใน dest แล้ว ถ้า collection เป็น folder ที่ไม่มี table จะ insert แค่แถวเดียว) |
| `column` add / change | `ADD COLUMN` / `ALTER COLUMN` (type, nullable, default) |
| `constraint` / `index` add / change | `ADD CONSTRAINT` / `CREATE INDEX` (แบบ change คือ drop แล้วสร้างใหม่) |
| `role` / `policy` add / change | `INSERT` / `UPDATE` (id ใหม่สร้างด้วย `gen_random_uuid()`, parent ของ role หาจากชื่อ) |
| `access` add | `INSERT directus_access` (role และ policy หา id จากชื่อใน dest) |
| `permission` add / change | `INSERT` / `UPDATE directus_permissions` (หา policy id จากชื่อ) |

ข้อควรรู้:

- field แบบ m2o: `relation:X` เป็นอีก item แยก ถ้า apply `field:X` เฉยๆ จะเตือนไว้ ใส่ `--with-relation` เพื่อ insert relation ไปพร้อมกัน (ไม่ใส่ก็ apply `relation:X` ตามทีหลังได้)
- `column:` และ FK ของ field ที่เพิ่มใหม่ จะถูกรวมเข้า `field:` ตัวนั้น ไม่โผล่ซ้ำใน plan
- เปลี่ยน type ของ column จะเตือนแรงๆ (rewrite table, อาจ fail หรือตัดข้อมูล) ควร backup DB ก่อน
- **ไม่ทำ drop** item แบบ `only-in-dest` อยู่ใน plan ให้ดู แต่ `apply` ปฏิเสธเสมอ (`--allow-drop` ยังไม่ implement)
- Directus cache schema และ permission ไว้ **ต้อง restart Directus (หรือ clear cache) หลัง apply**
- `apply` ไม่ยอมรันถ้า `source` กับ `dest` ใน config ชี้ที่เดียวกัน
- คอลัมน์ที่มีใน source แต่ไม่มีใน dest (เช่น `directus_policies.policy_code` ที่เพิ่มใน dev) จะถูกข้ามตอน `apply` และมีคำเตือน `! skipped column … not in dest` ถ้า change เหลือแต่คอลัมน์พวกนี้ `plan` จะไม่นับเป็นรายการที่ต้องทำ และ `apply` บอกว่าไม่มีอะไรต้องเขียน (ไม่ถือว่า fail)

### สร้าง table ใหม่

table ที่มีใน source แต่ไม่มีใน dest จะเป็น `table:X` ใน plan (แถวเดียว รวม collection / field ของมันไว้แล้ว) `apply table:X` ทำใน transaction เดียว:

- `CREATE TABLE` ครบทุก column ตามลำดับเดิมของ source, type / nullable / default ตาม source, column แบบ `serial` สร้าง sequence ให้ (identity / generated ก็สร้างตาม source)และผูก `OWNED BY` (ใช้ `serial` ตรงๆ ถ้าชื่อ sequence เป็นแบบมาตรฐาน ไม่งั้น `CREATE SEQUENCE` ชื่อเดิม + `SET DEFAULT nextval`)
- PK / unique / check และ index ตาม snapshot
- FK ไปหา table ที่มีอยู่ใน dest (รวม `directus_users` ฯลฯ ตรวจจาก catalog จริง) สร้างพร้อมกัน
- `INSERT` แถว `directus_collections` (ถ้า source มี) และ `directus_fields` ทุกแถว รวม field แบบ alias (o2m / m2m / presentation) ที่ไม่มี column
- `collection:X` ของ table ที่ยังไม่มีใน dest ใช้แทน `table:X` ได้ (ถูกรวมเข้า `table:X`) ส่วน collection ที่เป็น folder (ไม่มี table) เป็น `collection:X` แยก insert แค่แถวเดียว

กติกา:

- FK ไปหา table ที่ยังไม่มีใน dest ถูก refuse ด้วยข้อความ `apply table:Y first` ใส่หลาย table ในคำสั่งเดียวได้ `apply table:A table:B` จะเรียงตาม FK ให้เอง (`plan` ก็แสดง `needs table:Y`)
- table ที่ FK วนหากัน (A ↔ B) ต้องใส่ `--defer-fks` FK ที่ชี้ไป table ที่ยังไม่ถูกสร้างจะถูกข้าม แล้วเหลือเป็น `constraint:` ใน plan ให้ apply ทีหลัง
- relation: ไม่ใส่ `--with-relation` แถว `directus_relations` จะเป็น `relation:` แยก (มีคำเตือน) ใส่แล้วจะ insert relation ที่เกี่ยวกับ table นี้ไปด้วย เท่าที่ฝั่งตรงข้ามมีใน dest แล้ว
- FK จาก table อื่นที่มีอยู่แล้วมาหา table ใหม่ เป็น `constraint:` แยก
- **permission ของ collection ใหม่เป็น `permission:` แยก** หลัง apply `table:X` ต้องดู plan แล้ว apply ต่อ ไม่งั้น role ยังเข้าไม่ได้
- backup บันทึกว่า table ยังไม่มีใน dest และเก็บแถว directus เดิมของ collection นั้น (ถ้ามี)

ตัวอย่าง:

```bash
./scripts/sync.sh plan                                          # table:billing_discount ... needs ...
./scripts/sync.sh apply table:billing_discount table:exam_costs table:billing_discount_exam_costs --with-relation
./scripts/sync.sh apply table:billing_discount table:exam_costs table:billing_discount_exam_costs --with-relation --approve
./scripts/sync.sh plan --type permission                        # แล้วค่อย apply permission: ที่โผล่มา
```

ลำดับ column มาจาก `exports/pg_column_order.json` ถ้า snapshot เก่าไม่มีไฟล์นี้ ให้ `export` ใหม่ก่อน ไม่งั้น column จะเรียงตามชื่อ

### สิทธิ์ (role / policy / permission)

- เทียบด้วยชื่อ ถ้า role / policy ชื่อซ้ำใน source หรือ dest (หรือ permission key ซ้ำ) จะไม่เอาเข้า diff แต่แจ้งเตือนในรายงาน และ `apply` ปฏิเสธ item ที่เกี่ยวกับชื่อนั้น
- `apply` ปฏิเสธถ้า policy / role ที่อ้างถึงยังไม่มีใน dest ให้ apply `policy:X` หรือ `role:X` ก่อน (ถ้า policy ใหม่ ทั้ง permission และ access ของมันจะโผล่ใน plan หลังจากนั้น)
- `permission` change แสดงว่า fields ถูกเพิ่ม (`+x`) หรือลบ (`-x`) และ filter / validation / presets เปลี่ยนหรือไม่ (ไม่โชว์ JSON เต็ม)
- policy ที่มี `admin_access = true` ติดป้าย `[ADMIN]` ใน plan และ `apply` เตือนแรงๆ การเปลี่ยน `admin_access`, `app_access`, `enforce_tfa`, `ip_access` ก็เตือนด้วย
- **ไม่ sync user-level access** (`directus_access.user`) เพราะ user ต่างกันแต่ละ environment เอาเฉพาะ link ของ role และ public
- ถ้า snapshot เก่าไม่มีไฟล์สิทธิ์ จะข้ามส่วนนี้และบอกให้ `export` ใหม่ ปิดได้ด้วย `"includePermissions": false`

ตัวอย่าง: ให้ role Front เข้าถึง field `mobile_location` ของ `appointment`

```bash
./scripts/sync.sh plan --type field,relation,permission
# field:appointment.mobile_location                       add     m2o ...
# permission:Office Front/appointment/read                change  fields +* -an,appointment_no,...
./scripts/sync.sh apply field:appointment.mobile_location --with-relation --approve
./scripts/sync.sh apply "permission:Office Front/appointment/read"            # dry-run ดู SQL
./scripts/sync.sh apply "permission:Office Front/appointment/read" --approve
# restart Directus แล้ว plan อีกรอบ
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

`-` มีแค่ใน source/snapshot, `+` มีแค่ใน dest, `~` ต่างกัน (ค่าใน dest ตอนนี้ -> ค่าใหม่จาก source) ถ้า table หรือ collection หายทั้งก้อน จะแจ้งครั้งเดียวที่ระดับ table/collection ไม่ไล่ทีละ column

## หมายเหตุ

- ใช้ Node + `pg` ต่อ DB ตรง ไม่ต้องมี `psql`, `jq` หรือ Docker ถ้า Postgres อยู่ใน Docker แล้ว publish พอร์ต 5432 ชี้ `127.0.0.1` ได้เลย
- `directus_*` (ตารางระบบ) ไม่ถูกเทียบใน snapshot ปรับได้ที่ `excludeTables` แต่ตอน `apply` จะเช็คว่าตาราง/คอลัมน์ที่ FK อ้างถึง (เช่น `directus_users(id)`, `directus_files(id)`) มีอยู่ใน dest จริงจาก catalog ไม่ใช้รายการที่ถูกกรอง
- `sort` ของ field/collection และ `id` ของ field/relation ถูกข้าม เพราะต่างกันตาม environment อยู่แล้ว ปรับได้ที่ `ignoreKeys`
- Password ที่มี `@` ใส่ใน URL ตรง ๆ ได้ แต่ถ้ามี `%` ให้ encode
- compare / plan ไม่ได้ดูข้อมูลในตาราง (ยกเว้น row ของ roles / policies / permissions ข้างบน) และไม่ได้เทียบ flows (ใช้ `directus-flows-sync/`)

รายละเอียดเพิ่ม: [docs/runbook.md](docs/runbook.md)
