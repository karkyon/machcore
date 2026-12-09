// [No.56/107] ツーリングプログラム解析の回帰テスト（FANUC 従来形式 / CMX50U の ; 見出し形式 / シーメンス形式）
//   実行: cd apps/api && pnpm exec jest src/mc/tooling-parser.spec.ts
import { McService } from './mc.service';

const parse = (text: string) =>
  (McService.prototype as any).parseToolingProgram.call({}, text) as { items: any[]; sub_programs: any[] };
const rowsOf = (text: string) =>
  parse(text).items.map(i => [i.tool_no, i.tool_name, i.t_no, i.length_offset_no, i.dia_offset_no, i.sub_pg_no, i.note].map(v => v ?? '').join('|'));

const S = {
  "fanuc": "%\nO1286(R33273A02)\n(190417 HAYA)\n(240307 ANN)\n/M0\nN0(SENSOR)\nG91G28Z0\nT121M6\nG43H121T30\nM98P1287\nM01\nN1(33 AQX)\nT30M6\nG90G54G0X0Y0\nG43H30Z100.T31\nD30\nM98P1287\nM98P1289(L=80)\nM01\nN2(16 C)\nT31M6\nG43H31Z100.T30\nM98P1295(PHI11 MEN)\nM30\nO1287(33 AQX)\nG00X0\nM99\nO1289\nG01\nM99\n%",
  "cmx_semicolon": ";%\n;O6635(AX403-150HR013/2 No.2)\n;(261020 AN CMX-50U2)\nG54\nCAN\nCBG90\nN1(16 C)\nT1M6\nG43H1Z100.T2\nM98P6645\nM01\nN2(8.8 D)\nT2M6\nG43H2Z100.T1\nD2\nM98P6639\nM98P6644(L=40)\nM01\nM30\n;O6645(SUB)\n;G01X0\n;M99",
  "siemens": "; 1031 FLANGE 5366141-001\nG54\nTRAORI\n; CENTER DRILL\nT=\"CD10\"\nM6\nD1\nCYCLE81(100,0,2,-3)\nL6645\nM1\nT=\"DRILL_8.8\" ; DRILL 8.8\nM6\nD1\nCALL \"6639\"\nEXTCALL \"6644.SPF\"\nM1\nT12 M6 ; ENDMILL 16\nD1\n\"6650\" P2\nM30",
  "siemens_n": "N10 G54\nN20 T=\"CD10\" M6 ; CENTER\nN30 D1\nN40 L6645\nN50 M1\nN60 T=\"DR8\" M6 ; DRILL\nN70 D1\nN80 CALL \"6639\"\nN90 M30"
};

describe('parseToolingProgram', () => {
  it('FANUC 従来形式は従来どおり(O行・N行・T循環シフト・SUB・ESCAPE・M30)', () => {
    expect(rowsOf(S.fanuc)).toEqual([
      'O1286|R33273A02|||||',
      '||||||190417 HAYA',
      '||||||240307 ANN',
      '/M0||||||',
      'N0|SENSOR|T31|H121||1287|',
      '||||||ESCAPE',
      'N1|33 AQX|T121|H30|D30|1287|L=80',
      '|||||1289|',
      '||||||ESCAPE',
      'N2|16 C|T30|H31||1295|PHI11 MEN',
      'M30|/////////////|||||',
    ]);
    expect(parse(S.fanuc).sub_programs.map(x => x.tool_no)).toEqual(['O1287', 'O1289']);
  });

  it('CMX50U: ;O6635(…) のように ; でコメントアウトした見出しでも N・工具名・T・H・D を取り込める', () => {
    const r = rowsOf(S.cmx_semicolon);
    expect(r[0]).toBe('O6635|AX403-150HR013/2 No.2|||||');
    expect(r).toContain('N1|16 C|T2|H1||6645|');
    expect(r).toContain('N2|8.8 D|T1|H2|D2|6639|L=40');
    expect(parse(S.cmx_semicolon).sub_programs.map(x => x.tool_no)).toEqual(['O6645']);
  });

  it('シーメンス: T="名前" / T12 M6、L6645・CALL・EXTCALL・番号だけの呼出し、; コメントを工具名に', () => {
    expect(rowsOf(S.siemens)).toEqual([
      '||||||1031 FLANGE 5366141-001',
      '|CENTER DRILL|CD10||D1|6645|',
      '||||||ESCAPE',
      '|DRILL 8.8|DRILL_8.8||D1|6639|',
      '|||||6644|',
      '||||||ESCAPE',
      '|ENDMILL 16|T12||D1|6650|',
      'M30|/////////////|||||',
    ]);
  });

  it('シーメンス: 全ブロックに N 番号があっても工具呼出しごとに1行', () => {
    expect(rowsOf(S.siemens_n)).toEqual([
      'N20|CENTER|CD10||D1|6645|',
      'N60|DRILL|DR8||D1|6639|',
    ]);
  });

  it('シーメンス: T 欄(10文字まで)に入らない長い工具名は T 欄に入れず工具名へ(保存エラー防止)', () => {
    const rows = parse('T="DRILL_D6.8_LONGNAME"\nM6\nD1\nL201\nM30').items;
    const r = rows.find((i: any) => i.dia_offset_no === 'D1');
    expect(r.t_no).toBeNull();
    expect(r.tool_name).toBe('DRILL_D6.8_LONGNAME');
    expect(rows.every((i: any) => !i.t_no || String(i.t_no).length <= 10)).toBe(true);
  });
});
