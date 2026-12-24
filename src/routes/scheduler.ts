import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type {
  SettingsValues,
  TaskRequest,
  TaskResponse,
} from '@devvit/web/server';
import {
  reddit,
  redis,
  scheduler,
  settings as devvitSettings,
} from '@devvit/web/server';
import type { T3 } from '@devvit/shared-types/tid.js';
import {
  applyModerationAction,
  buildActionReason,
  REMOVAL_PRIVATE_MESSAGE_SUBJECT,
  type ModerationActionArgs,
  type ModerationActionResult,
} from '../core/actions';
import { resolveActionRecovery } from '../core/actionLifecycle';
import {
  getNextCheckDelayMinutes,
  getNextCheckRunAt,
  getNextTrackedCheckRunAt,
} from '../core/backoff';
import {
  decideTrackedPostCheck,
  getNegativeDecisionScore,
  type NegativeDecisionScore,
  type PostSnapshot,
} from '../core/decision';
import { logError, logInfo, logWarn } from '../core/logging';
import {
  fetchFirebaseRouterVoteSnapshot,
  FIREBASE_RATIO_ROUTER_HOST,
  readFirebaseRouterConfigFromSettings,
  type FirebaseRouterConfig,
  type FirebaseRouterVoteSnapshot,
} from '../core/firebaseRatioRouter';
import { postToSnapshot } from '../core/postStatus';
import {
  compensateUnremovedPost,
  executeRemovalWorkflow,
  recoverConfirmedRemoval,
} from '../core/removalWorkflow';
import {
  actionLockKey,
  finalizeTrackedPost,
  type FinalizationResult,
} from '../core/finalization';
import {
  cancelScheduledJobSafely,
  CHECK_WATCHED_POST_TASK,
  type CheckWatchedPostData,
  isCurrentCheckDelivery,
  scheduleActionRecovery,
  schedulePostCheck,
} from '../core/scheduling';
import {
  DEFAULT_LEAVE_REMOVAL_COMMENT,
  DEFAULT_SEND_REMOVAL_DIRECT_MESSAGE,
  MODERATOR_IGNORE,
  normalizeSettings,
  summarizeSubredditSettingsShapes,
} from '../core/settings';
import {
  auditKey,
  parseTrackedPostResult,
  refreshTrackedPostActionSettings,
  serializeTrackedPost,
  type TrackedPost,
  type TrackingStatus,
  watchKey,
} from '../core/tracking';
import {
  advancedTrackingMaxRatio,
  confidenceModelMaxVotes,
  shouldRemoveByRatio,
  type RatioDecision,
} from '../core/voteRatioModel';

type FetchedPostSnapshot = {
  post: Awaited<ReturnType<typeof reddit.getPostById>>;
  snapshot: PostSnapshot;
};

export const scheduledJobs = new Hono();

const checkExecutionLockKey = (postId: string, runToken: string): string =>
  `downvote-delete:check-lock:${postId}:${runToken}`;
const executionSuccessorKey = (executionLock: string): string =>
  `${executionLock}:successor`;
const executionSuccessorClaimKey = (executionLock: string): string =>
  `${executionLock}:successor-claim`;
const EXECUTION_LOCK_TTL_MS = 5 * 60 * 1000;
const EXECUTION_SUCCESSOR_DELAY_MS = EXECUTION_LOCK_TTL_MS + 5_000;
const FAILED_RUN_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_STORAGE_RETRIES = 12;

/**
 * Requeues a run when Redis is unavailable, so locks and markers cannot be used
 * to deduplicate. Callers must answer 200 when this returns true: a platform
 * retry on top of the queued job would multiply jobs during an outage.
 */
async function scheduleStorageRetry(
  data: CheckWatchedPostData,
  cause: unknown
): Promise<boolean> {
  const storageRetryCount = (data.storageRetryCount ?? 0) + 1;
  const context = { postId: data.postId, storageRetryCount };
  logError('Redis was unavailable for a scheduled run.', context, cause);
  if (storageRetryCount > MAX_STORAGE_RETRIES) {
    logError('Storage retries exhausted for a scheduled run.', context);
    return false;
  }

  try {
    await scheduler.runJob({
      name: CHECK_WATCHED_POST_TASK,
      data: { ...data, storageRetryCount },
      runAt: new Date(Date.now() + EXECUTION_SUCCESSOR_DELAY_MS),
    });
    return true;
  } catch (err: unknown) {
    logError('Could not queue a storage retry.', context, err);
    return false;
  }
}

