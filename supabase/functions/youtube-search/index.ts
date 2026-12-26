// =====================================================================
// youtube-search — ひとつぎ 研修アカデミー YouTube動画検索用 Supabase Edge Function
//
// 目的:
//   研修作成ウィザードの参考動画検索を、YouTube Data API v3 の正式な
//   search.list で行う。APIキーは画面・端末・公開ファイルに出さず、
//   サーバー側（この関数）だけで使う。キーは Supabase のシークレット
//   YOUTUBE_API_KEY からのみ読む。
//
// なぜ必要か:
//   旧実装はキーなしで r.jina.ai 経由に YouTube 検索結果ページを
//   スクレイピングしていた。取得に失敗・空になると、画面側が
//   定番動画ライブラリ（感染症・BCP等）を検索結果の顔で表示してしまい、
//   「検索語と違うものしか出ない」状態になっていた。
//   正式APIなら検索語どおりの結果が返り、失敗時は理由を返せる。
//
// 権限:
//   hq / store_admin のみ（研修作成は管理者操作であり、search.list は
//   1回100クォータ単位と重いため。既定クォータ10,000単位/日＝約100回/日）。
//   register（レジ用）・staff（職員一般）・退職者・未ログインは拒否。
//
// 安全側の設計判断:
//   - 呼び出し元は Authorization のJWTを Auth API で検証し、
//     staff_profiles の is_active / role で許可を決める。本文の申告は信用しない。
//   - 検索語は100文字まで、件数は最大12件。order=relevance、
//     regionCode=JP、relevanceLanguage=ja、safeSearch=moderate を固定し、
//     画面から検索条件をいじれないようにする。
//   - キーは X-goog-api-key ヘッダーで渡す（URLクエリに入れない）。
//   - キー・検索語はログにも応答にも含めない。YouTube側のエラー本文も
//     そのまま返さず、理由が分かる日本語メッセージに置き換える。
//   - レート制限はユーザー単位・関数内メモリの簡易制限（1分5回 / 1時間30回）。
//     クォータ上限の保証ではない（ai-generate と同じ割り切り）。
//
// デプロイ: Supabase GitHub連携（hitotsugi-system / main）で main への push により
//           自動デプロイされる想定。Verify JWT は ON（config.toml でも true）。
//           シークレット YOUTUBE_API_KEY の登録手順は「AI接続復旧手順書.md」追記分。
//
// 外部importなし（fetchで Auth API / PostgREST / YouTube Data API を直接呼ぶ）ため、
// ローカルでもモック検証できる（Depsインターフェースで差し替え可能）。
// =====================================================================

type Role = "hq" | "store_admin" | "staff" | "register";

interface Profile {
  id: string;
  role: Role;
  is_active: boolean;
}

export interface YouTubeVideoItem {
  id: string;
  title: string;
  author: string;
  thumbnail: string;
  publishedAt: string;
  description: string;
}

interface YouTubeCallArgs {
  apiKey: string;
  query: string;
  maxResults: number;
}

interface YouTubeCallResult {
  status: number;
  data: unknown;
}

// 外部アクセスはこのインターフェース越しに行う（検証時にモックへ差し替える）
interface Deps {
  getCallerUser(jwt: string): Promise<{ id: string } | null>;
  getProfileById(id: string, callerJwt?: string): Promise<Profile | null>;
  // シークレット YOUTUBE_API_KEY。未設定なら undefined
  getYouTubeApiKey(): string | undefined;
  // YouTube Data API search.list 呼び出し。タイムアウト時は AbortError 等の例外
  callYouTubeSearch(args: YouTubeCallArgs): Promise<YouTubeCallResult>;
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

export const MAX_QUERY_CHARS = 100;
export const DEFAULT_MAX_RESULTS = 12;
export const MAX_MAX_RESULTS = 12;

const MAX_BODY_BYTES = 16 * 1024;
const YOUTUBE_TIMEOUT_MS = 20_000;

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

// 呼び出し元が在籍中の管理者であることを確認する
async function requireAdmin(deps: Deps, req: Request): Promise<Profile> {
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
    throw new ApiError(403, "register_forbidden", "レジ用アカウントでは動画検索は使えません。");
  }
  if (profile.role !== "hq" && profile.role !== "store_admin") {
    throw new ApiError(
      403,
      "admin_only",
      "動画検索は管理者だけが使えます。管理者アカウントでログインしてください。",
    );
  }
  return profile;
}

