import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  values: new Map<string, string>(),
  expirations: new Map<string, Date>(),
  executionLockBusy: false,
  settings: {} as Record<string, unknown>,
  getModerators: vi.fn(),
  scheduledJobs: [] as unknown[],
  failGetWhen: undefined as ((key: string) => boolean) | undefined,
  removals: 0,
  failSetWhen: undefined as
    | ((key: string, value: string) => boolean)
    | undefined,
  comments: [] as Array<{
    id: string;
    authorName: string;
    body: string;
    createdAt: Date;
    distinguish(sticky?: boolean): Promise<void>;
  }>,
  directMessages: 0,
  postRemoved: true,
  postLocked: true,
  unlocks: 0,
}));

vi.mock('@devvit/web/server', () => ({
  redis: {
    async get(key: string): Promise<string | undefined> {
      if (mocks.failGetWhen?.(key)) {
        throw new Error('injected redis read failure');
      }
      return mocks.values.get(key);
    },
    async set(
      key: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date }
    ): Promise<string | undefined> {
      const forcedExecutionContention =
        mocks.executionLockBusy &&
        key.includes(':check-lock:') &&
        !key.endsWith(':successor-claim');
      if (options?.nx && (forcedExecutionContention || mocks.values.has(key))) {
        return undefined;
      }
      if (mocks.failSetWhen?.(key, value)) {
        throw new Error('injected redis write failure');
      }
      if (options?.expiration) mocks.expirations.set(key, options.expiration);
      mocks.values.set(key, value);
      return 'OK';
    },
    async mGet(keys: string[]): Promise<Array<string | null>> {
      return keys.map((key) => mocks.values.get(key) ?? null);
    },
    async del(...keys: string[]): Promise<void> {
      keys.forEach((key) => mocks.values.delete(key));
    },
    async watch(): Promise<{
      multi(): Promise<void>;
      set(key: string, value: string): Promise<void>;
      expire(): Promise<void>;
      hIncrBy(): Promise<void>;
      del(key: string): Promise<void>;
      exec(): Promise<string[]>;
    }> {
      const operations: Array<() => void> = [];
      return {
        async multi(): Promise<void> {},
        async set(key: string, value: string): Promise<void> {
          operations.push(() => mocks.values.set(key, value));
        },
        async expire(): Promise<void> {},
        async hIncrBy(): Promise<void> {},
        async del(key: string): Promise<void> {
          operations.push(() => mocks.values.delete(key));
        },
        async exec(): Promise<string[]> {
          operations.forEach((operation) => operation());
          return ['OK'];
        },
      };
    },
  },
  reddit: {
    getModerators: mocks.getModerators,
    async getPostById(): Promise<Record<string, unknown>> {
      return {
        id: 't3_post',
        permalink: '/r/test/comments/post',
        score: -3,
        approved: false,
        removed: mocks.postRemoved,
        spam: false,
        locked: mocks.postLocked,
        removedByCategory: mocks.postRemoved ? 'moderator' : undefined,
        isApproved: () => false,
        isRemoved: () => mocks.postRemoved,
        isSpam: () => false,
        async addRemovalNote(): Promise<void> {},
        async lock(): Promise<void> {},
        async remove(): Promise<void> {
          mocks.removals += 1;
          mocks.postRemoved = true;
        },
        async unlock(): Promise<void> {
          mocks.unlocks += 1;
          mocks.postLocked = false;
        },
        async addComment({ text }: { text: string }): Promise<unknown> {
          const comment = {
            id: 't1_notice',
            authorName: 'downvote-delete-app',
            body: text,
            createdAt: new Date(now),
            async distinguish(): Promise<void> {},
          };
          mocks.comments.push(comment);
          return comment;
        },
      };
    },
    async getCurrentUsername(): Promise<string> {
      return 'downvote-delete-app';
    },
    getComments(): { all(): Promise<typeof mocks.comments> } {
      return {
        async all() {
          return mocks.comments;
        },
      };
    },
    async getCommentById(): Promise<(typeof mocks.comments)[number]> {
      const comment = mocks.comments[0];
      if (!comment) throw new Error('comment missing');
      return comment;
    },
    async sendPrivateMessage(): Promise<void> {
      mocks.directMessages += 1;
    },
  },
  settings: {
    async getAll(): Promise<Record<string, unknown>> {
      return mocks.settings;
    },
  },
  scheduler: {
    async runJob(job: unknown): Promise<string> {
      mocks.scheduledJobs.push(job);
      return `job-${mocks.scheduledJobs.length}`;
    },
    async cancelJob(): Promise<void> {},
  },
}));

