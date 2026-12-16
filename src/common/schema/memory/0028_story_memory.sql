-- 组合外键要求父表有对应的唯一键，同时支持按用户定位故事。
ALTER TABLE story ADD CONSTRAINT uq_story_owner_id UNIQUE (user_id, id);

CREATE TABLE story_memory_chunk (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id BIGINT NOT NULL,
    story_id BIGINT NOT NULL,
    story_version BIGINT NOT NULL CHECK (story_version > 0),
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    chunk_text TEXT NOT NULL CHECK (chunk_text ~ '[^[:space:]]'),
    embedding_model TEXT NOT NULL CHECK (embedding_model ~ '[^[:space:]]'),
    chunking_version SMALLINT NOT NULL CHECK (chunking_version > 0),
    embedding REAL[] NOT NULL,
    create_time TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_story_memory_owner FOREIGN KEY (user_id, story_id)
        REFERENCES story (user_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_story_memory_chunk UNIQUE (user_id, story_id, chunk_index),
    -- 余弦计算要求向量非零且每一项均为有限数。先判断形状，再查一维数组中的空值。
    CONSTRAINT ck_story_memory_embedding CHECK (
        CASE WHEN array_ndims(embedding) = 1 AND cardinality(embedding) = 512 THEN
            array_position(embedding, NULL) IS NULL
            AND '-Infinity'::REAL < ALL (embedding)
            AND 'Infinity'::REAL > ALL (embedding)
            AND 0::REAL <> ANY (embedding)
        ELSE FALSE END
    )
);

COMMENT ON TABLE story_memory_chunk IS '故事正文的向量索引，每篇故事按整篇事务替换';
COMMENT ON COLUMN story_memory_chunk.id IS '片段行的唯一编号，重新入库后重新分配';
COMMENT ON COLUMN story_memory_chunk.user_id IS '故事所属用户，与 story_id 一起校验归属';
COMMENT ON COLUMN story_memory_chunk.story_id IS '来源故事编号，删除故事时级联清除片段';
COMMENT ON COLUMN story_memory_chunk.story_version IS '切分时的 story.version，检索时仅使用与故事当前版本相同的片段';
COMMENT ON COLUMN story_memory_chunk.chunk_index IS '片段在故事中的顺序，从 0 开始';
COMMENT ON COLUMN story_memory_chunk.chunk_text IS '正文原文片段，不附加故事标题';
COMMENT ON COLUMN story_memory_chunk.embedding_model IS '生成向量使用的模型名称，如 text-embedding-v4';
COMMENT ON COLUMN story_memory_chunk.chunking_version IS '正文切分规则版本，从 1 开始';
COMMENT ON COLUMN story_memory_chunk.embedding IS '512 维非零向量，各元素均为非空有限实数';
COMMENT ON COLUMN story_memory_chunk.create_time IS '本次片段入库的事务时间';
