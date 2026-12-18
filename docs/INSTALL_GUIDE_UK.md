<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — Посібник із встановлення та адміністрування (Українська)</h1>

<p align="center">
  <strong>Версія:</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>Платформа:</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>Мова:</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_ZH.md">中文 (Chinese)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_BN.md">বাংলা (Bengali)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_AR.md">العربية (Arabic)</a> &nbsp;|&nbsp; Українська (Ukrainian) &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_FR.md">Français (French)</a>
</p>

---

Ласкаво просимо до **Tracer (`v1.0.0`)** — корпоративної платформи для юридичних операцій та електронного розкриття (eDiscovery), що складається з трьох інтегрованих вебзастосунків:

- **tracer Desk** (`desk.<your-domain>`): прийом запитів, система тікетів для юридичних операцій та відстеження SLA
- **tracer Discovery** (`discovery.<your-domain>`): 9-етапне завантаження даних на Rust, OCR, повнотекстовий пошук, перегляд документів, редагування (Redaction) та формування продукцій (Production)
- **tracer Drop** (`drop.<your-domain>`): безпечне завантаження та підготовка доказів клієнтів

---

## 1. Вимоги до сервера

| Компонент | Мінімальні | Рекомендовані (Production) |
|---|---|---|
| **ОС** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **CPU** | 4 vCPUs | 8+ vCPUs (для паралельного OCR та розпакування PST) |
| **ОЗП (RAM)** | 8 GB | 16–32 GB |
| **Сховище** | 100 GB SSD | 500 GB+ зашифрований NVMe / блоковий том (`/data`) |
| **Відкриті порти** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22` (обмежено лише для IP адміністраторів) |

---

## 2. Налаштування DNS (перед запуском інсталятора)

Спрямуйте три DNS-записи типу `A` на публічну IP-адресу вашого сервера:

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **Автоматичний HTTPS:** Tracer використовує **Caddy** для автоматичного отримання та оновлення безкоштовних TLS/SSL-сертифікатів для всіх трьох доменів — ручне оновлення не потрібне.

---

## 3. Встановлення однією командою

Завантажте або клонуйте пакет релізу Tracer на ваш сервер Ubuntu, після чого виконайте:

```bash
sudo DOMAIN=yourdomain.com bash scripts/install.sh
```

Наприкінці встановлення буде виведено одноразовий **код налаштування (setup code)**. Ви також можете пропустити екран початкового налаштування в браузері, передавши:
- `ADMIN_EMAIL=admin@yourdomain.com ADMIN_PASS='ReplaceWithStrongPassword!'` (потрібно вказувати обидва параметри; `ADMIN_PASS` має містити щонайменше 12 символів) — для безпосереднього створення першого адміністратора.
- `DEMO=1` — щоб увімкнути демонстраційні облікові записи.

Інсталятор автоматично виконає такі дії:
1. Встановить усі необхідні інструменти обробки (`readpst` для Outlook PST/OST, `7z` для архівів, `msgconvert` для `.msg`, `sleuthkit` для EnCase `.E01/.L01`, `tesseract-ocr` та `caddy`). Tracer перевіряє наявність цих програм під час запуску й записує попередження у журнал, якщо якоїсь із них бракує; таке саме попередження показується на екрані Ingest перед завантаженням. `GET /api/system/tools` повертає перелік установлених інструментів. Образи Docker містять ті самі інструменти.
2. Створить ізольованого системного користувача `tracer` та каталоги сховища `/data`.
3. Встановить попередньо зібрані бінарні файли з `./dist/bin` (або збере їх за допомогою `cargo build --release`, якщо встановлено Rust) і запустить три фонові сервіси (`tracer-desk`, `tracer-discovery`, `tracer-drop`).
4. Налаштує посилені заголовки безпеки HTTPS (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`).
5. Увімкне автоматичне щоденне резервне копіювання о **03:00 UTC** (баз даних SQLite та вкладень етапів завдань) зі збереженням протягом 14 днів у `/data/backups/`.

---

## 4. Перший вхід адміністратора

1. Відкрийте `https://desk.yourdomain.com` у браузері.
2. Якщо ви запускали стандартний інсталятор, введіть **код налаштування**, виведений наприкінці встановлення, щоб створити перший обліковий запис адміністратора. Якщо ви передавали `ADMIN_EMAIL` і `ADMIN_PASS`, увійдіть безпосередньо з цими обліковими даними.
3. Відкрийте `https://discovery.yourdomain.com` і натисніть **+ New Matter Setup**, щоб створити перше сховище справи, або перейдіть до **Matter Admin → Users & Permissions**, щоб керувати обліковими записами юристів, рецензентів і персоналу підтримки.

---

## 5. Перевірка стану, резервні копії та обслуговування

- **Перевірити статус сервісів:**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **Запустити ручне резервне копіювання в будь-який момент:**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **Переглянути журнали в реальному часі:**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
