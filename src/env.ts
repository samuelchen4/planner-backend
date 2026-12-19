import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().default(8787),
  /**
   * What this process serves (one image, deployed once or twice): `all` everything; `api`
   * everything but the calendar module; `sync` only the calendar module (+ /health).
   */
  SERVICE_ROLE: z.enum(['all', 'api', 'sync']).default('all'),
  DATABASE_URL: z.string().default('postgresql://postgres:postgres@127.0.0.1:54322/postgres'),
  SUPABASE_URL: z.string().default('http://127.0.0.1:54321'),
  SUPABASE_JWT_SECRET: z.string().optional(),
  /** This API's public URL (https://…), for OAuth discovery. Unset: taken from the request. */
  PUBLIC_URL: z.string().url().optional(),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
});

export type Env = z.infer<typeof schema>;

export const env: Env = schema.parse(process.env);
