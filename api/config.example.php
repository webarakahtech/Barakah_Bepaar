<?php
/**
 * Barakah Bepaar - Hostinger Database Configuration Template
 *
 * SETUP ON HOSTINGER:
 * 1. Copy this file to `api/config.php` on the server (or create `api/config.php` via File Manager).
 * 2. Fill in the MySQL database details created in Hostinger hPanel -> Databases.
 * 3. `api/config.php` is gitignored so your live DB credentials are never pushed to GitHub.
 */

return [
    'db_host' => 'localhost',
    'db_name' => 'uXXXXXXXXX_barakah_bepaar',
    'db_user' => 'uXXXXXXXXX_admin',
    'db_pass' => 'CHANGE_THIS_STRONG_PASSWORD',
    'db_charset' => 'utf8mb4',
    'session_ttl_hours' => 24,
    // Keep false in production; set true only for initial disposable/dev bootstrapping
    'allow_default_user_seed' => false,
];