interface ValidatedRequest {
  query: string;
  maxResults: number;
}

function validateBody(body: Record<string, unknown>): ValidatedRequest {
  if (typeof body.query !== "string" || body.query.trim().length === 0) {
    throw new ApiError(400, "invalid_query", "検索キーワードが空です。");
  }
  const query = body.query.trim().replace(/\s+/g, " ");
  if (query.length > MAX_QUERY_CHARS) {
    throw new ApiError(
      413,
      "query_too_long",
      `検索キーワードが長すぎます（上限${MAX_QUERY_CHARS}文字）。短くしてください。`,
    );
  }
  let maxResults = DEFAULT_MAX_RESULTS;
  if (body.maxResults !== undefined && body.maxResults !== null) {
    if (
      typeof body.maxResults !== "number" ||
      !Number.isInteger(body.maxResults) ||
      body.maxResults < 1 ||
      body.maxResults > MAX_MAX_RESULTS
    ) {
      throw new ApiError(
        400,
        "invalid_max_results",
        `maxResultsは1〜${MAX_MAX_RESULTS}の整数で指定してください。`,
      );
    }
    maxResults = body.maxResults;
  }
  return { query, maxResults };
}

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
        `動画検索の回数が多すぎます（${limit.label}に${limit.max}回まで）。少し時間をおいて再度お試しください。`,
      );
    }
  }
  recent.push(nowMs);
  hits.set(userId, recent);
  if (hits.size > 500) {
    for (const [id, times] of hits) {
      if (times.every((t) => nowMs - t >= longest)) hits.delete(id);
    }
  }
}

// YouTube API の snippet はタイトル等に HTMLエンティティ（&quot; 等）を含む
export function decodeHtmlEntities(s: string): string {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&amp;/g, "&");
}

