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

### Admin paroli esdan chiqsa yoki "Wrong login or password" chiqaversa
```bash
npm run reset-admin -- yangiParol      # login: admin
```
Server ishlab turgan bo'lsa ham bo'ladi. Terminalda har muvaffaqiyatsiz urinish `[login] failed for "...": wrong password / no such account` deb yoziladi.

Ma'lumotlar bazasi: `data/trucksentry.db` (SQLite, Node ichida o'rnatilgan). Shu faylni zaxiralab turing.

## Kameralar qayerdan keladi (o'z bazamiz)
**1-manba, tezkor: Finding Flock snapshot.** https://www.findingflock.com/data sahifasidagi PMTiles fayl (butun AQSh, ~148 ming kamera, OpenStreetMap ma'lumoti, ODbL) har 6 soatda yuklab olinadi. Server ishga tushgach ~1 daqiqada xarita to'liq bo'ladi. O'chirish: `FINDINGFLOCK_ENABLED=false`.

**2-manba, batafsil: OSM shtatlar bo'yicha** (pastda). Bir xil joydagi kamera ikkala manbada bo'lsa, OSM'dagisi (to'liq teglar bilan) ko'rsatiladi.

Litsenziya: kamera joylashuvlari © OpenStreetMap contributors, ODbL 1.0. Xaritada atributsiya bor; bazamizni tashqariga tarqatsak, u ham ODbL ostida bo'lishi kerak.

Server OpenStreetMap'dagi ALPR kameralarni **AQShning har bir shtati bo'yicha** Overpass API orqali yuklab, o'z SQLite bazasiga (`cameras` jadvali) saqlaydi:
- birinchi ishga tushishda boshlanadi, keyin har 24 soatda yangilanadi (`SYNC_INTERVAL_HOURS`)
- OSM'dan o'chirilgan kamera bazadan ham o'chadi; Overpass xato bersa, eski ma'lumot saqlanib qoladi
- barcha shtatlar bir marta yuklangach, saytga kirganda **butun AQSh kameralari bir martada** yuklanadi (siqilgan, ~2 MB / 150 ming kamera); undan oldin xarita hudud bo.yicha OSM.ga jonli so.rov yuboradi
- Admin panel → **Camera database**: kameralar soni, har bir shtat holati, **Sync now** / **Re-sync all states**

Turlari: `manufacturer/brand/operator` da "Flock" → Flock, "GenLogs" → GenLogs, qolgani → Other ALPR.
GenLogs kameralari OSM'da kam belgilangan.

## Route check (marshrut bo'yicha kameralar)
Xarita panelidagi **Route check**: From/To yoziladi (shahar, manzil, ZIP yoki `lat,lon`), server yuk mashinasi marshrutini quradi va yo'ldan tanlangan masofadagi (50–500 m) kameralarni mil bo'yicha tartiblab qaytaradi. CSV yuklab olish mumkin.

Marshrut xizmatlari (birinchi ishlagani olinadi):
1. **OpenRouteService** `driving-hgv` — faqat `ORS_API_KEY` berilsa (bepul kalit, kunlik limit bor). Manzili o'zgargan bo'lsa: `ORS_URL`.
2. **Valhalla** (FOSSGIS, kalitsiz, `truck` rejimi) — sekundiga 1 so'rovdan oshmaslik sharti bor, server buni o'zi ushlab turadi.
3. **OSRM** (FOSSGIS, avtomobil rejimi) — zaxira; bunda yuk mashinasi cheklovlari hisobga olinmaydi.

Ko'p foydalanuvchi uchun o'z Valhalla/ORS serveringiz yoki pullik tarif kerak bo'ladi.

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
- Xarita foni: `CARTO_API_KEY` berilsa CARTO (Streets/Dark/Light), berilmasa kalitsiz Esri xaritalari ishlatiladi; Satellite doim Esri. CARTO kalitini https://carto.com/basemaps/apikey/ dan bepul olish mumkin (tijoriy: oyiga 1 mln so'rovgacha bepul). `tile.openstreetmap.org` uchinchi tomon ilovalarini bloklaydi.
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
