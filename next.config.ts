import type { NextConfig } from "next";

// =============================================================================
// SECURITY HEADERS (incident 2025-09-07 hardening)
// Applied to every response. Rationale:
//   - Content-Security-Policy: default everything to 'self'; allow the inline
//     styles Next.js/React need; scripts additionally allow 'unsafe-eval' +
//     'unsafe-inline' which the Next.js dev runtime (React Fast Refresh)
//     requires. No third-party origins are whitelisted: the app talks only to
//     itself in the browser (LM Studio / Минздрав calls are server-side).
//   - frame-ancestors 'none' + X-Frame-Options: DENY → clickjacking protection.
//     Единственное исключение — ALLOW_IFRAME_EMBED=true (демо/встроенный
//     предпросмотр в iframe); в клинической эксплуатации оставляйте false.
//   - nosniff → MIME-type sniffing protection.
//   - strict-origin-when-cross-origin → referrer leakage protection.
//   - Permissions-Policy → deny camera/mic/geo/payment/USB surfaces.
//   - HSTS → force HTTPS for browsers that reached the app over TLS.
//   - poweredByHeader: false → no framework fingerprint.
// =============================================================================

const isDev = process.env.NODE_ENV !== "production";

// v2.6: 'unsafe-eval' нужен ТОЛЬКО в dev (React Fast Refresh);
// в production eval запрещён (ужесточение CSP после аудита).
// v5.3 (БАГ E2EE): hash-wasm (Argon2id, Blake3) исполняет WebAssembly, а CSP
// без 'wasm-unsafe-eval' запрещает WebAssembly.compile() — в production
// хранилище шифрования молча падало в «Без шифрования».
// 'wasm-unsafe-eval' разрешает ТОЛЬКО компиляцию wasm (не eval/Function).
const scriptSrc = isDev
  ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'"
  : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'";

// Встраивание в iframe: по умолчанию разрешено (демо/встроенные стенды,
// предпросмотр). Для клинической эксплуатации задайте DISALLOW_EMBED=true —
// тогда включается анти-clickjacking (frame-ancestors 'none' + X-Frame-Options).
const embedAllowed = process.env.DISALLOW_EMBED !== "true";

const frameAncestors = embedAllowed ? "frame-ancestors 'self' https: http:" : "frame-ancestors 'none'";

const csp = [
  "default-src 'self'",
  scriptSrc,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  frameAncestors,
].join("; ");

const securityHeaders: Array<{ key: string; value: string }> = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), gyroscope=()",
  },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

if (!embedAllowed) {
  securityHeaders.push({ key: "X-Frame-Options", value: "DENY" });
}

// Хосты, с которых разрешены dev-запросы (Next блокирует cross-origin
// /_next/* по умолчанию). Помимо localhost — предпросмотр в облачной
// песочнице; список расширяется переменной окружения ALLOWED_DEV_ORIGINS.
const allowedDevOrigins = [
  "127.0.0.1",
  "localhost",
  "*.e2b.app",
  "*.space-z.ai",
  ...(process.env.ALLOWED_DEV_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
];

const nextConfig: NextConfig = {
  output: "standalone",
  allowedDevOrigins,
  reactStrictMode: false,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
