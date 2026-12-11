"""用户确认的主人公资料，与访谈自动提取的画像分开保存。"""

from .repository import BasicInfoRepository, IncompleteBasicInfo

__all__ = ["BasicInfoRepository", "IncompleteBasicInfo"]
