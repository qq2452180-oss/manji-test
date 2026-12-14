"""首页、话题进度和故事详情共用的查询条件，会话表别名为 session。"""

# 与会话接口一致，最后一条仍是内部背景时才隐藏。普通记录没有 kind，继续展示。
VISIBLE_SESSION = "session.context #>> '{-1,data,additional_kwargs,kind}' IS DISTINCT FROM 'photo_context'"
