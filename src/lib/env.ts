import { z } from 'zod';

// Empty strings count as unset, so `.env.example` can list every key with no value.
const optional = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().optional(),
);
const withDefault = (fallback: string) =>
  z.preprocess((v) => (v === '' ? undefined : v), z.string().default(fallback));

const schema = z.object({
  // postgres://user:password@host:5432/database; required once the app touches the database.
  DATABASE_URL: optional,
  UPLOADS_DIR: withDefault('./data/uploads'),
  BETTER_AUTH_SECRET: optional,
  APP_URL: optional,
  ANTHROPIC_API_KEY: optional,
  OPENAI_API_KEY: optional,
  DEEPSEEK_API_KEY: optional,
  OWNER_RESET_TOKEN: optional,
  // 1 only behind a reverse proxy that sets x-forwarded-for (see docs/deploy.md).
  TRUST_PROXY: z
    .preprocess((v) => (v === '' ? undefined : v), z.enum(['0', '1']).default('0'))
    .transform((v) => v === '1'),
  // Minutes a signed-in session may sit unused before it ends. Lower it only to try the timeout out.
  SESSION_IDLE_MINUTES: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).default(10)),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return schema.parse(source);
}

export const env: Env = loadEnv();

/**
 * The sign-in settings the server cannot run without. Checked when auth first starts rather
 * than at import, so `next build` works without them. Errors name the key, never its value.
 */
export function authEnv(source: Env = env): { secret: string; appUrl: string } {
  const secret = source.BETTER_AUTH_SECRET;
  const appUrl = source.APP_URL;
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is not set. Put a long random value in .env and restart the app.');
  }
  if (secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET is too short. Use at least 32 random characters and restart the app.');
  }
  if (!appUrl) {
    throw new Error('APP_URL is not set. Put the address people open in .env, for example http://192.168.1.10:3100, and restart the app.');
  }
  if (!URL.canParse(appUrl)) {
    throw new Error('APP_URL is not a valid address. Use the full form, for example http://192.168.1.10:3100.');
  }
  return { secret, appUrl };
}
