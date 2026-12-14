import axios from "axios";

const api = axios.create({ baseURL: "/api" });

// ── APIリクエスト/レスポンス完全ログ ─────────────────────────
api.interceptors.request.use((config) => {
  if (typeof window !== "undefined") {
    const token = sessionStorage.getItem("work_token");
    if (token && !config.headers["Authorization"]) {
      config.headers["Authorization"] = `Bearer ${token}`;
    }
  }
  const body = config.data;
  console.log(
    `%c[API REQ] ${config.method?.toUpperCase()} ${config.baseURL}${config.url}`,
    "color:#2563eb;font-weight:bold",
    { params: config.params, body: body ? (typeof body === "string" ? JSON.parse(body) : body) : undefined,
      auth: config.headers["Authorization"] ? "Bearer ***" : "none" }
  );
  return config;
}, (error) => {
  console.error("[API REQ ERROR]", error);
  return Promise.reject(error);
});

api.interceptors.response.use(
  (response) => {
    console.log(
      `%c[API RES] ${response.status} ${response.config.method?.toUpperCase()} ${response.config.url}`,
      "color:#059669;font-weight:bold",
      { data: response.data }
    );
    return response;
  },
  (error) => {
    const status = error?.response?.status;
    const data   = error?.response?.data;
    const url    = error?.config?.url;
    const method = error?.config?.method?.toUpperCase();
    const body   = error?.config?.data;
    console.error(
      `%c[API ERR] ${status} ${method} ${url}`,
      "color:#dc2626;font-weight:bold",
      { requestBody: body ? (typeof body === "string" ? JSON.parse(body) : body) : undefined,
        responseData: data, message: Array.isArray(data?.message) ? data.message.join(", ") : data?.message }
    );
    return Promise.reject(error);
  }
);

export type NcSearchResult = {
  // [v116] ルーティング/詳細取得用の内部PK。nc_idは表示専用(legacy_nc_id等)のため
  // 別フィールドとして保持する。
  id: number;
  nc_id: number;
  part_db_id: number;
  part_id: string;
  drawing_no: string;
  part_name: string;
  client_name: string | null;
  process_l: number;
  machine_code: string | null;
  status: "NEW" | "PENDING_APPROVAL" | "APPROVED" | "CHANGING";
  version: string;
  folder_name: string;
  file_name: string;
  machining_time: number | null;
  // [v104] 共通加工登録(ncApi.registerCommonPart)のsource_machining_idに必要
  machining_id: number;
  // 加工時間(秒) = machiningTime(分)×60 + setupTimeRef(秒)
  machining_time_sec?: number | null;
};

export type RecentAccess = {
  nc_id: number;
  // 表示用NC ID(legacyNcId ?? machiningId ?? id)・加工ID・部品ID(MCの最近のアクセスと同じ項目)
  legacy_nc_id?: number | null;
  machining_id?: number | null;
  part_id?: string | null;
  drawing_no: string;
  part_name: string;
  process_l: number;
  machine_code: string | null;
  version: string;
  action_type: string;
  operator_name: string | null;
  accessed_at: string;
};

export type Status = "PROVISIONAL" | "NEW" | "PENDING_APPROVAL" | "APPROVED" | "CHANGING";

export type NcDetail = {
  id: number;
  partId: number;
  // [v086] 旧ACC_NC.NC_id(部品×加工の対応行ID、業務的な意味を持つ値)。
  //   idはPrisma自動採番の内部PKであり、旧システムのNC_idとは異なる値のため、
  //   画面表示(NcPartHeader「NC_id」ラベル)にはこちらを使う。
  legacyNcId: number | null;
  // [v086] 加工データ本体(NcMachiningDetail)のPK = 旧K_id。NcPartHeader「加工ID」
  //   ラベルにはこちらを使う(processingIdは別の未設定フィールドのため使わない)。
  machiningId: number;
  processL: number;
  machineId: number | null;
  machiningTime: number | null;
  setupTimeRef: number | null;
  folderName: string;
  fileName: string;
  oNumber: string | null;
  clampNote: string | null;
  // [v101] 掴代(専用フィールド。旧ACC_Lathe.Clamp)
  clampAllowance: string | null;
  version: string;
  status: Status;
  processingId: string | null;
  drawingCount: number;
  photoCount: number;
  registeredAt: string;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  registrar: { id: number; name: string } | null;
  approver: { id: number; name: string } | null;
  // [v096] MC側McDetailとの機能パリティのため追加。
  creatorId: number | null;
  sheetCreatedAt: string | null;
  creator: { id: number; name: string } | null;
  // [v101] MC側McDetail.commonPartCode/commonGroupとの機能パリティのため追加。
  commonPartCode: string | null;
  commonGroup: NcCommonGroupItem[];
  part: {
    id: number;
    partId: string;
    drawingNo: string;
    name: string;
    clientName: string | null;
  };
  machine: {
    id: number;
    machineCode: string;
    machineName: string;
  } | null;
  tools: NcTool[];
};

// [v101] MC側McCommonSearchResult/McCommonGroupItemと同構造のNC版
export type NcCommonSearchResult = {
  ncProgramId:    number;
  machiningId:    number;
  legacyNcId:     number | null;
  partId:         string | null;
  drawingNo:      string;
  name:           string;
  mainModel:      string | null;
  clientName:     string | null;
  version:        string;
  status:         Status;
  commonPartCode: string | null;
  groupCount:     number;
};

export type NcCommonGroupItem = {
  id:          number;
  legacyNcId:  number | null;
  machiningId: number;
  version:     string;
  status:      Status;
  isCurrent?:  boolean;
  part: { drawingNo: string; name: string; clientName: string | null; partId: string | null };
};

