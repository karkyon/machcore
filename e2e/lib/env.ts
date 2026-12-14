export const BASE = process.env.E2E_BASE_URL || 'http://localhost:3010';
export const DB_URL = process.env.E2E_DB_URL || 'postgresql://machcore:machcore@localhost:5440/machcore_e2e';
export const INSTANCE = (process.env.E2E_INSTANCE || 'internal') as 'internal' | 'group';
// E2E 用の担当者(複製DBに prepare.sql で追加する。本番DBには入れない)
export const OP_CODE = 'E2E001';
export const ADMIN_CODE = 'E2E900';
export const PASSWORD = 'E2e@Test#2026';
export const TRAINEE_CODE = 'E2E100';
