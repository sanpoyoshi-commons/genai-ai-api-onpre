import { type ChildProcess, fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 文書の解析（PDF・HTML・docx・xlsx）を、API とは別の子プロセスで動かす。
 *
 * 解析器（pdf.js・node-html-parser・mammoth・read-excel-file）は、細工した小さな入力で長い時間や
 * 大きなメモリを使いうる。同じプロセスで動かすと、その間 API 全体が止まり、メモリも API のものを食う。
 * そこで次の 4 つで囲う。
 *
 * 1. **期限**：`timeoutMs` を過ぎたら子プロセスを SIGKILL で止めて `timeout` を返す
 *    （解析器の中の await を待たない）。
 * 2. **メモリ**：子プロセスに `--max-old-space-size` を付ける。ヒープの外（展開したバイト列など）は
 *    これで止まらないので、Linux では子プロセスの RSS を `/proc` で見張り、上限を超えたら止める。
 *    どちらで止まっても `memory` を返す。
 * 3. **同時実行数**：1 プロセスあたり `MAX_CONCURRENT_PARSES` 件まで。空きを待つ時間も期限に数える。
 * 4. **環境変数を渡さない**：子プロセスには接続先や鍵などの環境変数を渡さない（解析器は使わない）。
 *
 * worker_threads ではなく子プロセスにしたのは、Worker のヒープの上限に当たったとき、入力によっては
 * Worker だけでなくプロセス全体が異常終了したため（2026-12-06 に実測：20MiB の HTML を
 * 上限 256MiB の Worker で解析）。子プロセスなら落ちるのは子だけで済む。
 */

/** 子プロセスで解析する区分。 */
export type IsolatedKind = 'pdf' | 'html' | 'docx' | 'xlsx';

/** 子プロセスへ渡す依頼。 */
export interface ParseRequest {
  kind: IsolatedKind;
  bytes: Uint8Array;
  maxPages: number;
  maxChars: number;
  /** 子プロセスの中での期限（ms）。止められる所で止めるだけで、確実な打ち切りは親が行う。 */
  timeoutMs: number;
}

/** 子プロセスからの返事。 */
export type ParseReply =
  | { ok: true; text: string; pages?: number; extractedPages?: number; truncated?: boolean }
  | {
      ok: false;
      reason: 'zip_too_large' | 'zip_unreadable' | 'sheet_too_large' | 'pdf_too_large' | 'timeout' | 'error';
    };

/** 解析の結果。子プロセスの返事に、親が決める `memory`（メモリの上限）と `timeout` を足したもの。 */
export type IsolatedParseOutcome = ParseReply | { ok: false; reason: 'memory' | 'timeout' | 'error' };

export interface IsolatedParseOptions {
  maxPages: number;
  maxChars: number;
  /** 1 件あたりの期限（ms）。空きを待つ時間も含む。 */
  timeoutMs: number;
  /** 子プロセスのヒープの上限（MiB）。 */
  maxHeapMb: number;
  /** 時計。既定は Date.now。テストが時間切れを決定的に起こすための seam。 */
  now?: () => number;
}

/** 1 プロセスあたりの同時の解析の上限。 */
export const MAX_CONCURRENT_PARSES = 2;
/** 子プロセスのヒープの上限の既定（MiB）。 */
export const DEFAULT_PARSE_HEAP_MB = 256;
/**
 * RSS の上限＝ヒープの上限＋この値（MiB）。ヒープの外に置かれる分（pdf.js が展開したバイト列・
 * 読み込んだ解析器のコードなど）の余裕。PDF の展開の合計の上限（256MiB）を、展開時の複製を
 * 含めて収められる値にしている。
 */
export const RSS_HEADROOM_MB = 512;
/** RSS を見る間隔（ms）。 */
const RSS_POLL_MS = 50;

/** 同時実行数の上限（待ちには期限がある）。 */
export interface Limiter {
  /** 空きを待つ。`timeoutMs` までに空かなければ false。 */
  acquire(timeoutMs: number): Promise<boolean>;
  release(): void;
  /** 実行中の件数。 */
  active(): number;
  /** 待っている件数。 */
  waiting(): number;
}

export function createLimiter(max: number): Limiter {
  let running = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire(timeoutMs) {
      if (running < max) {
        running += 1;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          running += 1;
          resolve(true);
        };
        const timer = setTimeout(
          () => {
            const index = waiters.indexOf(wake);
            if (index >= 0) {
              waiters.splice(index, 1);
            }
            resolve(false);
          },
          Math.max(0, timeoutMs),
        );
        waiters.push(wake);
      });
    },
    release() {
      running -= 1;
      waiters.shift()?.();
    },
    active: () => running,
    waiting: () => waiters.length,
  };
}

const limiter = createLimiter(MAX_CONCURRENT_PARSES);

