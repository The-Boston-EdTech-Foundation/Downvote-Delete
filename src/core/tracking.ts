import {
  DEFAULT_LEAVE_REMOVAL_COMMENT,
  DEFAULT_SEND_REMOVAL_DIRECT_MESSAGE,
  type DownvoteDeleteAction,
  type DownvoteDeleteSettings,
  type ModeratorPostHandling,
} from './settings';
import type { RatioDecisionReason, VoteState } from './voteRatioModel';

export type TrackingStatus =
  | 'active'
  | 'actioning'
  | 'actioned'
  | 'action_failed'
  | 'action_unknown'
  | 'stopped_positive'
  | 'stopped_expired'
  | 'stopped_approved'
  | 'stopped_invalid'
  | 'stopped_removed'
  | 'stopped_inactive'
  | 'error';

export type NegativeDecisionSource = 'reddit_score' | 'calculated_votes';

export type TrackingMode = 'normal' | 'advanced';

export type ActionPhase =
  | 'action_pending'
  | 'lock_attempted'
  | 'removal_attempted'
  | 'removal_confirmed'
  | 'notifications_pending'
  | 'notifications_complete';

export type PrivateMessageStatus =
  | 'not_applicable'
  | 'pending'
  | 'attempting'
  | 'sent'
  | 'skipped'
  | 'failed'
  | 'delivery_unknown';

export type RemovalCommentStatus =
  | 'not_applicable'
  | 'pending'
  | 'attempting'
  | 'added'
  | 'reconciled'
  | 'skipped'
  | 'failed';

export type TrackedPost = {
  subredditId: string;
  subredditName: string;
  postId: string;
  authorId?: string;
  authorName?: string;
  postCreatedAt: number;
  trackingStartedAt: number;
  trackingExpiresAt: number;
  checkCount: number;
  trackingMode?: TrackingMode;
  advancedTrackingStartedAt?: number;
  // Retained field names and legacy source keep existing Redis records compatible.
  lastAuthenticatedRatioCheckAt?: number;
  lastAuthenticatedRatioReceived?: boolean;
  lastAuthenticatedRatioSource?:
    | 'authenticated_reddit_api'
    | 'praw_router'
    | 'firebase_router';
  lastAuthenticatedRatioError?: string;
  lastAuthenticatedRatioHttpStatus?: number;
  lastAuthenticatedRatioRawName?: string;
  lastAuthenticatedRatioRawId?: string;
  lastAuthenticatedRatioHideScore?: boolean;
  lastRawUpvoteRatio?: number;
  lastRawRatioPercent?: string;
  lastRawAuthenticatedScore?: number;
  lastRawAuthenticatedUps?: number;
  lastRawAuthenticatedDowns?: number;
  minimumTotalVotes?: number;
  maximumTotalVotesCap?: number;
  guaranteedSpread?: number | null;
  possibleStates?: VoteState[];
  enteredAdvancedTrackingAt?: number;
  consecutiveNegativeChecks?: number;
  lastRatioDecision?: 'none' | 'watch' | 'remove';
  lastRatioDecisionReason?: RatioDecisionReason;
  lastKnownScore?: number;
  lastKnownUpvotes?: number;
  lastKnownDownvotes?: number;
  lastKnownUpvoteRatio?: number;
  lastKnownPostDataUps?: number;
  lastCalculatedVoteScore?: number;
  negativeDecisionScore?: number;
  negativeDecisionSource?: NegativeDecisionSource;
  negativeScoreThreshold: number;
  positiveScoreStopThreshold: number;
  actionToTake: DownvoteDeleteAction;
  sendRemovalDirectMessage?: boolean;
  leaveRemovalComment?: boolean;
  moderatorPostHandling: ModeratorPostHandling;
  status: TrackingStatus;
  lastJobId?: string;
  scheduledRunToken?: string;
  updatedAt: number;
  actionAttemptId?: string;
  actionPhase?: ActionPhase;
  actionReason?: string;
  actionStartedAt?: number;
  actionCompletedAt?: number;
  actionRecoveryJobId?: string;
  actionRecoveryRunToken?: string;
  attemptedAction?: DownvoteDeleteAction;
  actionOutcome?: 'succeeded' | 'failed' | 'unknown';
  actionErrorMessage?: string;
  postLockStatus?: 'not_applicable' | 'attempting' | 'locked' | 'failed';
  postWasLockedBeforeAction?: boolean;
  postLockErrorMessage?: string;
  postUnlockStatus?: 'not_applicable' | 'unlocked' | 'failed';
  postUnlockAttemptedAt?: number;
  postUnlockErrorMessage?: string;
  removalConfirmedAt?: number;
  removalNoteStatus?:
    | 'not_applicable'
    | 'pending'
    | 'attempting'
    | 'added'
    | 'failed'
    | 'delivery_unknown';
  removalNoteErrorMessage?: string;
  actionedAt?: number;
  privateMessageStatus?: PrivateMessageStatus;
  privateMessageAttemptedAt?: number;
  privateMessageSentAt?: number;
  privateMessageSkippedReason?: string;
  privateMessageErrorMessage?: string;
  removalCommentStatus?: RemovalCommentStatus;
  removalCommentAttemptedAt?: number;
  removalCommentAddedAt?: number;
  removalCommentId?: string;
  removalCommentSkippedReason?: string;
  removalCommentErrorMessage?: string;
  removalCommentStyleStatus?: 'not_applicable' | 'styled' | 'failed';
  removalCommentStyleErrorMessage?: string;
  notificationCompletedAt?: number;
  recoveryAttemptedAt?: number;
  recoveryReason?: string;
  // Legacy fields remain readable for audit records written before DM delivery.
  modmailStatus?: 'not_applicable' | 'sent' | 'skipped' | 'failed';
  modmailSentAt?: number;
  modmailSkippedReason?: string;
  modmailErrorMessage?: string;
  stopReason?: string;
  errorMessage?: string;
};

