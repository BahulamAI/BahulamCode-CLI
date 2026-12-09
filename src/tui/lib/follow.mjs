export const FOLLOW = "FOLLOW";
export const PAUSED = "PAUSED";

export function createFollowState() {
  return { mode: FOLLOW, pausedBy: null };
}

export function onUserScroll(follow) {
  follow.mode = PAUSED;
  follow.pausedBy = "scroll";
  return follow;
}

export function toggleFollow(follow) {
  follow.mode = follow.mode === FOLLOW ? PAUSED : FOLLOW;
  follow.pausedBy = follow.mode === PAUSED ? "p" : null;
  return follow;
}

export function jumpLatest(follow) {
  follow.mode = FOLLOW;
  follow.pausedBy = null;
  return follow;
}

export function renderFollowBadge(follow) {
  return follow.mode === FOLLOW ? "[FOLLOW]" : "[PAUSED]";
}