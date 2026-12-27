# Master data sync

sync **ข้อมูล (row)** ของตารางกลุ่ม master data จาก dev (source) ไป prod (dest) เทียบตาม primary key ไม่แตะ schema (schema ใช้ `directus-schema-sync/` ให้ตรงกันก่อน)

- `list` และ `diff` อ่านอย่างเดียว (`READ ONLY` transaction)
- `apply` พิมพ์ SQL ให้ดูก่อนเสมอ (dry-run) จะเขียนก็ต่อเมื่อใส่ `--approve` หรือพิมพ์ `yes` และเขียนเฉพาะ dest
- เพิ่มแถวที่ยังไม่มี (insert) และแก้แถวที่ค่าต่าง (update) **ไม่ลบ** แถวที่มีแค่ใน dest (แค่รายงานเป็น only-in-dest)

## ใช้สองเครื่อง (prod เข้า dev ไม่ได้)

prod อยู่ใน private network ต้อง remote เข้าไปรัน และต่อ dev ไม่ได้ จึงส่งข้อมูล dev ผ่าน snapshot ใน git แบบเดียวกับ `directus-schema-sync`

1. เครื่องที่ต่อ **dev (source)** ได้ → `export` → ตรวจ `git diff exports/` → commit + push
2. เครื่อง **prod (dest)** → `git pull` → `list` / `diff` / `apply` อ่าน source จาก snapshot ต่อแค่ dest

```bash
# เครื่องที่ต่อ dev ได้ (config ต้องมี source.*)
./scripts/sync.sh export
git diff master-data-sync/exports/
git add master-data-sync/exports/ && git commit -m "chore: export master data" && git push

# เครื่อง prod (config ต้องมี dest.*  ไม่ต้องมี source.*)
git pull
./scripts/sync.sh list
./scripts/sync.sh diff --details
./scripts/sync.sh apply                  # dry-run: พิมพ์ SQL
./scripts/sync.sh apply --approve        # รันจริง
```

- `list` / `diff` / `apply` ใช้ snapshot เป็นค่าเริ่มต้น ถ้าเครื่องต่อ dev ได้และอยากอ่าน source สด ใส่ `--live` (พฤติกรรมเดิม) ใช้ `--snapshot DIR` ถ้า snapshot อยู่ที่อื่น
- snapshot ไม่มี หรือ format ไม่ตรง จะ error บอกให้ `export`
- ข้อมูล master data จะอยู่ใน git (repo เป็น private)
- `export` ไม่เก็บ table ที่อยู่ใน `exclude` ของ config (เช่น `settings`) แต่บันทึกชื่อไว้ใน `MANIFEST.json` ช่อง `skipped` พร้อมเหตุผล `excluded (masterData.exclude)` ถ้าภายหลังเอาออกจาก `exclude` ต้อง `export` ใหม่ ไม่งั้นจะขึ้น `SKIPPED: ไม่มีใน snapshot`

### ไฟล์ใน exports/

| ไฟล์ | เนื้อหา |
|------|---------|
| `MANIFEST.json` | เวลา export, group, `directus_collections` (collection + group ใช้หา table ของ Master_Data), รายชื่อ table ทั้งหมดใน source, table ที่ export พร้อมจำนวนแถว, table ที่ข้าม (`skipped`: ไม่มี PK หรือถูก `exclude`) |
| `tables/<table>.json` | `catalog` (column + type, PK, FK ไม่มีชื่อ schema, มี serial sequence หรือไม่) และ `rows` หนึ่งแถวต่อบรรทัด เรียงตาม PK ค่าทุกค่าเป็นข้อความแบบที่ Postgres แปลงเป็น text (เวลาเป็น UTC) |

ไม่มี connection string หรือรหัสผ่านในไฟล์ และไม่มีชื่อ schema จึงใช้ข้าม `bis_dev` → `public` ได้

รายชื่อ table ตอน `list` / `diff` / `apply` คำนวณจาก `collections` ใน MANIFEST บวก `include` ลบ `exclude` ของ config บนเครื่องนั้น (หรือ `masterData.tables` ถ้าใช้ `--tables-from-config`) ถ้า config เพิ่ม table ที่ตอน export ไม่ได้เก็บ จะขึ้น `SKIPPED: ไม่มีใน snapshot` ต้อง export ใหม่

## Quick start (เครื่องเดียวที่ต่อได้ทั้งสองฝั่ง)

```bash
npm ci                                   # ที่ root ของ bis-migration (ครั้งเดียว)
cd master-data-sync
cp master-data.config.example.json master-data.config.json
# ใส่ source.* และ dest.* (ใช้ค่าชุดเดียวกับ directus-schema-sync/schema.config.json ได้)

./scripts/sync.sh diff --live            # สรุปต่อ table
./scripts/sync.sh apply --live           # dry-run
```

ใช้ config ของ schema-sync ตรงๆ ก็ได้ (key `source` / `dest` เหมือนกัน ส่วนที่เหลือใช้ค่า default): `./scripts/sync.sh diff --live --config ../directus-schema-sync/schema.config.json`

เลือกเฉพาะบาง table (ชื่อหรือ glob ต้องอยู่ใน `list`)

```bash
./scripts/sync.sh diff bx_options 'tab_*'
./scripts/sync.sh apply --tables locations,place,time_slot --approve
./scripts/sync.sh apply --insert-only    # เพิ่มแถวใหม่อย่างเดียว ไม่แก้แถวเดิม
./scripts/sync.sh diff --strict          # เจอความต่างแล้ว exit 1
```

## table ไหนบ้าง

ดึงจาก Directus: collection folder `Master_Data` (`directus_collections.group`) ของ **source** ไล่ลงไปทุกชั้น (Financial, Investigation, Systems และ `pathology_code`) เอาเฉพาะที่เป็น table จริง แล้ว `+ include − exclude` ใน config

