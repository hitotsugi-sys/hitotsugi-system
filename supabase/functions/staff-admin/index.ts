// =====================================================================
// staff-admin — ひとつぎ スタッフのログイン管理用 Supabase Edge Function
//
// できること（管理者だけ）:
//   reset_pin        … 他スタッフのログイン用PIN再設定（Authパスワード更新）
//   reset_register_pin … レジ用（register）アカウントのPIN再設定
//   create_staff     … 新規スタッフのログイン作成（Auth + staff_profiles + staff_stores）
//   retire_staff     … 退職時のログイン停止（Auth ban + staff_profiles.is_active=false）
//   reactivate_staff … 復帰（Auth unban + is_active=true）
//   update_role      … 役割変更（staff ⇄ store_admin。画面の「システム権限」と
//                      サーバー側 role をずらさないための同期用）
//
// 前提（既存の職員認証方式そのまま）:
//   職員メール = staff-<スタッフ表ID>@hitotsugi.local
//   Authパスワード = "hitotsugi-" + 4桁PIN（導出形。接頭辞は秘密ではない）
//   staff_profiles(id=Auth UID, legacy_staff_id=スタッフ表ID, login_name,
//                  display_name, role: hq/store_admin/staff/register, is_active)
//   staff_stores(staff_id, store_id, store_role) / stores(code='store1' 等)
//   operation_logs(store_id, actor_id, action, target, detail)
//
// 安全側の設計判断:
//   - 呼び出し元は Authorization のJWTを Auth API で検証し、
//     staff_profiles で role が hq / store_admin かつ is_active の場合だけ許可。
//     リクエスト本文の「自分は管理者」的な申告は一切信用しない。
//   - service role キーは Supabase が自動で入れる環境変数からのみ読む。
//     コード・画面・Git にキーを書かない。PINもログ・応答・操作ログに残さない。
//   - store_admin は所属店舗のスタッフだけ操作できる（hq は全店舗）。
//     対象に所属店舗の登録が無い場合は、店舗が特定できないため止める。
//   - store_admin は「他の管理者（store_admin / hq）」のPIN再設定・停止・復帰は
//     できない（なりすまし・締め出し防止）。自分のPIN再設定はできる。
//     hq は他の管理者も操作できる。ただし自分自身のログイン停止は誰もできない
//     （管理者が全員入れなくなる事故防止。退職する管理者は別の管理者が止める）。
//   - レジ用（register）はPIN再設定（reset_register_pin）だけ扱う。
//     停止・復帰・役割変更は扱わない。対象はログイン用メール
//     user@hitotsugi.local のAuthアカウント（無ければ login_name='USER'）で特定し、
//     role='register' であることと、呼び出し元管理者と所属店舗が
//     重なること（hq は全店舗）を確認してから変更する。
//   - create_staff で作れる役割は staff / store_admin のみ（hq / register は不可）。
//     store_admin が自店舗の store_admin を作ることは許可するが、操作ログに残る。
//   - 停止は ban（約100年）+ is_active=false、復帰で戻せる（データは消さない）。
//     作成途中で失敗したら、作りかけ（Auth・プロフィール・所属）を
//     逆順に巻き戻して、同じスタッフIDで再試行できる状態に戻す。
//     巻き戻しも失敗した場合は ban + is_active=false で使えなくしたうえで、
//     同じIDでの再試行（create_staff）で不足分を補って復旧できる形にする
//     （所属が無い不完全なアカウントだけを復旧対象とし、退職済み
//       （所属あり・停止中）は復旧扱いせず衝突として返す）。
//   - ban は「新しいログイン・セッション更新」を止める。発行済みアクセストークンは
//     有効期限まで残りうるが、is_active=false によりDB側（RLSの役割判定）は
//     即座に止まる。PIN再設定は対象の既存セッションを失効させる。
//
// デプロイ: ダッシュボードで関数名 staff-admin を作り、このファイル全文を貼る。
//           Verify JWT は ON のまま（この関数内でも改めて検証する二重チェック）。
//           環境変数の追加設定は不要（SUPABASE_URL 等は自動で入る）。
//           手順の詳細は「スタッフ管理EdgeFunction手順書.md」。
//
// 外部importなし（fetchで Auth Admin API / PostgREST を直接呼ぶ）ため、
// ダッシュボードへの貼り付け1ファイルで完結し、ローカルでもモック検証できる。
// =====================================================================

type Role = "hq" | "store_admin" | "staff" | "register";

interface Profile {
  id: string;
  login_name: string;
  display_name: string;
  role: Role;
  is_active: boolean;
  legacy_staff_id: string | null;
}

interface StaffStore {
  staff_id: string;
  store_id: string;
  store_role: string;
}

interface Store {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
}