import { scheduledJobs } from '../src/routes/scheduler';
import { triggers } from '../src/routes/triggers';
import { getNextTrackedCheckRunAt } from '../src/core/backoff';
import { postToSnapshot } from '../src/core/postStatus';
import {
  parseTrackedPost,
  serializeTrackedPost,
  watchKey,
  type TrackedPost,
} from '../src/core/tracking';

const now = 1_700_000_000_000;

function activeRecord(): TrackedPost {
  return {
    subredditId: 't5_test',
    subredditName: 'test',
    postId: 't3_post',
    authorName: 'author',
    postCreatedAt: now,
    trackingStartedAt: now,
    trackingExpiresAt: now + 60 * 60 * 1000,
    checkCount: 0,
    negativeScoreThreshold: -2,
    positiveScoreStopThreshold: 5,
    actionToTake: 'remove',
    sendRemovalDirectMessage: true,
    leaveRemovalComment: true,
    moderatorPostHandling: 'ignore',
    status: 'active',
    scheduledRunToken: 'run-token',
    updatedAt: now,
  };
}

function postCheck(data: Record<string, unknown>) {
  return scheduledJobs.request('/check-watched-post', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data }),
  });
}

beforeEach(() => {
  mocks.values.clear();
  mocks.expirations.clear();
  mocks.executionLockBusy = false;
  mocks.settings = {};
  mocks.getModerators.mockReset();
  mocks.scheduledJobs.length = 0;
  mocks.failSetWhen = undefined;
  mocks.failGetWhen = undefined;
  mocks.removals = 0;
  mocks.comments.length = 0;
  mocks.directMessages = 0;
  mocks.postRemoved = true;
  mocks.postLocked = true;
  mocks.unlocks = 0;
});

