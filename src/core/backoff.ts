export type TrackingCadence = 'normal' | 'advanced';

const backoffMinutesByCheckCount = [2, 3, 5, 10] as const;

export function getNextCheckDelayMinutes(
  checkCount: number,
  cadence: TrackingCadence = 'normal'
): number {
  if (cadence === 'advanced') {
    return 5;
  }

  if (checkCount < 0) {
    return backoffMinutesByCheckCount[0];
  }

  return backoffMinutesByCheckCount[checkCount] ?? 20;
}

const FINAL_CHECK_LEAD_MS = 60 * 1000;

/**
 * Like getNextCheckRunAt, but pulls a check that would land after the tracking
 * window back to just before it closes. Expired posts are never actioned, so
 * votes received since the previous check would otherwise be ignored.
 */
export function getNextTrackedCheckRunAt(args: {
  checkCount: number;
  now: number;
  cadence: TrackingCadence;
  trackingExpiresAt: number;
}): Date {
  const runAt = getNextCheckRunAt(args.checkCount, args.now, args.cadence);
  const finalCheckAt = args.trackingExpiresAt - FINAL_CHECK_LEAD_MS;

  return args.now < finalCheckAt && runAt.getTime() > finalCheckAt
    ? new Date(finalCheckAt)
    : runAt;
}

export function getNextCheckRunAt(
  checkCount: number,
  now = Date.now(),
  cadence: TrackingCadence = 'normal'
): Date {
  return new Date(
    now + getNextCheckDelayMinutes(checkCount, cadence) * 60 * 1000
  );
}
