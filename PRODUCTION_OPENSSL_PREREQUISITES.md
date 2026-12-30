# Production OpenSSL & WebCrypto Prerequisites (AUTH-SIG-01)

Barakah Bepaar signs bounded v2 offline authorization grants (`offlineGrant`) on the PHP backend using **OpenSSL ECDSA P-256 (`prime256v1`, SHA-256)** before returning them from `/api/auth.php?action=login` and `/api/auth.php?action=me`.

## 1. Required Server Capabilities

- **PHP 8.2 / 8.3** with the **`openssl` extension enabled** (`extension=openssl`).
- Required PHP OpenSSL symbols and functions:
  - `OPENSSL_KEYTYPE_EC`
  - `OPENSSL_ALGO_SHA256`
  - `openssl_pkey_new()`, `openssl_pkey_export()`, `openssl_pkey_get_details()`, `openssl_sign()`
- Elliptic-curve support for **`prime256v1` (NIST P-256)**.
- Persistent key storage in `app_settings` (`setting_key = 'offline_grant_signing'`):
  - The private key (`ecPrivatePem`) never leaves the database/backend.
  - Only the public verification key (`ecPublicJwk` with `kty: "EC"`, `crv: "P-256"`, `key_ops: ["verify"]`) is returned to authenticated clients as `offlineGrantPubKeyJwk`.

## 2. Platform Setup

### Linux / Hostinger Production
1. Verify `openssl` is enabled in PHP (`php -m` includes `openssl`) and in Hostinger hPanel **PHP Configuration**.
2. Standard OpenSSL configuration (typically `/etc/ssl/openssl.cnf`) is normally loaded automatically by PHP/libcrypto.
3. Verify P-256 key generation and signing from the server shell (if SSH is available):
   ```bash
   php -r "var_dump(extension_loaded('openssl'), defined('OPENSSL_KEYTYPE_EC'), openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC]) !== false);"
   ```

### Windows PHP (`php.exe`, IIS/FastCGI, XAMPP, WinGet PHP)
1. In `php.ini`, confirm `extension_dir` points to the PHP `ext` directory and `extension=openssl` is enabled.
2. Windows PHP/OpenSSL builds frequently fail `openssl_pkey_new()` / `openssl_pkey_export()` unless `OPENSSL_CONF` points to `extras\ssl\openssl.cnf` inside the PHP installation directory (for example `C:\php\extras\ssl\openssl.cnf`).
3. Set `OPENSSL_CONF` in the system/service environment **or** ensure `<PHP_DIR>\extras\ssl\openssl.cnf` exists:
   - `get_offline_grant_signing_material()` in `api/db.php` automatically falls back to `dirname(PHP_BINARY) . '/extras/ssl/openssl.cnf'` (`'config' => ...`) when bare `openssl_pkey_new()` or `openssl_pkey_export()` returns `false`.
   - For non-CLI SAPIs where `PHP_BINARY` may not reside in the PHP directory (e.g., Apache `mod_php`), explicitly configure the `OPENSSL_CONF` environment variable at the web-server / OS service level.

## 3. Fail-Closed Behavior When OpenSSL ECDSA Is Unavailable

`build_signed_offline_grant_payload()` in `api/db.php` **never** falls back to unsigned or HMAC-only offline grants:

- If `openssl_sign()` / `OPENSSL_ALGO_SHA256` is absent, `ecPrivatePem` / `ecPublicJwk` cannot be generated or loaded, or ECDSA signing fails:
  - `/api/auth.php?action=login` and `/api/auth.php?action=me` still return **HTTP 200** so normal online login and session validation remain operational.
  - The offline-grant portion of the payload fails closed and returns **only**:
    ```json
    {
      "offlineGrantAvailable": false,
      "offlineGrantError": "OPENSSL_ECDSA_UNAVAILABLE"
    }
    ```
  - `offlineGrant`, `offlineGrantCanonical`, `offlineGrantHmac`, `offlineGrantSig`, and `offlineGrantPubKeyJwk` are **omitted**.
  - Clients do not receive or cache an offline authorization grant, preventing forged or unverified offline sessions.
- When OpenSSL ECDSA P-256 signing succeeds, responses include:
  - `"offlineGrantAvailable": true`
  - `offlineGrant`, `offlineGrantCanonical`, `offlineGrantSig` (64-byte IEEE P1363 `r || s`, base64url-encoded), `offlineGrantPubKeyJwk`, and `offlineGrantHmac`.

## 4. HTTPS Requirement for Browser WebCrypto (`crypto.subtle`)

Client-side offline credential verification (`web/src/lib/apiClient.ts`) relies on the browser **WebCrypto API (`window.crypto.subtle`)** to:
- Verify server ECDSA P-256 signatures (`offlineGrantSig` against pinned `offlineGrantPubKeyJwk`)
- Derive PBKDF2-SHA256 password verifiers
- Maintain non-extractable IndexedDB HMAC device keys

Browsers only expose `window.crypto.subtle` in **Secure Contexts**:
- **`https://`** (mandatory for all production web deployments, such as `https://bepaar.barakahtechnologies.com`)
- **`http://localhost`** or **`http://127.0.0.1`** (local development and Electron loopback)

Serving the frontend over plain `http://` on any non-loopback domain or LAN IP disables `crypto.subtle` and prevents offline grant caching and verification.

## 5. Production Verification Checklist

1. Confirm `php -m` includes `openssl`.
2. Perform a test login against `POST /api/auth.php?action=login` over HTTPS and confirm the JSON response contains:
   - `"offlineGrantAvailable": true`
   - Non-empty `offlineGrantSig` and `offlineGrantPubKeyJwk` (`"kty": "EC"`, `"crv": "P-256"`).
3. Confirm `GET /api/auth.php?action=me` with the bearer token also returns `"offlineGrantAvailable": true` and a verifiable `offlineGrantSig`.
4. Confirm production site URL uses `https://` with a valid TLS certificate so `window.isSecureContext === true` and `window.crypto?.subtle` is defined in browser DevTools.
