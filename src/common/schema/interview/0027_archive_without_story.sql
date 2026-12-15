-- 保留访谈原文，区分无需成文与仍待整理的已结束会话。
ALTER TABLE interview_sessions
    ADD COLUMN archived_without_story BOOLEAN NOT NULL DEFAULT FALSE,
    ADD CONSTRAINT interview_archive_requires_finish
        CHECK (NOT archived_without_story OR finish_time IS NOT NULL);

COMMENT ON COLUMN interview_sessions.archived_without_story IS
    '本次讲述没有可成文的生活内容，已归档，仅供回看';

-- 归档的补充没有候选稿或应用版本，也不占用下一次补充的名额。
ALTER TABLE story_revisions
    DROP CONSTRAINT story_revisions_status_check,
    DROP CONSTRAINT story_revisions_check,
    ADD CONSTRAINT story_revisions_status_check CHECK (
        status IN ('interviewing', 'pending', 'applied', 'conflict', 'completed', 'archived_without_story')
    ),
    ADD CONSTRAINT story_revisions_applied_version_check CHECK (
        (applied_version IS NOT NULL) = (status IN ('applied', 'completed'))
    ),
    ADD CONSTRAINT story_revisions_archive_without_draft CHECK (
        status <> 'archived_without_story' OR (title IS NULL AND body IS NULL)
    );

DROP INDEX idx_story_one_active_supplement;
CREATE UNIQUE INDEX idx_story_one_active_supplement ON story_revisions (story_id)
    WHERE status NOT IN ('completed', 'archived_without_story');
