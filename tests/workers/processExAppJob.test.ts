import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZodError } from 'zod';
import { encodeJobMessage } from '../../src/lib/exapp/jobMessage.js';
import type { ReceivedJob } from '../../src/lib/queue/exAppQueue.js';
import type { HistoryKey, HistoryStatus } from '../../src/repositories/invokeHistoryRepository.js';
import { createExAppJobProcessor, type ExAppStatusChecker } from '../../src/workers/processExAppJob.js';

const message = { teamId: 'team-1', exAppId: 'app-1', userId: 'user-1', createdDate: '2026-05-26T00:00:00.000Z' };

function jobWith(body: string, receiveCount = 1): ReceivedJob {
  return { messageId: 'm-1', receiptHandle: 'r-1', body, receiveCount };
}

interface RecordedUpdate {
  key: HistoryKey;
  status: HistoryStatus;
  outputs: unknown;
}

/** rowExists=false は、履歴が消えた（本人の削除・TTL）状態を表す。 */
function fakeHistories(rowExists = true) {
  const updates: RecordedUpdate[] = [];
  const failed: { key: HistoryKey; outputs: unknown }[] = [];
  return {
    updates,
    failed,
    async updateResult(key: HistoryKey, status: HistoryStatus, outputs: unknown) {
      updates.push({ key, status, outputs });
      return rowExists;
    },
    async failIfRunning(key: HistoryKey, outputs: unknown) {
      failed.push({ key, outputs });
      return rowExists;
    },
  };
}

function fakeStorage() {
  const deleted: { bucket: string; key: string }[] = [];
  return {
    deleted,
    async deleteObject(bucket: string, key: string) {
      deleted.push({ bucket, key });
    },
  };
}

/** 成果物を退避した完了結果（exAppInvoker の buildSuccess と同じ形）。 */
const createdMs = new Date(message.createdDate).getTime();
const ownDir = `user-1/app-1/${createdMs}`;
const successWithArtifacts: ExAppStatusChecker = async () => ({
  done: true,
  status: 'success',
  outputs: {
    outputs: '',
    artifacts: [
      { displayName: 'a.txt', s3Url: `s3://artifacts/${ownDir}/0-a.txt` },
      { displayName: 'outputs.txt', s3Url: `s3://artifacts/${ownDir}/outputs.txt` },
      // このジョブの置き場所の外を指す参照は消さない。
      { displayName: 'other', s3Url: `s3://artifacts/user-2/app-1/${createdMs}/0-x.txt` },
      { displayName: 'other-bucket', s3Url: `s3://other/${ownDir}/0-a.txt` },
      { displayName: 'nested', s3Url: `s3://artifacts/${ownDir}/sub/0-a.txt` },
    ],
  },
});

test('未完了（done=false）は履歴を更新せず completed:false', async () => {
  const histories = fakeHistories();
  const checkStatus: ExAppStatusChecker = async () => ({ done: false });
  const processJob = createExAppJobProcessor({ histories, checkStatus });

  const result = await processJob(jobWith(encodeJobMessage(message)));
  assert.deepEqual(result, { completed: false });
  assert.equal(histories.updates.length, 0);
});

test('完了（done=true）は success と outputs で履歴更新し completed:true', async () => {
  const histories = fakeHistories();
  const checkStatus: ExAppStatusChecker = async () => ({ done: true, status: 'success', outputs: { value: 42 } });
  const processJob = createExAppJobProcessor({ histories, checkStatus });

  const result = await processJob(jobWith(encodeJobMessage(message)));
  assert.deepEqual(result, { completed: true });
  assert.equal(histories.updates.length, 1);
  const update = histories.updates[0];
  assert.equal(update?.status, 'success');
  assert.deepEqual(update?.outputs, { value: 42 });
  // 複合キーは createdDate を Date へ復元して渡す。
  assert.deepEqual(update?.key, {
    teamId: 'team-1',
    exAppId: 'app-1',
    userId: 'user-1',
    createdDate: new Date('2026-05-26T00:00:00.000Z'),
  });
});

test('error 完了は status=error で履歴更新', async () => {
  const histories = fakeHistories();
  const checkStatus: ExAppStatusChecker = async () => ({ done: true, status: 'error' });
  const processJob = createExAppJobProcessor({ histories, checkStatus });

  const result = await processJob(jobWith(encodeJobMessage(message)));
  assert.deepEqual(result, { completed: true });
  assert.equal(histories.updates[0]?.status, 'error');
  assert.equal(histories.updates[0]?.outputs, null);
});