describe('scheduled route delivery guarantees', () => {
  test('schedules exactly one durable successor when the execution lock is busy', async () => {
    mocks.values.set(watchKey('t3_post'), serializeTrackedPost(activeRecord()));
    mocks.executionLockBusy = true;

    const response = await scheduledJobs.request('/check-watched-post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        data: {
          postId: 't3_post',
          kind: 'check',
          runToken: 'run-token',
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(mocks.values.has(watchKey('t3_post'))).toBe(true);
    expect(mocks.scheduledJobs).toHaveLength(1);
    expect(mocks.scheduledJobs[0]).toMatchObject({
      name: 'checkWatchedPost',
      data: {
        postId: 't3_post',
        kind: 'check',
        runToken: 'run-token',
      },
    });

    const duplicateResponse = await scheduledJobs.request(
      '/check-watched-post',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            postId: 't3_post',
            kind: 'check',
            runToken: 'run-token',
          },
        }),
      }
    );

    expect(duplicateResponse.status).toBe(200);
    expect(mocks.scheduledJobs).toHaveLength(1);
  });

  test('keeps recovery actioning after an intermediate failure and completes on redelivery', async () => {
    const recoveryRecord: TrackedPost = {
      ...activeRecord(),
      status: 'actioning',
      attemptedAction: 'remove',
      actionAttemptId: 'attempt-1',
      actionRecoveryJobId: 'recovery-job',
      actionRecoveryRunToken: 'recovery-token',
      actionOutcome: 'unknown',
      actionPhase: 'removal_attempted',
      postLockStatus: 'locked',
      postWasLockedBeforeAction: false,
      removalNoteStatus: 'added',
      removalCommentStatus: 'pending',
      privateMessageStatus: 'pending',
    };
    mocks.values.set(watchKey('t3_post'), serializeTrackedPost(recoveryRecord));
    let failOnce = true;
    mocks.failSetWhen = (key, value) => {
      if (
        failOnce &&
        key === watchKey('t3_post') &&
        value.includes('"removalCommentStatus":"added"')
      ) {
        failOnce = false;
        return true;
      }
      return false;
    };
    const request = () =>
      scheduledJobs.request('/check-watched-post', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            postId: 't3_post',
            kind: 'action_recovery',
            runToken: 'recovery-token',
            actionAttemptId: 'attempt-1',
          },
        }),
      });

    const firstResponse = await request();
    expect(firstResponse.status).toBe(500);
    const interrupted = JSON.parse(
      mocks.values.get(watchKey('t3_post')) ?? '{}'
    ) as TrackedPost;
    expect(interrupted.status).toBe('actioning');
    expect(interrupted.removalCommentStatus).toBe('attempting');

    mocks.values.delete('downvote-delete:check-lock:t3_post:recovery-token');
    mocks.failSetWhen = undefined;
    const secondResponse = await request();

    expect(secondResponse.status).toBe(200);
    expect(mocks.comments).toHaveLength(1);
    expect(mocks.directMessages).toBe(1);
    expect(mocks.unlocks).toBe(0);
    expect(mocks.values.has(watchKey('t3_post'))).toBe(false);
    expect(
      JSON.parse(mocks.values.get('downvote-delete:audit:t3_post') ?? '{}')
    ).toMatchObject({
      status: 'actioned',
      removalCommentStatus: 'reconciled',
      removalCommentId: 't1_notice',
      removalCommentAddedAt: expect.any(Number),
      privateMessageStatus: 'sent',
      privateMessageSentAt: expect.any(Number),
    });
  });

  test('queues a successor when a recovery run fails', async () => {
    mocks.values.set(
      watchKey('t3_post'),
      serializeTrackedPost({
        ...activeRecord(),
        status: 'actioning',
        attemptedAction: 'remove',
        actionAttemptId: 'attempt-1',
        actionRecoveryRunToken: 'recovery-token',
        actionPhase: 'removal_attempted',
        actionStartedAt: Date.now(),
      })
    );
    mocks.failSetWhen = (key) => key === watchKey('t3_post');
    const data = {
      postId: 't3_post',
      kind: 'action_recovery',
      runToken: 'recovery-token',
      actionAttemptId: 'attempt-1',
    };

    const response = await postCheck(data);

    expect(response.status).toBe(500);
    expect(mocks.scheduledJobs).toHaveLength(1);
    expect(mocks.scheduledJobs[0]).toMatchObject({ data });
    // The successor must be able to queue another one if it fails too.
    const { runAt } = mocks.scheduledJobs[0] as { runAt: Date };
    const marker = mocks.expirations.get(
      'downvote-delete:check-lock:t3_post:recovery-token:successor'
    );
    expect(marker?.getTime()).toBeLessThan(runAt.getTime());
  });

  test('closes a recovery that has failed for longer than the retry window', async () => {
    mocks.values.set(
      watchKey('t3_post'),
      serializeTrackedPost({
        ...activeRecord(),
        status: 'actioning',
        attemptedAction: 'remove',
        actionAttemptId: 'attempt-1',
        actionRecoveryRunToken: 'recovery-token',
        actionPhase: 'removal_attempted',
        actionStartedAt: now,
      })
    );
    mocks.failSetWhen = (key) => key === watchKey('t3_post');

    await postCheck({
      postId: 't3_post',
      kind: 'action_recovery',
      runToken: 'recovery-token',
      actionAttemptId: 'attempt-1',
    });

    expect(mocks.scheduledJobs).toHaveLength(0);
    expect(mocks.values.has(watchKey('t3_post'))).toBe(false);
    expect(
      JSON.parse(mocks.values.get('downvote-delete:audit:t3_post') ?? '{}')
    ).toMatchObject({
      status: 'action_unknown',
      stopReason: 'recovery_retries_exhausted',
    });
  });

  test('does not hold the action lock when the moderator lookup fails', async () => {
    mocks.postRemoved = false;
    mocks.getModerators.mockImplementation(() => {
      throw new Error('');
    });
    mocks.values.set(
      watchKey('t3_post'),
      serializeTrackedPost({
        ...activeRecord(),
        trackingExpiresAt: Date.now() + 60 * 60 * 1000,
      })
    );

    const response = await postCheck({
      postId: 't3_post',
      kind: 'check',
      runToken: 'run-token',
    });

    expect(response.status).toBe(200);
    expect(mocks.values.has('downvote-delete:action-lock:t3_post')).toBe(false);
    expect(mocks.scheduledJobs).toHaveLength(1);
    // The empty error message must not make the stored record unreadable.
    expect(
      parseTrackedPost(mocks.values.get(watchKey('t3_post')))
    ).toMatchObject({ status: 'active', errorMessage: '' });
  });

  test('does not notify when someone else removed the post before the app tried', async () => {
    mocks.values.set(
      watchKey('t3_post'),
      serializeTrackedPost({
        ...activeRecord(),
        status: 'actioning',
        attemptedAction: 'remove',
        actionAttemptId: 'attempt-1',
        actionRecoveryRunToken: 'recovery-token',
        actionPhase: 'lock_attempted',
      })
    );

    const response = await postCheck({
      postId: 't3_post',
      kind: 'action_recovery',
      runToken: 'recovery-token',
      actionAttemptId: 'attempt-1',
    });

    expect(response.status).toBe(200);
    expect(mocks.comments).toHaveLength(0);
    expect(mocks.directMessages).toBe(0);
    expect(
      JSON.parse(mocks.values.get('downvote-delete:audit:t3_post') ?? '{}')
    ).toMatchObject({
      status: 'action_unknown',
      recoveryReason: 'removed_by_other',
    });
  });

  test('still notifies when Redis fails right after a successful removal', async () => {
    mocks.postRemoved = false;
    mocks.getModerators.mockReturnValue({ all: async () => [] });
    mocks.values.set(
      watchKey('t3_post'),
      serializeTrackedPost({
        ...activeRecord(),
        errorMessage: 'old error',
        trackingExpiresAt: Date.now() + 60 * 60 * 1000,
      })
    );
    let outage = false;
    mocks.failSetWhen = (key, value) => {
      if (
        key === watchKey('t3_post') &&
        value.includes('"actionPhase":"removal_confirmed"')
      ) {
        outage = true;
        return true;
      }
      return false;
    };
    mocks.failGetWhen = (key) => outage && key === watchKey('t3_post');

    await postCheck({
      postId: 't3_post',
      kind: 'check',
      runToken: 'run-token',
    });
    expect(mocks.removals).toBe(1);
    mocks.failSetWhen = undefined;
    mocks.failGetWhen = undefined;

    const recovery = mocks.scheduledJobs[0] as {
      data: Record<string, unknown>;
    };
    const response = await postCheck(recovery.data);

    expect(response.status).toBe(200);
    expect(mocks.removals).toBe(1);
    expect(mocks.comments).toHaveLength(1);
    expect(mocks.directMessages).toBe(1);
    const audit = JSON.parse(
      mocks.values.get('downvote-delete:audit:t3_post') ?? '{}'
    ) as TrackedPost;
    expect(audit.status).toBe('actioned');
    expect(audit.errorMessage).toBeUndefined();
  });

  test.each(['read', 'lock'])(
    'queues a bounded retry when the initial Redis %s fails',
    async (stage) => {
      mocks.values.set(
        watchKey('t3_post'),
        serializeTrackedPost(activeRecord())
      );
      if (stage === 'read') {
        mocks.failGetWhen = () => true;
      } else {
        mocks.failSetWhen = (key) => key.includes(':check-lock:');
      }
      const data = { postId: 't3_post', kind: 'check', runToken: 'run-token' };

      const response = await postCheck(data);

      // A 200 keeps the platform from also retrying and multiplying the jobs.
      expect(response.status).toBe(200);
      expect(mocks.scheduledJobs).toHaveLength(1);
      expect(mocks.scheduledJobs[0]).toMatchObject({
        data: { ...data, storageRetryCount: 1 },
      });

      const exhausted = await postCheck({ ...data, storageRetryCount: 12 });
      expect(exhausted.status).toBe(500);
      expect(mocks.scheduledJobs).toHaveLength(1);
    }
  );

  test('compensates an ambiguous unremoved post without notifying', async () => {
    mocks.postRemoved = false;
    mocks.postLocked = true;
    const recoveryRecord: TrackedPost = {
      ...activeRecord(),
      status: 'actioning',
      attemptedAction: 'remove',
      actionAttemptId: 'attempt-unremoved',
      actionRecoveryJobId: 'recovery-job-unremoved',
      actionRecoveryRunToken: 'recovery-token-unremoved',
      actionOutcome: 'unknown',
      actionPhase: 'removal_attempted',
      postLockStatus: 'locked',
      postWasLockedBeforeAction: false,
      removalNoteStatus: 'pending',
      removalCommentStatus: 'pending',
      privateMessageStatus: 'pending',
    };
    mocks.values.set(watchKey('t3_post'), serializeTrackedPost(recoveryRecord));

    const response = await scheduledJobs.request('/check-watched-post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        data: {
          postId: 't3_post',
          kind: 'action_recovery',
          runToken: 'recovery-token-unremoved',
          actionAttemptId: 'attempt-unremoved',
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(mocks.unlocks).toBe(1);
    expect(mocks.comments).toHaveLength(0);
    expect(mocks.directMessages).toBe(0);
    expect(
      JSON.parse(mocks.values.get('downvote-delete:audit:t3_post') ?? '{}')
    ).toMatchObject({
      status: 'action_unknown',
      actionOutcome: 'unknown',
      postUnlockStatus: 'unlocked',
      recoveryReason: 'confirmed_unremoved',
    });
  });
});

