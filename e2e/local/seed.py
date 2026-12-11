# ローカル(空のDB)でE2Eを流すための検証用データ。本番DBには使わない。
import sys
H = sys.argv[1]  # bcrypt hash of Test@1234
q = lambda s: "NULL" if s is None else "'" + str(s).replace("'", "''") + "'"
out = []
A = out.append
A("SET client_encoding='UTF8';")
A("INSERT INTO company_settings(id,company_name,upload_base_path,mc_storage_path,nc_storage_path,print_mode,updated_at) VALUES (1,'イモト精機','/tmp/mcstore','/tmp/mcstore/MC/files','/tmp/mcstore/NC/files','MANUAL',now());")
A("INSERT INTO system_settings(key,value,updated_at) VALUES ('default_language','ja',now());")
users = [(1,'ADMIN001','管理者','ADMIN',True,'BOTH',True),(2,'MC001','木村 直子','OPERATOR',True,'MC',True),
         (3,'NC001','井本 昌成','OPERATOR',True,'NC',True),(4,'MC002','林 和也','OPERATOR',True,'MC',False),
         (5,'MC099','無効 太郎','OPERATOR',False,'MC',False),(6,'NC002','久保 克美','OPERATOR',True,'NC',False)]
for i,c,n,r,act,st,ap in users:
    A(f"INSERT INTO users(id,employee_code,name,password_hash,role,is_active,can_approve,system_type,updated_at) VALUES ({i},{q(c)},{q(n)},{q(H)},'{r}',{str(act).lower()},{str(ap).lower()},'{st}',now());")
machines = [(1,'MC10','NHX4000','MC',False,1),(2,'MC8','MC8','MC',False,2),(3,'CMX50U-2','CMX50U','MC',True,3),
            (4,'NC6','CL-20','NC',False,4),(5,'SL-25','SL-25','NC',False,5),(6,'NC17','NL-2500MC/700','BOTH',False,6),(7,'MC23','DMG MC23','MC',False,7)]
for i,c,n,t,f,o in machines:
    A(f"INSERT INTO machines(id,machine_code,machine_name,system_type,pg_is_folder,sort_order,updated_at) VALUES ({i},{q(c)},{q(n)},'{t}',{str(f).lower()},{o},now());")
parts = [(1,'8495','5261845-002','Flange','DMG森精機㈱','NT6600'),(2,'2268','R33273A02','CYLINDER','DMG森精機㈱',None),
         (3,'7860','F69091A04','FLANGE','($)DMG森精機㈱','デントあり'),(4,'9044','F83680A03','HOUSING','DMG森精機㈱','NL3000'),
         (5,'8740','5366141-001','Flange','DMG森精機㈱','CMX 15000rpm HSK'),(6,'5217','F83680A01','FLANGE','DMG森精機㈱','NL3000')]
for i,p,d,n,c,m in parts:
    A(f"INSERT INTO parts(id,part_id,drawing_no,name,client_name,main_model) VALUES ({i},{q(p)},{q(d)},{q(n)},{q(c)},{q(m)});")
note = "\n".join(["マクロ,AFIN,センサー使用","","φ105*24 O","","190614 林","N3 D値 60.75 → 6.75に訂正","","201223 林","N1 Z-2 → Z-6に変更","サイクルタイム,T,H,D番号変更","","240311 アン","コメント追加","サイクルタイムは次回計測","","250627 林","サイクルタイム計測しました","21m6s → 19m46s"])
mcs = [  # (machining_id, part, machine, version, file, o, process, cycle, folder, status, note, clamp)
    (9063,1,1,'2.0101','1286','1286',2,1186,'森Q','APPROVED',note,'チャック 7インチ(295) 生爪(NT-929)'),
    (8620,2,7,'1.0401','8620','8620',2,1186,'森','APPROVED','φ105*24 O','チャック 7インチ 生爪'),
    (9801,5,3,'0.0001','1031','1031.MPF',1,1599,None,'NEW','φ50.5*34 O','チャック 7インチ 生爪(NT-546)'),
    # [No.109] 同じ部品の2工程目(機種名が長い機械 NC17 <NL-2500MC/700>)
    (9064,1,6,'1.0001','1287','1287',3,1186,'森Q','APPROVED','φ105*24 O','チャック 7インチ 生爪'),
]
for mid,pid,mac,ver,fn,o,pn,cyc,fol,st,nt,cl in mcs:
    A(f"INSERT INTO mc_machining_details(machining_id,version,machine_id,o_number,clamp_note,cycle_time_sec,mc_process_no,folder1,file_name,has_index_program,has_work_offset,pg_is_folder,pg_folder_name,creator_id,sheet_created_at,updated_at) VALUES ({mid},{q(ver)},{mac},{q(o)},{q(cl)},{cyc},{pn},{q(fol)},{q(fn)},true,true,{str(mac==3).lower()},{q('1031.WPD' if mac==3 else None)},4,'2025-07-08',now());")
    appr = "2,'2025-07-08 09:00:00'" if st=='APPROVED' else "NULL,NULL"
    A(f"INSERT INTO mc_programs(id,part_id,machining_id,machining_qty,note,status,registered_by,approved_by,approved_at,registered_at,legacy_mcid,updated_at) VALUES ({mid},{pid},{mid},1,{q(nt)},'{st}',4,{appr},'2025-07-01 08:00:00',{mid},now());")