// DB/Auth へのアクセスはこのインターフェース越しに行う（検証時にモックへ差し替える）
interface Deps {
  // JWTを検証して呼び出し元ユーザーを返す。無効なら null
  getCallerUser(jwt: string): Promise<{ id: string; email: string | null } | null>;
  getProfileById(id: string): Promise<Profile | null>;
  getProfileByLegacyId(legacyStaffId: string): Promise<Profile | null>;
  getProfileByLoginName(loginName: string): Promise<Profile | null>;
  getStoreByCode(code: string): Promise<Store | null>;
  getStaffStores(staffProfileId: string): Promise<StaffStore[]>;
  // Auth Admin API。失敗時は { status, code } を持つ例外を投げる
  authCreateUser(email: string, password: string, displayName: string): Promise<{ id: string }>;
  authUpdateUser(
    id: string,
    attrs: { password?: string; ban_duration?: string },
  ): Promise<void>;
  insertProfile(row: Profile): Promise<void>;
  insertStaffStore(row: StaffStore): Promise<void>;
  updateProfile(
    id: string,
    patch: {
      is_active?: boolean; role?: Role; display_name?: string;
      login_name?: string; legacy_staff_id?: string;
    },
  ): Promise<void>;
  // 作成途中失敗の巻き戻し・復旧用（無い実装では ban による無効化へ落とす）
  deleteProfile?(id: string): Promise<void>;
  deleteStaffStore?(staffProfileId: string, storeId: string): Promise<void>;
  authDeleteUser?(id: string): Promise<void>;
  authFindUserByEmail?(email: string): Promise<{ id: string } | null>;
  updateStaffStoreRole(staffProfileId: string, storeId: string, storeRole: string): Promise<void>;
  insertLog(row: {
    store_id: string | null;
    actor_id: string;
    action: string;
    target: string;
    detail: Record<string, unknown>;
  }): Promise<void>;
}

class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const PIN_RE = /^\d{4}$/;
const LEGACY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const STORE_CODE_RE = /^[a-z0-9_-]{1,32}$/;
const BAN_FOREVER = "876000h"; // 約100年。復帰は ban_duration="none"
const REGISTER_EMAIL = "user@hitotsugi.local"; // レジ用ログイン用メール（auth-config.js と同じ）
const REGISTER_LOGIN_NAME = "USER"; // レジ用プロフィールの login_name（設計上の値）
const MAX_BODY_BYTES = 16 * 1024;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function errorResponse(err: ApiError): Response {
  return jsonResponse(err.status, {
    ok: false,
    error: { code: err.code, message: err.message },
  });
}

function pinPassword(pin: string): string {
  return "hitotsugi-" + pin;
}

// 上流（DB/Auth API）エラーの安全な要約。ステータスとエラーコードだけを返し、
// 本文・キー・PINは含めない（画面表示・操作ログ・サーバーログ共用）。
function upstreamInfo(e: unknown): { status: number | null; code: string; label: string } {
  const status = typeof (e as { status?: unknown })?.status === "number"
    ? (e as { status: number }).status : null;
  const rawCode = String((e as { code?: unknown })?.code || "");
  const code = /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode : "";
  const parts = [status ? "HTTP " + status : "", code].filter(Boolean);
  return { status, code, label: parts.length ? "：" + parts.join(" / ") : "" };
}

function staffEmail(legacyStaffId: string): string {
  return "staff-" + legacyStaffId + "@hitotsugi.local";
}

function requirePin(value: unknown): string {
  if (typeof value !== "string" || !PIN_RE.test(value)) {
    throw new ApiError(400, "invalid_pin", "PINは4桁の数字で入力してください。");
  }
  return value;
}

function requireLegacyId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !LEGACY_ID_RE.test(value) ||
    value.includes("..") ||
    value.toLowerCase() === "administrator"
  ) {
    throw new ApiError(400, "invalid_staff_id", "スタッフIDの形式が正しくありません。");
  }
  return value;
}

function requireDisplayName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError(400, "invalid_name", "氏名を入力してください。");
  }
  const name = value.trim();
  if (name.length < 1 || name.length > 50 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new ApiError(400, "invalid_name", "氏名は1〜50文字で入力してください。");
  }
  return name;
}

// 呼び出し元が管理者であることを確認する
async function requireAdmin(
  deps: Deps,
  req: Request,
): Promise<{ profile: Profile; storeIds: string[] }> {
  const auth = req.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) {
    throw new ApiError(401, "missing_token", "ログイン情報がありません。再度ログインしてください。");
  }
  const user = await deps.getCallerUser(m[1].trim());
  if (!user) {
    throw new ApiError(401, "invalid_token", "ログインの有効期限が切れています。再度ログインしてください。");
  }
  const profile = await deps.getProfileById(user.id);
  if (!profile) {
    throw new ApiError(403, "profile_not_found", "このアカウントには職員情報が登録されていません。");
  }
  if (!profile.is_active) {
    throw new ApiError(403, "inactive_caller", "このアカウントは停止されています。");
  }
  if (profile.role !== "hq" && profile.role !== "store_admin") {
    throw new ApiError(403, "not_admin", "この操作は管理者だけができます。");
  }
  const stores = await deps.getStaffStores(profile.id);
  return { profile, storeIds: stores.map((s) => s.store_id) };
}

// 対象プロフィールへの操作可否（役割・店舗の範囲）を確認し、対象の店舗IDを返す
async function authorizeTarget(
  deps: Deps,
  caller: { profile: Profile; storeIds: string[] },
  target: Profile,
  action: string,
): Promise<string | null> {
  if (target.role === "register" && action !== "reset_register_pin") {
    throw new ApiError(
      403,
      "register_not_managed",
      "レジ用アカウントの停止・役割変更はこの画面ではできません（PIN変更だけできます）。",
    );
  }
  const isSelf = target.id === caller.profile.id;
  if (action === "retire_staff" && isSelf) {
    throw new ApiError(
      403,
      "cannot_retire_self",
      "自分のログインは停止できません。別の管理者に依頼してください。",
    );
  }
  if (
    !isSelf &&
    caller.profile.role !== "hq" &&
    (target.role === "store_admin" || target.role === "hq")
  ) {
    throw new ApiError(
      403,
      "other_admin_forbidden",
      "他の管理者のログインは変更できません（本部権限が必要です）。",
    );
  }
  const targetStores = await deps.getStaffStores(target.id);
  const targetStoreIds = targetStores.map((s) => s.store_id);
  if (caller.profile.role === "hq") {
    return targetStoreIds[0] ?? caller.storeIds[0] ?? null;
  }
  if (targetStoreIds.length === 0) {
    throw new ApiError(
      403,
      "target_store_unknown",
      "対象スタッフの所属店舗が登録されていないため操作できません。所属登録を確認してください。",
    );
  }
  const shared = targetStoreIds.find((id) => caller.storeIds.includes(id));
  if (!shared) {
    throw new ApiError(403, "other_store_forbidden", "所属店舗が違うスタッフは操作できません。");
  }
  return shared;
}

