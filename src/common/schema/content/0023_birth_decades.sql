CREATE TABLE birth_decade_options (
    birth_decade SMALLINT PRIMARY KEY
);

INSERT INTO birth_decade_options (birth_decade) VALUES (50), (60), (70);

ALTER TABLE users
    DROP CONSTRAINT users_birth_decade_check,
    ADD FOREIGN KEY (birth_decade) REFERENCES birth_decade_options (birth_decade);
ALTER TABLE chapter
    DROP CONSTRAINT chapter_birth_decade_check,
    ADD FOREIGN KEY (birth_decade) REFERENCES birth_decade_options (birth_decade);
ALTER TABLE user_basic_info
    DROP CONSTRAINT user_basic_info_birth_decade_check,
    ADD FOREIGN KEY (birth_decade) REFERENCES birth_decade_options (birth_decade);

COMMENT ON TABLE birth_decade_options IS '已开放的出生年代，每个年代对应一套访谈模板';
COMMENT ON COLUMN users.birth_decade IS '首次选择的访谈模板所属出生年代';
COMMENT ON COLUMN chapter.birth_decade IS '章节所属的出生年代，通用章节为空';
COMMENT ON COLUMN user_basic_info.birth_decade IS '主人公个人资料中的出生年代';
