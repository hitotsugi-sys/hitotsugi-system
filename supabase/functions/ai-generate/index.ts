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
//   eval_sheet / trial_report
//     … hq / store_admin / staff（Porte本体は職員画面で、評価・引き継ぎシートと
//       体験利用報告書は職員一般の日常業務のため。氏名は画面側で伏せて送る前提）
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
  | "support_plan_detail"
  | "eval_sheet"
  | "trial_report";

interface Profile {
  id: string;
  role: Role;
  is_active: boolean;
}

export type ThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

interface GeminiCallArgs {
  apiKey: string;
  model: string;
  prompt: string;
  temperature: number;
  maxOutputTokens: number;
  json: boolean;
  responseJsonSchema?: Record<string, unknown>;
  thinkingLevel: ThinkingLevel;
  timeoutMs: number;
}

interface GeminiCallResult {
  status: number;
  data: unknown;
}

// 外部アクセスはこのインターフェース越しに行う（検証時にモックへ差し替える）
interface Deps {
  // JWTを検証して呼び出し元ユーザーを返す。無効なら null
  getCallerUser(jwt: string): Promise<{ id: string } | null>;
  getProfileById(id: string, callerJwt?: string): Promise<Profile | null>;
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

// gemini-2.5-flash は2026-12-01廃止で新規プロジェクトでは使えないため、現行モデルへ差し替え済み。
// 既定は精度優先の gemini-3.8-flash。404（未提供）・503（混雑）・429（枠超過）の
// ときは許可リスト内の別モデルへ切り替えて再試行する（下部ハンドラー参照）。
export const DEFAULT_MODEL = "gemini-3.8-flash";
export const LIGHT_MODEL = "gemini-3.5-flash-lite";
export const ALLOWED_MODELS: readonly string[] = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
];

// 混雑（503）・枠超過（429）・未提供（404）時のモデル切り替え順。
// 混雑と無料枠はモデルごとに別なので、同じモデルで再試行しても落ち続ける。
// 軽量→3.8→3.6、3.8→3.6→軽量、3.6→3.8→軽量 の順に許可リスト内を回る。
export function modelFallbackChain(startModel: string): string[] {
  const order = [startModel, DEFAULT_MODEL, "gemini-3.6-flash", LIGHT_MODEL];
  return order.filter((m, i) => ALLOWED_MODELS.includes(m) && order.indexOf(m) === i);
}

interface PurposeConfig {
  // 用途別の既定モデル。画面が model を明示した場合はそちらを優先する。
  // 軽い用途（テーマ提案・所感）は Flash-Lite、重い用途は 3.8 Flash。
  defaultModel: string;
  // 思考量。3.8 Flash の既定は MEDIUM で、テーマ提案のような小さい出力でも
  // 思考に時間を取られて60秒タイムアウトしたため、用途別に下げる。
  thinkingLevel: ThinkingLevel;
  // 1回目の Gemini 呼び出し上限。タイムアウト時は軽量モデルで1回だけ再試行する。
  timeoutMs: number;
  retryTimeoutMs: number;
  temperature: number;
  defaultMaxOutputTokens: number;
  maxMaxOutputTokens: number;
  maxPromptChars: number;
  // staff（職員一般）も呼べる用途か
  allowStaff: boolean;
  // 画面が json を指定しなかったときの JSONモード（responseMimeType）既定値。
  // 画面が json を明示すればそちらを優先する。
  defaultJson?: boolean;
  // JSON用途の構造化出力スキーマ（generationConfig.responseJsonSchema）。
  // responseMimeTypeだけでは項目名・型・件数が保証されず、配列ルートや
  // 項目欠けで画面側の解析が落ちるため、用途ごとに形式を固定する。
  responseJsonSchema?: Record<string, unknown>;
}

const str = { type: "string" } as const;
function objSchema(
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  // additionalProperties:false は公式対応だが、モデル側の文法生成で
  // 拒否・5xxになる余地を減らすため付けない（余分な項目は画面側検証で無視できる）。
  return { type: "object", properties, required };
}
function arrSchema(
  items: Record<string, unknown>,
  minItems: number,
  maxItems: number,
): Record<string, unknown> {
  return { type: "array", items, minItems, maxItems };
}