async function resolveTarget(deps: Deps, body: Record<string, unknown>): Promise<Profile> {
  const hasLegacy = body.legacy_staff_id !== undefined && body.legacy_staff_id !== null && body.legacy_staff_id !== "";
  const hasAuthId = body.auth_user_id !== undefined && body.auth_user_id !== null && body.auth_user_id !== "";
  if (hasLegacy === hasAuthId) {
    throw new ApiError(400, "invalid_target", "対象スタッフの指定が正しくありません。");
  }
  let target: Profile | null;
  if (hasLegacy) {
    target = await deps.getProfileByLegacyId(requireLegacyId(body.legacy_staff_id));
  } else {
    if (typeof body.auth_user_id !== "string" || !UUID_RE.test(body.auth_user_id)) {
      throw new ApiError(400, "invalid_target", "対象スタッフの指定が正しくありません。");
    }
    target = await deps.getProfileById(body.auth_user_id);
  }
  if (!target) {
    throw new ApiError(
      404,
      "target_not_found",
      "このスタッフのログイン用アカウントがまだ作成されていません。",
    );
  }
  return target;
}

// 操作ログ（PIN等の値は絶対に入れない）。ログ失敗で操作自体は失敗にしないが、
// 応答に log_failed を付けて気づけるようにする
async function writeLog(
  deps: Deps,
  caller: Profile,
  storeId: string | null,
  action: string,
  targetLegacyId: string,
  detail: Record<string, unknown>,
): Promise<boolean> {
  try {
    await deps.insertLog({
      store_id: storeId,
      actor_id: caller.id,
      action: "staff_" + action,
      target: targetLegacyId,
      detail,
    });
    return true;
  } catch (_e) {
    console.error("staff-admin: operation log insert failed", action);
    return false;
  }
}

async function handleResetPin(
  deps: Deps,
  caller: { profile: Profile; storeIds: string[] },
  body: Record<string, unknown>,
): Promise<Response> {
  const pin = requirePin(body.pin);
  const target = await resolveTarget(deps, body);
  const storeId = await authorizeTarget(deps, caller, target, "reset_pin");
  try {
    await deps.authUpdateUser(target.id, { password: pinPassword(pin) });
  } catch (e) {
    const up = upstreamInfo(e);
    await writeLog(deps, caller.profile, storeId, "reset_pin", target.legacy_staff_id ?? target.id, {
      target_role: target.role,
      result: "failure",
      error_code: "auth_update_failed",
      upstream_status: up.status,
      upstream_code: up.code,
    });
    throw new ApiError(502, "auth_update_failed",
      "PINの再設定に失敗しました（Auth更新エラー" + up.label + "）。時間をおいて再度お試しください。");
  }
  const logged = await writeLog(
    deps, caller.profile, storeId, "reset_pin", target.legacy_staff_id ?? target.id,
    { target_role: target.role, result: "success" },
  );
  return jsonResponse(200, {
    ok: true,
    action: "reset_pin",
    legacy_staff_id: target.legacy_staff_id,
    display_name: target.display_name,
    ...(logged ? {} : { log_failed: true }),
  });
}

// レジ用アカウントの特定。ログイン画面が実際に使うメールアドレスの
// Authアカウントを正とし、そのプロフィールが role='register' の場合だけ対象にする。
// メールで引けない環境向けに login_name='USER' でも引く（こちらも role 確認必須）。
async function resolveRegisterTarget(deps: Deps): Promise<Profile> {
  if (deps.authFindUserByEmail) {
    const authUser = await deps.authFindUserByEmail(REGISTER_EMAIL).catch(() => null);
    if (authUser) {
      const profile = await deps.getProfileById(authUser.id);
      if (profile && profile.role === "register") return profile;
      throw new ApiError(
        404,
        "register_not_found",
        "レジ用アカウントの登録（役割 register）が見つかりません。登録状態を確認してください。",
      );
    }
  }
  const byLogin = await deps.getProfileByLoginName(REGISTER_LOGIN_NAME);
  if (byLogin && byLogin.role === "register") return byLogin;
  throw new ApiError(
    404,
    "register_not_found",
    "レジ用アカウントが見つかりません。登録状態を確認してください。",
  );
}

