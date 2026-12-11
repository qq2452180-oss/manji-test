CREATE TABLE biography_cover (
    user_id BIGINT PRIMARY KEY REFERENCES biography(user_id),
    title VARCHAR(100) NOT NULL,
    subtitle VARCHAR(200),
    author_name VARCHAR(50),
    color VARCHAR(30) NOT NULL,
    photo_path TEXT,
    create_time TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_time TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
