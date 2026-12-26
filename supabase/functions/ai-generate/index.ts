// =====================================================================
// ai-generate — ひとつぎ 研修AI・個別支援計画AI用 Supabase Edge Function（Gemini中継）
//
// 目的:
//   研修画面・個別支援計画画面などのAI生成を、APIキーを画面・端末・公開ファイルに出さずに
//   サーバー側（この関数）だけで Gemini API へ中継する。
//   キーは Supabase のシークレット GEMINI_API_KEY からのみ読む。
//
// 権限（用途別）:
//   training_course / theme_suggest / committee_minutes / case_review
//   support_plan_policy / support_plan_goals / support_plan_detail
//     … hq / store_admin のみ（研修・委員会・個別支援計画の作成は管理者操作が主であり、
//       任意プロンプトを送れる中継を職員全員に開けると、課金枠の私的利用や
//       対象者情報の外部送信の入口が広がるため）
//   reflection
//     … hq / store_admin / staff（本人の所感下書き用途。出力上限も小さく抑える）
//   register（レジ用）・退職者（is_active=false）・未ログインは全用途で拒否。
//   役職（管理者・サビ管など）での判定は staff_profiles.role に無いため行わない。
//   サビ管が role=staff の場合は研修生成を呼べない。その場合は role の見直しが要る。
//
// 安全側の設計判断:
//   - 呼び出し元は Authorization のJWTを Auth API で検証し、
//     staff_profiles の is_active / role で許可を決める。本文の申告は信用しない。
//   - purpose / model はホワイトリストのみ。温度・出力上限・入力長にも上限を置く。
//   - キーは Gemini へ x-goog-api-key ヘッダーで渡す（URLクエリに入れない）。
//   - キー・プロンプト全文はログにも応答にも含めない。Gemini側のエラー本文も
//     そのまま返さず、理由が分かる日本語メッセージに置き換える。
//   - レート制限はユーザー単位・関数内メモリの簡易制限（1分5回 / 1時間30回）。
//     Edge Function はインスタンスが分散・再起動するため厳密な制限にはならない。
//     あくまで暴走・連打の抑止であり、課金上限の保証ではない。
//     厳密にやるなら DB 側に利用記録テーブルを作って数える方式へ移すこと。
//   - 対象者情報を含む入力（事例検討・個別支援計画の主訴など）は画面側で匿名化してから送る前提。
//     この関数は入力内容の個人情報判定までは行わない。
//
// デプロイ: Supabase GitHub連携（hitotsugi-system / main）で main への push により
//           自動デプロイされる想定。Verify JWT は ON（config.toml でも true）。
//           シークレット GEMINI_API_KEY の登録手順は「AI接続復旧手順書.md」。
//
// 外部importなし（fetchで Auth API / PostgREST / Gemini API を直接呼ぶ）ため、
// ローカルでもモック検証できる（Depsインターフェースで差し替え可能）。
// =====================================================================

type Role = "hq" | "store_admin" | "staff" | "register";

type Purpose =
  | "training_course"
  | "theme_suggest"
  | "committee_minutes"
  | "case_review"
  | "reflection"
  | "support_plan_policy"
  | "support_plan_goals"
  | "support_plan_detail";

interface Profile {
  id: string;
  role: Role;
  is_active: boolean;
}

interface GeminiCallArgs {
  apiKey: string;
  model: string;
  prompt: string;
  temperature: number;
  maxOutputTokens: number;
  json: boolean;
}

interface GeminiCallResult {
  status: number;
  data: unknown;
}

// 外部アクセスはこのインターフェース越しに行う（検証時にモックへ差し替える）
interface Deps {
  // JWTを検証して呼び出し元ユーザーを返す。無効なら null
  getCallerUser(jwt: string): Promise<{ id: string } | null>;
  getProfileById(id: string): Promise<Profile | null>;
  // シークレット GEMINI_API_KEY。未設定なら undefined
  getGeminiApiKey(): string | undefined;
  // Gemini generateContent 呼び出し。タイムアウト時は name="AbortError" 等の例外
  callGemini(args: GeminiCallArgs): Promise<GeminiCallResult>;
  now(): number;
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

export const DEFAULT_MODEL = "gemini-2.5-flash";
export const ALLOWED_MODELS: readonly string[] = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
];

