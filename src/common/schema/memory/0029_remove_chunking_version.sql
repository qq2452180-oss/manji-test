-- 保留来源故事版本。今后调整切片规则时，统一重建受影响的片段。
ALTER TABLE story_memory_chunk DROP COLUMN chunking_version;