/**
 * 子プロセスの入口のファイル。開発とテスト（tsx）では `.ts`、ビルドした本番（`dist/`）では `.js` を
 * 指す（このファイル自身の拡張子に合わせる）。
 */
function childEntry(): string {
  const self = fileURLToPath(import.meta.url);
  return path.join(path.dirname(self), `parseChild${path.extname(self)}`);
}

/** 親の起動オプションのうち、子に引き継ぐもの（TypeScript の読み込みなど）。値を取るものは値も。 */
const INHERITED_FLAGS_WITH_VALUE = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader', '--conditions', '-C']);
const INHERITED_FLAGS = new Set(['--enable-source-maps', '--no-warnings', '--no-deprecation']);

/**
 * 子に渡す起動オプション。デバッガ（`--inspect`）やテストランナーの指定は引き継がない
 * （同じポートを取り合う・子がテストとして動く、を避ける）。
 */
export function childExecArgv(parent: readonly string[], maxHeapMb: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < parent.length; i++) {
    const arg = parent[i] ?? '';
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (INHERITED_FLAGS_WITH_VALUE.has(name)) {
      if (eq >= 0) {
        out.push(arg);
      } else if (i + 1 < parent.length) {
        out.push(arg, parent[i + 1] ?? '');
        i += 1;
      }
    } else if (INHERITED_FLAGS.has(arg)) {
      out.push(arg);
    }
  }
  out.push(`--max-old-space-size=${maxHeapMb}`);
  return out;
}

/** 子に渡す環境変数。秘密を含みうる親の環境変数は渡さない（tsx の設定だけは開発用に通す）。 */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_ENV' || key.startsWith('TSX_')) {
      env[key] = value;
    }
  }
  return env;
}

/** 子プロセスの RSS（バイト）。`/proc` が無い環境では undefined（見張りをしない）。 */
async function residentBytes(pid: number): Promise<number | undefined> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    return match ? Number(match[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

/** 渡すバイト列を、それだけの大きさの ArrayBuffer にする（大きな buffer の一部だと全体が複製されるため）。 */
function compact(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
}

/**
 * 子プロセスで 1 件を解析する。例外は投げず、結果の区分で返す。
 */
export async function runIsolatedParse(
  kind: IsolatedKind,
  bytes: Uint8Array,
  options: IsolatedParseOptions,
): Promise<IsolatedParseOutcome> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;

  const waitMs = deadline - now();
  if (waitMs <= 0 || !(await limiter.acquire(waitMs))) {
    return { ok: false, reason: 'timeout' };
  }
  try {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { ok: false, reason: 'timeout' };
    }
    return await runChild(
      {
        kind,
        bytes: compact(bytes),
        maxPages: options.maxPages,
        maxChars: options.maxChars,
        timeoutMs: remaining,
      },
      remaining,
      options.maxHeapMb,
    );
  } finally {
    limiter.release();
  }
}

function runChild(request: ParseRequest, timeoutMs: number, maxHeapMb: number): Promise<IsolatedParseOutcome> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = fork(childEntry(), [], {
        execArgv: childExecArgv(process.execArgv, maxHeapMb),
        env: childEnv(),
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
    } catch {
      resolve({ ok: false, reason: 'error' });
      return;
    }

    let settled = false;
    /** 親が止めた理由（止めていなければ undefined）。 */
    let stoppedFor: 'timeout' | 'memory' | undefined;
    const rssLimit = (maxHeapMb + RSS_HEADROOM_MB) * 1024 * 1024;

    const finish = (outcome: IsolatedParseOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      resolve(outcome);
    };
    const stop = (reason: 'timeout' | 'memory') => {
      stoppedFor = reason;
      finish({ ok: false, reason });
    };

    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    const watch = setInterval(() => {
      const pid = child.pid;
      if (pid === undefined) {
        return;
      }
      void residentBytes(pid).then((rss) => {
        if (rss !== undefined && rss > rssLimit) {
          stop('memory');
        }
      });
    }, RSS_POLL_MS);

    child.once('message', (reply: ParseReply) => finish(reply));
    child.once('error', () => finish({ ok: false, reason: stoppedFor ?? 'error' }));
    child.once('exit', (code, signal) => {
      if (stoppedFor) {
        return;
      }
      // 返事の前に終わった。ヒープの上限（V8 が abort する）か、OS に止められた（OOM killer）なら
      // メモリの上限として扱う。
      const outOfMemory = signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134 || code === 137;
      if (outOfMemory) {
        finish({ ok: false, reason: 'memory' });
        return;
      }
      // 正常に終わった直後は、返事の受け取りがまだ済んでいないことがあるので 1 拍待つ。
      setImmediate(() => finish({ ok: false, reason: 'error' }));
    });

    child.send(request, (err) => {
      if (err) {
        finish({ ok: false, reason: 'error' });
      }
    });
  });
}
