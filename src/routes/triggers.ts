import { Hono } from 'hono';
import type { OnPostSubmitRequest, TriggerResponse } from '@devvit/web/shared';
import { reddit, settings as devvitSettings } from '@devvit/web/server';
import { getNextCheckRunAt } from '../core/backoff';
import { logError, logInfo, logWarn } from '../core/logging';
import {
  CHECK_WATCHED_POST_TASK,
  scheduleInitialPostCheck,
} from '../core/scheduling';
import {
  MODERATOR_IGNORE,
  normalizeSettings,
  summarizeSubredditSettingsShapes,
  type DownvoteDeleteSettings,
} from '../core/settings';
import { shouldTrackNewPost } from '../core/decision';
import { type TrackedPost, watchKey } from '../core/tracking';

export const triggers = new Hono();

function getPostId(input: OnPostSubmitRequest): string | undefined {
  return input.post?.id;
}

function getPostCreatedAt(input: OnPostSubmitRequest, now: number): number {
  const createdAt = input.post?.createdAt;
  if (!createdAt) {
    return now;
  }

  // The payload type does not document its unit; accept seconds or milliseconds.
  return createdAt < 100_000_000_000 ? createdAt * 1000 : createdAt;
}

async function isModeratorPost(args: {
  authorName: string | undefined;
  subredditName: string | undefined;
}): Promise<boolean> {
  if (!args.authorName || !args.subredditName) {
    logInfo(
      'Moderator detection skipped because author or subreddit is missing.',
      {
        authorName: args.authorName,
        subredditName: args.subredditName,
      }
    );
    return false;
  }

  logInfo('Checking whether post author is a moderator.', {
    authorName: args.authorName,
    subredditName: args.subredditName,
  });

  const moderators = await reddit
    .getModerators({
      subredditName: args.subredditName,
      username: args.authorName,
      limit: 1,
      pageSize: 1,
    })
    .all();

  const moderatorPost = moderators.some(
    (moderator) =>
      moderator.username.toLocaleLowerCase() ===
      args.authorName?.toLocaleLowerCase()
  );

  logInfo('Moderator detection complete.', {
    authorName: args.authorName,
    subredditName: args.subredditName,
    isModeratorPost: moderatorPost,
  });

  return moderatorPost;
}

async function readSettings(): Promise<DownvoteDeleteSettings> {
  try {
    const rawSettings = await devvitSettings.getAll();
    const currentSettings = normalizeSettings(rawSettings);
    logInfo('Loaded app installation settings.', {
      isActive: currentSettings.isActive,
      trackingDurationHours: currentSettings.trackingDurationHours,
      negativeScoreThreshold: currentSettings.negativeScoreThreshold,
      positiveScoreStopThreshold: currentSettings.positiveScoreStopThreshold,
      actionToTake: currentSettings.actionToTake,
      sendRemovalDirectMessage: currentSettings.sendRemovalDirectMessage,
      leaveRemovalComment: currentSettings.leaveRemovalComment,
      moderatorPostHandling: currentSettings.moderatorPostHandling,
      rawSettingShapes: summarizeSubredditSettingsShapes(rawSettings),
    });
    return currentSettings;
  } catch (err: unknown) {
    logError('Failed to read app installation settings.', undefined, err);
    throw err;
  }
}

