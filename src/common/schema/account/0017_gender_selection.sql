ALTER TABLE users
    ADD COLUMN gender TEXT CONSTRAINT users_gender_check CHECK (gender IN ('male', 'female'));

COMMENT ON COLUMN users.gender IS '主人公性别；male 表示男，female 表示女，为空表示未选择';
