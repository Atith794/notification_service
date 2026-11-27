import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  MONGODB_URI: z.string().min(1),
  ALLOWED_ORIGINS: z.string().min(1),
  AUTH_ISSUER: z.string().min(1),
  AUTH_AUDIENCE: z.string().min(1),
  AUTH_JWKS_URL: z.url().optional(),
  AUTH_PUBLIC_KEY_PATH: z.string().min(1).optional(),
  RETRY_INTERVAL_MS: z.coerce.number().int().min(100).default(5000),
  ACK_TIMEOUT_MS: z.coerce.number().int().min(100).default(3000),
  MAX_RECIPIENTS: z.coerce.number().int().min(1).max(10000).default(1000),
  FCM_ENABLED: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
  FCM_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/).optional(),
  FCM_ANDROID_PACKAGE_NAME: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/).optional(),
  FCM_ANDROID_CHANNEL_ID: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).optional(),
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  VAPID_SUBJECT: z.string().regex(/^(mailto:|https:\/\/)/).optional(),
  PUSH_ENDPOINT_HOSTS: z.string().min(1).optional(),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
}).refine(v => !v.FCM_ENABLED || Boolean(v.FCM_PROJECT_ID && v.FCM_ANDROID_PACKAGE_NAME), { message: 'FCM_ENABLED=true requires FCM_PROJECT_ID and FCM_ANDROID_PACKAGE_NAME' }).refine(v => [v.VAPID_PUBLIC_KEY, v.VAPID_PRIVATE_KEY, v.VAPID_SUBJECT].filter(Boolean).length % 3 === 0, { message: 'Set all three VAPID variables or none' }).refine(v => Boolean(v.AUTH_JWKS_URL) !== Boolean(v.AUTH_PUBLIC_KEY_PATH), {
  message: 'Configure exactly one of AUTH_JWKS_URL or AUTH_PUBLIC_KEY_PATH',
});
export type Config = z.infer<typeof schema>;
export function loadConfig(): Config {
  const config = schema.parse(process.env);
  if (config.AUTH_JWKS_URL && new URL(config.AUTH_JWKS_URL).protocol !== 'https:') {
    throw new Error('AUTH_JWKS_URL must use HTTPS');
  }
  for (const origin of config.ALLOWED_ORIGINS.split(',').map(v => v.trim())) {
    if (new URL(origin).origin !== origin) throw new Error('Allowed origins must be exact origins, without trailing slashes');
  }
  return config;
}