ตอนนี้ได้ 38 table

- Financial: `donate_type`, `examination_cost`, `finance_cost`, `lab_cost`, `payment_type`, `procedure_cost`
- Investigation: `bx_code`, `bx_options`, `bx_statuses`, `certificate_reason`, `exam_reason`, `lab_list`, `location_surgery`, `nurse_work_statuses`, `pacs_riscode`, `patient_type`, `procedure_item`, `referring_md`, `tab_exam_option`, `tab_procedure_options`, `tab_assessment_options`, `tab_clinical_options`, `tab_location_options`, `tab_procedures_options`, `tab_recommendation_options`, `tab_result_options`, `tab_technique_options`, `underlying_diseases`
- Systems: `holiday`, `hospitals`, `locations`, `mobile_location`, `role_menu`, `time_slot`
- อื่นๆ: `pathology_code`
- `include` (table ที่ไม่อยู่ใน folder Master_Data แต่ต้อง export/sync ด้วย): `bx_options_bx_options`, `tab_exam_option_tab_exam_option` (junction m2m ที่ซ่อนอยู่) และ `place` (อยู่ในกลุ่ม Center_Income; lookup ของ `center_income.location` ค่าที่ต้องการ 1 TYR, 2 MOBILE, 3 ICS และคง 5 ถ้ามี)

ที่ไม่เอา (`exclude`): `settings` เป็น key/value ของระบบ ค่าใน prod มักตั้งไว้ต่างจาก dev ถ้าต้องการ sync ด้วยให้เอาออกจาก `exclude` ใน config
ส่วน `role_menu_directus_roles` / `role_menu_directus_policies` ไม่เอา เพราะเก็บ uuid ของ role/policy ที่ต่างกันทุก environment

ถ้า folder ใน Directus ไม่ตรงกับที่ต้องการ ตั้ง `masterData.tables` เป็นรายชื่อเอง แล้วใช้ `--tables-from-config`

```json
"masterData": {
  "group": "Master_Data",
  "include": ["bx_options_bx_options", "tab_exam_option_tab_exam_option", "place"],
  "exclude": ["settings"],
  "tables": [],
  "ignoreColumns": ["user_created", "user_updated", "date_created", "date_updated"]
}
```

## วิธีเทียบและเขียน

- เทียบเป็นข้อความต่อคอลัมน์ (json เทียบแบบ normalize) เฉพาะคอลัมน์ที่มีทั้งสองฝั่ง คอลัมน์ที่ source มีแต่ dest ไม่มี (เช่น column ที่เพิ่งเพิ่มใน dev) จะถูกข้ามและมีบรรทัด `! skipped column …` เหมือน schema-sync
- `ignoreColumns` (audit) ไม่นำมาเทียบและไม่ถูก update ส่วนคอลัมน์ที่เป็น FK ไป `directus_*` (เช่น `user_created` → `directus_users`) ไม่ถูก copy เพราะ id ต่างกันทุก environment แถวใหม่จะเป็น NULL
- เรียง table ตาม FK ให้เอง (ตารางที่ถูกอ้างถึงก่อน) แถวที่ FK ชี้หาตัวเองในตารางเดียวกัน (เช่น `exam_reason.parent`) เรียงแม่ก่อนลูก ถ้าวนกันจะ insert เป็น NULL แล้ว update ตามหลัง
- FK ไป table ที่ไม่ได้อยู่ในชุดที่ sync ค่าที่จะเขียนต้องมีใน dest แล้ว ไม่งั้น `REFUSED` และไม่รันอะไรเลย
- หลัง insert แถวที่ระบุ id เอง จะ `setval` sequence ของ PK ให้ไม่ต่ำกว่า max id
- ไม่ยอมรันถ้า `source` กับ `dest` ชี้ database + schema เดียวกัน (เฉพาะ `--live` โหมด snapshot ไม่มีการต่อ source)

### ตอน `--approve`

1. dry-run ทุก table ก่อน ถ้า table ไหน `REFUSED` จะไม่รันอะไร
2. ทีละ table ใน transaction ของตัวเอง ล็อก table (`SHARE ROW EXCLUSIVE`) อ่าน dest ใหม่ แล้วเช็คว่า SQL ตรงกับที่แสดงตอน dry-run ถ้า dest เปลี่ยนไประหว่างนั้นจะไม่รัน
3. ก่อนเขียน เก็บ backup ลง `backups/<เวลา>/NN-<table>.json` (ค่าเดิมของแถวที่ update + key ของแถวที่ insert) และ `NN-<table>.rollback.sql` (ลบแถวที่ insert แล้วคืนค่าเดิม ตรวจก่อนรัน ไม่ย้อน sequence) โฟลเดอร์นี้ gitignore
4. error ที่ table ไหน rollback table นั้นและหยุด ที่ apply ไปแล้วก่อนหน้าคงอยู่ (backup มีให้)

หลัง apply ถ้าหน้า Directus ยังเห็นข้อมูลเก่า ให้ clear cache หรือ restart Directus

## Exit code

| Code | ความหมาย |
|------|----------|
| 0 | ปกติ |
| 1 | `diff --strict` เจอความต่าง, `REFUSED`, หรือ error ระหว่างทำงาน |
| 2 | config / argument ผิด, source กับ dest เป็น DB เดียวกัน (`--live`), ไม่พบ snapshot หรือ snapshot format ไม่ตรง |

## ทดสอบ

```bash
node --test master-data-sync/test/
```

unit test ครอบ logic ที่ไม่ต้องต่อ DB (หา table จาก group, เรียง FK, diff, สร้าง SQL, เขียน/อ่าน snapshot)