async function handleResetRegisterPin(
  deps: Deps,
  caller: { profile: Profile; storeIds: string[] },
  body: Record<string, unknown>,
): Promise<Response> {
  const pin = requirePin(body.pin);
  const target = await resolveRegisterTarget(deps);
  // 所属店舗の重なり確認（hq は全店舗可）。他店のレジ用PINを変えて
  // その店のレジ用ログインを奪う／締め出すことを防ぐ。
  const storeId = await authorizeTarget(deps, caller, target, "reset_register_pin");
  if (!target.is_active) {
    throw new ApiError(
      409,
      "register_inactive",
      "レジ用アカウントが停止中です。PINを変更してもログインできません。登録状態を確認してください。",
    );
  }
  try {
    await deps.authUpdateUser(target.id, { password: pinPassword(pin) });
  } catch (e) {
    const up = upstreamInfo(e);
    await writeLog(deps, caller.profile, storeId, "reset_register_pin", "register", {
      target_role: target.role,
      result: "failure",
      error_code: "auth_update_failed",
      upstream_status: up.status,
      upstream_code: up.code,
    });
    throw new ApiError(502, "auth_update_failed",
      "レジ用PINの変更に失敗しました（Auth更新エラー" + up.label + "）。時間をおいて再度お試しください。");
  }
  const logged = await writeLog(
    deps, caller.profile, storeId, "reset_register_pin", "register",
    { target_role: target.role, result: "success" },
  );
  return jsonResponse(200, {
    ok: true,
    action: "reset_register_pin",
    display_name: target.display_name || "レジ用",
    ...(logged ? {} : { log_failed: true }),
  });
}

async function handleCreateStaff(
  deps: Deps,
  caller: { profile: Profile; storeIds: string[] },
  body: Record<string, unknown>,
): Promise<Response> {
  const legacyId = requireLegacyId(body.legacy_staff_id);
  const displayName = requireDisplayName(body.display_name);
  const pin = requirePin(body.pin);
  const role = body.role === undefined || body.role === null || body.role === "" ? "staff" : body.role;
  if (role !== "staff" && role !== "store_admin") {
    throw new ApiError(400, "invalid_role", "作成できる役割は一般職員か管理者だけです。");
  }
  const storeCode =
    body.store_code === undefined || body.store_code === null || body.store_code === ""
      ? "store1"
      : body.store_code;
  if (typeof storeCode !== "string" || !STORE_CODE_RE.test(storeCode)) {
    throw new ApiError(400, "invalid_store", "店舗の指定が正しくありません。");
  }
  const store = await deps.getStoreByCode(storeCode);
  if (!store || !store.is_active) {
    throw new ApiError(400, "store_not_found", "指定された店舗が見つかりません。");
  }
  if (caller.profile.role !== "hq" && !caller.storeIds.includes(store.id)) {
    throw new ApiError(403, "other_store_forbidden", "自分の所属店舗以外にはスタッフを作成できません。");
  }
  const loginName = "staff-" + legacyId;
  const byLegacy = await deps.getProfileByLegacyId(legacyId);
  const byLogin = await deps.getProfileByLoginName(loginName);
  if (byLegacy && byLogin && byLegacy.id !== byLogin.id) {
    throw new ApiError(409, "staff_id_conflict", "このスタッフIDのログインは既に作成されています。");
  }
  const existing = byLegacy ?? byLogin;
  if (existing && existing.role === "register") {
    throw new ApiError(409, "staff_id_conflict", "このスタッフIDのログインは既に作成されています。");
  }
  // 他の管理者の不完全アカウントは、本部以外は復旧できない（なりすまし防止）
  if (
    existing && caller.profile.role !== "hq" && existing.id !== caller.profile.id &&
    (existing.role === "store_admin" || existing.role === "hq")
  ) {
    throw new ApiError(403, "other_admin_forbidden", "他の管理者のログインは変更できません（本部権限が必要です）。");
  }
  let recovered = false;
  let authId: string | null = null;
  let profileExisted = false;
  if (existing) {
    const stores = await deps.getStaffStores(existing.id);
    if (stores.length > 0) {
      // 所属がある＝作成完了済み（停止中でも退職扱い）。復旧では触らない。
      throw new ApiError(409, "staff_id_conflict", "このスタッフIDのログインは既に作成されています。");
    }
    // 所属が無い不完全なアカウント: 不足分を補って復旧する
    recovered = true;
    profileExisted = true;
    authId = existing.id;
  } else {
    try {
      const created = await deps.authCreateUser(staffEmail(legacyId), pinPassword(pin), displayName);
      authId = created.id;
    } catch (e) {
      const status = (e as { status?: number }).status;
      const code = (e as { code?: string }).code || "";
      const conflict = status === 422 || code.includes("exists");
      if (conflict && deps.authFindUserByEmail) {
        // プロフィールの無いAuthだけが残っている場合は、それを拾って復旧する
        const orphan = await deps.authFindUserByEmail(staffEmail(legacyId)).catch(() => null);
        if (orphan && !(await deps.getProfileById(orphan.id))) {
          recovered = true;
          authId = orphan.id;
        }
      }
      if (!authId) {
        await writeLog(deps, caller.profile, store.id, "create_staff", legacyId, {
          target_role: role,
          result: "failure",
          error_code: conflict ? "email_conflict" : "auth_create_failed",
        });
        if (conflict) {
          throw new ApiError(
            409,
            "email_conflict",
            "このスタッフIDのログイン用アカウントが既に存在します。状態を確認してください。",
          );
        }
        throw new ApiError(502, "auth_create_failed", "ログイン用アカウントの作成に失敗しました。時間をおいて再度お試しください。");
      }
    }
  }

  // ここから先の失敗は、作った分を逆順に巻き戻す。巻き戻せなかった分は
  // ban + is_active=false で使えなくし、同じIDの再試行で復旧できる形に残す。
  let profileInserted = false;
  let storeInserted = false;
  try {
    if (profileExisted) {
      await deps.updateProfile(authId, {
        login_name: loginName,
        display_name: displayName,
        role: role as Role,
        legacy_staff_id: legacyId,
        is_active: false,
      });
    } else {
      await deps.insertProfile({
        id: authId,
        login_name: loginName,
        display_name: displayName,
        role: role as Role,
        is_active: false,
        legacy_staff_id: legacyId,
      });
      profileInserted = true;
    }
    await deps.insertStaffStore({
      staff_id: authId,
      store_id: store.id,
      store_role: role === "store_admin" ? "store_admin" : "staff",
    });
    storeInserted = true;
    // PINを今回の入力に揃え、banされていれば解除する（復旧時も同じ）
    await deps.authUpdateUser(authId, { password: pinPassword(pin), ban_duration: "none" });
    await deps.updateProfile(authId, { is_active: true });
  } catch (_e) {
    let rolledBack = true;
    if (storeInserted && deps.deleteStaffStore) {
      try { await deps.deleteStaffStore(authId, store.id); } catch (_e2) { rolledBack = false; }
    } else if (storeInserted) rolledBack = false;
    if (profileInserted && deps.deleteProfile) {
      try { await deps.deleteProfile(authId); } catch (_e2) { rolledBack = false; }
    } else if (profileInserted) rolledBack = false;
    if (!profileExisted && rolledBack && deps.authDeleteUser) {
      try { await deps.authDeleteUser(authId); } catch (_e2) { rolledBack = false; }
    }
    if (!rolledBack) {
      // 巻き戻せなかった分は使えない状態にして残す（再試行で復旧可能）。
      // 所属が残ったまま停止中になると復旧対象から外れるため、所属の削除を再試行する。
      if (storeInserted && deps.deleteStaffStore) {
        try { await deps.deleteStaffStore(authId, store.id); } catch (_e2) { /* ログに残す */ }
      }
      try { await deps.updateProfile(authId, { is_active: false }); } catch (_e2) { /* ignore */ }
      try {
        await deps.authUpdateUser(authId, { ban_duration: BAN_FOREVER });
      } catch (_e2) { /* banも失敗した場合はログに残して手作業確認へ */ }
    }
    await writeLog(deps, caller.profile, store.id, "create_staff", legacyId, {
      target_role: role,
      result: "failure",
      error_code: rolledBack ? "create_rolled_back" : "create_incomplete_recoverable",
      recovered,
    });
    throw new ApiError(
      502,
      rolledBack ? "create_rolled_back" : "create_incomplete",
      rolledBack
        ? "ログイン作成の途中で失敗しました。作りかけは取り消しました。もう一度作成してください。"
        : "ログイン作成の途中で失敗しました。アカウントは使えない状態にしてあります。同じスタッフIDでもう一度作成すると復旧できます。",
    );
  }

  const logged = await writeLog(deps, caller.profile, store.id, "create_staff", legacyId, {
    target_role: role,
    result: "success",
    recovered,
  });
  return jsonResponse(200, {
    ok: true,
    action: "create_staff",
    legacy_staff_id: legacyId,
    display_name: displayName,
    role,
    recovered,
    ...(logged ? {} : { log_failed: true }),
  });
}

