# Downvote Delete

Downvote Delete watches newly submitted posts and takes action when a post is downvoted too much.

Community members downvote instead of reporting, so use that signal!

## What It Does

Downvote Delete will:

- Watch new posts for 2, 4, or 6 hours.
- Detect when a post reaches configured negative scores (-1 through -5).
- Remove the post, hide it in ModQueue with Filter, or leave it visible and
  report it to ModQueue for moderator review.
- Lock removed posts to prevent more comments
- Optionally notify authors by direct message, a distinguished sticky comment,
  both, or neither when their post is removed.
- Stops watching posts that grow positively (+3, +5 or +10).
- Ignore manually approved posts.
- Stop tracking posts that are already removed, filtered, spammed, deleted, or unavailable.

Downvote Delete watches posts only. It does not track comments or scan older posts. Use Crowd Control to automatically filter downvoted comments.

Filter uses Devvit's hidden-while-queued mode. Report leaves the post visible.
Once a moderation API call begins, an ambiguous result is recorded for
moderator review instead of automatically repeating the action.

## What the app does NOT do:

Downvote Delete will not:

- Track downvoted comments - use crowd control for this.
- Scan old posts from before installation.
- Action manually approved posts.
- Action the same tracked post more than once.
- Continue watching posts that were already moderated or deleted.

## Patch Notes

- 2.5.1 - More reliable tracking and retries after errors. Better detection of already removed or deleted posts. Added a final check before tracking ends. Devvit 0.15.9
- 2.4.1 - The app now leaves a comment on removed posts. Added subreddit controls for DMs and Comments. Devvit 0.14.6
- 2.3.1 - Proper use of DMs for removals. Deleted posts are also locked. Clearer app settings options.
- 2.2.1 - Properly integrated Firebase for upvote_ratio tracking. Bug fixes on upvote_ratio below 0.24. Devvit 0.14.2
- 2.1.2 - Republished with authorized Official API Workaround. Devvit 0.14.1
- 2.0.3 - Updated to Official API Resource
- 2.0.1 - Reddit API Router replaces the use of AI workaround. Devvit 0.13.10
- 1.5.1 - Moving to registered Oauth data fetch as required by May 28 2026 Reddit announcement.
- 1.4.1 - Official Public Launch and Hackathon Submission.
- 1.3.9 - Fixed threshold settings using stale data.
- 1.3.5 - Removal thresholds are units from -1 to -5 downvotes.
- 1.3.3 - Fixed malformed JSON handling.
- 1.3.1 - Adds conservative reported upvote-ratio tracking. Devvit 0.13.0.
- 1.1.1 - Default tracking now 4 hours. Tracking changed to 2, 4, 6 hours. Improved downvote tracking.
- 1.0.5 - Initial Public Release. Devvit 0.12.24.

## Fetch Domains

- downvote-delete-upvote-ratio.firebaseapp.com - Used to access the Reddit API for upvote_ratio data, not yet exposed with Devvit.
