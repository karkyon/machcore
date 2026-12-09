import re,sys
src=open(sys.argv[1],encoding='utf-8').read()
src=re.sub(r'//[^\n]*','',src)
blocks=re.findall(r'^(model|enum)\s+(\w+)\s*\{(.*?)^\}',src,re.S|re.M)
enums={};models={}
for kind,name,body in blocks:
    if kind=='enum':
        vals=[l.strip() for l in body.splitlines() if l.strip() and not l.strip().startswith('@@')]
        m=re.search(r'@@map\("([^"]+)"\)',body); enums[name]=(m.group(1) if m else name, vals)
    else: models[name]=body
out=[]
for n,(db,vals) in enums.items():
    out.append(f'CREATE TYPE "{db}" AS ENUM ({", ".join(chr(39)+v+chr(39) for v in vals)});')
def coltype(t,attrs,auto):
    nm=re.search(r'@db\.(\w+)(?:\(([^)]*)\))?',attrs)
    if nm:
        k,a=nm.group(1),nm.group(2)
        mp={'VarChar':'varchar','Char':'char','Text':'text','Date':'date','Time':'time','Timestamptz':'timestamptz','Timestamp':'timestamp','SmallInt':'smallint','Decimal':'numeric','Real':'real','DoublePrecision':'double precision','Uuid':'uuid','Integer':'integer','BigInt':'bigint','JsonB':'jsonb','Json':'json','Inet':'inet','Boolean':'boolean'}
        b=mp[k]
        if auto: return 'serial' if b in('integer',) else 'bigserial' if b=='bigint' else b
        return f'{b}({a})' if a else b
    if auto: return 'bigserial' if t=='BigInt' else 'serial'
    return {'String':'text','Int':'integer','BigInt':'bigint','Boolean':'boolean','DateTime':'timestamp(3)','Float':'double precision','Decimal':'numeric(65,30)','Json':'jsonb','Bytes':'bytea'}.get(t) or f'"{enums[t][0]}"'
for name,body in models.items():
    tm=re.search(r'@@map\("([^"]+)"\)',body); table=tm.group(1) if tm else name
    cols=[];pk=None;uniq=[];idx=[];fieldcol={}
    for line in body.splitlines():
        line=line.strip()
        if not line: continue
        if line.startswith('@@'):
            m=re.match(r'@@(id|unique|index)\(\s*(?:fields:\s*)?\[([^\]]*)\]',line)
            if m: (pk:=None) if False else None; 
            if m:
                f=[x.strip().split('(')[0] for x in m.group(2).split(',')]
                {'id':lambda:None,'unique':lambda:uniq.append(f),'index':lambda:idx.append(f)}[m.group(1)]()
                if m.group(1)=='id': pk=f
            continue
        m=re.match(r'(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)',line)
        if not m: continue
        fn,t,lst,opt,attrs=m.groups()
        if lst or (t in models): continue
        if '@relation' in attrs and t in models: continue
        cm=re.search(r'@map\("([^"]+)"\)',attrs); col=cm.group(1) if cm else fn
        fieldcol[fn]=col
        auto='autoincrement()' in attrs
        d=f'"{col}" {coltype(t,attrs,auto)}'
        if not opt: d+=' NOT NULL'
        dm=re.search(r'@default\((.*)\)',attrs)
        if dm and not auto:
            v=dm.group(1)
            # balance parens
            depth=0;end=0
            for i,ch in enumerate(v):
                if ch=='(':depth+=1
                elif ch==')':
                    if depth==0: end=i;break
                    depth-=1
            else: end=len(v)
            v=v[:end]
            if v=='now()': d+=' DEFAULT CURRENT_TIMESTAMP'
            elif v.startswith('dbgenerated('): d+=' DEFAULT '+re.match(r'dbgenerated\("(.*)"\)',v).group(1).replace('\\"','"')
            elif v in('uuid()','cuid()'): d+=' DEFAULT gen_random_uuid()::text' if t=='String' else ''
            elif v.startswith('"'): d+=" DEFAULT '"+v[1:-1].replace("'","''")+"'"
            elif v in('true','false') or re.match(r'^-?[\d.]+$',v): d+=' DEFAULT '+v
            elif t in enums: d+=f" DEFAULT '{v}'"
            elif v.startswith('['): d+=" DEFAULT '{}'"
            else: d+=' DEFAULT '+v
        if '@updatedAt' in attrs and 'DEFAULT' not in d: d+=' DEFAULT CURRENT_TIMESTAMP'
        if re.search(r'@id\b',attrs): pk=[fn]
        if re.search(r'@unique\b',attrs): uniq.append([fn])
        cols.append(d)
    if pk: cols.append('PRIMARY KEY ('+', '.join(f'"{fieldcol.get(f,f)}"' for f in pk)+')')
    out.append(f'CREATE TABLE "{table}" (\n  '+',\n  '.join(cols)+'\n);')
    for i,u in enumerate(uniq): out.append(f'CREATE UNIQUE INDEX "{table}_u{i}" ON "{table}" ('+', '.join(f'"{fieldcol.get(f,f)}"' for f in u)+');')
    for i,u in enumerate(idx): out.append(f'CREATE INDEX "{table}_i{i}" ON "{table}" ('+', '.join(f'"{fieldcol.get(f,f)}"' for f in u)+');')
print('\n'.join(out))