export const PURPOSE_RESPONSE_SCHEMAS: Partial<Record<Purpose, Record<string, unknown>>> = {
  training_course: objSchema({
    title: str,
    desc: str,
    caseSlides: arrSchema(objSchema({ heading: str, body: str }, ["heading", "body"]), 3, 5),
    keypoints: arrSchema(str, 4, 6),
    quizzes: arrSchema(objSchema({
      q: str,
      choices: arrSchema(str, 4, 4),
      ans: { type: "integer", minimum: 0, maximum: 3 },
      exp: str,
    }, ["q", "choices", "ans", "exp"]), 4, 4),
  }, ["title", "desc", "caseSlides", "keypoints", "quizzes"]),
  theme_suggest: objSchema({
    themes: arrSchema(objSchema({
      angle: str, category: str, title: str, desc: str, ytQuery: str,
    }, ["angle", "category", "title", "desc", "ytQuery"]), 5, 5),
  }, ["themes"]),
  committee_minutes: objSchema(
    { title: str, agenda: str, decisions: str },
    ["title", "agenda", "decisions"],
  ),
  case_review: objSchema(
    { title: str, problem: str, analysis: str, measures: str, report: str },
    ["title", "problem", "analysis", "measures", "report"],
  ),
  support_plan_goals: objSchema({ goals: arrSchema(str, 5, 5) }, ["goals"]),
  support_plan_detail: objSchema({
    plans: arrSchema(objSchema(
      { goal: str, role: str, support: str },
      ["goal", "role", "support"],
    ), 1, 10),
  }, ["plans"]),
  eval_sheet: objSchema({
    rhythmText: str,
    skills: arrSchema(objSchema(
      { item: str, rank: str, detail: str },
      ["item", "rank", "detail"],
    ), 5, 5),
    cautionText: str,
    accommodationsText: str,
    selfAdvocacyText: str,
    overallText: str,
  }, ["rhythmText", "skills", "cautionText", "accommodationsText",
      "selfAdvocacyText", "overallText"]),
  trial_report: objSchema({
    accuracyRank: str, accuracyText: str,
    speedRank: str, speedText: str,
    autonomyRank: str, autonomyText: str,
    commRank: str, commText: str,
    summary: str, futurePlan: str,
  }, ["accuracyRank", "accuracyText", "speedRank", "speedText",
      "autonomyRank", "autonomyText", "commRank", "commText",
      "summary", "futurePlan"]),
};

