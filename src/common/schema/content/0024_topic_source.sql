ALTER TABLE topic ADD COLUMN source TEXT;

UPDATE topic SET source = CASE WHEN owner_user_id IS NULL THEN 'template' ELSE 'occupation' END;

ALTER TABLE topic
    ALTER COLUMN source SET NOT NULL,
    ADD CONSTRAINT topic_source_owner_check CHECK (
        (source = 'template' AND owner_user_id IS NULL)
        OR (source IN ('occupation', 'manual') AND owner_user_id IS NOT NULL AND template_key IS NULL)
    );

-- 发布切换期间，旧版服务插入话题时只提供所属用户。
CREATE FUNCTION set_default_topic_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.source := CASE WHEN NEW.owner_user_id IS NULL THEN 'template' ELSE 'occupation' END;
    RETURN NEW;
END;
$$;

CREATE TRIGGER topic_set_default_source BEFORE INSERT ON topic
FOR EACH ROW WHEN (NEW.source IS NULL) EXECUTE FUNCTION set_default_topic_source();

COMMENT ON COLUMN topic.source IS '话题来源，template 为公共题，occupation 为职业补题，manual 为用户手动添加';
COMMENT ON COLUMN topic.owner_user_id IS '职业补题和手动添加话题的所属用户，公共题为空';
