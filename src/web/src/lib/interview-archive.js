export const ARCHIVED_WITHOUT_STORY = 'archived_without_story';

export function isArchivedInterview(session) {
  return session?.status === ARCHIVED_WITHOUT_STORY || session?.archived_without_story === true;
}