async function ensureExecutionSuccessor(args: {
  executionLock: string;
  data: CheckWatchedPostData;
}): Promise<boolean> {
  const markerKey = executionSuccessorKey(args.executionLock);
  if (await redis.get(markerKey)) {
    return true;
  }

  const claimKey = executionSuccessorClaimKey(args.executionLock);
  const claimToken = randomUUID();
  const now = Date.now();
  const claimed = await redis.set(claimKey, claimToken, {
    nx: true,
    expiration: new Date(now + 60_000),
  });
  if (claimed !== 'OK') {
    return Boolean(await redis.get(markerKey));
  }

  try {
    const jobId = await scheduler.runJob({
      name: CHECK_WATCHED_POST_TASK,
      data: args.data,
      runAt: new Date(now + EXECUTION_SUCCESSOR_DELAY_MS),
    });
    // The marker must be gone when the successor runs, or a failing successor
    // could not schedule another one.
    await redis.set(markerKey, jobId, {
      expiration: new Date(now + EXECUTION_LOCK_TTL_MS),
    });
    return true;
  } catch (err: unknown) {
    logError(
      'Could not schedule a durable successor for a scheduled check.',
      { executionLock: args.executionLock },
      err
    );
    return false;
  } finally {
    try {
      if ((await redis.get(claimKey)) === claimToken) {
        await redis.del(claimKey);
      }
    } catch (err: unknown) {
      logWarn('Execution successor claim cleanup failed.', {
        executionLock: args.executionLock,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

class FinalizationRetryError extends Error {}

function buildFallbackPostLink(postId: string, subredditName: string): string {
  return `https://reddit.com/r/${subredditName}/comments/${postId.replace(/^t3_/, '')}`;
}

function buildPostLink(args: {
  postId: string;
  subredditName: string;
  permalink?: string;
}): string {
  if (args.permalink?.startsWith('http')) {
    return args.permalink;
  }

  if (args.permalink?.startsWith('/')) {
    return `https://reddit.com${args.permalink}`;
  }

  return buildFallbackPostLink(args.postId, args.subredditName);
}

async function loadTrackedPost(postId: string): Promise<TrackedPost | null> {
  const redisKey = watchKey(postId);
  logInfo('Pulling tracking record from Redis.', { postId, redisKey });

  const rawRecord = await redis.get(redisKey);

  if (!rawRecord) {
    logInfo('No tracking record found in Redis.', { postId, redisKey });
    return null;
  }

  const parsed = parseTrackedPostResult(rawRecord);
  if (!parsed.ok) {
    logError('Tracking record in Redis is malformed.', {
      postId,
      redisKey,
      rawLength: rawRecord.length,
      validationError: parsed.error,
    });
    try {
      await redis.del(redisKey);
      logWarn('Deleted malformed tracking record.', {
        postId,
        redisKey,
        validationError: parsed.error,
      });
    } catch (err: unknown) {
      logError(
        'Failed to delete malformed tracking record.',
        { postId, redisKey },
        err
      );
    }
    return null;
  }
  const parsedRecord = parsed.record;

  logInfo('Loaded tracking record from Redis.', {
    postId,
    redisKey,
    status: parsedRecord.status,
    checkCount: parsedRecord.checkCount,
    trackingMode: parsedRecord.trackingMode,
    lastKnownScore: parsedRecord.lastKnownScore,
    lastRawUpvoteRatio: parsedRecord.lastRawUpvoteRatio,
    lastRawRatioPercent: parsedRecord.lastRawRatioPercent,
    minimumTotalVotes: parsedRecord.minimumTotalVotes,
    guaranteedSpread: parsedRecord.guaranteedSpread,
    lastRatioDecision: parsedRecord.lastRatioDecision,
    lastRatioDecisionReason: parsedRecord.lastRatioDecisionReason,
    lastAuthenticatedRatioError: parsedRecord.lastAuthenticatedRatioError,
    lastAuthenticatedRatioSource: parsedRecord.lastAuthenticatedRatioSource,
    negativeDecisionScore: parsedRecord.negativeDecisionScore,
    negativeDecisionSource: parsedRecord.negativeDecisionSource,
    negativeScoreThreshold: parsedRecord.negativeScoreThreshold,
    positiveScoreStopThreshold: parsedRecord.positiveScoreStopThreshold,
    actionToTake: parsedRecord.actionToTake,
  });

  return parsedRecord;
}

async function releaseActionLock(
  postId: string,
  reason: string
): Promise<void> {
  // Devvit Redis does not expose an atomic compare-and-delete primitive. Let
  // token-valued locks expire so an old worker can never delete a newer lock.
  logInfo('Leaving Redis action lock to expire safely.', {
    postId,
    actionLockKey: actionLockKey(postId),
    reason,
  });
}

async function stopTracking(
  record: TrackedPost,
  status: Exclude<TrackingStatus, 'active' | 'actioning'>,
  now: number,
  stopReason?: string,
  successfulAction?: TrackedPost['actionToTake']
): Promise<FinalizationResult> {
  const stoppedRecord: TrackedPost = {
    ...record,
    status,
    updatedAt: now,
  };

  if (stopReason) {
    stoppedRecord.stopReason = stopReason;
  }

  logInfo('Stopping tracking; no further checks will be scheduled.', {
    postId: record.postId,
    subredditName: record.subredditName,
    status,
    reason: stopReason ?? status,
    checkCount: record.checkCount,
    trackingMode: record.trackingMode,
    lastKnownScore: record.lastKnownScore,
    lastRawUpvoteRatio: record.lastRawUpvoteRatio,
    lastRawRatioPercent: record.lastRawRatioPercent,
    minimumTotalVotes: record.minimumTotalVotes,
    guaranteedSpread: record.guaranteedSpread,
    lastRatioDecision: record.lastRatioDecision,
    lastRatioDecisionReason: record.lastRatioDecisionReason,
    lastAuthenticatedRatioError: record.lastAuthenticatedRatioError,
    lastAuthenticatedRatioSource: record.lastAuthenticatedRatioSource,
    negativeDecisionScore: record.negativeDecisionScore,
    negativeDecisionSource: record.negativeDecisionSource,
    auditKey: auditKey(record.postId),
    redisKey: watchKey(record.postId),
  });

  const finalizationArgs: Parameters<typeof finalizeTrackedPost>[0] = {
    record: stoppedRecord,
    status,
  };
  if (stopReason) {
    finalizationArgs.stopReason = stopReason;
  }
  if (successfulAction) {
    finalizationArgs.successfulAction = successfulAction;
  }
  const result = await finalizeTrackedPost(finalizationArgs);

  if (result.status === 'retry_required') {
    logWarn('Terminal tracking finalization requires a retry.', {
      postId: record.postId,
      status,
      reason: result.reason,
    });
    return result;
  }

  logInfo('Tracking stopped and Redis watch key deleted.', {
    postId: record.postId,
    status,
    auditKey: auditKey(record.postId),
    deletedRedisKey: watchKey(record.postId),
    finalizationResult: result.status,
  });
  return result;
}

async function fetchPostSnapshot(
  postId: string
): Promise<FetchedPostSnapshot | null> {
  try {
    logInfo('Fetching current Reddit post state.', { postId });
    const post = await reddit.getPostById(postId as T3);
    const snapshot = postToSnapshot(post);
    logInfo('Fetched current Reddit post state.', {
      postId,
      score: snapshot.score,
      approved: snapshot.approved,
      removed: snapshot.removed,
      filtered: snapshot.filtered,
      spam: snapshot.spam,
      deleted: snapshot.deleted,
      unavailable: snapshot.unavailable,
    });
    return { post, snapshot };
  } catch (err: unknown) {
    logError('Could not fetch post from Reddit.', { postId }, err);
    return null;
  }
}

function applyScoreSignals(
  record: TrackedPost,
  snapshot: PostSnapshot | null | undefined,
  negativeDecision: NegativeDecisionScore | undefined
): TrackedPost {
  const updatedRecord: TrackedPost = { ...record };

  if (snapshot) {
    updatedRecord.lastKnownScore = snapshot.score;
  }

  if (typeof negativeDecision?.score === 'number') {
    updatedRecord.negativeDecisionScore = negativeDecision.score;
    updatedRecord.negativeDecisionSource = negativeDecision.source;
  }

  return updatedRecord;
}

function shouldUseAdvancedTracking(snapshot: PostSnapshot | null): boolean {
  return Boolean(snapshot && snapshot.score <= 0);
}

function clearFreshRatioDecision(
  record: TrackedPost,
  reason: 'invalid_ratio' | 'no_possible_states_after_filter'
): void {
  record.lastRatioDecision = 'none';
  record.lastRatioDecisionReason = reason;
  record.guaranteedSpread = null;
  record.possibleStates = [];
}

async function fetchAndLogFirebaseRatio(args: {
  postId: string;
  config: FirebaseRouterConfig | null;
}): Promise<FirebaseRouterVoteSnapshot> {
  logInfo('Fetching Reddit ratio from Firebase router.', {
    postId: args.postId,
    source: 'firebase_router',
    routerHost: FIREBASE_RATIO_ROUTER_HOST,
    endpoint: 'post_ratio',
  });

  const result = await fetchFirebaseRouterVoteSnapshot(args.postId, {
    config: args.config,
  });

  if (result.ok) {
    logInfo('Firebase router ratio fetched.', {
      postId: args.postId,
      ok: true,
      source: result.source,
      rawName: result.rawName,
      rawId: result.rawId,
      rawScore: result.score,
      rawUpvoteRatio: result.upvoteRatio,
      rawRatioPercent: result.ratioPercent,
      rawHideScore: result.hideScore,
      rawUps: result.ups,
      rawDowns: result.downs,
    });
  } else {
    logWarn('Firebase router ratio fetch failed.', {
      postId: args.postId,
      ok: false,
      source: result.source,
      httpStatus: result.httpStatus,
      error: result.error,
      fallback: 'reddit_score_only',
    });
  }

  if (result.ok && result.upvoteRatio === null) {
    logInfo('Firebase router ratio unavailable.', {
      postId: args.postId,
      ok: true,
      source: result.source,
      reason: 'missing_upvote_ratio',
      fallback: 'reddit_score_only',
    });
  }

  return result;
}

function applyFirebaseRouterRatioResult(
  record: TrackedPost,
  result: FirebaseRouterVoteSnapshot,
  now: number,
  moderatorThreshold: number,
  latestScore: number
): TrackedPost {
  const updatedRecord: TrackedPost = {
    ...record,
    trackingMode: 'advanced',
    lastAuthenticatedRatioCheckAt: now,
    lastAuthenticatedRatioReceived: result.ok,
    lastAuthenticatedRatioSource: result.source,
  };

  delete updatedRecord.lastAuthenticatedRatioError;
  delete updatedRecord.lastAuthenticatedRatioHttpStatus;

  if (result.error) {
    updatedRecord.lastAuthenticatedRatioError = result.error;
  }

  if (typeof result.httpStatus === 'number') {
    updatedRecord.lastAuthenticatedRatioHttpStatus = result.httpStatus;
  }

  if (result.rawName) {
    updatedRecord.lastAuthenticatedRatioRawName = result.rawName;
  }

  if (result.rawId) {
    updatedRecord.lastAuthenticatedRatioRawId = result.rawId;
  }

  if (typeof result.hideScore === 'boolean') {
    updatedRecord.lastAuthenticatedRatioHideScore = result.hideScore;
  }

  if (!record.advancedTrackingStartedAt) {
    updatedRecord.advancedTrackingStartedAt = now;
  }

  if (!record.enteredAdvancedTrackingAt) {
    updatedRecord.enteredAdvancedTrackingAt = now;
  }

  if (!result.ok || typeof result.upvoteRatio !== 'number') {
    clearFreshRatioDecision(updatedRecord, 'invalid_ratio');
    logInfo('Advanced vote tracking did not use a fresh ratio.', {
      postId: record.postId,
      freshRatioUsed: false,
      previousRawUpvoteRatio: record.lastRawUpvoteRatio,
      newRawUpvoteRatio: undefined,
      lastRatioDecision: updatedRecord.lastRatioDecision,
      lastRatioDecisionReason: updatedRecord.lastRatioDecisionReason,
      error: result.error,
      httpStatus: result.httpStatus,
      ratioSource: result.source,
      note: 'Previous raw ratio is historical and was not used for this check.',
    });
  } else {
    const previousRawUpvoteRatio = record.lastRawUpvoteRatio;
    updatedRecord.lastRawUpvoteRatio = result.upvoteRatio;

    const ratioDecision = shouldRemoveByRatio({
      ratio: result.upvoteRatio,
      moderatorThreshold,
      minimumTotalVotes: record.minimumTotalVotes ?? 0,
    });

    updatedRecord.minimumTotalVotes = ratioDecision.updatedMinimumTotalVotes;
    updatedRecord.maximumTotalVotesCap = confidenceModelMaxVotes;
    updatedRecord.guaranteedSpread = ratioDecision.guaranteedSpread;
    updatedRecord.possibleStates = ratioDecision.possibleStates;
    updatedRecord.consecutiveNegativeChecks =
      Number.isFinite(result.upvoteRatio) &&
      result.upvoteRatio <= advancedTrackingMaxRatio
        ? (record.consecutiveNegativeChecks ?? 0) + 1
        : 0;
    updatedRecord.lastRatioDecision = ratioDecision.remove
      ? 'remove'
      : Number.isFinite(result.upvoteRatio) &&
          result.upvoteRatio <= advancedTrackingMaxRatio
        ? 'watch'
        : 'none';
    updatedRecord.lastRatioDecisionReason = ratioDecision.reason;

    logInfo('Advanced vote tracking updated ratio confidence.', {
      postId: record.postId,
      freshRatioUsed: true,
      previousRawUpvoteRatio,
      newRawUpvoteRatio: updatedRecord.lastRawUpvoteRatio,
      ratio: result.upvoteRatio,
      ratioSource: result.source,
      latestScore,
      minimumTotalVotes: updatedRecord.minimumTotalVotes,
      guaranteedSpread: updatedRecord.guaranteedSpread,
      threshold: moderatorThreshold,
      decision: updatedRecord.lastRatioDecision,
      reason: updatedRecord.lastRatioDecisionReason,
      possibleStateCount: ratioDecision.possibleStates.length,
    });
  }

  if (typeof result.ratioPercent === 'string') {
    updatedRecord.lastRawRatioPercent = result.ratioPercent;
  }

  if (typeof result.score === 'number') {
    updatedRecord.lastRawAuthenticatedScore = result.score;
  }

  if (typeof result.ups === 'number') {
    updatedRecord.lastRawAuthenticatedUps = result.ups;
  }

  if (typeof result.downs === 'number') {
    updatedRecord.lastRawAuthenticatedDowns = result.downs;
  }

  return updatedRecord;
}

function mergeFreshActionFields(
  latestRecord: TrackedPost,
  recordForAction: TrackedPost
): TrackedPost {
  const actionRecord: TrackedPost = {
    ...latestRecord,
    status: latestRecord.status,
  };
  // Set only by an earlier failed check; this one succeeded.
  delete actionRecord.errorMessage;

  if (recordForAction.trackingMode) {
    actionRecord.trackingMode = recordForAction.trackingMode;
  }

  actionRecord.negativeScoreThreshold = recordForAction.negativeScoreThreshold;
  actionRecord.positiveScoreStopThreshold =
    recordForAction.positiveScoreStopThreshold;
  actionRecord.actionToTake = recordForAction.actionToTake;
  actionRecord.sendRemovalDirectMessage =
    recordForAction.sendRemovalDirectMessage ??
    DEFAULT_SEND_REMOVAL_DIRECT_MESSAGE;
  actionRecord.leaveRemovalComment =
    recordForAction.leaveRemovalComment ?? DEFAULT_LEAVE_REMOVAL_COMMENT;
  actionRecord.moderatorPostHandling = recordForAction.moderatorPostHandling;

  if (typeof recordForAction.lastKnownScore === 'number') {
    actionRecord.lastKnownScore = recordForAction.lastKnownScore;
  }

  if (typeof recordForAction.negativeDecisionScore === 'number') {
    actionRecord.negativeDecisionScore = recordForAction.negativeDecisionScore;
  }

  if (recordForAction.negativeDecisionSource) {
    actionRecord.negativeDecisionSource =
      recordForAction.negativeDecisionSource;
  }

  if (typeof recordForAction.advancedTrackingStartedAt === 'number') {
    actionRecord.advancedTrackingStartedAt =
      recordForAction.advancedTrackingStartedAt;
  }

  if (typeof recordForAction.lastAuthenticatedRatioCheckAt === 'number') {
    actionRecord.lastAuthenticatedRatioCheckAt =
      recordForAction.lastAuthenticatedRatioCheckAt;
  }

  if (typeof recordForAction.lastAuthenticatedRatioReceived === 'boolean') {
    actionRecord.lastAuthenticatedRatioReceived =
      recordForAction.lastAuthenticatedRatioReceived;
  }

  if (recordForAction.lastAuthenticatedRatioSource) {
    actionRecord.lastAuthenticatedRatioSource =
      recordForAction.lastAuthenticatedRatioSource;
  }

  if (typeof recordForAction.lastAuthenticatedRatioError === 'string') {
    actionRecord.lastAuthenticatedRatioError =
      recordForAction.lastAuthenticatedRatioError;
  }

  if (typeof recordForAction.lastAuthenticatedRatioHttpStatus === 'number') {
    actionRecord.lastAuthenticatedRatioHttpStatus =
      recordForAction.lastAuthenticatedRatioHttpStatus;
  }

  if (typeof recordForAction.lastAuthenticatedRatioRawName === 'string') {
    actionRecord.lastAuthenticatedRatioRawName =
      recordForAction.lastAuthenticatedRatioRawName;
  }

  if (typeof recordForAction.lastAuthenticatedRatioRawId === 'string') {
    actionRecord.lastAuthenticatedRatioRawId =
      recordForAction.lastAuthenticatedRatioRawId;
  }

  if (typeof recordForAction.lastAuthenticatedRatioHideScore === 'boolean') {
    actionRecord.lastAuthenticatedRatioHideScore =
      recordForAction.lastAuthenticatedRatioHideScore;
  }

  if (typeof recordForAction.lastRawUpvoteRatio === 'number') {
    actionRecord.lastRawUpvoteRatio = recordForAction.lastRawUpvoteRatio;
  }

  if (typeof recordForAction.lastRawRatioPercent === 'string') {
    actionRecord.lastRawRatioPercent = recordForAction.lastRawRatioPercent;
  }

  if (typeof recordForAction.lastRawAuthenticatedScore === 'number') {
    actionRecord.lastRawAuthenticatedScore =
      recordForAction.lastRawAuthenticatedScore;
  }

  if (typeof recordForAction.lastRawAuthenticatedUps === 'number') {
    actionRecord.lastRawAuthenticatedUps =
      recordForAction.lastRawAuthenticatedUps;
  }

  if (typeof recordForAction.lastRawAuthenticatedDowns === 'number') {
    actionRecord.lastRawAuthenticatedDowns =
      recordForAction.lastRawAuthenticatedDowns;
  }

  if (typeof recordForAction.minimumTotalVotes === 'number') {
    actionRecord.minimumTotalVotes = recordForAction.minimumTotalVotes;
  }

  if (typeof recordForAction.maximumTotalVotesCap === 'number') {
    actionRecord.maximumTotalVotesCap = recordForAction.maximumTotalVotesCap;
  }

  actionRecord.guaranteedSpread = recordForAction.guaranteedSpread ?? null;

  if (recordForAction.possibleStates) {
    actionRecord.possibleStates = recordForAction.possibleStates;
  }

  if (typeof recordForAction.enteredAdvancedTrackingAt === 'number') {
    actionRecord.enteredAdvancedTrackingAt =
      recordForAction.enteredAdvancedTrackingAt;
  }

  if (typeof recordForAction.consecutiveNegativeChecks === 'number') {
    actionRecord.consecutiveNegativeChecks =
      recordForAction.consecutiveNegativeChecks;
  }

  if (recordForAction.lastRatioDecision) {
    actionRecord.lastRatioDecision = recordForAction.lastRatioDecision;
  }

  if (recordForAction.lastRatioDecisionReason) {
    actionRecord.lastRatioDecisionReason =
      recordForAction.lastRatioDecisionReason;
  }

  return actionRecord;
}

function getRatioDecision(record: TrackedPost): RatioDecision | undefined {
  if (
    record.lastRatioDecisionReason === undefined ||
    record.minimumTotalVotes === undefined ||
    record.possibleStates === undefined
  ) {
    return undefined;
  }

  return {
    remove: record.lastRatioDecision === 'remove',
    reason: record.lastRatioDecisionReason,
    updatedMinimumTotalVotes: record.minimumTotalVotes,
    guaranteedSpread: record.guaranteedSpread ?? null,
    possibleStates: record.possibleStates,
  };
}

function buildRatioActionReason(action: TrackedPost['actionToTake']): string {
  if (action === 'report') {
    return 'Reported for downvote ratio threshold';
  }

  if (action === 'filter') {
    return 'Filtered for downvote ratio threshold';
  }

  return 'Removed for downvote ratio threshold';
}

async function markErrorAndReschedule(
  record: TrackedPost,
  err: unknown,
  now: number
): Promise<void> {
  logError(
    'Scheduled check failed before completion.',
    {
      postId: record.postId,
      checkCount: record.checkCount,
      expiresAt: new Date(record.trackingExpiresAt),
    },
    err
  );

  if (now >= record.trackingExpiresAt) {
    logWarn('Stopping after error because tracking window is expired.', {
      postId: record.postId,
      reason: 'check_failed_after_expiration',
    });
    const result = await stopTracking(
      record,
      'error',
      now,
      'check_failed_after_expiration'
    );
    if (result.status === 'retry_required') {
      throw new FinalizationRetryError(
        'Expired tracking finalization requires retry.'
      );
    }
    return;
  }

  const nextCheckCount = record.checkCount + 1;
  const cadence = record.trackingMode === 'advanced' ? 'advanced' : 'normal';
  const nextRunAt = getNextTrackedCheckRunAt({
    checkCount: nextCheckCount,
    now,
    cadence,
    trackingExpiresAt: record.trackingExpiresAt,
  });
  const nextDelayMinutes = (nextRunAt.getTime() - now) / 60_000;
  const updatedRecord = await schedulePostCheck({
    record: {
      ...record,
      errorMessage: err instanceof Error ? err.message : String(err),
    },
    checkCount: nextCheckCount,
    runAt: nextRunAt,
  });

  logInfo('Rescheduled post check after error.', {
    postId: record.postId,
    checkCount: nextCheckCount,
    nextDelayMinutes,
    nextRunAt,
    jobId: updatedRecord.lastJobId,
    runToken: updatedRecord.scheduledRunToken,
  });
}

async function scheduleRetryAfterActionLock(
  record: TrackedPost,
  now: number,
  reason: string
): Promise<void> {
  const nextCheckCount = record.checkCount + 1;
  const cadence = record.trackingMode === 'advanced' ? 'advanced' : 'normal';
  const trackingExpired = now >= record.trackingExpiresAt;
  const nextRunAt = trackingExpired
    ? new Date(now + 5 * 60 * 1000)
    : getNextCheckRunAt(nextCheckCount, now, cadence);
  const nextDelayMinutes = trackingExpired
    ? 5
    : getNextCheckDelayMinutes(nextCheckCount, cadence);
  const updatedRecord = await schedulePostCheck({
    record,
    checkCount: nextCheckCount,
    runAt: nextRunAt,
  });

  logInfo('Scheduled retry after action lock contention.', {
    postId: record.postId,
    reason,
    checkCount: record.checkCount,
    nextCheckCount,
    nextDelayMinutes,
    nextRunAt,
    jobId: updatedRecord.lastJobId,
    runToken: updatedRecord.scheduledRunToken,
    trackingExpired,
  });
}

async function finalizeActionAttempt(
  record: TrackedPost,
  status: 'actioned' | 'action_failed' | 'action_unknown',
  successfulAction?: TrackedPost['actionToTake'],
  stopReason: string = status
): Promise<boolean> {
  let result: FinalizationResult;
  try {
    result = await stopTracking(
      record,
      status,
      Date.now(),
      stopReason,
      successfulAction
    );
  } catch (err: unknown) {
    logError(
      'Action finalization could not start; recovery remains responsible and the action will not be repeated.',
      {
        postId: record.postId,
        actionAttemptId: record.actionAttemptId,
        actionOutcome: record.actionOutcome,
        recoveryJobId: record.actionRecoveryJobId,
      },
      err
    );
    return false;
  }
  if (result.status === 'retry_required') {
    logWarn(
      'Action finalization deferred; the existing recovery job or task retry will finish it without repeating the action.',
      {
        postId: record.postId,
        actionAttemptId: record.actionAttemptId,
        actionOutcome: record.actionOutcome,
        recoveryJobId: record.actionRecoveryJobId,
        reason: result.reason,
      }
    );
    return false;
  }

  if (record.actionRecoveryJobId) {
    await cancelScheduledJobSafely({
      postId: record.postId,
      jobId: record.actionRecoveryJobId,
      reason: 'action_finalized',
    });
  }
  return true;
}

async function recoverActionAttempt(
  record: TrackedPost,
  task: CheckWatchedPostData
): Promise<void> {
  const actionAttemptId = task.actionAttemptId;
  if (
    record.status !== 'actioning' ||
    !actionAttemptId ||
    record.actionAttemptId !== actionAttemptId ||
    record.actionRecoveryRunToken !== task.runToken
  ) {
    logInfo('Action recovery job is stale; no action was repeated.', {
      postId: record.postId,
      actionAttemptId,
      storedActionAttemptId: record.actionAttemptId,
      runToken: task.runToken,
      storedRunToken: record.actionRecoveryRunToken,
      status: record.status,
    });
    return;
  }

  let recoveryFetched: FetchedPostSnapshot | null | undefined;
  let recoverySnapshot: PostSnapshot | undefined;
  if (
    record.attemptedAction === 'remove' ||
    record.attemptedAction === 'filter'
  ) {
    recoveryFetched = await fetchPostSnapshot(record.postId);
    recoverySnapshot = recoveryFetched?.snapshot;
  }

  if (
    record.attemptedAction === 'remove' &&
    !recoveryFetched &&
    (record.actionPhase !== 'notifications_complete' ||
      (record.actionOutcome !== 'succeeded' &&
        record.postLockStatus === 'locked'))
  ) {
    throw new Error(
      'Removal recovery requires a current post snapshot before it can finalize.'
    );
  }
  if (
    record.attemptedAction === 'filter' &&
    !recoveryFetched &&
    record.actionOutcome !== 'succeeded' &&
    record.actionOutcome !== 'failed'
  ) {
    throw new Error(
      'Filter recovery requires a current post snapshot before it can finalize.'
    );
  }

  const recovery = resolveActionRecovery(record, recoverySnapshot);
  const knownFailure = recovery.status === 'action_failed';
  const confirmedApplied = recovery.confirmedApplied;
  const completedAt = Date.now();
  let recoveredRecord: TrackedPost = {
    ...record,
    // The watch record remains recoverable until terminal audit finalization
    // commits. Persisting a terminal status here would make a retry stale.
    status: 'actioning',
    actionOutcome: recovery.outcome,
    actionCompletedAt: completedAt,
    recoveryAttemptedAt: completedAt,
    recoveryReason: confirmedApplied
      ? record.attemptedAction === 'remove'
        ? 'confirmed_removed'
        : 'confirmed_applied'
      : knownFailure
        ? 'confirmed_failed'
        : recoverySnapshot?.removed || recoverySnapshot?.spam
          ? 'removed_by_other'
          : 'confirmed_unremoved',
    updatedAt: completedAt,
  };
  if (!knownFailure && !confirmedApplied) {
    recoveredRecord.actionErrorMessage ??=
      'Recovery could not confirm whether the moderation action completed.';
  }
  if (record.attemptedAction === 'remove' && !confirmedApplied) {
    recoveredRecord = {
      ...recoveredRecord,
      removalNoteStatus: 'not_applicable',
      removalCommentStatus: 'not_applicable',
      removalCommentStyleStatus: 'not_applicable',
      privateMessageStatus: 'not_applicable',
    };
  }

  if (record.attemptedAction === 'remove' && recoveryFetched) {
    const persist = async (updatedRecord: TrackedPost): Promise<void> => {
      await redis.set(
        watchKey(updatedRecord.postId),
        serializeTrackedPost(updatedRecord)
      );
    };
    if (confirmedApplied) {
      recoveredRecord = await recoverConfirmedRemoval({
        post: recoveryFetched.post,
        redditClient: reddit,
        postLink: buildPostLink({
          postId: record.postId,
          subredditName: record.subredditName,
          permalink: recoveryFetched.post.permalink,
        }),
        record: recoveredRecord,
        persist,
      });
      logInfo('Recovered follow-up work for a confirmed removal.', {
        postId: record.postId,
        actionAttemptId,
        removalNoteStatus: recoveredRecord.removalNoteStatus,
        removalCommentStatus: recoveredRecord.removalCommentStatus,
        removalCommentStyleStatus: recoveredRecord.removalCommentStyleStatus,
        privateMessageStatus: recoveredRecord.privateMessageStatus,
        actionPhase: recoveredRecord.actionPhase,
      });
    } else if (!recoverySnapshot?.removed && !recoverySnapshot?.spam) {
      recoveredRecord = await compensateUnremovedPost({
        post: recoveryFetched.post,
        record: recoveredRecord,
        persist,
        postIsCurrentlyLocked: recoverySnapshot?.locked === true,
      });
    }
  }

  logWarn('Recovering an unfinished moderation action without repeating it.', {
    postId: record.postId,
    actionAttemptId,
    attemptedAction: record.attemptedAction,
    knownFailure,
    confirmedApplied,
    recoveryStatus: recovery.status,
    recoveryReason: recoveredRecord.recoveryReason,
    postLockStatus: recoveredRecord.postLockStatus,
    postWasLockedBeforeAction: recoveredRecord.postWasLockedBeforeAction,
    postUnlockStatus: recoveredRecord.postUnlockStatus,
    postUnlockErrorMessage: recoveredRecord.postUnlockErrorMessage,
    removalNoteStatus: recoveredRecord.removalNoteStatus,
    removalNoteErrorMessage: recoveredRecord.removalNoteErrorMessage,
    privateMessageStatus: recoveredRecord.privateMessageStatus,
    privateMessageSentAt: recoveredRecord.privateMessageSentAt,
    privateMessageErrorMessage: recoveredRecord.privateMessageErrorMessage,
    removalCommentStatus: recoveredRecord.removalCommentStatus,
    removalCommentId: recoveredRecord.removalCommentId,
    removalCommentAddedAt: recoveredRecord.removalCommentAddedAt,
    removalCommentErrorMessage: recoveredRecord.removalCommentErrorMessage,
    removalCommentStyleStatus: recoveredRecord.removalCommentStyleStatus,
    removalCommentStyleErrorMessage:
      recoveredRecord.removalCommentStyleErrorMessage,
  });
  const finalized = await finalizeActionAttempt(
    recoveredRecord,
    recovery.status,
    confirmedApplied ? record.attemptedAction : undefined,
    knownFailure
      ? 'action_recovery_failed'
      : confirmedApplied
        ? 'action_recovery_confirmed'
        : 'action_recovery_unknown'
  );
  if (!finalized) {
    throw new Error('Action recovery finalization requires retry.');
  }
}

/**
 * Devvit does not document redelivery of failed jobs, so a failed run queues
 * its own successor. Retries are bounded; after that the record is closed with
 * whatever outcome is already known. Returns true when the run was requeued
 * without deduplication, in which case the caller must answer 200.
 */
async function handleFailedRun(args: {
  postId: string;
  executionLock: string;
  data: CheckWatchedPostData;
}): Promise<boolean> {
  let record: TrackedPost | null;
  try {
    record = await loadTrackedPost(args.postId);
  } catch (err: unknown) {
    return scheduleStorageRetry(args.data, err);
  }
  if (!record) {
    return false;
  }

  try {
    const now = Date.now();
    const retryBase =
      record.status === 'actioning'
        ? (record.actionStartedAt ?? record.updatedAt)
        : record.trackingExpiresAt;
    if (now < retryBase + FAILED_RUN_RETRY_WINDOW_MS) {
      await ensureExecutionSuccessor(args);
      return false;
    }

    logWarn('Giving up on a scheduled run that keeps failing.', {
      postId: args.postId,
      status: record.status,
    });
    if (record.status === 'actioning') {
      const known = resolveActionRecovery(record);
      await stopTracking(
        record,
        known.status,
        now,
        'recovery_retries_exhausted',
        known.confirmedApplied ? record.attemptedAction : undefined
      );
    } else {
      await stopTracking(record, 'error', now, 'check_retries_exhausted');
    }
  } catch (err: unknown) {
    logError(
      'Could not queue a retry for a failed scheduled run.',
      { postId: args.postId },
      err
    );
  }
  return false;
}

async function isCurrentModeratorAuthor(record: TrackedPost): Promise<boolean> {
  if (!record.authorName) {
    throw new Error('author_identity_unresolved');
  }
  const moderators = await reddit
    .getModerators({
      subredditName: record.subredditName,
      username: record.authorName,
      limit: 1,
      pageSize: 1,
    })
    .all();
  return moderators.some(
    (moderator) =>
      moderator.username.toLocaleLowerCase() ===
      record.authorName?.toLocaleLowerCase()
  );
}

async function actionTrackedPost(args: {
  postId: string;
  fetched: FetchedPostSnapshot;
  recordForAction: TrackedPost;
  currentSnapshot: PostSnapshot | null;
  negativeDecision: NegativeDecisionScore | undefined;
  now: number;
  actionReason: string;
  stopReason: string;
}): Promise<void> {
  // Check before taking the action lock: the lock is only released by expiry, so
  // a failed lookup while holding it would block the next retries.
  if (args.recordForAction.moderatorPostHandling === MODERATOR_IGNORE) {
    if (await isCurrentModeratorAuthor(args.recordForAction)) {
      const result = await stopTracking(
        args.recordForAction,
        'stopped_invalid',
        Date.now(),
        'moderator_author_ignored'
      );
      if (result.status === 'retry_required') {
        throw new FinalizationRetryError(
          'Moderator exclusion finalization requires retry.'
        );
      }
      return;
    }
  }

  logInfo('Attempting Redis action lock.', {
    postId: args.postId,
    actionLockKey: actionLockKey(args.postId),
  });

  const actionLockToken = randomUUID();
  const actionLockWasSet = await redis.set(
    actionLockKey(args.postId),
    actionLockToken,
    {
      nx: true,
      expiration: new Date(args.now + 10 * 60 * 1000),
    }
  );

  if (actionLockWasSet !== 'OK') {
    logWarn(
      'Action skipped because another check already owns the action lock.',
      {
        postId: args.postId,
        actionLockResult: actionLockWasSet,
      }
    );
    const latestRecord = await loadTrackedPost(args.postId);
    if (latestRecord?.status === 'active') {
      await scheduleRetryAfterActionLock(
        latestRecord,
        Date.now(),
        'action_lock_busy'
      );
    }
    return;
  }

  logInfo('Redis action lock acquired.', {
    postId: args.postId,
    actionLockResult: actionLockWasSet,
    actionLockToken,
  });

  const latestRecord = await loadTrackedPost(args.postId);
  if (!latestRecord || latestRecord.status !== 'active') {
    logWarn(
      'Action skipped after lock because latest record is no longer actionable.',
      {
        postId: args.postId,
        latestStatus: latestRecord?.status,
        hasFetchedPost: true,
      }
    );
    await releaseActionLock(args.postId, 'latest_record_not_actionable');
    return;
  }

  const actionRecord = mergeFreshActionFields(
    latestRecord,
    args.recordForAction
  );
  const fetchedAuthorName = args.fetched.post.authorName;
  if (
    !actionRecord.authorName &&
    fetchedAuthorName &&
    fetchedAuthorName !== '[deleted]'
  ) {
    actionRecord.authorName = fetchedAuthorName;
  }

  const actionAttemptId = randomUUID();
  const actionStartedAt = Date.now();
  const actioningRecord: TrackedPost = {
    ...applyScoreSignals(
      actionRecord,
      args.currentSnapshot,
      args.negativeDecision
    ),
    status: 'actioning',
    attemptedAction: actionRecord.actionToTake,
    actionAttemptId,
    actionReason: args.actionReason,
    actionPhase: 'action_pending',
    actionStartedAt,
    updatedAt: actionStartedAt,
  };

  let preparedRecord: TrackedPost;
  try {
    preparedRecord = await scheduleActionRecovery({
      record: actioningRecord,
      actionAttemptId,
      runAt: new Date(actionStartedAt + 5 * 60 * 1000),
    });
  } catch (err: unknown) {
    await releaseActionLock(args.postId, 'action_preparation_failed');
    throw err;
  }

  logInfo('Applying selected moderation action.', {
    postId: args.postId,
    actionAttemptId,
    recoveryJobId: preparedRecord.actionRecoveryJobId,
    actionToTake: actionRecord.actionToTake,
    sendRemovalDirectMessage: actionRecord.sendRemovalDirectMessage,
    leaveRemovalComment: actionRecord.leaveRemovalComment,
    score: args.currentSnapshot?.score,
    calculatedVoteScore: args.negativeDecision?.calculatedVoteScore,
    negativeDecisionScore: args.negativeDecision?.score,
    negativeDecisionSource: args.negativeDecision?.source,
    rawUpvoteRatio: actionRecord.lastRawUpvoteRatio,
    minimumTotalVotes: actionRecord.minimumTotalVotes,
    guaranteedSpread: actionRecord.guaranteedSpread,
    threshold: actionRecord.negativeScoreThreshold,
    ratioDecisionReason: actionRecord.lastRatioDecisionReason,
    reason: args.actionReason,
  });

  let moderationActionResult: ModerationActionResult = {
    actionStatus: 'failed',
    postLockStatus: 'not_applicable',
    removalNoteStatus: 'not_applicable',
    privateMessageStatus: 'not_applicable',
    removalCommentStatus: 'not_applicable',
    removalCommentStyleStatus: 'not_applicable',
  };
  let removalRecord: TrackedPost | undefined;

  try {
    const postLink = buildPostLink({
      postId: args.postId,
      subredditName: actionRecord.subredditName,
      permalink: args.fetched.post.permalink,
    });
    if (actionRecord.actionToTake === 'remove') {
      logInfo('Preparing configured removal notifications.', {
        postId: args.postId,
        authorName: actionRecord.authorName,
        subredditName: actionRecord.subredditName,
        postLink,
        subject: REMOVAL_PRIVATE_MESSAGE_SUBJECT,
        sendRemovalDirectMessage:
          actionRecord.sendRemovalDirectMessage ??
          DEFAULT_SEND_REMOVAL_DIRECT_MESSAGE,
        leaveRemovalComment:
          actionRecord.leaveRemovalComment ?? DEFAULT_LEAVE_REMOVAL_COMMENT,
      });
    }

    if (actionRecord.actionToTake === 'remove') {
      const workflow = await executeRemovalWorkflow({
        post: args.fetched.post,
        redditClient: reddit,
        postLink,
        record: preparedRecord,
        persist: async (record) => {
          // Keep the latest stage even if this write or a later read fails, so
          // the error handler never stores an earlier stage over it.
          preparedRecord = record;
          await redis.set(
            watchKey(record.postId),
            serializeTrackedPost(record)
          );
        },
      });
      preparedRecord = workflow.record;
      removalRecord = workflow.record;
      if (workflow.actionStatus === 'unknown') {
        logWarn(
          'Removal response was ambiguous; recovery will verify Reddit.',
          {
            postId: args.postId,
            actionAttemptId,
            actionPhase: workflow.record.actionPhase,
            actionErrorMessage: workflow.actionErrorMessage,
            postLockStatus: workflow.record.postLockStatus,
            postWasLockedBeforeAction:
              workflow.record.postWasLockedBeforeAction,
          }
        );
        return;
      }
      moderationActionResult.actionStatus = 'succeeded';
    } else {
      const moderationActionArgs: ModerationActionArgs = {
        redditClient: reddit,
        post: args.fetched.post,
        action: actionRecord.actionToTake,
        threshold: actionRecord.negativeScoreThreshold,
        reason: args.actionReason,
      };
      moderationActionResult =
        await applyModerationAction(moderationActionArgs);
    }
  } catch (err: unknown) {
    const completedAt = Date.now();
    let persistedAttempt: TrackedPost | null = null;
    try {
      persistedAttempt = await loadTrackedPost(args.postId);
    } catch (readErr: unknown) {
      logError(
        'Could not reload the interrupted action state; recovery record remains authoritative.',
        { postId: args.postId, actionAttemptId },
        readErr
      );
    }
    const recoveryBase =
      persistedAttempt?.actionAttemptId === actionAttemptId
        ? persistedAttempt
        : preparedRecord;
    const unknownRecord: TrackedPost = {
      ...recoveryBase,
      status: 'actioning',
      actionOutcome: recoveryBase.actionOutcome ?? 'unknown',
      actionCompletedAt: completedAt,
      actionErrorMessage: err instanceof Error ? err.message : String(err),
      updatedAt: completedAt,
    };
    logError(
      'Moderation action outcome is unknown; it will not be repeated.',
      {
        postId: args.postId,
        actionAttemptId,
        actionToTake: actionRecord.actionToTake,
      },
      err
    );
    try {
      await redis.set(
        watchKey(unknownRecord.postId),
        serializeTrackedPost(unknownRecord)
      );
    } catch (persistErr: unknown) {
      logError(
        'Could not persist the ambiguous action outcome; the existing recovery record remains active.',
        { postId: args.postId, actionAttemptId },
        persistErr
      );
    }
    return;
  }

  if (moderationActionResult.actionStatus === 'failed') {
    const completedAt = Date.now();
    const failedRecord: TrackedPost = {
      ...preparedRecord,
      status: 'actioning',
      actionOutcome: 'failed',
      actionCompletedAt: completedAt,
      actionErrorMessage:
        moderationActionResult.actionErrorMessage ??
        'Moderation API rejected the action.',
      updatedAt: completedAt,
    };
    logError('Moderation action was rejected and will not be repeated.', {
      postId: args.postId,
      actionAttemptId,
      actionToTake: actionRecord.actionToTake,
      error: failedRecord.actionErrorMessage,
    });
    try {
      await redis.set(
        watchKey(failedRecord.postId),
        serializeTrackedPost(failedRecord)
      );
    } catch (persistErr: unknown) {
      logError(
        'Could not persist the rejected action outcome before finalization.',
        { postId: args.postId, actionAttemptId },
        persistErr
      );
    }
    await finalizeActionAttempt(failedRecord, 'action_failed');
    return;
  }

  const loggedOutcome = removalRecord ?? moderationActionResult;

  if (removalRecord) {
    logInfo('Removal workflow completed.', {
      postId: args.postId,
      actionAttemptId,
      actionPhase: removalRecord.actionPhase,
      actionOutcome: removalRecord.actionOutcome,
      postLockStatus: removalRecord.postLockStatus,
      postWasLockedBeforeAction: removalRecord.postWasLockedBeforeAction,
      postLockErrorMessage: removalRecord.postLockErrorMessage,
      postUnlockStatus: removalRecord.postUnlockStatus,
      postUnlockAttemptedAt: removalRecord.postUnlockAttemptedAt,
      postUnlockErrorMessage: removalRecord.postUnlockErrorMessage,
      removalNoteStatus: removalRecord.removalNoteStatus,
      removalNoteErrorMessage: removalRecord.removalNoteErrorMessage,
      privateMessageStatus: removalRecord.privateMessageStatus,
      privateMessageAttemptedAt: removalRecord.privateMessageAttemptedAt,
      privateMessageSentAt: removalRecord.privateMessageSentAt,
      privateMessageSkippedReason: removalRecord.privateMessageSkippedReason,
      privateMessageErrorMessage: removalRecord.privateMessageErrorMessage,
      removalCommentStatus: removalRecord.removalCommentStatus,
      removalCommentAttemptedAt: removalRecord.removalCommentAttemptedAt,
      removalCommentId: removalRecord.removalCommentId,
      removalCommentAddedAt: removalRecord.removalCommentAddedAt,
      removalCommentSkippedReason: removalRecord.removalCommentSkippedReason,
      removalCommentErrorMessage: removalRecord.removalCommentErrorMessage,
      removalCommentStyleStatus: removalRecord.removalCommentStyleStatus,
      removalCommentStyleErrorMessage:
        removalRecord.removalCommentStyleErrorMessage,
      recoveryReason: removalRecord.recoveryReason,
    });
  }

  if (loggedOutcome.privateMessageStatus === 'sent') {
    logInfo('Removal direct message notification sent.', {
      postId: args.postId,
      authorName: actionRecord.authorName,
      subredditName: actionRecord.subredditName,
      privateMessageSentAt: loggedOutcome.privateMessageSentAt,
    });
  } else if (loggedOutcome.privateMessageStatus === 'failed') {
    logError(
      'Removal direct message notification failed.',
      {
        postId: args.postId,
        authorName: actionRecord.authorName,
        subredditName: actionRecord.subredditName,
        privateMessageErrorMessage: loggedOutcome.privateMessageErrorMessage,
      },
      undefined
    );
  } else if (loggedOutcome.privateMessageStatus === 'skipped') {
    logWarn('Removal direct message notification skipped.', {
      postId: args.postId,
      authorName: actionRecord.authorName,
      subredditName: actionRecord.subredditName,
      reason: loggedOutcome.privateMessageSkippedReason,
    });
  }

  if (
    loggedOutcome.removalCommentStatus === 'added' ||
    loggedOutcome.removalCommentStatus === 'reconciled'
  ) {
    logInfo('Removal comment notification added.', {
      postId: args.postId,
      subredditName: actionRecord.subredditName,
      removalCommentId: loggedOutcome.removalCommentId,
      removalCommentAddedAt: loggedOutcome.removalCommentAddedAt,
      removalCommentStyleStatus: loggedOutcome.removalCommentStyleStatus,
    });
  } else if (loggedOutcome.removalCommentStatus === 'failed') {
    logError(
      'Removal comment notification failed.',
      {
        postId: args.postId,
        subredditName: actionRecord.subredditName,
        removalCommentErrorMessage: loggedOutcome.removalCommentErrorMessage,
      },
      undefined
    );
  } else if (loggedOutcome.removalCommentStatus === 'skipped') {
    logInfo('Removal comment notification skipped.', {
      postId: args.postId,
      subredditName: actionRecord.subredditName,
      reason: loggedOutcome.removalCommentSkippedReason,
    });
  }

  if (loggedOutcome.removalCommentStyleStatus === 'failed') {
    logWarn('Removal comment was added but could not be styled.', {
      postId: args.postId,
      removalCommentId: loggedOutcome.removalCommentId,
      error: loggedOutcome.removalCommentStyleErrorMessage,
    });
  }

  if (loggedOutcome.postLockStatus === 'failed') {
    logWarn('Post lock failed; removal still succeeded.', {
      postId: args.postId,
      actionAttemptId,
      error: loggedOutcome.postLockErrorMessage,
    });
  }

  if (loggedOutcome.removalNoteStatus === 'failed') {
    logWarn('Removal note failed after the moderation action succeeded.', {
      postId: args.postId,
      actionAttemptId,
      error: loggedOutcome.removalNoteErrorMessage,
    });
  }

  const completedAt = Date.now();
  const actionedRecord: TrackedPost = {
    ...preparedRecord,
    status: 'actioning',
    actionOutcome: 'succeeded',
    actionedAt: completedAt,
    actionCompletedAt: completedAt,
    updatedAt: completedAt,
  };

  if (actionRecord.actionToTake !== 'remove') {
    actionedRecord.postLockStatus = moderationActionResult.postLockStatus;
    actionedRecord.removalNoteStatus = moderationActionResult.removalNoteStatus;
    actionedRecord.privateMessageStatus =
      moderationActionResult.privateMessageStatus;
    actionedRecord.removalCommentStatus =
      moderationActionResult.removalCommentStatus;
    actionedRecord.removalCommentStyleStatus =
      moderationActionResult.removalCommentStyleStatus;
  }

  if (typeof moderationActionResult.postLockErrorMessage === 'string') {
    actionedRecord.postLockErrorMessage =
      moderationActionResult.postLockErrorMessage;
  }

  if (typeof moderationActionResult.removalNoteErrorMessage === 'string') {
    actionedRecord.removalNoteErrorMessage =
      moderationActionResult.removalNoteErrorMessage;
  }

  if (typeof moderationActionResult.privateMessageSentAt === 'number') {
    actionedRecord.privateMessageSentAt =
      moderationActionResult.privateMessageSentAt;
  }

  if (typeof moderationActionResult.privateMessageSkippedReason === 'string') {
    actionedRecord.privateMessageSkippedReason =
      moderationActionResult.privateMessageSkippedReason;
  }

  if (typeof moderationActionResult.privateMessageErrorMessage === 'string') {
    actionedRecord.privateMessageErrorMessage =
      moderationActionResult.privateMessageErrorMessage;
  }

  if (typeof moderationActionResult.removalCommentAddedAt === 'number') {
    actionedRecord.removalCommentAddedAt =
      moderationActionResult.removalCommentAddedAt;
  }

  if (typeof moderationActionResult.removalCommentId === 'string') {
    actionedRecord.removalCommentId = moderationActionResult.removalCommentId;
  }

  if (typeof moderationActionResult.removalCommentSkippedReason === 'string') {
    actionedRecord.removalCommentSkippedReason =
      moderationActionResult.removalCommentSkippedReason;
  }

  if (typeof moderationActionResult.removalCommentErrorMessage === 'string') {
    actionedRecord.removalCommentErrorMessage =
      moderationActionResult.removalCommentErrorMessage;
  }

  if (
    typeof moderationActionResult.removalCommentStyleErrorMessage === 'string'
  ) {
    actionedRecord.removalCommentStyleErrorMessage =
      moderationActionResult.removalCommentStyleErrorMessage;
  }

  try {
    await redis.set(
      watchKey(actionedRecord.postId),
      serializeTrackedPost(actionedRecord)
    );
  } catch (persistErr: unknown) {
    logError(
      'Could not persist the successful action outcome before finalization.',
      { postId: args.postId, actionAttemptId },
      persistErr
    );
  }

  const finalized = await finalizeActionAttempt(
    actionedRecord,
    'actioned',
    actionRecord.actionToTake,
    args.stopReason
  );
  if (!finalized) {
    return;
  }

  logInfo('Post action complete and audit record written.', {
    postId: args.postId,
    actionAttemptId,
    actionToTake: actionRecord.actionToTake,
    score: args.currentSnapshot?.score,
    calculatedVoteScore: args.negativeDecision?.calculatedVoteScore,
    negativeDecisionScore: args.negativeDecision?.score,
    negativeDecisionSource: args.negativeDecision?.source,
    rawUpvoteRatio: actionRecord.lastRawUpvoteRatio,
    minimumTotalVotes: actionRecord.minimumTotalVotes,
    guaranteedSpread: actionRecord.guaranteedSpread,
    threshold: actionRecord.negativeScoreThreshold,
    ratioDecisionReason: actionRecord.lastRatioDecisionReason,
    auditKey: auditKey(args.postId),
    status: 'actioned',
  });
}

scheduledJobs.post('/check-watched-post', async (c) => {
  const task = await c.req.json<TaskRequest<CheckWatchedPostData>>();
  const postId = task.data?.postId;

  logInfo('Scheduled post check started.', {
    postId,
    kind: task.data?.kind ?? 'legacy_check',
    runToken: task.data?.runToken,
    actionAttemptId: task.data?.actionAttemptId,
    payload: task.data,
  });

  if (!postId) {
    logWarn('Scheduled post check ran without a post id.', {
      reason: 'missing_post_id',
    });
    return c.json<TaskResponse>({}, 200);
  }

  let initialRecord: TrackedPost | null;
  try {
    initialRecord = await loadTrackedPost(postId);
  } catch (err: unknown) {
    const requeued = await scheduleStorageRetry(task.data ?? { postId }, err);
    return c.json<TaskResponse>({}, requeued ? 200 : 500);
  }
  if (!initialRecord) {
    logInfo('Scheduled check exited because no tracking record exists.', {
      postId,
      reason: 'record_missing',
    });
    return c.json<TaskResponse>({}, 200);
  }

  const isRecoveryTask = task.data?.kind === 'action_recovery';
  if (isRecoveryTask) {
    if (
      initialRecord.status !== 'actioning' ||
      !task.data?.actionAttemptId ||
      initialRecord.actionAttemptId !== task.data.actionAttemptId ||
      initialRecord.actionRecoveryRunToken !== task.data.runToken
    ) {
      logInfo('Action recovery job exited because its token is stale.', {
        postId,
        actionAttemptId: task.data?.actionAttemptId,
        storedActionAttemptId: initialRecord.actionAttemptId,
        runToken: task.data?.runToken,
        storedRunToken: initialRecord.actionRecoveryRunToken,
        status: initialRecord.status,
      });
      return c.json<TaskResponse>({}, 200);
    }
  } else if (initialRecord.status !== 'active') {
    logInfo(
      'Scheduled check exited without action because no active record exists.',
      {
        postId,
        status: initialRecord?.status,
        reason: initialRecord ? 'record_not_active' : 'record_missing',
      }
    );
    return c.json<TaskResponse>({}, 200);
  }

  if (!isRecoveryTask && !isCurrentCheckDelivery(initialRecord, task.data)) {
    logInfo('Scheduled check exited because its run token is stale.', {
      postId,
      runToken: task.data?.runToken,
      storedRunToken: initialRecord.scheduledRunToken,
      reason: 'stale_run_token',
    });
    return c.json<TaskResponse>({}, 200);
  }

  const executionToken =
    task.data?.runToken ??
    `legacy-${isRecoveryTask ? 'recovery' : initialRecord.checkCount}`;
  const executionLock = checkExecutionLockKey(postId, executionToken);
  const executionLockOwner = randomUUID();
  let executionLockWasSet: string;
  try {
    executionLockWasSet = await redis.set(executionLock, executionLockOwner, {
      nx: true,
      expiration: new Date(Date.now() + EXECUTION_LOCK_TTL_MS),
    });
  } catch (err: unknown) {
    const requeued = await scheduleStorageRetry(task.data ?? { postId }, err);
    return c.json<TaskResponse>({}, requeued ? 200 : 500);
  }
  if (executionLockWasSet !== 'OK') {
    const successorKnown = await ensureExecutionSuccessor({
      executionLock,
      data: task.data ?? { postId },
    });
    logInfo('Duplicate scheduled check delivery deferred to a successor.', {
      postId,
      runToken: executionToken,
      executionLock,
      reason: 'execution_lock_busy',
      successorKnown,
    });
    return c.json<TaskResponse>({}, successorKnown ? 200 : 503);
  }

  try {
    if (isRecoveryTask && task.data) {
      await recoverActionAttempt(initialRecord, task.data);
      return c.json<TaskResponse>({}, 200);
    }

    const now = Date.now();
    let activeRecord = initialRecord;

    try {
      logInfo('Reading app installation settings for scheduled check.', {
        postId,
      });
      const settingsValues = await devvitSettings.getAll<SettingsValues>();
      const currentSettings = normalizeSettings(settingsValues);
      const firebaseRouterConfig = readFirebaseRouterConfigFromSettings(
        settingsValues as Record<string, unknown>
      );
      logInfo('Loaded app installation settings for scheduled check.', {
        postId,
        isActive: currentSettings.isActive,
        trackingDurationHours: currentSettings.trackingDurationHours,
        negativeScoreThreshold: currentSettings.negativeScoreThreshold,
        positiveScoreStopThreshold: currentSettings.positiveScoreStopThreshold,
        actionToTake: currentSettings.actionToTake,
        sendRemovalDirectMessage: currentSettings.sendRemovalDirectMessage,
        leaveRemovalComment: currentSettings.leaveRemovalComment,
        moderatorPostHandling: currentSettings.moderatorPostHandling,
        firebaseRouterConfigured: firebaseRouterConfig !== null,
        firebaseRouterHost: FIREBASE_RATIO_ROUTER_HOST,
        rawSettingShapes: summarizeSubredditSettingsShapes(settingsValues),
      });
      if (!firebaseRouterConfig) {
        logWarn(
          'Firebase ratio router disabled because its HMAC secret is missing.',
          {
            postId,
            source: 'firebase_router',
            routerHost: FIREBASE_RATIO_ROUTER_HOST,
            reason: 'missing_hmac_secret',
            fallback: 'reddit_score_only',
          }
        );
      }
      activeRecord = refreshTrackedPostActionSettings(
        initialRecord,
        currentSettings
      );
      logInfo('Refreshed active tracking record from current settings.', {
        postId,
        storedNegativeScoreThreshold: initialRecord.negativeScoreThreshold,
        activeNegativeScoreThreshold: activeRecord.negativeScoreThreshold,
        storedPositiveScoreStopThreshold:
          initialRecord.positiveScoreStopThreshold,
        activePositiveScoreStopThreshold:
          activeRecord.positiveScoreStopThreshold,
        storedActionToTake: initialRecord.actionToTake,
        activeActionToTake: activeRecord.actionToTake,
        storedSendRemovalDirectMessage: initialRecord.sendRemovalDirectMessage,
        activeSendRemovalDirectMessage: activeRecord.sendRemovalDirectMessage,
        storedLeaveRemovalComment: initialRecord.leaveRemovalComment,
        activeLeaveRemovalComment: activeRecord.leaveRemovalComment,
        trackingExpiresAt: new Date(activeRecord.trackingExpiresAt),
      });

      const fetched = await fetchPostSnapshot(postId);
      if (!fetched) {
        logWarn('Decision: retry because Reddit post fetch failed.', {
          postId,
          reason: 'fetch_failed_retrying',
          checkCount: activeRecord.checkCount,
        });
        await markErrorAndReschedule(
          activeRecord,
          new Error('fetch_failed_retrying'),
          now
        );
        return c.json<TaskResponse>({}, 200);
      }

      // The fetch recovered, so an earlier check's error no longer applies.
      delete activeRecord.errorMessage;

      if (
        !activeRecord.authorName &&
        fetched.post.authorName &&
        fetched.post.authorName !== '[deleted]'
      ) {
        activeRecord = {
          ...activeRecord,
          authorName: fetched.post.authorName,
          updatedAt: Date.now(),
        };
      }

      const currentSnapshot = fetched ? fetched.snapshot : null;
      const negativeDecision = currentSnapshot
        ? getNegativeDecisionScore(currentSnapshot)
        : undefined;

      if (currentSnapshot && negativeDecision) {
        logInfo('Computed negative decision score for scheduled check.', {
          postId,
          fetchedScore: currentSnapshot.score,
          calculatedVoteScore: negativeDecision.calculatedVoteScore,
          negativeDecisionScore: negativeDecision.score,
          negativeDecisionSource: negativeDecision.source,
        });
      }

      const decision = decideTrackedPostCheck({
        tracking: activeRecord,
        settings: currentSettings,
        post: currentSnapshot,
        now,
      });

      if (decision.type === 'exit') {
        logInfo('Decision: exit without action.', {
          postId,
          status: activeRecord.status,
          reason: 'decision_exit',
        });
        return c.json<TaskResponse>({}, 200);
      }

      if (decision.type === 'stop') {
        const stopLogReason =
          decision.status === 'stopped_invalid'
            ? 'post_invalid_stopping'
            : decision.status === 'stopped_removed'
              ? 'post_removed_or_spam_stopping'
              : decision.status;
        logInfo('Decision: stop tracking.', {
          postId,
          status: decision.status,
          reason: stopLogReason,
          score: currentSnapshot?.score,
          negativeDecisionScore: negativeDecision?.score,
          negativeDecisionSource: negativeDecision?.source,
          checkCount: activeRecord.checkCount,
        });
        const result = await stopTracking(
          applyScoreSignals(activeRecord, currentSnapshot, negativeDecision),
          decision.status,
          now,
          decision.status
        );
        if (result.status === 'retry_required') {
          throw new FinalizationRetryError(
            'Terminal tracking finalization requires retry.'
          );
        }
        return c.json<TaskResponse>({}, 200);
      }

      if (decision.type === 'action') {
        const actionReason = buildActionReason(
          activeRecord.actionToTake,
          activeRecord.negativeScoreThreshold
        );

        logInfo('Decision: action post because score reached threshold.', {
          postId,
          score: currentSnapshot?.score,
          calculatedVoteScore: negativeDecision?.calculatedVoteScore,
          negativeDecisionScore: negativeDecision?.score,
          negativeDecisionSource: negativeDecision?.source,
          negativeScoreThreshold: activeRecord.negativeScoreThreshold,
          actionToTake: activeRecord.actionToTake,
          reason: actionReason,
        });

        if (fetched) {
          await actionTrackedPost({
            postId,
            fetched,
            recordForAction: activeRecord,
            currentSnapshot,
            negativeDecision,
            now,
            actionReason,
            stopReason: activeRecord.actionToTake,
          });
        }

        return c.json<TaskResponse>({}, 200);
      }

      const nextCheckCount = activeRecord.checkCount + 1;
      const advancedTracking = shouldUseAdvancedTracking(currentSnapshot);
      let recordForNextCheck = applyScoreSignals(
        activeRecord,
        currentSnapshot,
        negativeDecision
      );

      if (advancedTracking) {
        const ratioResult = await fetchAndLogFirebaseRatio({
          postId,
          config: firebaseRouterConfig,
        });
        recordForNextCheck = applyFirebaseRouterRatioResult(
          recordForNextCheck,
          ratioResult,
          now,
          activeRecord.negativeScoreThreshold,
          currentSnapshot?.score ?? 0
        );

        const ratioDecision = getRatioDecision(recordForNextCheck);
        if (ratioDecision?.remove && fetched) {
          const actionReason = buildRatioActionReason(
            recordForNextCheck.actionToTake
          );
          logInfo(
            'Decision: action post because ratio confidence threshold was met.',
            {
              postId,
              rawUpvoteRatio: recordForNextCheck.lastRawUpvoteRatio,
              minimumTotalVotes: recordForNextCheck.minimumTotalVotes,
              guaranteedSpread: recordForNextCheck.guaranteedSpread,
              threshold: recordForNextCheck.negativeScoreThreshold,
              ratioDecisionReason: recordForNextCheck.lastRatioDecisionReason,
              ratioSource: recordForNextCheck.lastAuthenticatedRatioSource,
              possibleStateCount: recordForNextCheck.possibleStates?.length,
              actionToTake: recordForNextCheck.actionToTake,
              reason: actionReason,
            }
          );
          await actionTrackedPost({
            postId,
            fetched,
            recordForAction: recordForNextCheck,
            currentSnapshot,
            negativeDecision,
            now,
            actionReason,
            stopReason:
              recordForNextCheck.lastRatioDecisionReason ?? 'ratio_action',
          });
          return c.json<TaskResponse>({}, 200);
        }
      } else {
        recordForNextCheck = {
          ...recordForNextCheck,
          trackingMode: 'normal',
        };
      }

      const nextCadence = advancedTracking ? 'advanced' : 'normal';
      const nextRunAt = getNextTrackedCheckRunAt({
        checkCount: nextCheckCount,
        now,
        cadence: nextCadence,
        trackingExpiresAt: recordForNextCheck.trackingExpiresAt,
      });
      const nextDelayMinutes = (nextRunAt.getTime() - now) / 60_000;
      logInfo('Decision: reschedule because no terminal condition was met.', {
        postId,
        score: currentSnapshot?.score,
        calculatedVoteScore: negativeDecision?.calculatedVoteScore,
        negativeDecisionScore: negativeDecision?.score,
        negativeDecisionSource: negativeDecision?.source,
        trackingMode: recordForNextCheck.trackingMode,
        rawUpvoteRatio: recordForNextCheck.lastRawUpvoteRatio,
        rawRatioPercent: recordForNextCheck.lastRawRatioPercent,
        authenticatedRatioReceived:
          recordForNextCheck.lastAuthenticatedRatioReceived,
        authenticatedRatioSource:
          recordForNextCheck.lastAuthenticatedRatioSource,
        authenticatedRatioError: recordForNextCheck.lastAuthenticatedRatioError,
        previousCheckCount: activeRecord.checkCount,
        nextCheckCount,
        nextDelayMinutes,
        nextRunAt,
      });

      const updatedRecord = await schedulePostCheck({
        record: recordForNextCheck,
        checkCount: nextCheckCount,
        runAt: nextRunAt,
      });

      logInfo('Scheduled next post check.', {
        postId,
        jobId: updatedRecord.lastJobId,
        runToken: updatedRecord.scheduledRunToken,
        checkCount: nextCheckCount,
        nextDelayMinutes,
        nextRunAt,
        trackingMode: updatedRecord.trackingMode,
        score: updatedRecord.lastKnownScore,
        rawUpvoteRatio: updatedRecord.lastRawUpvoteRatio,
        rawRatioPercent: updatedRecord.lastRawRatioPercent,
        authenticatedRatioReceived:
          updatedRecord.lastAuthenticatedRatioReceived,
        authenticatedRatioSource: updatedRecord.lastAuthenticatedRatioSource,
        authenticatedRatioError: updatedRecord.lastAuthenticatedRatioError,
        negativeDecisionScore: updatedRecord.negativeDecisionScore,
        negativeDecisionSource: updatedRecord.negativeDecisionSource,
      });
    } catch (err: unknown) {
      if (err instanceof FinalizationRetryError) {
        throw err;
      }
      await markErrorAndReschedule(activeRecord, err, Date.now());
    }

    return c.json<TaskResponse>({}, 200);
  } catch (err: unknown) {
    const requeued = await handleFailedRun({
      postId,
      executionLock,
      data: task.data ?? { postId },
    });
    if (requeued) {
      logError('Scheduled run failed and was requeued.', { postId }, err);
      return c.json<TaskResponse>({}, 200);
    }
    throw err;
  } finally {
    logInfo('Execution lock retained until expiration for ownership safety.', {
      postId,
      runToken: executionToken,
      executionLock,
      executionLockOwner,
    });
  }
});
