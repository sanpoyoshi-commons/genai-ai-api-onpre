import { decodeJobMessage, type ExAppJobMessage } from '../lib/exapp/jobMessage.js';
import { logger } from '../lib/logger.js';
import type { FileStorage } from '../lib/storage/fileStorage.js';
import type { HistoryKey, HistoryStatus, InvokeHistoryRepository } from '../repositories/invokeHistoryRepository.js';
import type { ReceivedJob } from '../lib/queue/exAppQueue.js';
import type { JobProcessor, JobResult } from './pollExAppStatus.js';

/**
 * ExApp 実行状態確認の結果（worker の seam 出力）。
 * done=false なら未完了（可視性延長で再配信）、true なら完了として履歴へ書き戻す。
 */
export interface ExAppStatusResult {
  done: boolean;
  status?: Extract<HistoryStatus, 'success' | 'error'>;
  outputs?: unknown;
}

/**
 * 外部 ExApp の実行状態を確認する seam。
 *
 * 実装本体（ExApp config のエンドポイント呼び出し・LLM 抽象化層経由の結果取得・10KB 超 /
 * base64 の SeaweedFS 退避）は外部 ExApp サービス／LLM 抽象化層 導入後に差し込む。
 * この境界を seam として切り、履歴更新メカニクス（Prisma）までを縦スライスする。
 */
export type ExAppStatusChecker = (
  message: ExAppJobMessage,
  job: ReceivedJob,
  /** ジョブ全体の期限。切れたら外部への呼び出しを中断する。 */
  signal?: AbortSignal,
) => Promise<ExAppStatusResult>;

export interface ProcessExAppJobDeps {
  histories: Pick<InvokeHistoryRepository, 'updateResult' | 'failIfRunning'>;
  checkStatus: ExAppStatusChecker;
  /**
   * 成果物の退避先。履歴が実行中に消えたとき、そのジョブのために書いた成果物を消すのに使う。
   * 未指定・bucket 未設定なら消さない。
   */
  artifacts?: { storage: Pick<FileStorage, 'deleteObject'>; bucket: string | undefined };
  /**
   * ジョブ 1 件を受信してよい回数の上限。これを超えて受信したら、外部を呼ばずに履歴を error にして
   * 完了扱いにする（待ち行列から消す）。未指定なら上限なし。
   */
  maxReceiveCount?: number;
}

const log = logger.child({ component: 'api.worker.exapp' });

function toHistoryKey(message: ExAppJobMessage): HistoryKey {
  return {
    teamId: message.teamId,
    exAppId: message.exAppId,
    userId: message.userId,
    createdDate: new Date(message.createdDate),
  };
}

/** 結果の outputs に載っている成果物の参照（s3://bucket/key）を取り出す。 */
function artifactUrls(outputs: unknown): string[] {
  if (typeof outputs !== 'object' || outputs === null) {
    return [];
  }
  const list = (outputs as { artifacts?: unknown }).artifacts;
  if (!Array.isArray(list)) {
    return [];
  }
  return list
    .map((a) => (typeof a === 'object' && a !== null ? (a as { s3Url?: unknown }).s3Url : undefined))
    .filter((u): u is string => typeof u === 'string');
}

/**
 * 履歴が消えたジョブの成果物を消す。消すのは、そのジョブの履歴キーで作った置き場所
 * （bucket/userId/exAppId/作成時刻ms/）の下を指す参照だけ。消すのに失敗しても、ジョブは終える（ログだけ残す）。
 */
async function removeOrphanedArtifacts(
  artifacts: ProcessExAppJobDeps['artifacts'],
  key: HistoryKey,
  outputs: unknown,
): Promise<void> {
  if (!artifacts?.bucket) {
    return;
  }
  const prefix = `s3://${artifacts.bucket}/`;
  const ownDir = `${key.userId}/${key.exAppId}/${key.createdDate.getTime()}/`;
  for (const url of artifactUrls(outputs)) {
    if (!url.startsWith(prefix)) {
      continue;
    }
    const objectKey = url.slice(prefix.length);
    if (!objectKey.startsWith(ownDir) || objectKey.slice(ownDir.length).includes('/')) {
      continue;
    }
    try {
      await artifacts.storage.deleteObject(artifacts.bucket, objectKey);
    } catch (err) {
      log.warn(
        { event: 'orphaned_artifact_delete_failed', error: { message: err instanceof Error ? err.message : String(err) } },
        'failed to delete an artifact written for a deleted history',
      );
    }
  }
}

/** 受信回数の上限を超えたジョブを打ち切る。まだ running の履歴だけを error にし、ジョブは完了扱いにする。 */
async function abandon(deps: ProcessExAppJobDeps, job: ReceivedJob, maxReceiveCount: number): Promise<JobResult> {
  let message: ExAppJobMessage;
  try {
    message = decodeJobMessage(job.body);
  } catch {
    // 読めない body は履歴を引けない。待ち行列から消すだけにする。
    log.warn({ event: 'job_abandoned', receive_count: job.receiveCount }, 'unreadable exapp job dropped after max receives');
    return { completed: true };
  }
  await deps.histories.failIfRunning(toHistoryKey(message), {
    error: { message: `gave up after ${maxReceiveCount} receives` },
  });
  log.warn({ event: 'job_abandoned', receive_count: job.receiveCount }, 'exapp job abandoned after max receives');
  return { completed: true };
}

/**
 * ジョブ処理本体（d）。受信ジョブの履歴キーを復号 → 状態確認（seam）→ 完了なら
 * invoke_ex_app_histories を success/error と outputs で更新し completed=true を返す。
 * 未完了は completed=false（runPollExAppStatus が受信回数に応じてバックオフ・再配信）。
 *
 * 履歴が無い（本人の削除・TTL で消えた）ときも完了として扱い、再試行しない。そのジョブのために書いた
 * 成果物は消す。受信回数が上限を超えたジョブは、外部を呼ばずに打ち切る。
 */
export function createExAppJobProcessor(deps: ProcessExAppJobDeps): JobProcessor {
  return async (job: ReceivedJob, signal?: AbortSignal): Promise<JobResult> => {
    if (deps.maxReceiveCount !== undefined && job.receiveCount > deps.maxReceiveCount) {
      return abandon(deps, job, deps.maxReceiveCount);
    }
    const message = decodeJobMessage(job.body);
    const result = await deps.checkStatus(message, job, signal);
    // 期限の後に結果が返っても、ループはすでに再配信の扱いにしている。履歴は書き戻さない。
    signal?.throwIfAborted();
    if (!result.done) {
      return { completed: false };
    }
    const key = toHistoryKey(message);
    const updated = await deps.histories.updateResult(key, result.status ?? 'success', result.outputs ?? null);
    if (!updated) {
      await removeOrphanedArtifacts(deps.artifacts, key, result.outputs);
      log.info({ event: 'job_history_missing' }, 'exapp job finished without a history row');
    }
    return { completed: true };
  };
}