triggers.post('/on-post-submit', async (c) => {
  try {
    const input = await c.req.json<OnPostSubmitRequest>();
    const postId = getPostId(input);
    const subredditId = input.subreddit?.id;
    const subredditName = input.subreddit?.name;
    const authorName = input.author?.name;

    logInfo('Received new post submit trigger.', {
      postId,
      subredditId,
      subredditName,
      authorName,
      initialScore: input.post?.score,
    });

    const currentSettings = await readSettings();

    if (!postId || !subredditId || !subredditName) {
      logWarn('Skipping post because trigger data is incomplete.', {
        postId,
        subredditId,
        subredditName,
        authorName,
        reason: 'missing_trigger_data',
      });
      return c.json<TriggerResponse>({}, 200);
    }

    if (!currentSettings.isActive) {
      logInfo('Skipping post because Downvote Delete is inactive.', {
        postId,
        subredditName,
        authorName,
        reason: 'inactive',
      });
      return c.json<TriggerResponse>({}, 200);
    }

    let moderatorPost = false;
    if (currentSettings.moderatorPostHandling === MODERATOR_IGNORE) {
      try {
        moderatorPost = await isModeratorPost({ authorName, subredditName });
      } catch (err: unknown) {
        // Authorship is checked again before any action, so a failed lookup
        // must not leave the post untracked.
        logError(
          'Moderator lookup failed; tracking the post and rechecking before any action.',
          { postId, subredditName, authorName },
          err
        );
      }
    }

    if (
      !shouldTrackNewPost({
        settings: currentSettings,
        isModeratorPost: moderatorPost,
      })
    ) {
      logInfo(
        'Skipping post because moderator posts are ignored by settings.',
        {
          postId,
          subredditName,
          authorName,
          isModeratorPost: moderatorPost,
          moderatorPostHandling: currentSettings.moderatorPostHandling,
          reason: 'moderator_post_ignored',
        }
      );
      return c.json<TriggerResponse>({}, 200);
    }

    const now = Date.now();
    const trackingStartedAt = now;
    const trackingExpiresAt =
      trackingStartedAt +
      currentSettings.trackingDurationHours * 60 * 60 * 1000;

    const record: TrackedPost = {
      subredditId,
      subredditName,
      postId,
      postCreatedAt: getPostCreatedAt(input, now),
      trackingStartedAt,
      trackingExpiresAt,
      checkCount: 0,
      trackingMode: 'normal',
      negativeScoreThreshold: currentSettings.negativeScoreThreshold,
      positiveScoreStopThreshold: currentSettings.positiveScoreStopThreshold,
      actionToTake: currentSettings.actionToTake,
      sendRemovalDirectMessage: currentSettings.sendRemovalDirectMessage,
      leaveRemovalComment: currentSettings.leaveRemovalComment,
      moderatorPostHandling: currentSettings.moderatorPostHandling,
      status: 'active',
      updatedAt: now,
    };

    if (input.author?.id) {
      record.authorId = input.author.id;
    }

    if (authorName) {
      record.authorName = authorName;
    }

    if (typeof input.post?.score === 'number') {
      record.lastKnownScore = input.post.score;
    }

    const redisKey = watchKey(postId);
    logInfo('Scheduling initial tracked-post check.', {
      postId,
      subredditName,
      authorName,
      redisKey,
      checkCount: record.checkCount,
      initialScore: record.lastKnownScore,
      expiresAt: new Date(record.trackingExpiresAt),
      negativeScoreThreshold: record.negativeScoreThreshold,
      positiveScoreStopThreshold: record.positiveScoreStopThreshold,
      actionToTake: record.actionToTake,
      sendRemovalDirectMessage: record.sendRemovalDirectMessage,
      leaveRemovalComment: record.leaveRemovalComment,
    });

    const firstRunAt = getNextCheckRunAt(record.checkCount, now);
    const schedulingResult = await scheduleInitialPostCheck({
      record,
      runAt: firstRunAt,
    });

    if (schedulingResult.status === 'already_tracking') {
      logInfo('Post submit trigger was already initialized.', {
        postId,
        subredditName,
        authorName,
        redisKey,
        reason: 'already_tracking',
      });
      return c.json<TriggerResponse>({}, 200);
    }
    const scheduledRecord = schedulingResult.record;

    logInfo('Started tracking new post and scheduled first check.', {
      postId,
      subredditName,
      authorName,
      redisKey,
      jobId: scheduledRecord.lastJobId,
      runToken: scheduledRecord.scheduledRunToken,
      firstRunAt,
      initialScore: record.lastKnownScore,
      expiresAt: new Date(record.trackingExpiresAt),
    });
  } catch (err: unknown) {
    logError('Failed to process post submit trigger.', undefined, err);
    return c.json<TriggerResponse>({}, 500);
  }

  return c.json<TriggerResponse>({}, 200);
});

export { CHECK_WATCHED_POST_TASK };
