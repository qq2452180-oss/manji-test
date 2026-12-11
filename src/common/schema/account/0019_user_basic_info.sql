CREATE TABLE user_basic_info (
    user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    real_name VARCHAR(50) CHECK (real_name ~ '[^[:space:]]'),
    birth_decade SMALLINT NOT NULL CHECK (birth_decade IN (50, 60, 70)),
    gender VARCHAR(10) NOT NULL CHECK (gender IN ('male', 'female')),
    occupation VARCHAR(50) NOT NULL CHECK (occupation ~ '[^[:space:]]'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE user_basic_info IS '用户确认的主人公基础资料，每个账号最多一份';
COMMENT ON COLUMN user_basic_info.real_name IS '主人公姓名，未填写时为 NULL';
COMMENT ON COLUMN user_basic_info.birth_decade IS '主人公出生年代，50、60、70 分别表示 50 后、60 后、70 后';
COMMENT ON COLUMN user_basic_info.gender IS '主人公性别，male 表示男，female 表示女';
COMMENT ON COLUMN user_basic_info.occupation IS '主人公主要职业';