export const PURPOSE_CONFIG: Record<Purpose, PurposeConfig> = {
  // 研修コース生成（スライド＋要点＋クイズの長文JSON）
  // 思考はLOW: 必須項目・出力形式・クイズルールをプロンプトと構造化出力で
  // 固定済みのため、品質は指示側で担保できる。MEDIUMは待ち時間が長く、
  // 長文生成では思考分がそのまま体感待ちになる。
  training_course: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 75000,
    retryTimeoutMs: 30000,
    temperature: 0.4,
    // maxOutputTokensには思考トークンも含まれる（公式仕様）。小さくすると
    // 本文が途中で切れてJSONが壊れるため、思考分込みで十分に取る。
    // 思考LOW化と本文量の適正化に合わせ12288→8192（実出力は約4千トークン想定）。
    defaultMaxOutputTokens: 8192,
    maxMaxOutputTokens: 16384,
    maxPromptChars: 30000,
    allowStaff: false,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.training_course,
  },
  // テーマ別切り口の提案（5件の小さいJSON。軽量モデル＋思考最小で速く返す）
  theme_suggest: {
    defaultModel: LIGHT_MODEL,
    thinkingLevel: "MINIMAL",
    timeoutMs: 40000,
    retryTimeoutMs: 30000,
    temperature: 0.6,
    // 5件JSON自体は小さいが、思考トークン込みの上限のため1536では
    // 途切れ・項目欠けが起きた。4096を既定にする。
    defaultMaxOutputTokens: 4096,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 10000,
    allowStaff: false,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.theme_suggest,
  },
  // 委員会議事録の整形（事実系なので温度低め）
  committee_minutes: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 60000,
    retryTimeoutMs: 30000,
    temperature: 0.3,
    defaultMaxOutputTokens: 6144,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 20000,
    allowStaff: false,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.committee_minutes,
  },
  // 事例検討（匿名化済み入力が前提）
  case_review: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 60000,
    retryTimeoutMs: 30000,
    temperature: 0.3,
    defaultMaxOutputTokens: 6144,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 20000,
    allowStaff: false,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.case_review,
  },
  // 受講所感の下書き（短文）
  reflection: {
    defaultModel: LIGHT_MODEL,
    thinkingLevel: "MINIMAL",
    timeoutMs: 30000,
    retryTimeoutMs: 20000,
    temperature: 0.5,
    defaultMaxOutputTokens: 1024,
    maxMaxOutputTokens: 2048,
    maxPromptChars: 5000,
    allowStaff: true,
  },
  // 個別支援計画: 主訴 → 総合的な援助の方針（1〜2文、プレーンテキスト）
  support_plan_policy: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 45000,
    retryTimeoutMs: 30000,
    temperature: 0.4,
    defaultMaxOutputTokens: 2048,
    maxMaxOutputTokens: 4096,
    maxPromptChars: 10000,
    allowStaff: false,
  },
  // 個別支援計画: 長期・短期目標の候補5件（JSON配列）。
  // 再考案で候補の幅が要るため温度は0.5と少しだけ上げる。
  support_plan_goals: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 60000,
    retryTimeoutMs: 30000,
    temperature: 0.5,
    defaultMaxOutputTokens: 4096,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 10000,
    allowStaff: false,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.support_plan_goals,
  },
  // 個別支援計画: 具体的支援計画10件（到達目標／本人の役割／支援内容、JSON・出力大）
  support_plan_detail: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "MEDIUM",
    timeoutMs: 75000,
    retryTimeoutMs: 30000,
    temperature: 0.4,
    defaultMaxOutputTokens: 12288,
    maxMaxOutputTokens: 16384,
    maxPromptChars: 10000,
    allowStaff: false,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.support_plan_detail,
  },
  // 評価・引き継ぎシートのAI下書き（Porte本体・職員一般の日常業務）
  // 氏名は画面側で伏せ（ご本人様）、日報抜粋も氏名を除いて送る前提。
  eval_sheet: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 60000,
    retryTimeoutMs: 30000,
    temperature: 0.4,
    defaultMaxOutputTokens: 6144,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 20000,
    allowStaff: true,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.eval_sheet,
  },
  // 体験利用報告書のAI生成（Porte本体・職員一般の日常業務）
  // 対象者名は画面側で伏せ、経過記録中の氏名も除いて送る前提。
  trial_report: {
    defaultModel: DEFAULT_MODEL,
    thinkingLevel: "LOW",
    timeoutMs: 60000,
    retryTimeoutMs: 30000,
    temperature: 0.3,
    defaultMaxOutputTokens: 6144,
    maxMaxOutputTokens: 8192,
    maxPromptChars: 10000,
    allowStaff: true,
    defaultJson: true,
    responseJsonSchema: PURPOSE_RESPONSE_SCHEMAS.trial_report,
  },
};

const MAX_BODY_BYTES = 128 * 1024;
const MAX_TEMPERATURE = 1.0;
// 関数全体の予算。画面側120秒・Supabaseの応答待ち上限150秒より内側に収める。
export const GEMINI_TOTAL_BUDGET_MS = 110_000;
const GEMINI_TIMEOUT_MS = GEMINI_TOTAL_BUDGET_MS;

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
  const profile = await deps.getProfileById(user.id, m[1].trim());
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

  let model = cfg.defaultModel;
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
    // 古い画面キャッシュが小さい上限（例: テーマ1536）を送っても、
    // 思考トークンで本文が切れないよう用途別既定を下限にする。
    maxOutputTokens = Math.max(body.maxOutputTokens, cfg.defaultMaxOutputTokens);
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