interface PurposeConfig {
  temperature: number;
  defaultMaxOutputTokens: number;
  maxMaxOutputTokens: number;
  maxPromptChars: number;
  // staff（職員一般）も呼べる用途か
  allowStaff: boolean;
  // 画面が json を指定しなかったときの JSONモード（responseMimeType）既定値。
  // 未指定は false（既存の研修用purposeの挙動）。画面が json を明示すればそちらを優先する。
  defaultJson?: boolean;
}

export const PURPOSE_CONFIG: Record<Purpose, PurposeConfig> = {
  // 研修コース生成（スライド＋要点＋クイズの長文JSON）
  training_course: {
    temperature: 0.4,
    defaultMaxOutputTokens: 8192,
    maxMaxOutputTokens: 16384,
    maxPromptChars: 30000,
    allowStaff: false,
  },
  // テーマ別切り口の提案（発想寄りなので温度は少し高め）
  theme_suggest: {
    temperature: 0.6,
    defaultMaxOutputTokens: 2048,
    maxMaxOutputTokens: 4096,
    maxPromptChars: 10000,
    allowStaff: false,
  },
  // 委員会議事録の整形（事実系なので温度低め）
  committee_minutes: {
    temperature: 0.3,
    defaultMaxOutputTokens: 4096,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 20000,
    allowStaff: false,
  },
  // 事例検討（匿名化済み入力が前提）
  case_review: {
    temperature: 0.3,
    defaultMaxOutputTokens: 4096,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 20000,
    allowStaff: false,
  },
  // 受講所感の下書き（短文）
  reflection: {
    temperature: 0.5,
    defaultMaxOutputTokens: 512,
    maxMaxOutputTokens: 1024,
    maxPromptChars: 5000,
    allowStaff: true,
  },
  // 個別支援計画: 主訴 → 総合的な援助の方針（1〜2文、プレーンテキスト）
  support_plan_policy: {
    temperature: 0.4,
    defaultMaxOutputTokens: 1024,
    maxMaxOutputTokens: 2048,
    maxPromptChars: 10000,
    allowStaff: false,
  },
  // 個別支援計画: 長期・短期目標の候補5件（JSON配列）。
  // 再考案で候補の幅が要るため温度は0.5と少しだけ上げる。
  support_plan_goals: {
    temperature: 0.5,
    defaultMaxOutputTokens: 2048,
    maxMaxOutputTokens: 4096,
    maxPromptChars: 10000,
    allowStaff: false,
    defaultJson: true,
  },
  // 個別支援計画: 具体的支援計画10件（到達目標／本人の役割／支援内容、JSON・出力大）
  support_plan_detail: {
    temperature: 0.4,
    defaultMaxOutputTokens: 8192,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 10000,
    allowStaff: false,
    defaultJson: true,
  },
};

const MAX_BODY_BYTES = 128 * 1024;
const MAX_TEMPERATURE = 1.0;
const GEMINI_TIMEOUT_MS = 60_000;

// レート制限（ユーザー単位・関数内メモリ。分散インスタンスでは厳密でない）
const RATE_LIMITS: ReadonlyArray<{ windowMs: number; max: number; label: string }> = [
  { windowMs: 60_000, max: 5, label: "1分" },
  { windowMs: 60 * 60_000, max: 30, label: "1時間" },
];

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
    error: { code: err.code, message: err.message },
  });
}

function isPurpose(value: unknown): value is Purpose {
  return typeof value === "string" && value in PURPOSE_CONFIG;
}