# ツーリング(長いもの: 改ページ・T121 を含む)
rows = [('O1286','R33273A02',None,None,None,None,None,None),(None,None,None,None,None,None,None,'190417 HAYA'),(None,None,None,None,None,None,None,'240307 ANN'),('/M0',None,None,None,None,None,None,None),
        ('N0','SENSOR','T121','H121',None,None,None,None)]
for n in range(1,46):
    rows.append((f'N{n}',f'{n*2} TOOL-{n}',f'T{29+n}',f'H{29+n}',f'D{29+n}' if n%3==0 else None,f'{n*1.25:.3f}' if n%3==0 else None,str(1286+n),f'L={20+n}' if n%2 else None))
rows.append(('M30','/////////////',None,None,None,None,None,None))
for mid in (9063,8620):
    for i,r in enumerate(rows):
        A(f"INSERT INTO mc_tooling(machining_id,sort_order,tool_no,tool_name,t_no,length_offset_no,dia_offset_no,d_value_content,sub_pg_no,note,updated_at) VALUES ({mid},{(i+1)*10},{','.join(q(x) for x in r)},now());")
    for i,(g,x,y,z) in enumerate([('EXT(MC8)','0','0','0'),('54(MC8)','-312.5','-210.25','-455.1'),('55(MC8)','-112.5','-10.25','-355.1'),('EXT(MC10)','0','0','0')]):
        A(f"INSERT INTO mc_work_offsets(machining_id,g_code,x_offset,y_offset,z_offset,sort_order,updated_at) VALUES ({mid},{q(g)},{x},{y},{z},{i},now());")
    for i in range(4):
        A(f"INSERT INTO mc_index_programs(machining_id,sort_order,axis_0,axis_1,axis_2,updated_at) VALUES ({mid},{i},'{i}','{i*90}','0',now());")
# NC
ncs = [(8177,3,4,1,'27981','6901','13 mm','チャック圧力6\n爪の巾45mmで加工\nL＝34.5位',2),
       (3965,4,6,1,'17028','111','19～21','チャック圧力8\nφ179で爪を削る事',None),
       (2554,6,6,1,'11178','111','13','チャック圧6K',None),
       # [No.109] 同じ部品の2工程目(L2)
       (2555,6,5,2,'11179','112','13','チャック圧6K',None)]
for kid,pid,mac,pl,fn,o,ca,cl,appr in ncs:
    A(f"INSERT INTO nc_machining_details(k_id,process_l,machine_id,folder_name,file_name,o_number,version,clamp_note,clamp_allowance,updated_at) VALUES ({kid},{pl},{mac},'USB',{q(fn)},{q(o)},'1.0001',{q(cl)},{q(ca.replace(' mm',''))},now());")
    a = f"{appr},'2025-11-05 13:28:00'" if appr else "NULL,NULL"
    A(f"INSERT INTO nc_programs(id,part_id,machining_id,status,registered_by,approved_by,approved_at,registered_at,legacy_nc_id,updated_at) VALUES ({kid},{pid},{kid},'APPROVED',6,{a},'2008-09-25 09:00:00',{kid},now());")
for i,(pt,sh,ho,nr,nt) in enumerate([('外径/荒','□',None,'0.8','M00～逆付け'),('外径/荒','□',None,'0.8',None),('端面/溝','8 巾',None,'0.8','京セラ KFMSR2525M 105160-8'),('外径/仕','◇',None,'0.4','角度付バイト φ176 0ネライにする事')]):
    A(f"INSERT INTO nc_tools(machining_id,sort_order,process_type,chip_model,holder_model,nose_r,note,updated_at) VALUES (8177,{i+1},{q(pt)},{q(sh)},{q(ho)},{q(nr)},{q(nt)},now());")
# [No.92] 共通加工(同じK_id)の別部品: 自分のNCにはPGファイルが無く、同じK_idの元NC(8177)にだけ登録がある
A("INSERT INTO nc_programs(id,part_id,machining_id,status,registered_by,registered_at,updated_at) VALUES (8178,1,8177,'APPROVED',6,'2009-04-01 09:00:00',now());")
A("INSERT INTO nc_files(nc_program_id,file_type,original_name,stored_name,mime_type,file_path,file_size,pg_role,uploaded_by) VALUES (8177,'PROGRAM','27981','27981','text/plain','/tmp/machcore-e2e-storage/NC/files/27981',40,'MAIN',1);")
for t in ('users','machines','parts','mc_programs','nc_programs'):
    A(f"SELECT setval(pg_get_serial_sequence('{t}','id'),(SELECT max(id) FROM {t}));")
print("\n".join(out))
