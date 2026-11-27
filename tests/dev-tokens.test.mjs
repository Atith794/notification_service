import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateDevCredentials } from '../scripts/generate-dev-tokens.mjs';
import { createTokenVerifier, requireScope } from '../src/auth.js';

const directories = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
const newDirectory = async () => { const path = await mkdtemp(join(tmpdir(), 'dev-token-test-')); directories.push(path); return path; };
const verifierFor = credentials => createTokenVerifier({
  AUTH_ISSUER: credentials.AUTH_ISSUER, AUTH_AUDIENCE: credentials.AUTH_AUDIENCE,
  AUTH_PUBLIC_KEY_PATH: credentials.AUTH_PUBLIC_KEY_PATH,
});

describe('development-only credential utility', () => {
  it('produces tokens accepted by the real verifier with correct identities, scopes, and expiry checks', async () => {
    const credentials = await generateDevCredentials({ directory: await newDirectory() });
    const verify = await verifierFor(credentials);
    const sender = await verify(credentials.sender_token);
    const alice = await verify(credentials.recipient_token);
    const bob = await verify(credentials.second_recipient_token);
    expect(sender.userId).toBe('sender-123'); expect(sender.admin).toBe(false);
    expect(alice.userId).toBe('alice'); expect(bob.userId).toBe('bob');
    expect(() => requireScope(sender, 'notifications:broadcast')).not.toThrow();
    expect(() => requireScope(sender, 'groups:write')).not.toThrow();
    expect(() => requireScope(alice, 'notifications:write')).toThrow();
    await expect(verify(credentials.expired_recipient_token)).rejects.toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
    await expect(verify('dummy-token')).rejects.toMatchObject({ status: 401, code: 'TOKEN_INVALID' });
  });
  it('reuses keys while regenerating tokens and exports the correct Postman variables', async () => {
    const directory = await newDirectory();
    const first = await generateDevCredentials({ directory });
    const originalKey = await readFile(first.AUTH_PUBLIC_KEY_PATH, 'utf8');
    const verify = await verifierFor(first);
    const second = await generateDevCredentials({ directory });
    expect(await readFile(second.AUTH_PUBLIC_KEY_PATH, 'utf8')).toBe(originalKey);
    expect(second.sender_token).not.toBe(first.sender_token);
    expect((await verify(second.recipient_token)).userId).toBe('alice');
    expect((await verify(first.recipient_token)).userId).toBe('alice');
    const environment = JSON.parse(await readFile(second.postman_environment_file, 'utf8'));
    const variables = Object.fromEntries(environment.values.map(item => [item.key, item.value]));
    expect(variables.sender_token).toBe(second.sender_token);
    expect(variables.recipient_user_id).toBe('alice');
    expect(environment._postman_variable_scope).toBe('environment');
  });
  it('refuses CLI token generation in production without printing credentials', async () => {
    try {
      await promisify(execFile)(process.execPath, ['scripts/generate-dev-tokens.mjs'], {
        cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'production' },
      });
      throw new Error('Expected production refusal');
    } catch (error) {
      expect(error.code).toBe(1);
      expect(error.stdout).toBe('');
      expect(error.stderr).toContain('only be generated with NODE_ENV=development or test');
    }
  });
});
