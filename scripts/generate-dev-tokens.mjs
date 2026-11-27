// Local CLI utility only. This module is never imported by src/ or the running API server.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair, exportPKCS8, exportSPKI, importPKCS8, importSPKI, SignJWT, jwtVerify } from 'jose';
import { config as loadEnv } from 'dotenv';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEV_ISSUER = 'urn:notification-service:local-dev';
export const DEV_AUDIENCE = 'notification-service';

export async function generateDevCredentials({ directory = join(projectRoot, '.dev-auth') } = {}) {
  const environment = process.env.NODE_ENV ?? 'development';
  if (!['development', 'test'].includes(environment)) {
    throw new Error('Development tokens may only be generated with NODE_ENV=development or test.');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const privatePath = join(directory, 'auth-private.pem');
  const publicPath = join(directory, 'auth-public.pem');
  if (existsSync(privatePath) !== existsSync(publicPath)) {
    throw new Error('The development key pair is incomplete. Restore both files or remove the local development key directory and generate a new pair.');
  }
  if (!existsSync(privatePath)) {
    const keys = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
    await writeFile(privatePath, await exportPKCS8(keys.privateKey), { mode: 0o600, flag: 'wx' });
    await writeFile(publicPath, await exportSPKI(keys.publicKey), { mode: 0o644, flag: 'wx' });
  }
  // Reuse the key pair on subsequent runs so the running verifier and older valid tokens still work.
  const privateKey = await importPKCS8(await readFile(privatePath, 'utf8'), 'RS256');
  const publicKey = await importSPKI(await readFile(publicPath, 'utf8'), 'RS256');
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + 3600;
  const sign = (subject, scope = '', expired = false) => new SignJWT({ scope })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setSubject(subject).setIssuer(DEV_ISSUER).setAudience(DEV_AUDIENCE)
    .setJti(randomUUID()).setIssuedAt(expired ? now - 3600 : now)
    .setExpirationTime(expired ? now - 60 : expiresAt).sign(privateKey);

  const tokens = {
    sender_token: await sign('sender-123', 'notifications:write notifications:send notifications:broadcast groups:write'),
    recipient_token: await sign('alice'),
    second_recipient_token: await sign('bob'),
    expired_recipient_token: await sign('alice', '', true),
  };
  // Catch a mismatched/corrupted local key pair before returning unusable credentials.
  await jwtVerify(tokens.sender_token, publicKey, { algorithms: ['RS256'], issuer: DEV_ISSUER, audience: DEV_AUDIENCE });

  const postmanEnvironmentPath = join(directory, 'notification-service.postman_environment.json');
  const values = {
    base_url: 'http://localhost:4000',
    ...tokens,
    sender_user_id: 'sender-123', recipient_user_id: 'alice', second_recipient_user_id: 'bob',
    definition_id: '', recipient_notification_id: '', group_id: '',
  };
  await writeFile(postmanEnvironmentPath, JSON.stringify({
    id: randomUUID(), name: 'Notification service - local development',
    values: Object.entries(values).map(([key, value]) => ({ key, value, enabled: true, type: key.endsWith('_token') ? 'secret' : 'default' })),
    _postman_variable_scope: 'environment', _postman_exported_at: new Date().toISOString(),
  }, null, 2) + '\n', { mode: 0o600 });

  return {
    warning: 'Local development only. Tokens expire after one hour; the expired fixture is intentionally already expired.',
    AUTH_ISSUER: DEV_ISSUER, AUTH_AUDIENCE: DEV_AUDIENCE, AUTH_PUBLIC_KEY_PATH: publicPath,
    expires_at: new Date(expiresAt * 1000).toISOString(),
    sender_user_id: 'sender-123', recipient_user_id: 'alice', second_recipient_user_id: 'bob',
    ...tokens, postman_environment_file: postmanEnvironmentPath,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv({ path: join(projectRoot, '.env'), quiet: true });
  try {
    const result = await generateDevCredentials();
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Development token generation failed');
    process.exitCode = 1;
  }
}