// Geminiエラー本文から、キー・個人情報を含まない範囲で理由要約を取り出す。
// Google標準形式 { error: { code, message, status } } の status/message のみ使い、
// キーらしい文字列・URL・長い文字列は伏せて切り詰める。
export function summarizeGeminiError(data: unknown): string {
  const err = (data as { error?: { code?: unknown; message?: unknown; status?: unknown } } | null)?.error;
  if (!err || typeof err !== "object") return "";
  const parts: string[] = [];
  if (typeof err.status === "string" && /^[A-Z_]+$/.test(err.status)) parts.push(err.status);
  if (typeof err.message === "string" && err.message.trim()) {
    let msg = err.message.replace(/\s+/g, " ").trim();
    msg = msg.replace(/AIza[0-9A-Za-z_-]+/g, "[key]")
      .replace(/sb_(secret|publishable)_[0-9A-Za-z_-]+/g, "[key]")
      .replace(/https?:\/\/\S+/g, "[url]");
    if (msg.length > 240) msg = msg.slice(0, 240) + "…";
    parts.push(msg);
  }
  return parts.join(": ");
}

// Gemini応答を検証してテキストを取り出す。失敗理由は日本語メッセージで返す
function parseGeminiResult(result: GeminiCallResult): GeminiParsed {
  const data = (result.data ?? {}) as Record<string, unknown>;

  if (result.status < 200 || result.status >= 300) {
    const detail = summarizeGeminiError(data);
    const suffix = "（Gemini HTTP " + result.status + (detail ? " / " + detail : "") + "）";
    if (result.status === 400) {
      throw new ApiError(502, "ai_bad_request",
        "AIへのリクエストが受け付けられませんでした" + suffix + "。入力内容やモデル・スキーマ設定を確認してください。");
    }
    if (result.status === 401 || result.status === 403) {
      throw new ApiError(502, "ai_auth_failed",
        "AIの認証に失敗しました" + suffix + "。APIキーの設定を管理者が確認してください。");
    }
    if (result.status === 404) {
      throw new ApiError(502, "ai_model_unavailable",
        "指定されたAIモデルが見つかりません" + suffix + "。モデル名が現在も使えるか管理者が確認してください。");
    }
    if (result.status === 429) {
      throw new ApiError(429, "ai_quota_exceeded",
        "AIの利用上限に達しています" + suffix + "。時間をおくか、料金プラン・上限設定を管理者が確認してください。");
    }
    throw new ApiError(502, "ai_upstream_error",
      "AI側で一時的なエラーが発生しました" + suffix + "。時間をおいて再度お試しください。");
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
    if (finishReason === "MAX_TOKENS" || finishReason === "CONTINUATION") {
      throw new ApiError(
        502,
        "ai_max_tokens",
        "AIの出力が出力上限で途中で切れました（" + finishReason + "）。生成し直してください。",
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
    const requestStartedAt = deps.now();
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

      // モデル廃止・未提供（404）・混雑（503）・枠超過（429）で全滅しないよう、
      // 許可リスト内の別モデルへ切り替える。タイムアウト時は軽量モデルで
      // 1回だけ再試行する。合計は GEMINI_TOTAL_BUDGET_MS 内に収め、画面側120秒と
      // Supabaseの応答待ち上限150秒を超えないようにする。
      const cfg = PURPOSE_CONFIG[validated.purpose];
      const startedAt = requestStartedAt;
      const remainingMs = (): number =>
        GEMINI_TOTAL_BUDGET_MS - (deps.now() - startedAt);
      const callOnce = async (
        model: string,
        thinkingLevel: ThinkingLevel,
        timeoutMs: number,
        useSchema = true,
      ): Promise<GeminiCallResult> => {
        // 認証・職員確認の分も含め、予算の残りから2秒引いた範囲で打ち切る
        const capped = Math.max(1_000, Math.min(timeoutMs, remainingMs() - 2_000));
        try {
          return await deps.callGemini({
            apiKey, ...validated, model, thinkingLevel, timeoutMs: capped,
            responseJsonSchema: useSchema && validated.json
              ? cfg.responseJsonSchema
              : undefined,
          });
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
      };

      let usedModel = validated.model;
      let fallbackUsed = false;
      let timeoutRetryUsed = false;
      let schemaRetryUsed = false;
      let upstreamRetryUsed = false;
      let useSchema = !!(validated.json && cfg.responseJsonSchema);
      let thinkingLevel: ThinkingLevel = cfg.thinkingLevel;
      let result: GeminiCallResult | undefined;
      // 再試行の組み合わせ（最大6試行・時間予算内）:
      //   503/5xx・429・404 → 別モデルへ切り替え（混雑・無料枠はモデル別。
      //     スキーマは付けたまま切り替える。全モデルで落ちたら最後に
      //     スキーマなしで1回だけ拾う＝スキーマ起因の5xx対策）
      //   400 → スキーマなしで再試行
      //   タイムアウト → 軽量モデル＋思考最小で1回だけ再試行
      let justSwitchedModel = false;
      const chain = modelFallbackChain(validated.model);
      const triedModels = new Set<string>([usedModel]);
      const switchModel = (reason: string): boolean => {
        const next = chain.find((m) => !triedModels.has(m));
        if (!next) return false;
        console.error(
          "ai-generate: switching model", validated.purpose,
          usedModel, "->", next, reason,
        );
        usedModel = next;
        justSwitchedModel = true;
        triedModels.add(next);
        fallbackUsed = true;
        // 軽量モデルへ落とすときは思考を抑えて速く返す。
        // 軽量から上位へ上がるときは元の思考量のまま
        // （3.8のMINIMALは送信時にLOWへ補正される）。
        if (next === LIGHT_MODEL &&
            (thinkingLevel === "MEDIUM" || thinkingLevel === "HIGH")) {
          thinkingLevel = "LOW";
        }
        return true;
      };
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          result = await callOnce(
            usedModel, thinkingLevel,
            // 503等は数秒で返るため、切り替え先には1回目と同じ上限を与える
            // （予算の残りで頭打ちになる）。スキーマなし再試行等は短めでよい。
            attempt === 0 || justSwitchedModel ? cfg.timeoutMs : cfg.retryTimeoutMs,
            useSchema,
          );
        } catch (e) {
          if (!(e instanceof ApiError) || e.code !== "ai_timeout" ||
              timeoutRetryUsed || remainingMs() < 10_000) throw e;
          timeoutRetryUsed = true;
          justSwitchedModel = false;
          if (usedModel !== LIGHT_MODEL) fallbackUsed = true;
          usedModel = LIGHT_MODEL;
          triedModels.add(LIGHT_MODEL);
          thinkingLevel = "MINIMAL";
          console.error("ai-generate: timeout, retrying with light model", validated.purpose);
          continue;
        }
        justSwitchedModel = false;
        if (result.status >= 200 && result.status < 300) break;
        console.error(
          "ai-generate: gemini error", validated.purpose, usedModel,
          "http", result.status, "schema", useSchema ? "on" : "off",
          summarizeGeminiError(result.data) || "(no detail)",
        );
        if (remainingMs() < 10_000) break;
        if (result.status === 404 || result.status === 429 ||
            result.status >= 500) {
          if (switchModel("http " + result.status)) {
            if (result.status >= 500 || result.status === 429) {
              upstreamRetryUsed = true;
            }
            continue;
          }
          // 全モデルで落ちた: スキーマ起因の可能性を最後に1回だけ外して拾う
          if (result.status >= 500 && useSchema && !schemaRetryUsed) {
            useSchema = false;
            schemaRetryUsed = true;
            upstreamRetryUsed = true;
            continue;
          }
          break;
        }
        if (result.status === 400 && useSchema && !schemaRetryUsed) {
          useSchema = false;
          schemaRetryUsed = true;
          continue;
        }
        break;
      }
      if (!result) throw new ApiError(502, "ai_upstream_error", "AIから応答が返りませんでした。");

      const parsed = parseGeminiResult(result);
      return jsonResponse(200, {
        text: parsed.text,
        model: usedModel,
        ...(fallbackUsed || timeoutRetryUsed
          ? { requestedModel: validated.model, fallbackUsed: fallbackUsed || timeoutRetryUsed }
          : {}),
        ...(timeoutRetryUsed ? { timeoutRetryUsed: true } : {}),
        ...(schemaRetryUsed ? { schemaRetryUsed: true } : {}),
        ...(upstreamRetryUsed ? { upstreamRetryUsed: true } : {}),
        ...(fallbackUsed ? { modelFallbackUsed: true } : {}),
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

// 新形式キー（sb_secret_ / sb_publishable_）の環境変数はJSONで渡る場合があり、
// 構造（{"default": "..."} か入れ子か）に依存して値を取り違えると
// PostgREST が 401/403 を返し「職員情報の確認に失敗」になる。
// そのためJSON内のキーらしい文字列を全部候補として集め、順に試す。
export function collectKeyStrings(value: unknown, out: string[], depth: number): void {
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
    // default を先に試す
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
    // JSONでなければ単体のキー文字列として扱う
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

// キー種別に合わせたヘッダー。新形式キー（sb_...）はJWTではないため
// Authorization: Bearer には載せず apikey ヘッダーだけで送る。
function headersForKey(key: string): Record<string, string> {
  const h: Record<string, string> = { apikey: key };
  if (!key.startsWith("sb_")) h.Authorization = "Bearer " + key;
  return h;
}

interface SupabaseKeySet {
  url: string;
  adminKeys: string[];
  publicKeys: string[];
}

function supabaseKeySet(): SupabaseKeySet {
  const url = (envGet("SUPABASE_URL") || "").replace(/\/+$/, "");
  const adminKeys = dedupeStrings([
    envGet("SUPABASE_SERVICE_ROLE_KEY"),
    ...keyCandidatesFromJsonEnv("SUPABASE_SECRET_KEYS"),
    envGet("SUPABASE_SECRET_KEY"),
  ]);
  const publicKeys = dedupeStrings([
    envGet("SUPABASE_ANON_KEY"),
    ...keyCandidatesFromJsonEnv("SUPABASE_PUBLISHABLE_KEYS"),
    ...adminKeys,
  ]);
  if (!url || adminKeys.length === 0) {
    throw new ApiError(500, "server_not_configured", "サーバー設定が不足しています。管理者に連絡してください。");
  }
  return { url, adminKeys, publicKeys };
}

// staff_profiles を1件引く。HTTPエラーは status を返し、呼び出し側で次の候補を試す。
async function fetchProfileOnce(
  url: string,
  headers: Record<string, string>,
  id: string,
): Promise<{ status: number; profile: Profile | null }> {
  const res = await fetch(
    url + "/rest/v1/staff_profiles?select=id,role,is_active&id=eq." +
      encodeURIComponent(id) + "&limit=1",
    { headers },
  );
  if (!res.ok) return { status: res.status, profile: null };
  const rows = (await res.json()) as Profile[];
  return { status: res.status, profile: Array.isArray(rows) && rows.length > 0 ? rows[0] : null };
}

// 職員情報の照会。管理キー候補を順に試し、全部だめなら呼び出し元本人の
// JWTでも引く（画面側 auth-guard と同じ経路。id=本人の行だけを引くため、
// 役割はDBの行から読むので申告詐称にはならない）。
// 空配列（RLSで見えない等）も「見つからない」と即断せず次の候補を試す。
export async function lookupProfile(id: string, callerJwt?: string): Promise<Profile | null> {
  const { url, adminKeys, publicKeys } = supabaseKeySet();
  let lastStatus = 0;
  const attempts: Array<Record<string, string>> = adminKeys.map(headersForKey);
  if (callerJwt && publicKeys.length > 0) {
    attempts.push({ apikey: publicKeys[0], Authorization: "Bearer " + callerJwt });
  }
  for (const headers of attempts) {
    let result: { status: number; profile: Profile | null };
    try {
      result = await fetchProfileOnce(url, headers, id);
    } catch (_e) {
      lastStatus = 0;
      continue;
    }
    lastStatus = result.status;
    if (result.profile) return result.profile;
    // 200で空・401/403等は次の候補へ。それ以外のエラーも候補を変えて再試行する
  }
  if (lastStatus >= 200 && lastStatus < 300) return null; // 全候補で空＝本当に未登録
  console.error("profile lookup failed", "http", lastStatus || "network");
  throw new ApiError(
    500,
    "profile_lookup_failed",
    "職員情報の確認に失敗しました" + (lastStatus ? "（HTTP " + lastStatus + "）" : "") +
      "。時間をおいて再度お試しください。",
  );
}

async function fetchCallerUser(jwt: string): Promise<{ id: string } | null> {
  const { url, publicKeys } = supabaseKeySet();
  for (const key of publicKeys) {
    const res = await fetch(url + "/auth/v1/user", {
      headers: { apikey: key, Authorization: "Bearer " + jwt },
    });
    if (!res.ok) continue;
    const user = (await res.json()) as { id?: string };
    if (user.id) return { id: user.id };
  }
  return null;
}

// Gemini 3.5 Flash-Lite / 3.6 Flash 以降は temperature / topP / topK が
// 無視され、将来のモデルではエラーになる公式仕様のため、サンプリング
// パラメータは送らない（画面・用途別の温度指定は互換のため受け取るだけ）。
// maxOutputTokens と responseMimeType（JSONモード）は現行モデルでも有効。
// モデルごとに使える思考レベルが違う（3.8 Flash は MINIMAL 不可で LOW が下限、
 // 3.5 Flash-Lite / 3.6 Flash は MINIMAL 可）。公式ドキュメントの対応表に合わせる。
export function normalizeThinkingLevel(
  model: string,
  level: ThinkingLevel,
): ThinkingLevel {
  if (level === "MINIMAL" && model === "gemini-3.8-flash") return "LOW";
  return level;
}

export function buildGenerationConfig(args: {
  model?: string;
  maxOutputTokens: number;
  json: boolean;
  responseJsonSchema?: Record<string, unknown>;
  thinkingLevel?: ThinkingLevel;
}): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: args.maxOutputTokens,
  };
  if (args.json) {
    generationConfig.responseMimeType = "application/json";
    // 構造化出力: 項目名・型・件数を形式として強制する（公式: responseJsonSchema）
    if (args.responseJsonSchema) {
      generationConfig.responseJsonSchema = args.responseJsonSchema;
    }
  }
  if (args.thinkingLevel) {
    generationConfig.thinkingConfig = {
      thinkingLevel: normalizeThinkingLevel(args.model || DEFAULT_MODEL, args.thinkingLevel),
    };
  }
  return generationConfig;
}

function createSupabaseDeps(): Deps {
  return {
    getCallerUser: (jwt: string) => fetchCallerUser(jwt),
    getProfileById: (id: string, callerJwt?: string) => lookupProfile(id, callerJwt),
    getGeminiApiKey() {
      const key = envGet("GEMINI_API_KEY");
      return key && key.trim().length > 0 ? key.trim() : undefined;
    },
    async callGemini(args: GeminiCallArgs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), args.timeoutMs || GEMINI_TIMEOUT_MS);
      try {
        const generationConfig = buildGenerationConfig(args);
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

const denoRuntime = (globalThis as {
  Deno?: { serve: (handler: (req: Request) => Promise<Response>) => void };
}).Deno;
if (denoRuntime?.serve) {
  const handler = createHandler(createSupabaseDeps());
  denoRuntime.serve(handler);
}
