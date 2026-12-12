import express, { type Express, type RequestHandler, type Router } from 'express';
import { pinoHttp } from 'pino-http';
import { errorHandler } from './lib/http/createApiHandler.js';
import { logger } from './lib/logger.js';
import { currentRequestId, requestContext } from './middleware/requestContext.js';
import { healthRouter } from './routes/health.js';

/**
 * createApp の依存（テスト容易性のため注入式）。
 * - apiGate: /api 配下に一律適用する requireAuth。本番は requireAuthFromEnv()。
 * - apiRouter: /api 配下のリソース群 Router。
 * 省略時は /api をマウントしない（health 単体・既存テストの後方互換）。
 */
export interface AppOptions {
  apiGate?: RequestHandler;
  apiRouter?: Router;
}

/**
 * Express app 構築（上流 2 RestApi → 単一 Express 統合）。
 * 適用順序：相関コンテキスト → アクセスログ → health（認証外）
 *   → /api（requireAuth ゲート → JSON 本文の解析 → リソース Router）→ エラー整形（最外）。
 */
export function createApp(options: AppOptions = {}): Express {
  const app = express();

  // 相関 ID（request_id）採番と AsyncLocalStorage への保存。アクセスログより前。
  app.use(requestContext);

  // アクセスログ。req.id を request_id に揃え、HTTP 完了を
  // event=request_completed / 失敗を event=request_failed として明示出力する（pino-http
  // デフォルトの "request completed" body を昇格）。component は 'api.http' に固定。
  app.use(
    pinoHttp({
      logger,
      genReqId: () => currentRequestId() ?? '',
      customProps: () => ({ component: 'api.http' }),
      customSuccessObject: (_req, _res, val) => ({ ...(val as object), event: 'request_completed' }),
      customErrorObject: (_req, _res, _err, val) => ({ ...(val as object), event: 'request_failed' }),
    }),
  );

  // 添付ファイルは base64 で predict ボディに inline されるため、Express 既定の 100kb では
  // 数百 KB の文書でも 413(request entity too large) になる。
  // 既定 48mb：web の上限（文書 5 件 × 4.5MB ＋ 画像 3 件 × 2MB ＝ 28.5MB）を base64 にすると
  // 約 38MB になる。件数は文書と画像で別々に数えられるので、同時に目一杯載せられる。
  // compose の既定（deploy）も 48mb で、ここは **compose を使わずに api を単体で起動したとき**にも
  // 添付が通るようにするための同じ値。env で可変（大きな inline は別途モデルの文脈長に従う）。
  // inflate: false は GHSA-27r3-jxmh-p828（body-parser の圧縮本文の扱い）の回避策として入れた。
  // body-parser は 2.4.0（GHSA-27r3-jxmh-p828 修正済み）。inflate: false は多層防御として残す
  // （api は圧縮した要求の本文を受けないので、Content-Encoding 付きの本文は展開せずに拒む）。
  // 外すかは別に判断する。
  //
  // 解析は /api の認証ゲートの後でだけ行う（下の api Router の中）。ゲートより前に置くと、
  // トークンの無い要求の本文まで上限いっぱい読み込んで JSON.parse することになり、
  // 認証の無い利用者がメモリと CPU を使えてしまう。ゲート（requireAuth）はヘッダーだけを読み、
  // health は GET だけで本文を使わない。
  const jsonBody = express.json({
    limit: process.env.API_JSON_BODY_LIMIT ?? '48mb',
    inflate: false,
  });

  // health は認証外（docker compose up 起動確認・ヘルスチェック）。本文は解析しない。
  app.use(healthRouter);

  // /api：全ルート共通 requireAuth ゲート配下にリソース Router を配置（B-1）。
  // 本文の解析はゲートを通った要求に限る。
  if (options.apiGate) {
    const api = express.Router();
    api.use(options.apiGate);
    api.use(jsonBody);
    if (options.apiRouter) {
      api.use(options.apiRouter);
    }
    app.use('/api', api);
  }

  // エラー整形は最外層（B-3：ApiError→status+{error}／zod→400／他→500 固定）。
  app.use(errorHandler);

  return app;
}