async function handleRetireOrReactivate(
  deps: Deps,
  caller: { profile: Profile; storeIds: string[] },
  body: Record<string, unknown>,
  action: "retire_staff" | "reactivate_staff",
): Promise<Response> {
  const target = await resolveTarget(deps, body);
  const storeId = await authorizeTarget(deps, caller, target, action);
  const retire = action === "retire_staff";
  // 退職: 先に ban してログインを止め、次に is_active=false でDB側も止める。
  // 復帰: 先に is_active=true、次に unban（片方だけ成功しても再実行で揃う冪等な作り）。
  const steps: Array<() => Promise<void>> = retire
    ? [
        () => deps.authUpdateUser(target.id, { ban_duration: BAN_FOREVER }),
        () => deps.updateProfile(target.id, { is_active: false }),
      ]
    : [
        () => deps.updateProfile(target.id, { is_active: true }),
        () => deps.authUpdateUser(target.id, { ban_duration: "none" }),
      ];
  try {
    for (const step of steps) await step();
  } catch (_e) {
    await writeLog(deps, caller.profile, storeId, action, target.legacy_staff_id ?? target.id, {
      target_role: target.role,
      result: "failure",
      error_code: retire ? "retire_incomplete" : "reactivate_incomplete",
    });
    throw new ApiError(
      502,
      retire ? "retire_incomplete" : "reactivate_incomplete",
      retire
        ? "ログイン停止の途中で失敗しました。もう一度「ログイン停止」を押してください（何度押しても大丈夫です）。"
        : "ログイン再開の途中で失敗しました。もう一度「ログイン再開」を押してください（何度押しても大丈夫です）。",
    );
  }
  const logged = await writeLog(
    deps, caller.profile, storeId, action, target.legacy_staff_id ?? target.id,
    { target_role: target.role, result: "success" },
  );
  return jsonResponse(200, {
    ok: true,
    action,
    legacy_staff_id: target.legacy_staff_id,
    display_name: target.display_name,
    is_active: !retire,
    ...(logged ? {} : { log_failed: true }),
  });
}

