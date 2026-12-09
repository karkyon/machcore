import { one, q } from './db';
// 本番の複製DBでもローカルの検証用DBでも動くよう、条件に合うデータをDBから探す

/** ツーリングが多い(改ページする)承認済みMC */
export async function mcWithLongTooling(minRows = 40): Promise<number> {
  const r = await one<{ id: number }>(`
    SELECT p.id FROM mc_programs p
    JOIN (SELECT machining_id, count(*) c FROM mc_tooling GROUP BY machining_id) t ON t.machining_id = p.machining_id
    WHERE p.status IN ('APPROVED','PENDING_APPROVAL') AND t.c >= $1
    ORDER BY t.c ASC, p.id DESC LIMIT 1`, [minRows]);
  if (!r) throw new Error(`ツーリング ${minRows} 行以上の承認済みMCがありません`);
  return r.id;
}
/** T が4文字以上(T121 等)のツーリングを持つMC */
export async function mcWithLongT(): Promise<number | null> {
  const r = await one<{ id: number }>(`
    SELECT p.id FROM mc_programs p JOIN mc_tooling t ON t.machining_id = p.machining_id
    WHERE p.status IN ('APPROVED','PENDING_APPROVAL') AND length(t.t_no) >= 4 ORDER BY p.id DESC LIMIT 1`);
  return r?.id ?? null;
}
export async function anyMc(status = 'APPROVED'): Promise<number> {
  const r = await one<{ id: number }>(`SELECT id FROM mc_programs WHERE status=$1 ORDER BY id DESC LIMIT 1`, [status]);
  if (!r) throw new Error(`状態 ${status} のMCがありません`);
  return r.id;
}
export async function anyNc(where = `p.status='APPROVED'`): Promise<{ id: number; mainModel: string | null; drawingNo: string } > {
  const r = await one<any>(`SELECT p.id, pt.main_model "mainModel", pt.drawing_no "drawingNo" FROM nc_programs p JOIN parts pt ON pt.id=p.part_id WHERE ${where} ORDER BY (pt.main_model IS NULL), p.id DESC LIMIT 1`);
  if (!r) throw new Error('NCがありません');
  return r;
}
export async function activeMachine(sys: 'MC' | 'NC'): Promise<{ id: number; code: string; name: string }> {
  const r = await one<any>(`SELECT id, machine_code code, machine_name name FROM machines WHERE is_active AND system_type IN ($1,'BOTH') ORDER BY sort_order, id LIMIT 1`, [sys]);
  if (!r) throw new Error(`有効な ${sys} 機械がありません`);
  return r;
}
export async function activeMachines(sys: 'MC' | 'NC') {
  return q<{ id: number; code: string; name: string }>(`SELECT id, machine_code code, machine_name name FROM machines WHERE is_active AND system_type IN ($1,'BOTH') ORDER BY sort_order, id`, [sys]);
}
