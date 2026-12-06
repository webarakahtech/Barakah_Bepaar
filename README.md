# Barakah Bepaar — Retail & Wholesale Management System (v1.9.0)

Full bilingual (**English / தமிழ்**) multi-branch Retail & Wholesale POS + HQ Admin Dashboard powered by **React 18 + TypeScript + Vite** frontend and a lightweight **PHP 8.2 + MySQL (PDO)** REST backend.

---

## Repository Layout (Production Web & Backend Only)

- `web/` — React 18 + TypeScript + Vite web application (`npm run build` outputs to `web/dist/`)
- `api/` — Lightweight PHP 8.2+ REST API (`auth.php`, `users.php`, `store.php`, `pos_bill.php`, `health.php`, `db.php`, `config.example.php`)
- `database/` — MySQL / MariaDB `utf8mb4` relational schema (`schema.sql`)

---

## Hostinger Deployment Guide (`bepaar.barakahtechnologies.com`)

### 1. Create MySQL Database in Hostinger
1. Open Hostinger hPanel → **Databases → Management** and create a MySQL database, username, and strong password.
2. Open **phpMyAdmin** for that database and import `database/schema.sql`.

### 2. Configure PHP Backend
1. In Hostinger **File Manager** (inside `bepaar.barakahtechnologies.com/public_html/api/`), copy `api/config.example.php` to `api/config.php`.
2. Fill in your Hostinger `db_host` (`localhost`), `db_name`, `db_user`, and `db_pass`.
   > `api/config.php` is gitignored so credentials are never committed to GitHub.

### 3. Deploy Static Frontend (`web/dist/`) + `api/`
Build locally (or via CI):
```bash
cd web
npm install
npm run build
```
Upload the contents of `web/dist/` into `public_html/` (includes `.htaccess` for SPA routing and `Authorization` header forwarding) and upload `api/` to `public_html/api/`.

### 4. Verify & First Login
- Visit `https://bepaar.barakahtechnologies.com/api/health.php` — should return `"ok": true, "dbConnected": true`.
- Open `https://bepaar.barakahtechnologies.com` and log in with default seeded credentials:
  - **Admin HQ:** `admin` / `admin`
  - **Shop POS:** `SHOP1` / `shop1`
- On first Admin HQ login, the app automatically seeds initial demo catalog, shops, shifts, and staff into MySQL. Remember to change default passwords immediately in **Settings → Shop & Admin Logins (RBAC)**.
