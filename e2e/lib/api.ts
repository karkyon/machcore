import { APIRequestContext, Page, expect } from '@playwright/test';
import { PASSWORD, OP_CODE } from './env';
import { userId } from './db';

export type Session = { access_token: string; operator: { id: number; name: string; role: string }; session_type: string };

/** 作業セッション(担当者認証)を API で発行する */
export async function workSession(request: APIRequestContext, opts: { mc?: number; nc?: number; type?: string; code?: string }): Promise<Session> {
  const operator_id = await userId(opts.code ?? OP_CODE);
  const res = await request.post('/api/auth/work-session', {
    data: { operator_id, password: PASSWORD, session_type: opts.type ?? 'edit', nc_program_id: opts.nc ?? 0, ...(opts.mc ? { mc_program_id: opts.mc } : {}) },
  });
  expect(res.status(), await res.text()).toBeLessThan(300);
  return res.json();
}

/** 画面を開く前に認証済みの状態(sessionStorage)を入れておく */
export async function signIn(page: Page, s: Session) {
  await page.addInitScript((v) => {
    sessionStorage.setItem('work_token', v.access_token);
    sessionStorage.setItem('work_operator', JSON.stringify(v.operator));
    sessionStorage.setItem('work_session_type', v.session_type);
  }, s);
}

export async function adminToken(request: APIRequestContext, code = 'E2E900'): Promise<string> {
  const res = await request.post('/api/auth/login', { data: { employee_code: code, password: PASSWORD } });
  expect(res.status(), await res.text()).toBeLessThan(300);
  return (await res.json()).access_token;
}

export const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