// 呼び出し元が在籍中の職員であることを確認する（用途別の役割判定は後段）
async function requireActiveStaff(deps: Deps, req: Request): Promise<Profile> {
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
  if (profile.role === "register") {
    throw new ApiError(403, "register_forbidden", "レジ用アカウントではAI生成は使えません。");
  }
  if (profile.role !== "hq" && profile.role !== "store_admin" && profile.role !== "staff") {
    throw new ApiError(403, "forbidden_role", "このアカウントではAI生成は使えません。");
  }
  return profile;
}

function requirePurposeRole(profile: Profile, purpose: Purpose): void {
  const isAdmin = profile.role === "hq" || profile.role === "store_admin";
  if (isAdmin) return;
  if (profile.role === "staff" && PURPOSE_CONFIG[purpose].allowStaff) return;
  throw new ApiError(
    403,
    "admin_only",
    "このAI生成は管理者だけが使えます。管理者アカウントでログインしてください。",
  );
}

interface ValidatedRequest {
  purpose: Purpose;
  prompt: string;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  json: boolean;
}

function validateBody(body: Record<string, unknown>): ValidatedRequest {
  if (!isPurpose(body.purpose)) {
    throw new ApiError(
      400,
      "invalid_purpose",
      "AI生成の用途（purpose）が正しくありません。",
    );
  }
  const purpose = body.purpose;
  const cfg = PURPOSE_CONFIG[purpose];

  if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
    throw new ApiError(400, "invalid_prompt", "AIへの入力文（prompt）が空です。");
  }
  if (body.prompt.length > cfg.maxPromptChars) {
    throw new ApiError(
      413,
      "prompt_too_long",
      `AIへの入力文が長すぎます（上限${cfg.maxPromptChars.toLocaleString("ja-JP")}文字）。内容を短くしてください。`,
    );
  }

  let model = DEFAULT_MODEL;
  if (body.model !== undefined && body.model !== null && body.model !== "") {
    if (typeof body.model !== "string" || !ALLOWED_MODELS.includes(body.model)) {
      throw new ApiError(
        400,
        "model_not_allowed",
        "指定されたAIモデルは使えません。画面の設定を確認してください。",
      );
    }
    model = body.model;
  }

  let temperature = cfg.temperature;
  if (body.temperature !== undefined && body.temperature !== null) {
    if (
      typeof body.temperature !== "number" ||
      !Number.isFinite(body.temperature) ||
      body.temperature < 0 ||
      body.temperature > MAX_TEMPERATURE
    ) {
      throw new ApiError(
        400,
        "invalid_temperature",
        `temperatureは0〜${MAX_TEMPERATURE}の数値で指定してください。`,
      );
    }
    temperature = body.temperature;
  }

  let maxOutputTokens = cfg.defaultMaxOutputTokens;
  if (body.maxOutputTokens !== undefined && body.maxOutputTokens !== null) {
    if (
      typeof body.maxOutputTokens !== "number" ||
      !Number.isInteger(body.maxOutputTokens) ||
      body.maxOutputTokens < 1 ||
      body.maxOutputTokens > cfg.maxMaxOutputTokens
    ) {
      throw new ApiError(
        400,
        "invalid_max_output_tokens",
        `maxOutputTokensは1〜${cfg.maxMaxOutputTokens.toLocaleString("ja-JP")}の整数で指定してください。`,
      );
    }
    maxOutputTokens = body.maxOutputTokens;
  }

  let json = cfg.defaultJson ?? false;
  if (body.json !== undefined && body.json !== null) {
    if (typeof body.json !== "boolean") {
      throw new ApiError(400, "invalid_json_flag", "jsonはtrueかfalseで指定してください。");
    }
    json = body.json;
  }

  return { purpose, prompt: body.prompt, model, temperature, maxOutputTokens, json };
}

