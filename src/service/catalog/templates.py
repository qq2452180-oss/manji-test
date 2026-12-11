from pathlib import Path

import yaml

DATA_DIRECTORY = Path(__file__).resolve().parents[2] / "data"


def parse_volumes(source: str) -> list[dict]:
    source = source.strip()
    document = yaml.safe_load(source.removeprefix("```yaml").removesuffix("```"))
    if not isinstance(document, dict) or not isinstance(document.get("full_biography_by_decade"), dict):
        raise ValueError("话题 YAML 缺少 full_biography_by_decade")
    volumes = document["full_biography_by_decade"].get("decades")
    if not isinstance(volumes, list):
        raise ValueError("话题 YAML 的 decades 必须是列表")
    return volumes


def read_volumes(decade: int) -> list[dict]:
    return parse_volumes((DATA_DIRECTORY / f"{decade}.md").read_text(encoding="utf-8"))