describe('post-submit route safeguards', () => {
  test('does not query moderators while the app is inactive', async () => {
    mocks.settings = { isActive: false };

    const response = await triggers.request('/on-post-submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        post: { id: 't3_post', createdAt: now / 1000, score: 1 },
        subreddit: { id: 't5_test', name: 'test' },
        author: { id: 't2_author', name: 'author' },
      }),
    });

    expect(response.status).toBe(200);
    expect(mocks.getModerators).not.toHaveBeenCalled();
  });

  test('still tracks a post when the moderator lookup fails', async () => {
    mocks.getModerators.mockImplementation(() => {
      throw new Error('reddit unavailable');
    });

    const response = await triggers.request('/on-post-submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        post: { id: 't3_post', createdAt: now, score: 1 },
        subreddit: { id: 't5_test', name: 'test' },
        author: { id: 't2_author', name: 'author' },
      }),
    });

    expect(response.status).toBe(200);
    expect(mocks.scheduledJobs).toHaveLength(1);
    expect(
      parseTrackedPost(mocks.values.get(watchKey('t3_post')))
    ).toMatchObject({ status: 'active', postCreatedAt: now });
  });
});

describe('post state and final check timing', () => {
  const snapshotFor = (removedByCategory: string | undefined) =>
    postToSnapshot({
      score: 0,
      removedByCategory,
      isApproved: () => false,
      isRemoved: () => false,
      isSpam: () => false,
    } as unknown as Parameters<typeof postToSnapshot>[0]);

  test('recognizes every Reddit removal category', () => {
    expect(snapshotFor('author')).toMatchObject({
      deleted: true,
      removed: false,
    });
    expect(snapshotFor('reddit').removed).toBe(true);
    expect(snapshotFor('automod_filtered')).toMatchObject({
      filtered: true,
      removed: false,
    });
    expect(snapshotFor(undefined)).toMatchObject({
      deleted: false,
      filtered: false,
      removed: false,
    });
  });

  test('checks once more just before the tracking window closes', () => {
    const minute = 60_000;
    const runAt = (minutesLeft: number) =>
      getNextTrackedCheckRunAt({
        checkCount: 10,
        now,
        cadence: 'normal',
        trackingExpiresAt: now + minutesLeft * minute,
      }).getTime() - now;

    expect(runAt(60)).toBe(20 * minute);
    expect(runAt(10)).toBe(9 * minute);
    expect(runAt(1)).toBe(20 * minute);
  });
});