// ユーザー単位の簡易レート制限。許可したら記録して true、超過なら ApiError
function checkRateLimit(
  hits: Map<string, number[]>,
  userId: string,
  nowMs: number,
): void {
  const longest = RATE_LIMITS[RATE_LIMITS.length - 1].windowMs;
  const recent = (hits.get(userId) || []).filter((t) => nowMs - t < longest);
  for (const limit of RATE_LIMITS) {
    const count = recent.filter((t) => nowMs - t < limit.windowMs).length;
    if (count >= limit.max) {
      hits.set(userId, recent);
      throw new ApiError(
        429,
        "rate_limited",
        `AI生成の回数が多すぎます（${limit.label}に${limit.max}回まで）。少し時間をおいて再度お試しください。`,
      );
    }
  }
  recent.push(nowMs);
  hits.set(userId, recent);
  // メモリ肥大防止: 記録が古いユーザーをたまに掃除する
  if (hits.size > 500) {
    for (const [id, times] of hits) {
      if (times.every((t) => nowMs - t >= longest)) hits.delete(id);
    }
  }
}

interface GeminiParsed {
  text: string;
  usage?: Record<string, number>;
}

// Gemini応答を検証してテキストを取り出す。失敗理由は日本語メッセージで返す
function parseGeminiResult(result: GeminiCallResult): GeminiParsed {
  const data = (result.data ?? {}) as Record<string, unknown>;

  if (result.status < 200 || result.status >= 300) {
    // Gemini側のエラー本文は返さない（キーや入力が混ざる余地を断つ）
    if (result.status === 400) {
      throw new ApiError(
        502,
        "ai_bad_request",
        "AIへのリクエストが受け付けられませんでした。入力内容やモデル設定を確認してください。",
      );
    }
    if (result.status === 401 || result.status === 403) {
      throw new ApiError(
        502,
        "ai_auth_failed",
        "AIの認証に失敗しました。APIキーの設定（有効か・制限に当たっていないか）を管理者が確認してください。",
      );
    }
    if (result.status === 404) {
      throw new ApiError(
        502,
        "ai_model_unavailable",
        "指定されたAIモデルが見つかりません。モデル名が現在も使えるか管理者が確認してください。",
      );
    }
    if (result.status === 429) {
      throw new ApiError(
        429,
        "ai_quota_exceeded",
        "AIの利用上限に達しています。時間をおくか、料金プラン・上限設定を管理者が確認してください。",
      );
    }
    throw new ApiError(
      502,
      "ai_upstream_error",
      "AI側でエラーが発生しました。時間をおいて再度お試しください。",
    );
  }

  const promptFeedback = data.promptFeedback as { blockReason?: string } | undefined;
  if (promptFeedback?.blockReason) {
    throw new ApiError(
      422,
      "ai_blocked",
      `AIが入力内容を安全上の理由で受け付けませんでした（${promptFeedback.blockReason}）。表現を見直してください。`,
    );
  }

  const candidates = data.candidates as Array<Record<string, unknown>> | undefined;
  const candidate = Array.isArray(candidates) ? candidates[0] : undefined;
  if (!candidate) {
    throw new ApiError(
      502,
      "ai_empty_response",
      "AIから応答が返りませんでした。時間をおいて再度お試しください。",
    );
  }

  const finishReason = typeof candidate.finishReason === "string"
    ? candidate.finishReason
    : undefined;
  if (finishReason && finishReason !== "STOP") {
    if (finishReason === "MAX_TOKENS") {
      throw new ApiError(
        502,
        "ai_max_tokens",
        "AIの出力が長さ上限で途中で切れました（MAX_TOKENS）。入力を短くするか、生成し直してください。",
      );
    }
    if (
      finishReason === "SAFETY" ||
      finishReason === "BLOCKLIST" ||
      finishReason === "PROHIBITED_CONTENT" ||
      finishReason === "SPII"
    ) {
      throw new ApiError(
        422,
        "ai_blocked",
        `AIが安全上の理由で生成を止めました（${finishReason}）。表現を見直してください。`,
      );
    }
    throw new ApiError(
      502,
      "ai_incomplete",
      `AIの生成が完了しませんでした（${finishReason}）。時間をおいて再度お試しください。`,
    );
  }

  const content = candidate.content as
    | { parts?: Array<{ text?: unknown; thought?: unknown }> }
    | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  // 全partsを結合する（思考パートは本文ではないので除く）
  const text = parts
    .filter((p) => p && p.thought !== true && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  if (text.trim().length === 0) {
    throw new ApiError(
      502,
      "ai_empty_response",
      "AIから空の応答が返りました。時間をおいて再度お試しください。",
    );
  }

  let usage: Record<string, number> | undefined;
  const usageMetadata = data.usageMetadata as Record<string, unknown> | undefined;
  if (usageMetadata && typeof usageMetadata === "object") {
    usage = {};
    for (const key of [
      "promptTokenCount",
      "candidatesTokenCount",
      "thoughtsTokenCount",
      "totalTokenCount",
    ]) {
      const v = usageMetadata[key];
      if (typeof v === "number" && Number.isFinite(v)) usage[key] = v;
    }
    if (Object.keys(usage).length === 0) usage = undefined;
  }

  return { text, usage };
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  // レート制限の記録はハンドラー単位で保持する。
  // 本番ではハンドラーを1つだけ作って使い回すこと（下部参照）。
  // それでもインスタンス分散・再起動で記録は消えるため厳密な制限ではない。
  const hits = new Map<string, number[]>();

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
        throw new ApiError(413, "body_too_large", "リクエストが大きすぎます。入力を短くしてください。");
      }
      const raw = await req.text();
      if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
        throw new ApiError(413, "body_too_large", "リクエストが大きすぎます。入力を短くしてください。");
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch (_e) {
        throw new ApiError(400, "invalid_json", "リクエストの形式が正しくありません。");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new ApiError(400, "invalid_json", "リクエストの形式が正しくありません。");
      }

      const profile = await requireActiveStaff(deps, req);
      const validated = validateBody(body);
      requirePurposeRole(profile, validated.purpose);

      const apiKey = deps.getGeminiApiKey();
      if (!apiKey) {
        throw new ApiError(
          503,
          "ai_not_configured",
          "AI未接続（キー未設定）です。管理者がSupabaseのシークレット GEMINI_API_KEY を登録してください。",
        );
      }

      checkRateLimit(hits, profile.id, deps.now());

      let result: GeminiCallResult;
      try {
        result = await deps.callGemini({ apiKey, ...validated });
      } catch (e) {
        const name = (e as Error)?.name || "";
        if (name === "AbortError" || name === "TimeoutError") {
          throw new ApiError(
            504,
            "ai_timeout",
            "AIの応答が時間内に返りませんでした。時間をおいて再度お試しください。",
          );
        }
        console.error("ai-generate: gemini call failed", name || "Error");
        throw new ApiError(
          502,
          "ai_network_error",
          "AIへ接続できませんでした。時間をおいて再度お試しください。",
        );
      }

      const parsed = parseGeminiResult(result);
      return jsonResponse(200, {
        text: parsed.text,
        model: validated.model,
        purpose: validated.purpose,
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      });
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e);
      // 想定外エラー: 詳細（キーや入力が混ざりうる）は返さず、ログにも本文を出さない
      console.error("ai-generate: unexpected error", (e as Error)?.name || "Error");
      return errorResponse(
        new ApiError(500, "internal_error", "サーバー側でエラーが発生しました。時間をおいて再度お試しください。"),
      );
    }
  };
}

