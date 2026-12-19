<?php
declare(strict_types=1);

/**
 * Built-in PHP server router for Real PHP + Real MySQL QA Integration Testing ONLY.
 * Serves /api/*.php scripts directly and serves compiled web/dist SPA assets.
 */
$uriPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$root = dirname(__DIR__);

if (str_starts_with($uriPath, '/api/')) {
    $phpFile = $root . $uriPath;
    if (is_file($phpFile) && str_ends_with($phpFile, '.php')) {
        require $phpFile;
        return true;
    }
    http_response_code(404);
    header('Content-Type: application/json');
    echo json_encode(['ok' => false, 'error' => 'Not found']);
    return true;
}

$distDir = $root . '/web/dist';
$staticFile = realpath($distDir . $uriPath);
if ($staticFile !== false && str_starts_with($staticFile, realpath($distDir)) && is_file($staticFile)) {
    $ext = strtolower(pathinfo($staticFile, PATHINFO_EXTENSION));
    $mimeMap = [
        'html' => 'text/html; charset=utf-8',
        'js' => 'application/javascript; charset=utf-8',
        'css' => 'text/css; charset=utf-8',
        'svg' => 'image/svg+xml',
        'png' => 'image/png',
        'webp' => 'image/webp',
        'json' => 'application/json',
    ];
    header('Content-Type: ' . ($mimeMap[$ext] ?? 'application/octet-stream'));
    readfile($staticFile);
    return true;
}

// SPA fallback to web/dist/index.html
header('Content-Type: text/html; charset=utf-8');
readfile($distDir . '/index.html');
return true;