export type AuditRecord = TrackedPost & {
  auditedAt: number;
};

export const watchKey = (postId: string): string =>
  `downvote-delete:watch:${postId}`;

export const auditKey = (postId: string): string =>
  `downvote-delete:audit:${postId}`;

export const statsKey = (subredditId: string): string =>
  `downvote-delete:stats:${subredditId}`;

export function serializeTrackedPost(record: TrackedPost): string {
  const serializedRecord: Record<string, unknown> = { ...record };
  delete serializedRecord.modmailStatus;
  delete serializedRecord.modmailSentAt;
  delete serializedRecord.modmailSkippedReason;
  delete serializedRecord.modmailErrorMessage;
  return JSON.stringify(serializedRecord);
}

export type TrackedPostParseResult =
  | { ok: true; record: TrackedPost }
  | { ok: false; error: string };

const trackingStatuses: readonly TrackingStatus[] = [
  'active',
  'actioning',
  'actioned',
  'action_failed',
  'action_unknown',
  'stopped_positive',
  'stopped_expired',
  'stopped_approved',
  'stopped_invalid',
  'stopped_removed',
  'stopped_inactive',
  'error',
];

const actionValues: readonly DownvoteDeleteAction[] = [
  'report',
  'filter',
  'remove',
];
const moderatorHandlingValues: readonly ModeratorPostHandling[] = [
  'ignore',
  'action_all',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function invalidOptional(
  record: Record<string, unknown>,
  keys: readonly string[],
  predicate: (value: unknown) => boolean
): string | undefined {
  return keys.find(
    (key) => record[key] !== undefined && !predicate(record[key])
  );
}

function validateTrackedPost(raw: unknown): string | undefined {
  if (!isRecord(raw)) {
    return 'record_not_object';
  }

  for (const key of ['subredditId', 'subredditName', 'postId'] as const) {
    if (!isNonEmptyString(raw[key])) {
      return `invalid_${key}`;
    }
  }

  for (const key of [
    'postCreatedAt',
    'trackingStartedAt',
    'trackingExpiresAt',
    'updatedAt',
  ] as const) {
    if (!isFiniteNumber(raw[key]) || raw[key] < 0) {
      return `invalid_${key}`;
    }
  }

  if (
    !isFiniteNumber(raw.checkCount) ||
    !Number.isInteger(raw.checkCount) ||
    raw.checkCount < 0
  ) {
    return 'invalid_checkCount';
  }

  if (!isFiniteNumber(raw.negativeScoreThreshold)) {
    return 'invalid_negativeScoreThreshold';
  }
  if (!isFiniteNumber(raw.positiveScoreStopThreshold)) {
    return 'invalid_positiveScoreStopThreshold';
  }
  if (!actionValues.includes(raw.actionToTake as DownvoteDeleteAction)) {
    return 'invalid_actionToTake';
  }
  if (
    !moderatorHandlingValues.includes(
      raw.moderatorPostHandling as ModeratorPostHandling
    )
  ) {
    return 'invalid_moderatorPostHandling';
  }
  if (!trackingStatuses.includes(raw.status as TrackingStatus)) {
    return 'invalid_status';
  }

  const invalidString = invalidOptional(
    raw,
    [
      'authorId',
      'authorName',
      'lastJobId',
      'scheduledRunToken',
      'actionAttemptId',
      'actionReason',
      'actionRecoveryJobId',
      'actionRecoveryRunToken',
      'lastAuthenticatedRatioRawName',
      'lastAuthenticatedRatioRawId',
      'lastRawRatioPercent',
      'stopReason',
      'privateMessageSkippedReason',
      'removalCommentId',
      'removalCommentSkippedReason',
      'recoveryReason',
      'modmailSkippedReason',
    ],
    isNonEmptyString
  );
  if (invalidString) {
    return `invalid_${invalidString}`;
  }

  // Thrown errors can have an empty message. That must not make the record
  // malformed, because malformed records are deleted.
  const invalidMessage = invalidOptional(
    raw,
    [
      'actionErrorMessage',
      'postLockErrorMessage',
      'postUnlockErrorMessage',
      'removalNoteErrorMessage',
      'lastAuthenticatedRatioError',
      'errorMessage',
      'privateMessageErrorMessage',
      'removalCommentErrorMessage',
      'removalCommentStyleErrorMessage',
      'modmailErrorMessage',
    ],
    (value) => typeof value === 'string'
  );
  if (invalidMessage) {
    return `invalid_${invalidMessage}`;
  }

  const invalidNumber = invalidOptional(
    raw,
    [
      'advancedTrackingStartedAt',
      'lastAuthenticatedRatioCheckAt',
      'lastAuthenticatedRatioHttpStatus',
      'lastRawUpvoteRatio',
      'lastRawAuthenticatedScore',
      'lastRawAuthenticatedUps',
      'lastRawAuthenticatedDowns',
      'minimumTotalVotes',
      'maximumTotalVotesCap',
      'enteredAdvancedTrackingAt',
      'consecutiveNegativeChecks',
      'lastKnownScore',
      'lastKnownUpvotes',
      'lastKnownDownvotes',
      'lastKnownUpvoteRatio',
      'lastKnownPostDataUps',
      'lastCalculatedVoteScore',
      'negativeDecisionScore',
      'actionedAt',
      'privateMessageSentAt',
      'removalCommentAddedAt',
      'modmailSentAt',
      'actionStartedAt',
      'actionCompletedAt',
      'postUnlockAttemptedAt',
      'removalConfirmedAt',
      'privateMessageAttemptedAt',
      'removalCommentAttemptedAt',
      'notificationCompletedAt',
      'recoveryAttemptedAt',
    ],
    isFiniteNumber
  );
  if (invalidNumber) {
    return `invalid_${invalidNumber}`;
  }

  const invalidBoolean = invalidOptional(
    raw,
    [
      'lastAuthenticatedRatioReceived',
      'lastAuthenticatedRatioHideScore',
      'sendRemovalDirectMessage',
      'leaveRemovalComment',
      'postWasLockedBeforeAction',
    ],
    (value) => typeof value === 'boolean'
  );
  if (invalidBoolean) {
    return `invalid_${invalidBoolean}`;
  }

  if (
    raw.guaranteedSpread !== undefined &&
    raw.guaranteedSpread !== null &&
    !isFiniteNumber(raw.guaranteedSpread)
  ) {
    return 'invalid_guaranteedSpread';
  }
  if (raw.possibleStates !== undefined) {
    if (!Array.isArray(raw.possibleStates)) {
      return 'invalid_possibleStates';
    }
    const validStates = raw.possibleStates.every(
      (state) =>
        isRecord(state) &&
        isFiniteNumber(state.upvotes) &&
        isFiniteNumber(state.downvotes) &&
        isFiniteNumber(state.total) &&
        isFiniteNumber(state.spread) &&
        isFiniteNumber(state.ratio)
    );
    if (!validStates) {
      return 'invalid_possibleStates';
    }
  }

  const optionalEnums: Array<[string, readonly string[]]> = [
    ['trackingMode', ['normal', 'advanced']],
    [
      'lastAuthenticatedRatioSource',
      ['authenticated_reddit_api', 'praw_router', 'firebase_router'],
    ],
    ['lastRatioDecision', ['none', 'watch', 'remove']],
    [
      'lastRatioDecisionReason',
      [
        'invalid_ratio',
        'severe_downvote_ratio',
        'ratio_above_tracking_range',
        'guaranteed_spread_threshold_met',
        'continue_tracking',
        'no_possible_states_after_filter',
      ],
    ],
    ['negativeDecisionSource', ['reddit_score', 'calculated_votes']],
    [
      'privateMessageStatus',
      [
        'not_applicable',
        'pending',
        'attempting',
        'sent',
        'skipped',
        'failed',
        'delivery_unknown',
      ],
    ],
    [
      'removalCommentStatus',
      [
        'not_applicable',
        'pending',
        'attempting',
        'added',
        'reconciled',
        'skipped',
        'failed',
      ],
    ],
    ['removalCommentStyleStatus', ['not_applicable', 'styled', 'failed']],
    ['modmailStatus', ['not_applicable', 'sent', 'skipped', 'failed']],
    ['postLockStatus', ['not_applicable', 'attempting', 'locked', 'failed']],
    ['postUnlockStatus', ['not_applicable', 'unlocked', 'failed']],
    [
      'removalNoteStatus',
      [
        'not_applicable',
        'pending',
        'attempting',
        'added',
        'failed',
        'delivery_unknown',
      ],
    ],
    [
      'actionPhase',
      [
        'action_pending',
        'lock_attempted',
        'removal_attempted',
        'removal_confirmed',
        'notifications_pending',
        'notifications_complete',
      ],
    ],
    ['attemptedAction', actionValues],
    ['actionOutcome', ['succeeded', 'failed', 'unknown']],
  ];
  for (const [key, values] of optionalEnums) {
    if (raw[key] !== undefined && !values.includes(raw[key] as string)) {
      return `invalid_${key}`;
    }
  }

  return undefined;
}

export function parseTrackedPostResult(
  value: string | undefined
): TrackedPostParseResult {
  if (!value) {
    return { ok: false, error: 'record_missing' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(value) as unknown;
  } catch {
    return { ok: false, error: 'invalid_json' };
  }

  const error = validateTrackedPost(raw);
  if (error) {
    return { ok: false, error };
  }
  const record = raw as TrackedPost;
  return {
    ok: true,
    record: {
      ...record,
      sendRemovalDirectMessage:
        record.sendRemovalDirectMessage ?? DEFAULT_SEND_REMOVAL_DIRECT_MESSAGE,
      leaveRemovalComment:
        record.leaveRemovalComment ?? DEFAULT_LEAVE_REMOVAL_COMMENT,
    },
  };
}

export function parseTrackedPost(
  value: string | undefined
): TrackedPost | null {
  const result = parseTrackedPostResult(value);
  return result.ok ? result.record : null;
}

export function createAuditRecord(
  record: TrackedPost,
  now: number
): AuditRecord {
  const auditRecord: AuditRecord = {
    ...record,
    auditedAt: now,
  };
  // Terminal records no longer need user identifiers for operation or dedupe.
  delete auditRecord.authorId;
  delete auditRecord.authorName;
  return auditRecord;
}

export function refreshTrackedPostActionSettings(
  record: TrackedPost,
  settings: DownvoteDeleteSettings
): TrackedPost {
  return {
    ...record,
    negativeScoreThreshold: settings.negativeScoreThreshold,
    positiveScoreStopThreshold: settings.positiveScoreStopThreshold,
    actionToTake: settings.actionToTake,
    sendRemovalDirectMessage: settings.sendRemovalDirectMessage,
    leaveRemovalComment: settings.leaveRemovalComment,
    moderatorPostHandling: settings.moderatorPostHandling,
  };
}
