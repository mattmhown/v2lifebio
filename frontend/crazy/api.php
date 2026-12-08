<?php

declare(strict_types=1);

$config = require __DIR__ . '/api-config.php';

$dropletUrl = rtrim((string) $config['droplet_url'], '/');
$sharedSecret = (string) $config['shared_secret'];
$accessToken = (string) ($config['access_token'] ?? '');

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('X-Robots-Tag: noindex, nofollow, noarchive');

function respond(int $status, array $payload): void
{
    http_response_code($status);
    echo json_encode($payload);
    exit;
}

/*
 * Access gate (replaces Basic Auth). The PWA is opened once as
 * https://SITE/?token=ACCESS_TOKEN; the frontend keeps the token and sends
 * it on every call in the X-Life-Bio-Access header (a header, not a query
 * parameter, so it never lands in web-server access logs). Fails closed:
 * an unset or short token refuses every request.
 */
if (strlen($accessToken) < 15) {
    respond(503, [
        'detail' => 'The access token is not configured on the server.',
        'code' => 'ACCESS_NOT_CONFIGURED',
    ]);
}

$suppliedToken = (string) ($_SERVER['HTTP_X_LIFE_BIO_ACCESS'] ?? '');

if ($suppliedToken === '' || !hash_equals($accessToken, $suppliedToken)) {
    respond(401, [
        'detail' => 'Access token required.',
        'code' => 'ACCESS_DENIED',
    ]);
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if (!in_array($method, ['GET', 'POST', 'PATCH', 'DELETE'], true)) {
    respond(405, ['detail' => 'Method not allowed']);
}

$rawPath = $_GET['path'] ?? '';

if (!is_string($rawPath) || preg_match('/[\r\n\0]/', $rawPath)) {
    respond(400, ['detail' => 'Invalid API path']);
}

$questionMark = strpos($rawPath, '?');
$route = $questionMark === false
    ? $rawPath
    : substr($rawPath, 0, $questionMark);
$queryString = $questionMark === false
    ? ''
    : substr($rawPath, $questionMark + 1);

if (
    strpos($route, '/v1/') !== 0 ||
    strpos($route, '..') !== false ||
    !preg_match('#^/v1/[A-Za-z0-9/_-]+$#', $route)
) {
    respond(400, ['detail' => 'Invalid API path']);
}

parse_str($queryString, $query);

foreach ($query as $value) {
    if (is_array($value)) {
        respond(400, [
            'detail' => 'Array query parameters are not supported',
        ]);
    }
}

$encodedQuery = http_build_query(
    $query,
    '',
    '&',
    PHP_QUERY_RFC3986
);

$upstreamUrl = $dropletUrl . $route;

if ($encodedQuery !== '') {
    $upstreamUrl .= '?' . $encodedQuery;
}

$body = file_get_contents('php://input');

if ($body === false) {
    $body = '';
}

if (strlen($body) > 8 * 1024 * 1024) {
    respond(413, ['detail' => 'Request body is too large']);
}

$curl = curl_init($upstreamUrl);

if ($curl === false) {
    respond(500, ['detail' => 'Unable to initialise backend request']);
}

$headers = [
    'X-Life-Bio-Service: ' . $sharedSecret,
    'Accept: application/json',
];

if ($body !== '') {
    $headers[] = 'Content-Type: application/json';
}

curl_setopt_array($curl, [
    CURLOPT_CUSTOMREQUEST => $method,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER => $headers,
    CURLOPT_CONNECTTIMEOUT => 10,
    CURLOPT_TIMEOUT => 120,
    CURLOPT_POSTFIELDS => $body,
    CURLOPT_FOLLOWLOCATION => false,
]);

$responseBody = curl_exec($curl);

if ($responseBody === false) {
    $error = curl_error($curl);
    curl_close($curl);

    // Log transport information only, never bodies, tokens, or secrets.
    error_log('Life Bio upstream request failed: ' . $error);

    respond(502, [
        'detail' => 'The private archive backend could not be reached.',
    ]);
}

$status = (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
curl_close($curl);

http_response_code($status >= 100 ? $status : 502);
echo $responseBody;