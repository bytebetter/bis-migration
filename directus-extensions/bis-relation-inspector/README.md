# bis-relation-inspector

Directus module อ่านอย่างเดียว สำหรับ `Administrator` (`super_admin`)

ค้นหาคนไข้ เลือกนัด แล้วดูแผนภาพ relation ตั้งแต่คิวเป็นต้นไป

## URL บน Directus

`/admin/relation-inspector`

## สร้าง

```bash
npm install
npm run build
```

ติดตั้งบน DEV ด้วยสคริปต์ใน `db-selective-migration/docker/deploy-extension-fly.sh`

อัปโหลดเฉพาะ `package.json` กับ `dist/` เช่น snapshot ที่ `db-selective-migration/directus-extensions-bb-dev/bis-relation-inspector` ห้ามอัปโหลด `node_modules`

หลังติดตั้ง ให้เปิดโมดูล `relation-inspector` ในแถบโมดูลของ Directus

ห้ามติดตั้งบน production จากงานนี้
