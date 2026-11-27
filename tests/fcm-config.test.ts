import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

let original: NodeJS.ProcessEnv;
beforeEach(() => {
  original = { ...process.env };
  for (const key of ['FCM_ENABLED','FCM_PROJECT_ID','FCM_ANDROID_PACKAGE_NAME','FCM_ANDROID_CHANNEL_ID','AUTH_JWKS_URL','VAPID_PUBLIC_KEY','VAPID_PRIVATE_KEY','VAPID_SUBJECT']) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'test', MONGODB_URI: 'mongodb://localhost:27017/test', ALLOWED_ORIGINS: 'http://localhost:3001', AUTH_ISSUER: 'test', AUTH_AUDIENCE: 'notifications', AUTH_PUBLIC_KEY_PATH: 'fixture.pem' });
});
afterEach(() => { process.env = original; });
describe('FCM configuration', () => {
  it('keeps FCM off unless explicitly enabled; the string false is not truthy-enabled', () => {
    expect(loadConfig().FCM_ENABLED).toBeUndefined();
    process.env.FCM_ENABLED = 'false'; expect(loadConfig().FCM_ENABLED).toBe(false);
  });
  it('requires a Firebase project and Android package when enabled', () => {
    process.env.FCM_ENABLED = 'true'; expect(() => loadConfig()).toThrow();
    process.env.FCM_PROJECT_ID = 'my-notification-project'; expect(() => loadConfig()).toThrow();
    process.env.FCM_ANDROID_PACKAGE_NAME = 'com.example.notifications'; expect(loadConfig().FCM_ENABLED).toBe(true);
  });
  it('rejects malformed platform settings', () => {
    process.env.FCM_ENABLED = 'yes'; expect(() => loadConfig()).toThrow();
    process.env.FCM_ENABLED = 'false'; process.env.FCM_ANDROID_PACKAGE_NAME = 'not a package'; expect(() => loadConfig()).toThrow();
  });
});