async function handleUpdateRole(
  deps: Deps,
  caller: { profile: Profile; storeIds: string[] },
  body: Record<string, unknown>,
): Promise<Response> {
  const role = body.role;
  if (role !== "staff" && role !== "store_admin") {
    throw new ApiError(400, "invalid_role", "変更できる役割は一般職員か管理者だけです。");
  }
  const target = await resolveTarget(deps, body);
  if (target.id === caller.profile.id) {
    throw new ApiError(403, "cannot_change_own_role", "自分の役割は変更できません。別の管理者に依頼してください。");
  }
  const storeId = await authorizeTarget(deps, caller, target, "update_role");
  try {
    await deps.updateProfile(target.id, { role: role as Role });
    if (storeId) {
      await deps.updateStaffStoreRole(
        target.id, storeId, role === "store_admin" ? "store_admin" : "staff",
      );
    }
  } catch (_e) {
    await writeLog(deps, caller.profile, storeId, "update_role", target.legacy_staff_id ?? target.id, {
      target_role: target.role,
      result: "failure",
      error_code: "role_update_incomplete",
    });
    throw new ApiError(
      502,
      "role_update_incomplete",
      "役割変更の途中で失敗しました。もう一度保存してください（何度保存しても大丈夫です）。",
    );
  }
  const logged = await writeLog(
    deps, caller.profile, storeId, "update_role", target.legacy_staff_id ?? target.id,
    { from_role: target.role, to_role: role, result: "success" },
  );
  return jsonResponse(200, {
    ok: true,
    action: "update_role",
    legacy_staff_id: target.legacy_staff_id,
    display_name: target.display_name,
    role,
    ...(logged ? {} : { log_failed: true }),
  });
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return errorResponse(new ApiError(405, "method_not_allowed", "POSTで呼び出してください。"));
    }
    try {
      const len = Number(req.headers.get("Content-Length") || 0);
      if (len > MAX_BODY_BYTES) {
        throw new ApiError(413, "body_too_large", "リクエストが大きすぎます。");
      }
      const text = await req.text();
      if (text.length > MAX_BODY_BYTES) {
        throw new ApiError(413, "body_too_large", "リクエストが大きすぎます。");
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch (_e) {
        throw new ApiError(400, "invalid_json", "リクエストの形式が正しくありません。");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new ApiError(400, "invalid_json", "リクエストの形式が正しくありません。");
      }
      const caller = await requireAdmin(deps, req);
      switch (body.action) {
        case "reset_pin":
          return await handleResetPin(deps, caller, body);
        case "reset_register_pin":
          return await handleResetRegisterPin(deps, caller, body);
        case "create_staff":
          return await handleCreateStaff(deps, caller, body);
        case "retire_staff":
          return await handleRetireOrReactivate(deps, caller, body, "retire_staff");
        case "reactivate_staff":
          return await handleRetireOrReactivate(deps, caller, body, "reactivate_staff");
        case "update_role":
          return await handleUpdateRole(deps, caller, body);
        default:
          throw new ApiError(400, "unknown_action", "不明な操作です。");
      }
    } catch (e) {
      if (e instanceof ApiError) {
        // DB上流エラーの status は上流値（401等）のため、応答は502に寄せて
        // 「ログイン切れ」と誤読されないようにする。コードと文言で理由は分かる。
        if (e.code === "db_request_failed" || /^[0-9A-Z]{5}$/.test(e.code)) {
          console.error("staff-admin: db request failed", e.status, e.code);
          return errorResponse(new ApiError(502, "db_request_failed", e.message));
        }
        return errorResponse(e);
      }
      // 想定外エラー: 詳細（キーやPINが混ざりうる）は返さず、ログにも本文を出さない。
      // ただし原因特定のため、例外名と上流ステータス/コードだけはログと応答に残す。
      const up = upstreamInfo(e);
      console.error("staff-admin: unexpected error",
        (e as Error)?.name || "Error", up.status, up.code);
      if (up.status) {
        return errorResponse(
          new ApiError(502, "upstream_failed",
            "サーバー側でエラーが発生しました" + up.label + "。時間をおいて再度お試しください。"),
        );
      }
      return errorResponse(
        new ApiError(500, "internal_error",
          "サーバー側でエラーが発生しました。時間をおいて再度お試しください。"),
      );
    }
  };
}

// ---------------------------------------------------------------------
// 本番用 Deps: Supabase が自動で入れる環境変数だけを使う
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY（旧）
//   SUPABASE_SECRET_KEYS（新・JSON。旧キーが無い場合の予備）
//   SUPABASE_ANON_KEY / SUPABASE_PUBLISHABLE_KEYS（JWT検証用 apikey）
// 新しい secret キー（sb_secret_...）は JWT ではないため、
// Authorization: Bearer には載せず apikey ヘッダーだけで送る。
// ---------------------------------------------------------------------
function envGet(name: string): string | undefined {
  const deno = (globalThis as { Deno?: { env: { get(n: string): string | undefined } } }).Deno;
  return deno?.env.get(name);
}

// 新形式キー（sb_secret_ / sb_publishable_）の環境変数はJSONで渡る場合があり、
// 構造（{"default": "..."} か入れ子か）に依存して値を取り違えると
// PostgREST / Auth Admin が 401/403 を返す。JSON内のキーらしい文字列を
// 全部候補として集め、順に試す（ai-generate と同じ対策）。
function collectKeyStrings(value: unknown, out: string[], depth: number): void {
  if (depth > 4 || out.length >= 8) return;
  if (typeof value === "string") {
    const v = value.trim();
    if (/^(sb_(secret|publishable)_|eyJ)/.test(v) && !out.includes(v)) out.push(v);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v) => collectKeyStrings(v, out, depth + 1));
    return;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("default" in obj) collectKeyStrings(obj.default, out, depth + 1);
    Object.keys(obj).forEach((k) => {
      if (k !== "default") collectKeyStrings(obj[k], out, depth + 1);
    });
  }
}

function keyCandidatesFromJsonEnv(name: string): string[] {
  const raw = envGet(name);
  if (!raw) return [];
  const out: string[] = [];
  try {
    collectKeyStrings(JSON.parse(raw), out, 0);
  } catch (_e) {
    collectKeyStrings(raw, out, 0);
  }
  return out;
}

