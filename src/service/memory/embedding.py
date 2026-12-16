"""百炼向量接口、批量请求与返回值校验。"""

from collections.abc import Callable
from math import isfinite

from openai import OpenAI

MODEL = "text-embedding-v4"
DIMENSIONS = 512
BATCH_SIZE = 10
Embed = Callable[[list[str]], list[list[float]]]


def bailian_embedder(client: OpenAI) -> Embed:
    """每批按百炼返回的 index 还原顺序，客户端的生命周期由调用方管理。"""
    def embed(texts: list[str]) -> list[list[float]]:
        response = client.embeddings.create(
            model=MODEL, input=texts, dimensions=DIMENSIONS, encoding_format="float",
        )
        items = response.data
        if not items or any(type(item.index) is not int for item in items):
            raise ValueError("向量返回编号无效")
        items = sorted(items, key=lambda item: item.index)
        if [item.index for item in items] != list(range(len(texts))):
            raise ValueError("向量返回编号不完整或重复")
        return [item.embedding for item in items]

    return embed


def embed_texts(texts: list[str], embed: Embed) -> list[list[float]]:
    """分批生成向量，校验数量、维度和数值后按原顺序返回。"""
    vectors = []
    for offset in range(0, len(texts), BATCH_SIZE):
        batch = texts[offset:offset + BATCH_SIZE]
        result = embed(batch)
        if len(result) != len(batch):
            raise ValueError("向量数量与输入不符")
        for vector in result:
            if not isinstance(vector, list) or len(vector) != DIMENSIONS or not all(
                type(value) in (int, float) and isfinite(value) for value in vector
            ) or not any(vector):
                raise ValueError("向量维度或数值无效")
        vectors.extend(result)
    return vectors
