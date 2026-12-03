<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — इंस्टॉलेशन और एडमिन गाइड (हिन्दी)</h1>

<p align="center">
  <strong>संस्करण (Version):</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>प्लेटफ़ॉर्म:</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>भाषा:</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; हिन्दी (Hindi)
</p>

---

**Tracer (`v1.0.0`)** में आपका स्वागत है। यह एक एंटरप्राइज़ Legal Operations और eDiscovery प्लेटफ़ॉर्म है, जिसमें तीन मुख्य वेब एप्लिकेशन शामिल हैं:

- **tracer Desk** (`desk.<your-domain>`): इनटेक, लीगल ऑपरेशंस टिकटिंग और SLA ट्रैकिंग
- **tracer Discovery** (`discovery.<your-domain>`): 9-स्टेज Rust इंजेशन, OCR, फुल-टेक्स्ट सर्च, डॉक्यूमेंट रिव्यू, रिडैक्शन और प्रोडक्शन
- **tracer Drop** (`drop.<your-domain>`): सुरक्षित क्लाइंट एविडेंस अपलोड और स्टेजिंग

---

## 1. सर्वर की आवश्यकताएं (Server Requirements)

| घटक (Component) | न्यूनतम (Minimum) | अनुशंसित (Production) |
|---|---|---|
| **OS** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **CPU** | 4 vCPUs | 8+ vCPUs (तेज़ OCR और PST अनपैकिंग के लिए) |
| **RAM** | 8 GB | 16–32 GB |
| **Storage** | 100 GB SSD | 500 GB+ एन्क्रिप्टेड NVMe / Block Volume (`/data`) |
| **Open Ports** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22` (केवल एडमिन IP के लिए सीमित) |

---

## 2. DNS सेटअप (इंस्टॉलर चलाने से पहले)

अपने सर्वर के पब्लिक IP एड्रेस पर तीन DNS `A` रिकॉर्ड पॉइंट करें:

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **ऑटोमैटिक HTTPS:** Tracer में **Caddy** का उपयोग होता है, जो तीनों डोमेन के लिए अपने आप मुफ्त TLS/SSL सर्टिफिकेट जारी और रिन्यू कर देता है — मैन्युअल सर्टिफिकेट सेटअप की आवश्यकता नहीं है।

---

## 3. वन-कमांड इंस्टॉलेशन (One-Command Installation)

अपने Ubuntu सर्वर पर Tracer रिलीज़ पैकेज अपलोड या क्लोन करें, फिर नीचे दिया गया कमांड चलाएँ:

```bash
sudo DOMAIN=yourdomain.com \
     ADMIN_EMAIL=admin@yourdomain.com \
     ADMIN_PASS='ReplaceWithStrongPassword!' \
     bash scripts/install.sh
```

यह इंस्टॉलर अपने आप निम्नलिखित कार्य पूरा कर देगा:
1. सभी ज़रूरी टूल्स इंस्टॉल करता है (`readpst` Outlook PST/OST के लिए, `7z` आर्काइव के लिए, `msgconvert` `.msg` के लिए, `sleuthkit` EnCase `.E01/.L01` के लिए, `tesseract-ocr`, और `caddy`)।
2. एक अलग `tracer` सिस्टम यूज़र और `/data` वॉल्ट डायरेक्टरी बनाता है।
3. तीनों बैकग्राउंड सर्विसेज़ (`tracer-desk`, `tracer-discovery`, `tracer-drop`) को इंस्टॉल और स्टार्ट करता है।
4. सुरक्षित HTTPS हेडर्स (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) कॉन्फ़िगर करता है।
5. रोज़ाना **03:00 UTC** पर ऑटोमैटिक SQLite बैकअप (`/data/backups/` में 14 दिन के रिटेंशन के साथ) चालू करता है।

---

## 4. पहली बार एडमिन लॉगिन (First-Time Admin Sign-In)

1. अपने ब्राउज़र में `https://discovery.yourdomain.com` खोलें।
2. इंस्टॉलेशन के दौरान सेट किए गए `ADMIN_EMAIL` और `ADMIN_PASS` से साइन इन करें।
3. अपना पहला मैटर बनाने के लिए **+ New Matter Setup** पर क्लिक करें, या वकीलों और रिव्यूअर्स के अकाउंट बनाने के लिए **Matter Admin → Users & Permissions** खोलें।

---

## 5. हेल्थ चेक, बैकअप और मेंटेनेंस

- **सर्विसेज़ की स्थिति (Status) जांचें:**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **कभी भी मैन्युअल बैकअप चलाएँ:**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **लाइव लॉग्स देखें:**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