function dedupeStrings(list: Array<string | undefined>): string[] {
  const out: string[] = [];
  list.forEach((v) => {
    const s = (v || "").trim();
    if (s && !out.includes(s)) out.push(s);
  });
  return out;
}

function createSupabaseDeps(callerJwt?: string): Deps {
  const url = (envGet("SUPABASE_URL") || "").replace(/\/+$/, "");
  // 管理キー候補に publishable キーが混ざると anon として弾かれるため除外する
  const adminKeys = dedupeStrings([
    envGet("SUPABASE_SERVICE_ROLE_KEY"),
    ...keyCandidatesFromJsonEnv("SUPABASE_SECRET_KEYS"),
    envGet("SUPABASE_SECRET_KEY"),
  ]).filter((k) => !k.startsWith("sb_publishable_"));
  const publicKeys = dedupeStrings([
    envGet("SUPABASE_ANON_KEY"),
    ...keyCandidatesFromJsonEnv("SUPABASE_PUBLISHABLE_KEYS"),
    ...adminKeys,
  ]);
  if (!url || adminKeys.length === 0) {
    throw new ApiError(500, "server_not_configured", "サーバー設定が不足しています。管理者に連絡してください。");
  }
  // 一度成功した管理キーを覚えて、以降はそれを先頭で使う
  let preferredAdminKey = adminKeys[0];

  function adminHeaders(key: string): Record<string, string> {
    const h: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
    if (!key.startsWith("sb_")) h.Authorization = "Bearer " + key;
    return h;
  }

  function orderedAdminKeys(): string[] {
    return [preferredAdminKey, ...adminKeys.filter((k) => k !== preferredAdminKey)];
  }

  async function rest(
    path: string,
    init: { method?: string; body?: unknown; prefer?: string } = {},
  ): Promise<unknown> {
    let lastErr: (Error & { status: number; code?: string }) | null = null;
    for (const key of orderedAdminKeys()) {
      const headers = adminHeaders(key);
      if (init.prefer) headers.Prefer = init.prefer;
      const res = await fetch(url + "/rest/v1/" + path, {
        method: init.method || "GET",
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_e) { /* JSONでない応答はエラー扱い */ }
      if (res.ok) {
        preferredAdminKey = key;
        return data;
      }
      const dbCode = String((data as { code?: string } | null)?.code || "");
      const err = new ApiError(
        res.status === 401 || res.status === 403 ? 502 : 502,
        "db_request_failed",
        "データベースへの接続に失敗しました（HTTP " + res.status +
          (dbCode ? " / " + dbCode : "") + "）。サーバー設定（キー・権限）を確認してください。",
      ) as ApiError & { upstreamStatus?: number };
      // create_staff の衝突判定が見る status/code は上流の値を保持する
      err.status = res.status;
      err.code = dbCode || "db_request_failed";
      lastErr = err as unknown as Error & { status: number; code?: string };
      // 認証エラーだけ次のキー候補を試す（401/403の書き込みは実行されていない）
      if (res.status !== 401 && res.status !== 403) throw err;
    }
    // 管理キーでDBを読めない場合（service_role へのテーブルGRANT不足等）は、
    // ai-generate と同じく呼び出し元本人のJWTでも引く。読み取り専用
    // （操作ログの追記だけ例外。logs_insert ポリシーが本人操作を前提にしている）。
    // 役割・所属はDBの行とRLSで判定されるため、申告詐称にはならない。
    // 書き込み（プロフィール・所属の変更）は管理キー必須のままにし、
    // ここでは絶対に本人JWTで代行しない。
    const method = init.method || "GET";
    const callerFallbackOk = method === "GET" ||
      (method === "POST" && path.startsWith("operation_logs"));
    if (callerJwt && callerFallbackOk && publicKeys.length > 0) {
      const headers: Record<string, string> = {
        apikey: publicKeys[0],
        Authorization: "Bearer " + callerJwt,
        "Content-Type": "application/json",
      };
      if (init.prefer) headers.Prefer = init.prefer;
      const res = await fetch(url + "/rest/v1/" + path, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_e) { /* JSONでない応答はエラー扱い */ }
      if (res.ok) return data;
      console.error("staff-admin: caller-jwt fallback failed", res.status,
        String((data as { code?: string } | null)?.code || ""));
    }
    throw lastErr;
  }

  async function authAdmin(
    path: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let lastErr: (Error & { status: number; code?: string }) | null = null;
    for (const key of orderedAdminKeys()) {
      const res = await fetch(url + "/auth/v1/admin/" + path, {
        method,
        headers: adminHeaders(key),
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch (_e) { /* ignore */ }
      if (res.ok) {
        preferredAdminKey = key;
        return data;
      }
      const authCode = String(data.code || data.error_code || "");
      const err = new ApiError(502, "auth_admin_failed",
        "認証サーバーへの接続に失敗しました（HTTP " + res.status +
          (authCode ? " / " + authCode : "") + "）。") as ApiError;
      err.status = res.status;
      err.code = authCode || "auth_admin_failed";
      lastErr = err as unknown as Error & { status: number; code?: string };
      if (res.status !== 401 && res.status !== 403) throw err;
    }
    throw lastErr;
  }

  const PROFILE_COLS = "id,login_name,display_name,role,is_active,legacy_staff_id";
  async function oneProfile(query: string): Promise<Profile | null> {
    const rows = (await rest(
      "staff_profiles?select=" + PROFILE_COLS + "&" + query + "&limit=1",
    )) as Profile[];
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  return {
    async getCallerUser(jwt: string) {
      for (const key of publicKeys) {
        try {
          const res = await fetch(url + "/auth/v1/user", {
            headers: { apikey: key, Authorization: "Bearer " + jwt },
          });
          if (!res.ok) continue;
          const user = (await res.json()) as { id?: string; email?: string };
          if (user.id) return { id: user.id, email: user.email ?? null };
        } catch (_e) { /* 次のキー候補へ。全部失敗したら未ログイン扱い */ }
      }
      return null;
    },
    getProfileById: (id) => oneProfile("id=eq." + encodeURIComponent(id)),
    getProfileByLegacyId: (legacyId) =>
      oneProfile("legacy_staff_id=eq." + encodeURIComponent(legacyId)),
    getProfileByLoginName: (loginName) =>
      oneProfile("login_name=eq." + encodeURIComponent(loginName)),
    async getStoreByCode(code: string) {
      const rows = (await rest(
        "stores?select=id,code,name,is_active&code=eq." + encodeURIComponent(code) + "&limit=1",
      )) as Store[];
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    },
    async getStaffStores(staffProfileId: string) {
      const rows = (await rest(
        "staff_stores?select=staff_id,store_id,store_role&staff_id=eq." +
          encodeURIComponent(staffProfileId),
      )) as StaffStore[];
      return Array.isArray(rows) ? rows : [];
    },
    async authCreateUser(email: string, password: string, displayName: string) {
      const user = await authAdmin("users", "POST", {
        email,
        password,
        email_confirm: true,
        user_metadata: { display_name: displayName },
      });
      if (typeof user.id !== "string") {
        const err = new Error("auth create returned no id") as Error & { status: number };
        err.status = 502;
        throw err;
      }
      return { id: user.id };
    },
    async authUpdateUser(id: string, attrs: { password?: string; ban_duration?: string }) {
      await authAdmin("users/" + encodeURIComponent(id), "PUT", { ...attrs });
    },
    async insertProfile(row: Profile) {
      await rest("staff_profiles", { method: "POST", body: row, prefer: "return=minimal" });
    },
    async insertStaffStore(row: StaffStore) {
      await rest("staff_stores", { method: "POST", body: row, prefer: "return=minimal" });
    },
    async updateProfile(id: string, patch: Record<string, unknown>) {
      const rows = (await rest("staff_profiles?id=eq." + encodeURIComponent(id), {
        method: "PATCH",
        body: patch,
        prefer: "return=representation",
      })) as unknown[];
      if (!Array.isArray(rows) || rows.length === 0) {
        const err = new Error("profile update affected no rows") as Error & { status: number };
        err.status = 404;
        throw err;
      }
    },
    async updateStaffStoreRole(staffProfileId: string, storeId: string, storeRole: string) {
      const rows = (await rest(
        "staff_stores?staff_id=eq." + encodeURIComponent(staffProfileId) +
          "&store_id=eq." + encodeURIComponent(storeId),
        { method: "PATCH", body: { store_role: storeRole }, prefer: "return=representation" },
      )) as unknown[];
      if (!Array.isArray(rows) || rows.length === 0) {
        const err = new Error("staff store update affected no rows") as Error & { status: number };
        err.status = 404;
        throw err;
      }
    },
    async deleteProfile(id: string) {
      await rest("staff_profiles?id=eq." + encodeURIComponent(id), {
        method: "DELETE",
        prefer: "return=minimal",
      });
    },
    async deleteStaffStore(staffProfileId: string, storeId: string) {
      await rest(
        "staff_stores?staff_id=eq." + encodeURIComponent(staffProfileId) +
          "&store_id=eq." + encodeURIComponent(storeId),
        { method: "DELETE", prefer: "return=minimal" },
      );
    },
    async authDeleteUser(id: string) {
      await authAdmin("users/" + encodeURIComponent(id), "DELETE", {});
    },
    async authFindUserByEmail(email: string) {
      // Auth Admin API のメール絞り込み。完全一致だけを返す。
      for (const key of orderedAdminKeys()) {
        const res = await fetch(
          url + "/auth/v1/admin/users?email=" + encodeURIComponent(email) + "&per_page=1000",
          { headers: adminHeaders(key) },
        );
        if (!res.ok) {
          console.error("staff-admin: register email lookup failed", res.status);
          if (res.status === 401 || res.status === 403) continue;
          return null;
        }
        preferredAdminKey = key;
        const data = (await res.json().catch(() => ({}))) as {
          users?: Array<{ id?: string; email?: string }>;
        };
        const hit = (data.users || []).find(
          (u) => u.id && String(u.email || "").toLowerCase() === email.toLowerCase(),
        );
        return hit && hit.id ? { id: hit.id } : null;
      }
      return null;
    },
    async insertLog(row) {
      await rest("operation_logs", { method: "POST", body: row, prefer: "return=minimal" });
    },
  };
}

// Edge Function として実行されたときだけ待ち受ける（ローカル検証時は import のみ）
const denoRuntime = (globalThis as {
  Deno?: { serve: (handler: (req: Request) => Promise<Response>) => void };
}).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve(async (req: Request) => {
    try {
      const m = (req.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
      return await createHandler(createSupabaseDeps(m ? m[1].trim() : undefined))(req);
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e);
      console.error("staff-admin: failed to initialise", (e as Error)?.name || "Error");
      return errorResponse(
        new ApiError(500, "server_not_configured", "サーバー設定が不足しています。管理者に連絡してください。"),
      );
    }
  });
}
