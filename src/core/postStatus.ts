import type { Post } from '@devvit/web/server';
import type { PostSnapshot } from './decision';

// Reddit reports a removal category only while a post is not publicly visible.
// These categories are not moderator or admin removals.
const nonRemovalCategories = ['deleted', 'author', 'automod_filtered'];

export function postToSnapshot(post: Post): PostSnapshot {
  const category = post.removedByCategory;
  const removedByOther = Boolean(
    category && !nonRemovalCategories.includes(category)
  );

  return {
    score: post.score,
    approved: post.isApproved() || post.approved,
    removed: post.isRemoved() || post.removed || removedByOther,
    filtered: category === 'automod_filtered',
    spam: post.isSpam() || post.spam,
    deleted: category === 'deleted' || category === 'author',
    // A failed fetch is handled by the scheduler as retryable; this flag is
    // reserved for a confirmed unavailable state if Devvit exposes one.
    unavailable: false,
    locked: post.locked,
  };
}
