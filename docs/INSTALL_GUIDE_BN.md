<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — ইনস্টলেশন ও অ্যাডমিন গাইড (বাংলা)</h1>

<p align="center">
  <strong>সংস্করণ (Version):</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>প্ল্যাটফর্ম:</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>ভাষা:</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_ZH.md">中文 (Chinese)</a> &nbsp;|&nbsp; বাংলা (Bengali) &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_AR.md">العربية (Arabic)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_UK.md">Українська (Ukrainian)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_FR.md">Français (French)</a>
</p>

---

**Tracer (`v1.0.0`)**-এ আপনাকে স্বাগতম। এটি একটি এন্টারপ্রাইজ লিগ্যাল-অপারেশনস এবং eDiscovery প্ল্যাটফর্ম, যাতে তিনটি সমন্বিত ওয়েব অ্যাপ্লিকেশন রয়েছে:

- **tracer Desk** (`desk.<your-domain>`): ইনটেক, লিগ্যাল অপারেশনস টিকেটিং এবং SLA ট্র্যাকিং
- **tracer Discovery** (`discovery.<your-domain>`): ৯-ধাপের Rust ইনজেশন, OCR, ফুল-টেক্সট সার্চ, ডকুমেন্ট রিভিউ, রিডাকশন এবং প্রোডাকশন
- **tracer Drop** (`drop.<your-domain>`): নিরাপদ ক্লায়েন্ট এভিডেন্স আপলোড ও স্টেজিং

---

## ১. সার্ভারের প্রয়োজনীয়তা (Server Requirements)

| উপাদান (Component) | ন্যূনতম (Minimum) | প্রস্তাবিত (Production) |
|---|---|---|
| **OS** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **CPU** | 4 vCPUs | 8+ vCPUs (প্যারালাল OCR ও PST আনপ্যাকিংয়ের জন্য) |
| **RAM** | 8 GB | 16–32 GB |
| **Storage** | 100 GB SSD | 500 GB+ এনক্রিপ্টেড NVMe / ব্লক ভলিউম (`/data`) |
| **Open Ports** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22` (শুধুমাত্র অ্যাডমিন IP-তে সীমাবদ্ধ) |

---

## ২. DNS সেটআপ (ইনস্টলার চালানোর আগে)

আপনার সার্ভারের পাবলিক IP ঠিকানায় তিনটি DNS `A` রেকর্ড পয়েন্ট করুন:

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **স্বয়ংক্রিয় HTTPS:** Tracer **Caddy** ব্যবহার করে তিনটি ডোমেইনের জন্যই স্বয়ংক্রিয়ভাবে বিনামূল্যে TLS/SSL সার্টিফিকেট সংগ্রহ ও নবায়ন করে—ম্যানুয়াল সার্টিফিকেট নবায়নের প্রয়োজন নেই।

---

## ৩. এক-কমান্ড ইনস্টলেশন (One-Command Installation)

আপনার Ubuntu সার্ভারে Tracer রিলিজ প্যাকেজ আপলোড বা ক্লোন করুন, তারপর নিচের কমান্ডটি চালান:

```bash
sudo DOMAIN=yourdomain.com bash scripts/install.sh
```

ইনস্টলেশনের শেষে একটি ওয়ান-টাইম **সেটআপ কোড (setup code)** প্রিন্ট হবে। আপনি চাইলে নিচের অপশনগুলো ব্যবহার করে ব্রাউজার সেটআপ স্ক্রিন এড়িয়ে যেতে পারেন:
- `ADMIN_EMAIL=admin@yourdomain.com ADMIN_PASS='ReplaceWithStrongPassword!'` (উভয়ই একসাথে দেওয়া বাধ্যতামূলক; `ADMIN_PASS` কমপক্ষে ১২ অক্ষরের হতে হবে) — সরাসরি প্রথম অ্যাডমিনিস্ট্রেটর তৈরি করতে।
- `DEMO=1` — এর পরিবর্তে ডেমো অ্যাকাউন্ট চালু করতে।

ইনস্টলারটি স্বয়ংক্রিয়ভাবে নিচের কাজগুলো সম্পন্ন করবে:
1. প্রয়োজনীয় সব প্রসেসিং টুল ইনস্টল করে (`readpst` Outlook PST/OST-এর জন্য, `7z` আর্কাইভের জন্য, `msgconvert` `.msg`-এর জন্য, `sleuthkit` EnCase `.E01/.L01`-এর জন্য, `tesseract-ocr`, এবং `caddy`)। Tracer স্টার্টআপের সময় এই প্রোগ্রামগুলো পরীক্ষা করে এবং কোনোটি অনুপস্থিত থাকলে সতর্কতা লগ করে; আপলোডের আগে Ingest স্ক্রিনেও একই সতর্কতা দেখা যায়। `GET /api/system/tools` ইনস্টল করা টুলগুলোর তালিকা দেখায়। Docker ইমেজেও একই টুলগুলো অন্তর্ভুক্ত রয়েছে।
2. একটি আলাদা `tracer` সিস্টেম ইউজার এবং `/data` ভল্ট ডিরেক্টরি তৈরি করে।
3. `./dist/bin` থেকে প্রি-বিল্ট বাইনারি ইনস্টল করে (অথবা Rust ইনস্টল থাকলে `cargo build --release` দিয়ে বিল্ড করে) এবং তিনটি ব্যাকগ্রাউন্ড সার্ভিস (`tracer-desk`, `tracer-discovery`, `tracer-drop`) চালু করে।
4. হার্ডেনড HTTPS সিকিউরিটি হেডার (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) কনফিগার করে।
5. প্রতিদিন **03:00 UTC**-তে স্বয়ংক্রিয় ব্যাকআপ (SQLite ডেটাবেস ও জব স্টেজ অ্যাটাচমেন্ট, `/data/backups/`-এ ১৪ দিনের রিটেনশনসহ) চালু করে।

---

## ৪. প্রথমবার অ্যাডমিন সাইন-ইন

1. আপনার ব্রাউজারে `https://desk.yourdomain.com` খুলুন।
2. আপনি যদি ডিফল্ট ইনস্টলার চালিয়ে থাকেন, তবে প্রথম অ্যাডমিনিস্ট্রেটর অ্যাকাউন্ট তৈরি করতে ইনস্টলেশনের শেষে প্রিন্ট হওয়া **সেটআপ কোড** দিন। আর যদি `ADMIN_EMAIL` ও `ADMIN_PASS` সেট করে থাকেন, তবে সরাসরি সেই ক্রেডেনশিয়াল দিয়ে সাইন ইন করুন।
3. `https://discovery.yourdomain.com` খুলুন এবং আপনার প্রথম ম্যাটার ভল্ট তৈরি করতে **+ New Matter Setup**-এ ক্লিক করুন, অথবা আইনজীবী, রিভিউয়ার এবং লিটিগেশন সাপোর্ট স্টাফদের অ্যাকাউন্ট পরিচালনা করতে **Matter Admin → Users & Permissions** খুলুন।

---

## ৫. হেলথ চেক, ব্যাকআপ ও রক্ষণাবেক্ষণ

- **সার্ভিসের অবস্থা (Status) পরীক্ষা করুন:**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **যেকোনো সময় ম্যানুয়াল ব্যাকআপ চালান:**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **লাইভ লগ দেখুন:**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
