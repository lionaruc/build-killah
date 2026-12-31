import path from 'node:path';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set. See .env.example.`);
  return value;
}

function positive(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  return value;
}

export function loadConfig() {
  const appSecret = required('APP_SECRET');
  if (appSecret.length < 32) throw new Error('APP_SECRET must be at least 32 characters. Try: openssl rand -hex 32');
  const adminPassword = required('ADMIN_PASSWORD');
  if (adminPassword.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters');

  return {
    port: positive('PORT', 3000),
    adminUsername: process.env.ADMIN_USERNAME || 'admin',
    adminPassword,
    appSecret,
    publicUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || null,
    dataDir: path.resolve(process.env.DATA_DIR || './data'),
    githubToken: process.env.GITHUB_TOKEN || null,
    githubApiUrl: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    githubServerUrl: (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, ''),
    runnerImage: process.env.RUNNER_IMAGE || 'catthehacker/ubuntu:act-latest',
    maxConcurrentBuilds: Math.max(1, positive('MAX_CONCURRENT_BUILDS', 1)),
    timeoutMinutes: Math.max(1, positive('BUILD_TIMEOUT_MINUTES', 360)),
    /** True when the Docker daemon is only used by this service, so it may clean up freely. */
    dockerDedicated: process.env.DOCKER_DEDICATED === 'true',
    minFreeDiskGb: positive('MIN_FREE_DISK_GB', 20),
    actBin: process.env.ACT_BIN || 'act',
    actExtraArgs: (process.env.ACT_EXTRA_ARGS || '').split(/\s+/).filter(Boolean),
  };
}

export type Config = ReturnType<typeof loadConfig>;
