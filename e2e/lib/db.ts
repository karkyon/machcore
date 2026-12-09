import { Client } from 'pg';
import { DB_URL } from './env';

let client: Client | null = null;
export async function db(): Promise<Client> {
  if (!client) { client = new Client({ connectionString: DB_URL }); await client.connect(); }
  return client;
}
export async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const c = await db();
  return (await c.query(sql, params)).rows as T[];
}
export async function one<T = any>(sql: string, params: any[] = []): Promise<T | null> {
  const r = await q<T>(sql, params);
  return r[0] ?? null;
}
export async function userId(code: string): Promise<number> {
  const r = await one<{ id: number }>('SELECT id FROM users WHERE employee_code=$1', [code]);
  if (!r) throw new Error(`E2E 用担当者 ${code} がありません(prepare.sql 未適用)`);
  return r.id;
}