test('不正なジョブ body は ZodError（状態確認に到達しない）', async () => {
  const histories = fakeHistories();
  let called = false;
  const checkStatus: ExAppStatusChecker = async () => {
    called = true;
    return { done: true };
  };
  const processJob = createExAppJobProcessor({ histories, checkStatus });

  await assert.rejects(() => processJob(jobWith(JSON.stringify({ teamId: 'only' }))), ZodError);
  assert.equal(called, false);
  assert.equal(histories.updates.length, 0);
});

test('履歴が消えていたら、例外にせず completed:true（再試行しない）', async () => {
  const histories = fakeHistories(false);
  const checkStatus: ExAppStatusChecker = async () => ({ done: true, status: 'error', outputs: { error: { message: 'invoke history not found' } } });
  const processJob = createExAppJobProcessor({ histories, checkStatus });

  const result = await processJob(jobWith(encodeJobMessage(message)));
  assert.deepEqual(result, { completed: true });
  assert.equal(histories.updates.length, 1);
});

test('実行中に履歴が消えたら、このジョブのために書いた成果物だけを消す', async () => {
  const histories = fakeHistories(false);
  const storage = fakeStorage();
  const processJob = createExAppJobProcessor({
    histories,
    checkStatus: successWithArtifacts,
    artifacts: { storage, bucket: 'artifacts' },
  });

  const result = await processJob(jobWith(encodeJobMessage(message)));
  assert.deepEqual(result, { completed: true });
  assert.deepEqual(storage.deleted, [
    { bucket: 'artifacts', key: `${ownDir}/0-a.txt` },
    { bucket: 'artifacts', key: `${ownDir}/outputs.txt` },
  ]);
});

test('履歴があれば成果物は消さない', async () => {
  const histories = fakeHistories(true);
  const storage = fakeStorage();
  const processJob = createExAppJobProcessor({
    histories,
    checkStatus: successWithArtifacts,
    artifacts: { storage, bucket: 'artifacts' },
  });

  const result = await processJob(jobWith(encodeJobMessage(message)));
  assert.deepEqual(result, { completed: true });
  assert.equal(storage.deleted.length, 0);
});

test('成果物を消すのに失敗しても、ジョブは完了にする', async () => {
  const histories = fakeHistories(false);
  const processJob = createExAppJobProcessor({
    histories,
    checkStatus: successWithArtifacts,
    artifacts: {
      storage: {
        async deleteObject() {
          throw new Error('storage down');
        },
      },
      bucket: 'artifacts',
    },
  });

  assert.deepEqual(await processJob(jobWith(encodeJobMessage(message))), { completed: true });
});

test('受信回数が上限を超えたら、外部を呼ばずに running の履歴を error にして completed:true', async () => {
  const histories = fakeHistories(true);
  let called = false;
  const checkStatus: ExAppStatusChecker = async () => {
    called = true;
    return { done: false };
  };
  const processJob = createExAppJobProcessor({ histories, checkStatus, maxReceiveCount: 3 });

  const result = await processJob(jobWith(encodeJobMessage(message), 4));
  assert.deepEqual(result, { completed: true });
  assert.equal(called, false);
  assert.equal(histories.updates.length, 0);
  assert.equal(histories.failed.length, 1);
  assert.deepEqual(histories.failed[0]?.key.createdDate, new Date(message.createdDate));
  assert.deepEqual(histories.failed[0]?.outputs, { error: { message: 'gave up after 3 receives' } });
});

test('受信回数が上限ちょうどまでは、これまでどおり状態を確認する', async () => {
  const histories = fakeHistories(true);
  const checkStatus: ExAppStatusChecker = async () => ({ done: false });
  const processJob = createExAppJobProcessor({ histories, checkStatus, maxReceiveCount: 3 });

  assert.deepEqual(await processJob(jobWith(encodeJobMessage(message), 3)), { completed: false });
  assert.equal(histories.failed.length, 0);
});

test('上限を超えた読めない body は、履歴を引かずに completed:true', async () => {
  const histories = fakeHistories(true);
  const checkStatus: ExAppStatusChecker = async () => ({ done: false });
  const processJob = createExAppJobProcessor({ histories, checkStatus, maxReceiveCount: 3 });

  assert.deepEqual(await processJob(jobWith('not json', 4)), { completed: true });
  assert.equal(histories.failed.length, 0);
});