// YouTube応答を検証して動画一覧を取り出す。失敗理由は日本語メッセージで返す
export function parseYouTubeResult(result: YouTubeCallResult): YouTubeVideoItem[] {
  const data = (result.data ?? {}) as Record<string, unknown>;

  if (result.status < 200 || result.status >= 300) {
    // YouTube側のエラー本文は返さない（キーや入力が混ざる余地を断つ）。
    // クォータ超過だけは error.errors[].reason で見分けて案内を分ける。
    const errObj = (data.error ?? {}) as Record<string, unknown>;
    const errors = Array.isArray(errObj.errors) ? errObj.errors : [];
    const reasons = errors
      .map((e) => (e as Record<string, unknown>)?.reason)
      .filter((r): r is string => typeof r === "string");
    if (
      result.status === 403 &&
      (reasons.includes("quotaExceeded") || reasons.includes("dailyLimitExceeded"))
    ) {
      throw new ApiError(
        429,
        "youtube_quota_exceeded",
        "YouTube検索の1日の利用上限に達しました。明日以降に再度お試しください（定番動画は使えます）。",
      );
    }
    if (result.status === 400) {
      throw new ApiError(
        502,
        "youtube_bad_request",
        "YouTube検索のリクエストが受け付けられませんでした。検索キーワードを見直してください。",
      );
    }
    if (result.status === 401 || result.status === 403) {
      throw new ApiError(
        502,
        "youtube_auth_failed",
        "YouTube検索の認証に失敗しました。APIキーの設定（有効か・YouTube Data APIが有効化されているか）を管理者が確認してください。",
      );
    }
    if (result.status === 429) {
      throw new ApiError(
        429,
        "youtube_quota_exceeded",
        "YouTube検索の利用上限に達しています。時間をおいて再度お試しください。",
      );
    }
    throw new ApiError(
      502,
      "youtube_upstream_error",
      "YouTube側でエラーが発生しました。時間をおいて再度お試しください。",
    );
  }

  const items = Array.isArray(data.items) ? data.items : [];
  const out: YouTubeVideoItem[] = [];
  for (const raw of items) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const idObj = (item.id ?? {}) as Record<string, unknown>;
    const videoId = typeof idObj.videoId === "string" ? idObj.videoId : "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
    if (out.some((v) => v.id === videoId)) continue;
    const snippet = (item.snippet ?? {}) as Record<string, unknown>;
    const thumbs = (snippet.thumbnails ?? {}) as Record<string, unknown>;
    const thumb =
      ((thumbs.medium ?? {}) as Record<string, unknown>).url ||
      ((thumbs.default ?? {}) as Record<string, unknown>).url ||
      "";
    out.push({
      id: videoId,
      title: decodeHtmlEntities(String(snippet.title || "")).trim() || "（タイトルなし）",
      author: decodeHtmlEntities(String(snippet.channelTitle || "")).trim() || "YouTube",
      thumbnail: typeof thumb === "string" && thumb.startsWith("https://")
        ? thumb
        : "https://i.ytimg.com/vi/" + videoId + "/mqdefault.jpg",
      publishedAt: typeof snippet.publishedAt === "string" ? snippet.publishedAt : "",
      description: decodeHtmlEntities(String(snippet.description || "")).trim().slice(0, 300),
    });
  }
  return out;
}

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const hits = new Map<string, number[]>();

  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
      return errorResponse(new ApiError(405, "method_not_allowed", "POSTで呼び出してください。"));
    }
    try {
      const raw = await req.text();
      if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
        throw new ApiError(413, "body_too_large", "リクエストが大きすぎます。検索キーワードを短くしてください。");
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

      const profile = await requireAdmin(deps, req);
      const validated = validateBody(body);

      const apiKey = deps.getYouTubeApiKey();
      if (!apiKey) {
        throw new ApiError(
          503,
          "youtube_not_configured",
          "YouTube検索は未接続（キー未設定）です。管理者がSupabaseのシークレット YOUTUBE_API_KEY を登録してください。",
        );
      }

      checkRateLimit(hits, profile.id, deps.now());

      let result: YouTubeCallResult;
      try {
        result = await deps.callYouTubeSearch({ apiKey, ...validated });
      } catch (e) {
        const name = (e as Error)?.name || "";
        if (name === "AbortError" || name === "TimeoutError") {
          throw new ApiError(
            504,
            "youtube_timeout",
            "YouTube検索の応答が時間内に返りませんでした。時間をおいて再度お試しください。",
          );
        }
        console.error("youtube-search: youtube call failed", name || "Error");
        throw new ApiError(
          502,
          "youtube_network_error",
          "YouTubeへ接続できませんでした。時間をおいて再度お試しください。",
        );
      }

      const items = parseYouTubeResult(result);
      return jsonResponse(200, { items, query: validated.query });
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e);
      console.error("youtube-search: unexpected error", (e as Error)?.name || "Error");
      return errorResponse(
        new ApiError(500, "internal_error", "サーバー側でエラーが発生しました。時間をおいて再度お試しください。"),
      );
    }
  };
}

// ---------------------------------------------------------------------
// 本番用 Deps（ai-generate と同じ環境変数の読み方）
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

function createSupabaseDeps(): Deps {
  return {
    getCallerUser: (jwt: string) => fetchCallerUser(jwt),
    getProfileById: (id: string, callerJwt?: string) => lookupProfile(id, callerJwt),
    getYouTubeApiKey() {
      const key = envGet("YOUTUBE_API_KEY");
      return key && key.trim().length > 0 ? key.trim() : undefined;
    },
    async callYouTubeSearch(args: YouTubeCallArgs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), YOUTUBE_TIMEOUT_MS);
      try {
        const params = new URLSearchParams({
          part: "snippet",
          type: "video",
          maxResults: String(args.maxResults),
          order: "relevance",
          regionCode: "JP",
          relevanceLanguage: "ja",
          safeSearch: "moderate",
          q: args.query,
        });
        const res = await fetch(
          "https://www.googleapis.com/youtube/v3/search?" + params.toString(),
          {
            method: "GET",
            headers: {
              // キーはヘッダーで渡す（URLクエリに入れない）
              "X-goog-api-key": args.apiKey,
            },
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
