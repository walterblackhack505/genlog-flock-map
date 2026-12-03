# TruckSentry

Trucking kompaniyalar uchun xarita: Flock Safety, GenLogs va boshqa ALPR (raqam o'quvchi) kameralarni OpenStreetMap'da ko'rsatadi.

## Nimalar bor
- **Landing sahifa** (`/`): oddiy, ro'yxatdan o'tish/kirish tugmalari bilan
- **Ro'yxatdan o'tish** (`/register`): ism, kompaniya, USDOT, fleet hajmi, email, telefon, parol
- **Kirish** (`/login`)
- **Kabinet** (`/app`): chap menyu: Camera map, Cameras in view, My account, Help
  - Xarita: OpenStreetMap + Leaflet, kameralar turi bo'yicha rangli (Flock qizil, GenLogs to'q sariq, boshqa ALPR binafsha), kamera qaragan tomoni konus bilan
  - Qidiruv (shahar/manzil), "My location", qatlamlarni yoqish/o'chirish, CSV yuklab olish
- **Admin panel** (`/admin`): barcha ro'yxatdan o'tganlar, statistika, qidiruv, Block/Unblock, admin qilish, o'chirish, CSV eksport

## Ishga tushirish
Kerak: **Node.js 22.5 yoki yangiroq**. Hech qanday `npm install` kerak emas (tashqi paket yo'q).

```bash
cp .env.example .env      # ADMIN_EMAIL va ADMIN_PASSWORD ni yozing
npm start                 # yoki: node server.js
```
Brauzerda oching: http://localhost:3000

Birinchi ishga tushganda `.env` dagi email/parol bilan admin akkaunt yaratiladi. `ADMIN_PASSWORD` yozilmasa, parol avtomatik yaratilib konsolga bir marta chiqariladi.

Ma'lumotlar bazasi: `data/trucksentry.db` (SQLite, Node ichida o'rnatilgan). Shu faylni zaxiralab turing.

## Kameralar qayerdan keladi
Server OpenStreetMap'ning **Overpass API** sidan so'raydi (kalit/ro'yxat shart emas, bepul):
- `surveillance:type=ALPR` belgilangan barcha kameralar
- `manufacturer/brand/operator` da "Flock" bo'lsa → Flock, "GenLogs" bo'lsa → GenLogs, qolgani → Other ALPR

Natijalar serverda 30 daqiqa keshlanadi, shuning uchun Overpass'ga yuk kam tushadi. Xarita juda uzoqlashtirilsa (3° dan katta hudud), "Zoom in to load cameras" chiqadi.

**Muhim:** GenLogs kameralari OSM'da Flock'chalik ko'p belgilanmagan, ularning soni kam bo'lishi mumkin.

## Render'ga qo'yish (bepul, sinov uchun)
1. https://dashboard.render.com → **New → Blueprint** → `genlog-flock-map` repo'sini tanlang
2. `ADMIN_EMAIL` va `ADMIN_PASSWORD` ni kiriting → **Apply**
3. 2–3 daqiqadan keyin sayt `https://genlog-flock-map.onrender.com` (yoki shunga o'xshash) manzilda ochiladi

⚠️ Bepul tarifda baza har deploy/restartda va sayt 15 daqiqa jim turib uxlaganda tozalanadi. Admin akkaunt `.env`/Render sozlamalaridan har safar qayta yaratiladi, lekin ro'yxatdan o'tgan foydalanuvchilar o'chadi. Doimiy ishlatish uchun pullik tarif + persistent disk (`DB_FILE=/var/data/trucksentry.db`) yoki Postgres kerak.

## Serverga qo'yish (production)
- Har qanday VPS (DigitalOcean, Hetzner va h.k.) yoki Render/Railway: `node server.js`
- Nginx/Caddy orqali HTTPS qo'ying va `.env` da `COOKIE_SECURE=true` qiling
- `pm2 start server.js --name trucksentry` bilan doimiy ishlatish mumkin

### Litsenziya va cheklovlar
- Xaritada OSM attributsiyasi ("© OpenStreetMap contributors") turishi shart: bor.
- Xarita foni (tile) hozir CARTO basemaps orqali keladi (Streets / Dark / Light, chap pastda tanlanadi). `tile.openstreetmap.org` uchinchi tomon ilovalarini bloklaydi. CARTO bepul tarifi cheklangan va tijoriy foydalanish uchun litsenziya talab qiladi; saytni sotishni boshlaganda MapTiler yoki Stadia Maps kalitiga o.tish kerak (`public/js/app.js` dagi `baseMaps`).
- Ommaviy Overpass serverlari ham cheklangan; katta yuklamada o'z Overpass serveringizni ko'tarish yoki pullik provayder tavsiya etiladi.

## Fayllar
```
server.js            backend: auth, sessiyalar, admin API, kamera API (Overpass proxy + kesh)
public/index.html    landing
public/login.html, register.html, terms.html
public/app.html      kabinet (chap menyu + xarita)
public/admin.html    admin panel
public/js/*.js       frontend skriptlar
public/css/style.css dizayn
```