// ---------------------------------------------------------------------
// 本番用 Deps: Supabase が自動で入れる環境変数と、シークレット GEMINI_API_KEY
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY（旧）
//   SUPABASE_SECRET_KEYS（新・JSON。旧キーが無い場合の予備）
//   SUPABASE_ANON_KEY / SUPABASE_PUBLISHABLE_KEYS（JWT検証用 apikey）
// 環境変数は呼び出しのたびに読む（シークレット登録が再デプロイなしで効く）。
// 新しい secret キー（sb_secret_...）は JWT ではないため、
// Authorization: Bearer には載せず apikey ヘッダーだけで送る（staff-adminと同じ）。
// ---------------------------------------------------------------------
function envGet(name: string): string | undefined {
  const deno = (globalThis as { Deno?: { env: { get(n: string): string | undefined } } }).Deno;
  return deno?.env.get(name);
}

function keyFromJsonEnv(name: string): string | undefined {
  const raw = envGet(name);
  if (!raw) return undefined;
  try {
    const obj = JSON.parse(raw) as Record<string, string>;
    return obj.default || Object.values(obj)[0];
  } catch (_e) {
    return undefined;
  }
}

function createSupabaseDeps(): Deps {
  function supabaseConfig(): { url: string; adminKey: string; publicKey: string } {
    const url = (envGet("SUPABASE_URL") || "").replace(/\/+$/, "");
    const adminKey =
      envGet("SUPABASE_SERVICE_ROLE_KEY") ||
      keyFromJsonEnv("SUPABASE_SECRET_KEYS") ||
      envGet("SUPABASE_SECRET_KEY") ||
      "";
    const publicKey =
      envGet("SUPABASE_ANON_KEY") || keyFromJsonEnv("SUPABASE_PUBLISHABLE_KEYS") || adminKey;
    if (!url || !adminKey) {
      throw new ApiError(500, "server_not_configured", "サーバー設定が不足しています。管理者に連絡してください。");
    }
    return { url, adminKey, publicKey };
  }

  return {
    async getCallerUser(jwt: string) {
      const { url, publicKey } = supabaseConfig();
      const res = await fetch(url + "/auth/v1/user", {
        headers: { apikey: publicKey, Authorization: "Bearer " + jwt },
      });
      if (!res.ok) return null;
      const user = (await res.json()) as { id?: string };
      if (!user.id) return null;
      return { id: user.id };
    },
    async getProfileById(id: string) {
      const { url, adminKey } = supabaseConfig();
      const headers: Record<string, string> = { apikey: adminKey };
      if (!adminKey.startsWith("sb_")) headers.Authorization = "Bearer " + adminKey;
      const res = await fetch(
        url + "/rest/v1/staff_profiles?select=id,role,is_active&id=eq." +
          encodeURIComponent(id) + "&limit=1",
        { headers },
      );
      if (!res.ok) {
        throw new ApiError(500, "profile_lookup_failed", "職員情報の確認に失敗しました。時間をおいて再度お試しください。");
      }
      const rows = (await res.json()) as Profile[];
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    },
    getGeminiApiKey() {
      const key = envGet("GEMINI_API_KEY");
      return key && key.trim().length > 0 ? key.trim() : undefined;
    },
    async callGemini(args: GeminiCallArgs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
      try {
        const generationConfig: Record<string, unknown> = {
          temperature: args.temperature,
          maxOutputTokens: args.maxOutputTokens,
        };
        if (args.json) generationConfig.responseMimeType = "application/json";
        const res = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" +
            encodeURIComponent(args.model) + ":generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              // キーはヘッダーで渡す（URLクエリに入れない）
              "x-goog-api-key": args.apiKey,
            },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: args.prompt }] }],
              generationConfig,
            }),
            signal: controller.signal,
          },
        );
        const text = await res.text();
        let data: unknown = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch (_e) { /* JSONでない応答はエラー扱い（本文は返さない） */ }
        return { status: res.status, data };
      } finally {
        clearTimeout(timer);
      }
    },
    now() {
      return Date.now();
    },
  };
}

// Edge Function として実行されたときだけ待ち受ける（ローカル検証時は import のみ）
// ハンドラーは1つだけ作って使い回す（レート制限の記録を保持するため）
const denoRuntime = (globalThis as {
  Deno?: { serve: (handler: (req: Request) => Promise<Response>) => void };
}).Deno;
if (denoRuntime?.serve) {
  const handler = createHandler(createSupabaseDeps());
  denoRuntime.serve(handler);
}
