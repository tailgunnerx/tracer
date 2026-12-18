<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — دليل التثبيت والإدارة (العربية)</h1>

<p align="center">
  <strong>الإصدار:</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>النظام:</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>اللغة:</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_ZH.md">中文 (Chinese)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_BN.md">বাংলা (Bengali)</a> &nbsp;|&nbsp; العربية (Arabic) &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_UK.md">Українська (Ukrainian)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_FR.md">Français (French)</a>
</p>

---

مرحبًا بك في **Tracer (`v1.0.0`)**، منصة مؤسسية للعمليات القانونية والاستكشاف الإلكتروني (eDiscovery) تتكون من ثلاثة تطبيقات ويب متكاملة:

- **tracer Desk** (`desk.<your-domain>`): استقبال الطلبات، نظام تذاكر العمليات القانونية، وتتبع اتفاقيات مستوى الخدمة (SLA)
- **tracer Discovery** (`discovery.<your-domain>`): استيعاب بيانات Rust من 9 مراحل، التعرف الضوئي على النصوص (OCR)، البحث النصي الكامل، المراجعة، التنقيح (Redaction)، والإنتاج (Production)
- **tracer Drop** (`drop.<your-domain>`): رفع آمن لأدلة العملاء وتجهيزها

---

## 1. متطلبات الخادم (Server Requirements)

| المكون | الحد الأدنى | الموصى به (بيئة الإنتاج) |
|---|---|---|
| **نظام التشغيل** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **المعالج (CPU)** | 4 vCPUs | 8+ vCPUs (لمعالجة OCR وفك حزم PST بالتوازي) |
| **الذاكرة (RAM)** | 8 GB | 16–32 GB |
| **التخزين** | 100 GB SSD | 500 GB+ NVMe مشفر / وحدة تخزين (`/data`) |
| **المنافذ المفتوحة** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22` (مقيدة بعناوين IP للمسؤولين) |

---

## 2. إعداد DNS (قبل تشغيل المثبت)

وجّه ثلاثة سجلات DNS من نوع `A` إلى عنوان IP العام للخادم:

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **HTTPS التلقائي:** يستخدم Tracer خادم **Caddy** للحصول على شهادات TLS/SSL مجانية وتجديدها تلقائيًا للنطاقات الثلاثة دون الحاجة إلى تجديد يدوي.

---

## 3. التثبيت بأمر واحد (One-Command Installation)

ارفع حزمة إصدار Tracer أو انسخها إلى خادم Ubuntu، ثم شغّل الأمر التالي:

```bash
sudo DOMAIN=yourdomain.com bash scripts/install.sh
```

في نهاية التثبيت، سيُطبع **رمز إعداد (setup code)** لمرة واحدة. يمكنك أيضًا تخطي شاشة الإعداد في المتصفح عبر تمرير:
- `ADMIN_EMAIL=admin@yourdomain.com ADMIN_PASS='ReplaceWithStrongPassword!'` (يجب تعيينهما معًا؛ ويجب أن لا تقل كلمة المرور `ADMIN_PASS` عن 12 حرفًا) لإنشاء أول حساب مسؤول مباشرة.
- `DEMO=1` لتفعيل الحسابات التجريبية بدلًا من ذلك.

يقوم المثبت تلقائيًا بما يلي:
1. تثبيت جميع أدوات المعالجة المطلوبة (`readpst` لملفات Outlook PST/OST، و`7z` للأرشيفات، و`msgconvert` لملفات `.msg`، و`sleuthkit` لملفات EnCase `.E01/.L01`، و`tesseract-ocr`، و`caddy`). يتحقق Tracer من هذه البرامج عند بدء التشغيل ويسجل تحذيرًا لأي أداة مفقودة؛ كما تعرض شاشة الاستيعاب (Ingest) التحذير نفسه قبل الرفع. يعرض `GET /api/system/tools` قائمة الأدوات المثبتة، وتحتوي صور Docker على الأدوات نفسها.
2. إنشاء مستخدم نظام معزول باسم `tracer` ومجلدات البيانات `/data`.
3. تثبيت الملفات التنفيذية المترجمة مسبقًا من `./dist/bin` (أو ترجمتها عبر `cargo build --release` إذا كان Rust مثبتًا) وتشغيل الخدمات الخلفية الثلاث (`tracer-desk`، `tracer-discovery`، `tracer-drop`).
4. تهيئة ترويسات أمان HTTPS مشددة (`HSTS`، `X-Content-Type-Options`، `X-Frame-Options`، `Referrer-Policy`).
5. تفعيل النسخ الاحتياطي التلقائي اليومي في الساعة **03:00 UTC** (لقواعد بيانات SQLite ومرفقات مراحل المهام) مع الاحتفاظ بها لمدة 14 يومًا في `/data/backups/`.

---

## 4. تسجيل دخول المسؤول لأول مرة

1. افتح `https://desk.yourdomain.com` في متصفحك.
2. إذا شغّلت المثبت الافتراضي، فأدخل **رمز الإعداد** المطبوع في نهاية التثبيت لإنشاء أول حساب مسؤول. أما إذا مرّرت `ADMIN_EMAIL` و`ADMIN_PASS`، فسجّل الدخول بهذه البيانات مباشرة.
3. افتح `https://discovery.yourdomain.com` وانقر على **+ New Matter Setup** لإنشاء أول خزنة قضية، أو افتح **Matter Admin → Users & Permissions** لإدارة حسابات المحامين والمراجعين وفريق دعم التقاضي.

---

## 5. فحص الحالة، النسخ الاحتياطي والصيانة

- **التحقق من حالة الخدمات:**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **تشغيل نسخة احتياطية يدوية في أي وقت:**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **عرض السجلات المباشرة:**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