export type NcTool = {
  id: number;
  sortOrder: number;
  processType: string | null;
  chipModel: string | null;
  holderModel: string | null;
  noseR: string | null;
  tNumber: string | null;
  note: string | null;
};

export type ChangeHistory = {
  id: number;
  changed_at: string;
  change_type: string;
  operator_name: string | null;
  ver_before: string | null;
  ver_after: string | null;
  change_detail: string | null;
};


export type ProcessEntry = {
  nc_id: number;
  process_l: number;
  version: string;
  status: string;
  machine_code: string | null;
};

export type SetupSheetLog = {
  id: number;
  printed_at: string;
  printer_name: string | null;
  // 印刷した担当者(API は operator_name で返す)
  operator_name?: string | null;
  version: string | null;
  // 出力方式 DIRECT=直接印刷 / MANUAL=画面表示で手動印刷 / null=記録前
  print_method?: string | null;
  // 印刷時に入力した使用機械(段取シートバックSTEP2の初期値)
  machine_id_log?: number | null;
};

export type NcPartSearchResult = {
  id: number;
  part_id: string;
  drawing_no: string;
  name: string;
  client_name: string | null;
};

export const ncApi = {
  search: (key: string, q: string) =>
    api.get<{ total: number; data: NcSearchResult[] }>("/nc/search", {
      params: { key, q, limit: 100 },
    }),
  // ★新規登録フロー実装: 部品マスタ直接検索(MC側 mcApi.searchParts と同方式)
  searchParts: (key: string, q: string) =>
    api.get<{ total: number; limit: number; offset: number; rows: NcPartSearchResult[] }>(
      "/nc/parts-search", { params: { key, q } },
    ),
  // ★新規登録フロー実装: 次のK_id(加工ID)候補プレビュー
  nextMachiningId: () =>
    api.get<{ next_machining_id: number }>("/nc/next-machining-id"),
  // ★新規登録フロー実装: NC-04新規登録
  create: (body: {
    part_id: number; process_l: number; machine_id?: number | null;
    machining_time?: number | null; clamp_note?: string | null; clamp_allowance?: string | null; version?: string;
  }, token: string) =>
    api.post<{ nc_id: number; message: string }>("/nc", body, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  recent: () => api.get<RecentAccess[]>("/nc/recent"),
  findOne: (nc_id: number) => api.get<NcDetail>(`/nc/${nc_id}`),
  changeHistory: (nc_id: number) => api.get<ChangeHistory[]>(`/nc/${nc_id}/change-history`),
  workRecords: (nc_id: number) => api.get<WorkRecord[]>(`/nc/${nc_id}/work-records`),
  byPart: (partDbId: number) => api.get<ProcessEntry[]>(`/nc/by-part/${partDbId}`),
  setupSheetLogsUncollected: (ncId: number) => api.get<SetupSheetLog[]>(`/nc/${ncId}/setup-sheet-logs?uncollected=1`),
  collectSetupSheet: (ncId: number, logId: number, token: string) =>
    api.put(`/nc/${ncId}/setup-sheet-logs/${logId}/collect`, {}, { headers: { Authorization: `Bearer ${token}` } }),
  setupSheetLogs: (nc_id: number) => api.get<SetupSheetLog[]>(`/nc/${nc_id}/setup-sheet-logs`),
  operationLogs:  (nc_id: number) => api.get<OperationLog[]>(`/nc/${nc_id}/operation-logs`),
  update: (nc_id: number, body: UpdateNcBody) => api.put<{ nc_id: number; message: string }>(`/nc/${nc_id}`, body),
  // [v094] 承認は編集セッションのtokenに依存しない。承認者自身のID+パスワードを送る(MCと統一)。
  approve: (ncId: number, operatorId: number, password: string) =>
    api.post<{ nc_id: number; message: string; version: string }>(
      `/nc/${ncId}/approve`, { operator_id: operatorId, password }
    ),
  // [仮登録確定] MC側mcApi.finalizeと同方式。新規登録(仮登録)の初回確定にも、
  // 通常編集の終了確認にも使う。
  revert: (ncId: number, token: string) =>
    api.patch(`/nc/${ncId}/revert`, {}, { headers: { Authorization: `Bearer ${token}` } }),
  finalize: (ncId: number, changeType: string, changeDetail: string | undefined, token: string) =>
    api.post(`/nc/${ncId}/finalize`, { change_type: changeType, change_detail: changeDetail ?? undefined },
      { headers: { Authorization: `Bearer ${token}` } }),
  // [仮登録破棄] 「作業完了（登録）」を経ずに新規登録画面を離脱した際、
  // 未確定の登録を破棄しK_idを解放する。
  abandonProvisional: (ncId: number, token: string) =>
    api.delete(`/nc/${ncId}/abandon-provisional`, { headers: { Authorization: `Bearer ${token}` } }),
  // 加工リスト(NcTool、MC側ツーリングと同等)
  getTooling:  (ncId: number) => api.get<NcTool[]>(`/nc/${ncId}/tooling`),
  saveTooling: (ncId: number, items: any[], token: string) =>
    api.put(`/nc/${ncId}/tooling`, { items }, { headers: { Authorization: `Bearer ${token}` } }),
  // [v101] 共通部品(MC側 mcApi.commonGroup/searchCommonParts/registerCommonPart/unregisterCommonPartと同構造)
  commonGroup: (machiningId: number) => api.get<NcCommonGroupItem[]>(`/nc/common-group/${machiningId}`),
  searchCommonParts: (params: {
    drawing_no?: string; name?: string; main_model?: string; client_id?: number;
    part_id?: string; nc_id?: number; machining_id?: number; page?: number; limit?: number;
  }) => api.get<{ total: number; page: number; limit: number; data: NcCommonSearchResult[] }>(
    '/nc/common-parts/search', { params: {
      drawing_no: params.drawing_no, name: params.name, main_model: params.main_model,
      client_id: params.client_id, part_id: params.part_id, nc_id: params.nc_id,
      machining_id: params.machining_id, page: params.page ?? 1, limit: params.limit ?? 50,
    }}
  ),
  registerCommonPart: (body: { target_part_id: number; source_machining_id: number; note?: string }, token: string) =>
    api.post<{ ncProgramId: number; machiningId: number; targetPartId: number; version: string; commonPartCode: string }>(
      '/nc/common-parts/register', body, { headers: { Authorization: `Bearer ${token}` } }
    ),
  unregisterCommonPart: (ncProgramId: number, token: string) =>
    api.delete<{ message: string; ncProgramId: number }>(
      `/nc/common-parts/${ncProgramId}`, { headers: { Authorization: `Bearer ${token}` } }
    ),
};

export type UserInfo = {
  id: number;
  name: string;
  role: "OPERATOR" | "ADMIN";
  avatarPath: string | null;
  isActive: boolean;
  canApprove: boolean;
  // 担当者の所属システム。作業記録の担当者リストを MC/NC で絞り込むために使う
  systemType?: "NC" | "MC" | "BOTH";
};

export type WorkSessionResponse = {
  access_token: string;
  session_type: string;
  operator: { id: number; name: string; role: string };
  expires_at: string;
};

export const usersApi = {
  // [v094] approverOnly=true で承認資格(canApprove=true)を持つユーザのみに絞る。
  // includeInactive=true で無効ユーザも含めて返す(作業記録画面の過去選択表示用)。
  list: (system?: "NC" | "MC", approverOnly?: boolean, includeInactive?: boolean) =>
    api.get<UserInfo[]>("/users", {
      params: {
        ...(system ? { system } : {}),
        ...(approverOnly ? { approver: "true" } : {}),
        ...(includeInactive ? { includeInactive: "true" } : {}),
      },
    }),
};

export const authApi = {
  createWorkSession: (body: {
    operator_id: number;
    password: string;
    session_type: string;
    nc_program_id?: number;
    mc_program_id?: number;
  }) => api.post<WorkSessionResponse>("/auth/work-session", body),

  endWorkSession: (token: string) =>
    api.delete("/auth/work-session", {
      headers: { Authorization: `Bearer ${token}` },
    }),
};
export type Machine = {
  id: number;
  machineCode: string;
  machineName: string;
  isActive: boolean;
  sortOrder: number;
  // プログラムファイル形式マスタ設定: false=単体ファイル, true=フォルダ単位(メインPG+サブPG)
  pgIsFolder?: boolean;
  // 機械種別: MC=マシニング / NC=旋盤 / BOTH=複合加工機
  systemType?: "MC" | "NC" | "BOTH";
};

export const machinesApi = {
  // includeInactive=true で無効(廃止)機械も含めて返す(作業記録画面の過去選択表示用。
  // usersApi.listのincludeInactiveと同一パターン)。
  list: (system?: "NC" | "MC", includeInactive?: boolean) =>
    api.get<Machine[]>("/machines", {
      params: {
        ...(system ? { system } : {}),
        ...(includeInactive ? { includeInactive: "true" } : {}),
      },
    }),
};

export type WorkRecord = {
  id: number;
  work_date: string;
  operator_name: string | null;
  machine_code: string | null;
  setup_time: number | null;       // 分
  machining_time: number | null;   // 分
  cycle_time_sec: number | null;   // 秒
  quantity: number | null;
  interruption_time_min: number | null;
  work_type: string | null;
  note: string | null;
  created_at: string;
  setup_sheet_printed_at: string | null;
  setup_sheet_issued_by: string | null;
  setup_operator_ids: number[] | null;
  production_operator_ids: number[] | null;
};
 
export type CreateWorkRecordBody = {
  setup_time_min?: number;
  machining_time_min?: number;
  cycle_time_sec?: number;
  quantity?: number;
  interruption_time_min?: number;
  work_type?: string;
  note?: string;
  machine_id?: number;
  setup_operator_ids?: number[];
  production_operator_ids?: number[];
  setup_sheet_log_id?: number;
};

export type UpdateWorkRecordBody = {
  setup_time_min?: number;
  machining_time_min?: number;
  cycle_time_sec?: number;
  quantity?: number;
  interruption_time_min?: number;
  work_type?: string;
  note?: string;
  machine_id?: number;
  setup_operator_ids?: number[];
  production_operator_ids?: number[];
};

export const workRecordsApi = {
  list:   (ncId: number) => api.get<WorkRecord[]>(`/nc/${ncId}/work-records`),
  create: (ncId: number, body: CreateWorkRecordBody, token?: string) =>
    api.post<{ id: number; message: string }>(`/nc/${ncId}/work-records`, body,
      token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  update: (ncId: number, recordId: number, body: UpdateWorkRecordBody, token?: string) =>
    api.put<{ id: number; message: string }>(`/nc/${ncId}/work-records/${recordId}`, body,
      token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  delete: (ncId: number, recordId: number) =>
    api.delete(`/nc/${ncId}/work-records/${recordId}`),
};

// ── ファイル管理 ────────────────────────────────────────────────
export type NcFile = {
  id: number;
  file_type: 'PHOTO' | 'DRAWING' | 'PROGRAM' | 'OTHER';
  original_name: string;
  stored_name: string;
  mime_type: string;
  file_size: number;
  file_path: string;
  thumbnail_path: string | null;
  uploaded_by: string | null;
  uploaded_at: string;
};

export const filesApi = {
  /** FIL-01: ファイル一覧 */
  list: (ncId: number) =>
    api.get<NcFile[]>(`/nc/${ncId}/files`),

  /** FIL-02: アップロード（multipart/form-data） */
  upload: (ncId: number, file: File, token: string) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('nc_program_id', String(ncId));
    return api.post<{ id: number; message: string; stored_name: string }>(
      '/files/upload',
      fd,
      { headers: { Authorization: `Bearer ${token}` } },
    );
  },

  /** FIL-04: ファイル削除 */
  delete: (fileId: number, token: string) =>
    api.delete(`/files/${fileId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
};

export type UpdateNcBody = {
  machine_id?: number;
  machining_time?: number;
  folder_name?: string;
  file_name?: string;
  version?: string;
  clamp_note?: string;
  // [v101] 掴代(専用フィールド)
  clamp_allowance?: string;
  // [v096] MC側UpdateMcBodyとの機能パリティのため追加。
  creator_id?: number | null;
  sheet_created_at?: string | null;
};

// ── 段取シート ──────────────────────────────────────────────────
export type PrintData = {
  id:           number;
  processL:     number;
  version:      string;
  status:       Status;
  folderName:   string;
  fileName:     string;
  oNumber:      string | null;
  machiningTime: number | null;
  // 旧ACC_Lathe.Ts(秒)。APIのprint-dataは返却済みだが型に無かった
  setupTimeRef: number | null;
  clampNote:    string | null;
  // [v101] 掴代(専用フィールド)
  clampAllowance: string | null;
  part: {
    partId:     string;
    drawingNo:  string;
    name:       string;
    clientName: string | null;
  };
  machine: { machineCode: string; machineName: string } | null;
  registrar: { name: string } | null;
  approver:  { name: string } | null;
  tools:     NcTool[];
};

export type PrintOptions = {
  include_tools?:    boolean;
  include_clamp?:    boolean;
  include_drawings?: boolean;
};

export const printApi = {
  getData: (ncId: number) =>
    api.get<PrintData>(`/nc/${ncId}/print-data`),
};

// ── 管理者: ユーザ管理 ────────────────────────────────────────
export type AdminUserInfo = {
  id: number;
  employeeCode: string;
  name: string;
  nameKana: string | null;
  role: 'VIEWER' | 'OPERATOR' | 'ADMIN' | 'TRAINEE';
  isActive: boolean;
  systemType: 'NC' | 'MC' | 'BOTH';
  canApprove: boolean;
  createdAt: string;
};

export type CreateAdminUserBody = {
  // 省略時はシステム区分に応じてサーバー側で自動採番(MC001～ / NC001～ / MN001～)
  employee_code?: string;
  system_type?: 'NC' | 'MC' | 'BOTH';
  name: string;
  name_kana?: string;
  password: string;
  role?: 'VIEWER' | 'OPERATOR' | 'ADMIN' | 'TRAINEE';
  can_approve?: boolean;
};

export type UpdateAdminUserBody = {
  name?: string;
  name_kana?: string;
  role?: 'VIEWER' | 'OPERATOR' | 'ADMIN' | 'TRAINEE';
  is_active?: boolean;
  system_type?: 'NC' | 'MC' | 'BOTH';
  can_approve?: boolean;
};

export const adminUsersApi = {
  list:          (token: string)                                       => api.get<AdminUserInfo[]>('/admin/users', { headers: { Authorization: `Bearer ${token}` } }),
  create:        (body: CreateAdminUserBody, token: string)            => api.post<AdminUserInfo>('/admin/users', body, { headers: { Authorization: `Bearer ${token}` } }),
  update:        (id: number, body: UpdateAdminUserBody, token: string) => api.put<AdminUserInfo>(`/admin/users/${id}`, body, { headers: { Authorization: `Bearer ${token}` } }),
  resetPassword: (id: number, password: string, token: string)        => api.put(`/admin/users/${id}/password`, { password }, { headers: { Authorization: `Bearer ${token}` } }),
  deactivate:    (id: number, token: string)                          => api.delete(`/admin/users/${id}`, { headers: { Authorization: `Bearer ${token}` } }),
};

// ── 管理者: ログイン ──────────────────────────────────────────────
export type AdminLoginResponse = {
  access_token: string;
  user: { id: number; name: string; role: string };
};

export const adminAuthApi = {
  login: (employeeCode: string, password: string) =>
    api.post<AdminLoginResponse>('/auth/login', {
      employee_code: employeeCode,
      password,
    }),
};

// ── NC-07: PGファイルダウンロード ──────────────────────────────
export const downloadApi = {
  pgFile: (ncId: number, token: string): Promise<void> => {
    return fetch(`/api/nc/${ncId}/download`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(async res => {
      if (!res.ok) throw new Error('ダウンロード失敗');
      const disposition = res.headers.get('Content-Disposition') ?? '';
      const match = disposition.match(/filename[^;=\n]*=(['"]*)(.*?)\1/);
      const fileName = match ? decodeURIComponent(match[2]) : `nc_${ncId}.nc`;
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    });
  },
};

// ── 管理者: 会社設定・ストレージ設定 ────────────────────────
export type CompanySetting = {
  companyName: string | null;
  logoPath:    string | null;
  uploadBasePath: string | null;
  trademarkMark: string | null;
  showTrademark: boolean;
};

export const adminPrinterApi = {
  list:   (token: string) =>
    api.get<{ printers: string[] }>('/admin/printers', { headers: { Authorization: `Bearer ${token}` } }),
  get:    (token: string) =>
    api.get<{ printer_name: string | null }>('/admin/printer', { headers: { Authorization: `Bearer ${token}` } }),
  update: (printer_name: string, token: string) =>
    api.put('/admin/printer', { printer_name }, { headers: { Authorization: `Bearer ${token}` } }),
};

export const languageApi = {
  getConfig: () => api.get<{
    default_language: "ja" | "vi";
    custom_dictionaries: { ja: Record<string, unknown> | null; vi: Record<string, unknown> | null };
  }>('/language/config'),
  setDefault: (lang: "ja" | "vi", token: string) =>
    api.put('/language/default', { lang }, { headers: { Authorization: `Bearer ${token}` } }),
  setDictionary: (lang: "ja" | "vi", dictionary: Record<string, unknown>, token: string) =>
    api.put('/language/dictionary', { lang, dictionary }, { headers: { Authorization: `Bearer ${token}` } }),
};

export const adminSettingsApi = {
  getCompany:    (token: string) =>
    api.get<CompanySetting>('/admin/company', { headers: { Authorization: `Bearer ${token}` } }),
  updateCompany: (body: { company_name?: string; logo_path?: string; trademark_mark?: string; show_trademark?: boolean }, token: string) =>
    api.put('/admin/company', body, { headers: { Authorization: `Bearer ${token}` } }),
  getStorage:    (token: string) =>
    api.get<{ uploadBasePath: string | null }>('/admin/storage', { headers: { Authorization: `Bearer ${token}` } }),
  updateStorage: (uploadBasePath: string, token: string) =>
    api.put('/admin/storage', { upload_base_path: uploadBasePath }, { headers: { Authorization: `Bearer ${token}` } }),
};
// ── 操作ログ ────────────────────────────────────────────────────
export type OperationLog = {
  id:          number;
  action_type: string;
  user_name:   string | null;
  session_id:  string | null;
  metadata:    Record<string, unknown> | null;
  created_at:  string;
};

export type AdminLog = OperationLog & {
  employee_code: string | null;
  nc_id:         number | null;
  drawing_no:    string | null;
  part_name:     string | null;
  file_name:     string | null;
};

export const operationLogsApi = {
  listByNc: (ncId: number) =>
    api.get<OperationLog[]>(`/nc/${ncId}/operation-logs`),
};

export const adminLogsApi = {
  list: (params: {
    action_type?: string;
    user_id?: number;
    nc_id?: number;
    date_from?: string;
    date_to?: string;
    page?: number;
    limit?: number;
  }) => api.get<{ total: number; page: number; limit: number; data: AdminLog[] }>(
    '/admin/logs', { params }
  ),
};

// ══════════════════════════════════════════════════════════════
// MC システム 型定義・API
// ══════════════════════════════════════════════════════════════

export type McStatus = 'NEW' | 'PENDING_APPROVAL' | 'APPROVED' | 'CHANGING';

export type McSearchResult = {
  mc_id:            number;
  legacy_mcid:      number | null;
  machining_id:     number;
  drawing_no:       string;
  part_name:        string;
  client_name:      string | null;
  machine_code:     string | null;
  machine_name:     string | null;
  version:          string;
  status:           McStatus;
  o_number:         string | null;
  cycle_time_sec:   number | null;
  common_part_code: string | null;
  mc_process_no:    number | null;
};

export type McTooling = {
  id:              number;
  sortOrder:       number;
  toolNo:          string | null;
  tNo:             string | null;
  toolName:        string | null;
  diameter:        string | null;
  lengthOffsetNo:  string | null;
  diaOffsetNo:     string | null;
  dValueContent:   string | null;
  subPgNo:         string | null;
  toolType:        string | null;
  note:            string | null;
  rawProgramLine:  string | null;
};

export type McWorkOffset = {
  id:         number;
  gCode:      string;
  xOffset:    string | null;
  yOffset:    string | null;
  zOffset:    string | null;
  aOffset:    string | null;
  rOffset:    string | null;
  note:       string | null;
};

export type McIndexProgram = {
  id:        number;
  sortOrder: number;
  axis0:     string | null;
  axis1:     string | null;
  axis2:     string | null;
  note:      string | null;
};

export type McCommonSearchResult = {
  mcProgramId:    number;
  machiningId:    number;
  legacyMcid:     number | null;
  partId:         string | null;
  drawingNo:      string;
  name:           string;
  mainModel:      string | null;
  clientName:     string | null;
  version:        string;
  status:         McStatus;
  commonPartCode: string | null;
  groupCount:     number;
};

export type McCommonGroupItem = {
  id:           number;
  legacyMcid:   number | null;
  machiningId:  number;
  version:      string;
  status:       McStatus;
  part: { drawingNo: string; name: string; clientName: string | null; partId: string | null };
};

export type McDetail = {
  id:             number;
  partId:         number;
  machiningId:    number;
  status:         McStatus;
  version:        string;
  oNumber:        string | null;
  clampNote:      string | null;
  cycleTimeSec:   number | null;
  machiningQty:   number | null;
  commonPartCode: string | null;
  note:           string | null;
  legacyMcid:     number | null;
  mcProcessNo:    number | null;
  registeredAt:   string;
  approvedAt:     string | null;
  rc:             number;
  hasIndexProgram: boolean;
  hasWorkOffset:   boolean;
  pgIsFolder:     boolean;
  pgFolderName:   string | null;
  pgCreatedBy:    number | null;
  pgUpdatedAt:    string | null;
  fileName:       string | null;
  folder1:        string | null;
  folder2:        string | null;
  part:    { drawingNo: string; name: string; clientName: string | null; partId: string | null; mainModel: string | null };
  machine: { machineCode: string; machineName: string } | null;
  registrar: { name: string } | null;
  approver:  { name: string } | null;
  pgCreator: { name: string } | null;
  creatorId:      number | null;
  sheetCreatedAt: string | null;
  creator:        { name: string } | null;
  tooling:      McTooling[];
  workOffsets:  McWorkOffset[];
  indexPrograms: McIndexProgram[];
  files:        McFile[];
  processes:    McProcessItem[];
  commonGroup:  McCommonGroupItem[];
  /** 正規化後の machining ネスト（平坦化フィールドのソース）*/
  machining?: {
    version: string;
    machine: { machineCode: string; machineName: string } | null;
    oNumber: string | null;
    clampNote: string | null;
    cycleTimeSec: number | null;
    mcProcessNo: number | null;
    fileName: string | null;
    folder1: string | null;
    folder2: string | null;
    hasIndexProgram: boolean;
    hasWorkOffset: boolean;
    rc: number;
    pgIsFolder: boolean;
    pgFolderName: string | null;
    pgCreatedBy: number | null;
    pgUpdatedAt: string | null;
    creatorId: number | null;
    sheetCreatedAt: string | null;
    commonPartCode: string | null;
    pgCreator: { id: number; name: string } | null;
    creator:   { id: number; name: string } | null;
  } | null;
};

export type McProcessItem = {
  id:           number;
  legacyMcid:   number | null;
  machiningId:  number;
  mcProcessNo:  number | null;
  version:      string;
  status:       McStatus;
  machine:      { machineCode: string } | null;
};

export type McFile = {
  id:            number;
  file_type:     'PHOTO' | 'DRAWING' | 'PROGRAM' | 'OTHER';
  pg_role:       string | null;
  sort_order:    number;
  original_name: string;
  stored_name:   string;
  mime_type:     string;
  file_size:     number;
  file_path:     string;
  thumbnail_path: string | null;
  uploaded_by:   string | null;
  uploaded_at:   string;
};

export type McWorkRecord = {
  id:               number;
  work_date:        string;
  work_type:        string | null;
  operator_name:    string | null;
  machine_code:     string | null;
  machine_id:       number | null;
  setup_time_min:   number | null;
  machining_time_min: number | null;
  cycle_time_sec:   number | null;
  quantity:         number | null;
  setup_work_count: number | null;
  started_at:       string | null;
  checked_at:       string | null;
  finished_at:      string | null;
  interrupt_setup_min: number | null;
  interrupt_work_min:  number | null;
  note:             string | null;
  created_at:       string;
  setup_sheet_printed_at: string | null;
  setup_sheet_issued_by:  string | null;
  setup_operator_ids:      number[] | null;
  production_operator_ids: number[] | null;
  prg_man:      string | null;
  prg_time_min: number | null;
  prg_plas:     string | null;
  cycle_pcs?:         number | null;
  check_operator_id?: number | null;
  total_time_min?:    number | null;
};

export type McChangeHistory = {
  id:            number;
  changed_at:    string;
  change_type:   string;
  operator_name: string | null;
  ver_before:    string | null;
  ver_after:     string | null;
  change_detail: string | null;
};

export type McSetupSheetLog = {
  id:             number;
  printed_at:     string;
  version:        string | null;
  operator_name:  string | null;
  work_collected: boolean;
  is_reference:   boolean;
  sheet_type:     'NEW' | 'REPEAT' | null;
  quantity:       number | null;
  machine_id_log: number | null;
  purpose:        string | null;
  // 出力方式 DIRECT=直接印刷 / MANUAL=画面表示で手動印刷 / null=記録前
  print_method?:  string | null;
  // [v088] 「行方不明にする(mark as lost)」情報
  is_lost:        boolean;
  lost_reason:    string | null;
  lost_detail:    string | null;
  lost_at:        string | null;
  lost_by_name?:  string | null;
};

export type CreateMcWorkRecordBody = {
  setup_time_min?:     number;
  machining_time_min?: number;
  cycle_time_sec?:     number;
  quantity?:           number;
  setup_work_count?:   number;
  started_at?:         string;
  checked_at?:         string;
  finished_at?:        string;
  interrupt_setup_min?: number;
  interrupt_work_min?:  number;
  work_type?:          string;
  note?:               string;
  machine_id?:         number;
  setup_operator_ids?:      number[];
  production_operator_ids?: number[];
  prg_man?:      string;
  prg_time_min?: number;
  prg_plas?:     string;
  setup_sheet_log_id?: number;
  cycle_pcs?:         number;
  check_operator_id?: number;
  total_time_min?:    number;
};

export type McPrintOptions = {
  include_tooling?:        boolean;
  include_clamp?:          boolean;
  include_drawings?:       boolean;
  include_work_offsets?:   boolean;
  include_index_programs?: boolean;
};

export const mcApi = {
  // [No.76] プログラムファイル形式(単体/フォルダ)の切替
  switchPgType: (mcId: number, pgIsFolder: boolean, token: string) =>
    api.patch(`/mc/${mcId}/pg-type`, { pg_is_folder: pgIsFolder }, { headers: { Authorization: `Bearer ${token}` } }),
  search: (key: string, q: string, params?: { client_name?: string; machine_id?: number; machine_code?: string }) =>
    api.get<{ total: number; rows: McSearchResult[] }>('/mc/search', {
      params: { key, q, limit: 100, ...params },
    }),
  // [v098] 部品マスタ直接検索（新規登録用）。MC情報の有無に関わらず全部品が対象。
  searchParts:  (key: string, q: string) =>
    api.get<{ total: number; rows: { id: number; part_id: string; drawing_no: string; name: string; client_name: string | null }[] }>(
      '/mc/parts-search', { params: { key, q, limit: 100 } }
    ),
  recent:       () => api.get<any[]>('/mc/recent'),
  findOne:      (mcId: number) => api.get<McDetail>(`/mc/${mcId}`),
  commonGroup:  (machiningId: number) => api.get<McCommonGroupItem[]>(`/mc/common-group/${machiningId}`),
  searchCommonParts: (params: {
    drawing_no?: string; name?: string; main_model?: string; client_id?: number;
    part_id?: string; mc_id?: number; machining_id?: number; page?: number; limit?: number;
  }) => api.get<{ total: number; page: number; limit: number; data: McCommonSearchResult[] }>(
    '/mc/common-parts/search', { params: {
      drawing_no: params.drawing_no, name: params.name, main_model: params.main_model,
      client_id: params.client_id, part_id: params.part_id, mc_id: params.mc_id,
      machining_id: params.machining_id, page: params.page ?? 1, limit: params.limit ?? 50,
    }}
  ),
  registerCommonPart: (body: { target_part_id: number; source_machining_id: number; note?: string }, token: string) =>
    api.post<{ mcProgramId: number; machiningId: number; targetPartId: number; version: string; commonPartCode: string }>(
      '/mc/common-parts/register', body, { headers: { Authorization: `Bearer ${token}` } }
    ),
  unregisterCommonPart: (mcProgramId: number, token: string) =>
    api.delete<{ message: string; mcProgramId: number }>(
      `/mc/common-parts/${mcProgramId}`, { headers: { Authorization: `Bearer ${token}` } }
    ),
  create:       (body: any, token: string) =>
    api.post<{ mc_id: number; message: string }>('/mc', body, { headers: { Authorization: `Bearer ${token}` } }),
  // [v094] 承認は編集セッションのtokenに依存しない。承認者自身のID+パスワードを送る。
  approve:      (mcId: number, operatorId: number, password: string) =>
    api.post<{ mc_id: number; message: string; version: string }>(
      `/mc/${mcId}/approve`, { operator_id: operatorId, password }
    ),
  update:       (mcId: number, body: any, token: string) =>
    api.put<{ mc_id: number; message: string }>(`/mc/${mcId}`, body, { headers: { Authorization: `Bearer ${token}` } }),
  getTooling:   (mcId: number) => api.get<McTooling[]>(`/mc/${mcId}/tooling`),
  saveTooling:  (mcId: number, items: any[], token: string) =>
    api.put(`/mc/${mcId}/tooling`, { items }, { headers: { Authorization: `Bearer ${token}` } }),
  parseTooling: (mcId: number, text: string, token: string) =>
    api.post<{ count: number; items: any[] }>(`/mc/${mcId}/tooling/parse`, { text }, { headers: { Authorization: `Bearer ${token}` } }),
  getWorkOffsets:   (mcId: number) => api.get<McWorkOffset[]>(`/mc/${mcId}/work-offsets`),
  saveWorkOffsets:  (mcId: number, items: any[], token: string) =>
    api.put(`/mc/${mcId}/work-offsets`, { items }, { headers: { Authorization: `Bearer ${token}` } }),
  getIndexPrograms:  (mcId: number) => api.get<McIndexProgram[]>(`/mc/${mcId}/index-programs`),
  saveIndexPrograms: (mcId: number, items: any[], token: string) =>
    api.put(`/mc/${mcId}/index-programs`, { items }, { headers: { Authorization: `Bearer ${token}` } }),
  workRecords:   (mcId: number) => api.get<McWorkRecord[]>(`/mc/${mcId}/work-records`),
  createWorkRecord: (mcId: number, body: CreateMcWorkRecordBody, token: string) =>
    api.post<{ id: number; message: string }>(`/mc/${mcId}/work-records`, body, { headers: { Authorization: `Bearer ${token}` } }),
  updateWorkRecord: (mcId: number, recordId: number, body: Record<string, unknown>, token: string) =>
    api.put<{ id: number; message: string }>(`/mc/${mcId}/work-records/${recordId}`, body, { headers: { Authorization: `Bearer ${token}` } }),
  changeHistory:   (mcId: number) => api.get<McChangeHistory[]>(`/mc/${mcId}/change-history`),
  setupSheetLogs:  (mcId: number) => api.get<McSetupSheetLog[]>(`/mc/${mcId}/setup-sheet-logs`),
  listFiles:       (mcId: number) => api.get<McFile[]>(`/mc/${mcId}/files`),
  getPrintData:    (mcId: number) => api.get<McDetail>(`/mc/${mcId}/print-data`),
  getPgFile:       (mcId: number) => api.get<{ content: string; encoding: string; originalName: string; fileCount: number }>(`/mc/${mcId}/pg-file`),
  timecards:       (machineId: number, workDate: string) =>
    api.get<any[]>('/mc/timecards', { params: { machine_id: machineId, work_date: workDate } }),
  timecardsByDate: (workDate: string) =>
    api.get<any[]>('/mc/timecards/all', { params: { work_date: workDate } }),
  timecardHolidays: (from: string, to: string) =>
    api.get<string[]>('/mc/timecards/holidays', { params: { from, to } }),
  createTimecard:  (body: any, token: string) =>
    api.post('/mc/timecards', body, { headers: { Authorization: `Bearer ${token}` } }),
  deleteTimecard:  (id: number, token: string) =>
    api.delete(`/mc/timecards/${id}`, { headers: { Authorization: `Bearer ${token}` } }),
  updateTimecard:  (id: number, body: { start_time: string; end_time: string; note?: string }, token: string) =>
    api.put(`/mc/timecards/${id}`, body, { headers: { Authorization: `Bearer ${token}` } }),
  initTimecards:   (workDate: string, token: string) =>
    api.post('/mc/timecards/init', { work_date: workDate }, { headers: { Authorization: `Bearer ${token}` } }),
  // [No.93] 新規登録を間違えたMCの削除(管理者のみ・承認歴/作業記録が無いMC)
  deleteMistaken: (mcId: number, token: string) =>
    api.delete(`/mc/${mcId}`, { headers: { Authorization: `Bearer ${token}` } }),
  revert: (mcId: number, token: string) =>
    api.patch(`/mc/${mcId}/revert`, {}, { headers: { Authorization: `Bearer ${token}` } }),
  finalize: (mcId: number, changeType: string, changeDetail: string | undefined, token: string) =>
    api.post(`/mc/${mcId}/finalize`, { change_type: changeType, change_detail: changeDetail ?? undefined },
      { headers: { Authorization: `Bearer ${token}` } }),
  collectSetupSheet: (mcId: number, logId: number, token: string) =>
    api.put(`/mc/${mcId}/setup-sheet-logs/${logId}/collect`, {}, { headers: { Authorization: `Bearer ${token}` } }),
};

export const mcFilesApi = {
  // ★旧式ブラウザ直接アップロード(upload)は削除済み。呼び出し元が存在しない死んだ関数だった。
  //   PHOTO/DRAWING/PROGRAMのアップロード・差し替えはすべてUploadAgent経由
  //   (upload-ticket発行 → upload-by-ticket、差し替えはissueUploadTicket({replaceFileId})経由)に統一済み。
  //   replace(fetch直書き版)も呼び出し元ゼロの死んだ関数だったため削除済み。
  delete: (mcId: number, fileId: number, token: string) =>
    api.delete(`/mc/${mcId}/files/${fileId}`, { headers: { Authorization: `Bearer ${token}` } }),
};


// ── クランプマスタ ──────────────────────────────────────
export const clampMasterApi = {
  getAll: () => api.get('/mc/clamp-master'),
  getCategory: (cat: string) => api.get(`/admin/clamp-master/${cat}`, {
    headers: { Authorization: `Bearer ${sessionStorage.getItem('admin_token') ?? ''}` }
  }),
  create: (cat: string, data: any) => api.post(`/admin/clamp-master/${cat}`, data, {
    headers: { Authorization: `Bearer ${sessionStorage.getItem('admin_token') ?? ''}` }
  }),
  update: (cat: string, id: number, data: any) => api.put(`/admin/clamp-master/${cat}/${id}`, data, {
    headers: { Authorization: `Bearer ${sessionStorage.getItem('admin_token') ?? ''}` }
  }),
  remove: (cat: string, id: number) => api.delete(`/admin/clamp-master/${cat}/${id}`, {
    headers: { Authorization: `Bearer ${sessionStorage.getItem('admin_token') ?? ''}` }
  }),
};


// ── NAMA-TUME(生爪・治具) 旧ACCESS NAMA-TUME.mdb の移植 ─────────────
export type JawKind = "NT" | "J";
export type JawListResponse = {
  kind: JawKind;
  sets: [number, string | null, number | null, string][];                              // [NT_ID, CHUCK, ADDRESS, 状態]
  steps: [number, number | null, number | null, number | null, number, string][];      // [JAW_ID, NT_ID, DIA, DEPTH, IO, REMARKS]
  uses: [number | null, number, number | null][];                                      // [NT_ID, K_ID, JAW_ID]
  maxJawId: number;
};
export type JawMcInfo = {
  mc_id: number; drawing_no: string | null; part_name: string | null;
  process_no: number | null; machine_code: string | null; machine_name: string | null;
};
export type JawByK = {
  kind: JawKind; no: number; chuck: string | null; address: number | null; status: string;
  jaw_id: number | null; dia: number | null; depth: number | null; io: boolean | null; remarks: string | null;
};
export type JawSaveRow = { jawId: number | null; del?: boolean; dia: number | null; depth: number | null; io: boolean; remarks: string; uses?: number[] };
export type JawSaveBody = { no?: number; chuck: string; address: number | null; status: string; rows: JawSaveRow[]; juses?: number[] };
const bearer = (token?: string | null) => (token ? { headers: { Authorization: `Bearer ${token}` } } : {});
export const jawsApi = {
  list:          (kind: JawKind) => api.get<JawListResponse>(`/jaws/${kind}`),
  machiningInfo: (kIds: number[]) => api.get<Record<number, JawMcInfo>>("/jaws/machining-info", { params: { k: kIds.join(",") } }),
  byK:           (k: number) => api.get<JawByK[]>(`/jaws/by-k/${k}`),
  setForK:       (k: number, items: { kind: JawKind; no: number; jaw_id: number | null }[], token?: string | null) =>
    api.put<{ k_id: number; count: number; nt: string[] }>(`/jaws/by-k/${k}`, { items }, bearer(token)),
  create:        (kind: JawKind, body: JawSaveBody, token?: string | null) => api.post<{ message: string }>(`/jaws/${kind}`, body, bearer(token)),
  update:        (kind: JawKind, no: number, body: JawSaveBody, token?: string | null) => api.put<{ message: string }>(`/jaws/${kind}/${no}`, body, bearer(token)),
  setStatus:     (kind: JawKind, no: number, body: { status: string; reason?: string; note?: string }, token?: string | null) =>
    api.post(`/jaws/${kind}/${no}/status`, body, bearer(token)),
};
