ALTER TABLE chapter ADD COLUMN decade_title TEXT;

COMMENT ON COLUMN chapter.decade_title IS '访谈卡片展示的年代卷名，取自模板的 decade，例如七十年代卷';
