from PIL import Image, ImageDraw, ImageFont
import math

W, H = 1560, 1130
BG = "#F5EDDF"
CARD = "#FFFDF9"
INK = "#2B241D"
MUTED = "#7B6A56"
LINE = "#D8CBB7"
RED = "#A9472B"
GREEN = "#4F6A58"
OCHRE = "#97713F"

FONT = "/System/Library/Fonts/Hiragino Sans GB.ttc"
def f(size, index=0):
    return ImageFont.truetype(FONT, size, index=index)

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)

for y in range(0, H, 6):
    for x in range((y // 6 % 2) * 3, W, 6):
        d.point((x, y), fill="#EFE4D2")

f_title, f_sub = f(38), f(19)
f_h, f_body, f_small, f_tiny = f(27), f(19), f(16), f(14)

def card(x, y, w, h, accent=None):
    d.rounded_rectangle((x, y, x + w, y + h), radius=16, fill=CARD, outline=LINE, width=2)
    if accent:
        d.rounded_rectangle((x, y, x + 7, y + h), radius=4, fill=accent)

def block(x, y, w, lines, font, fill=INK, lh=None):
    lh = lh or int(font.size * 1.62)
    for i, line in enumerate(lines):
        d.text((x, y + i * lh), line, font=font, fill=fill)
    return y + len(lines) * lh

def wrap(s, font, maxw):
    lines, cur = [], ""
    for ch in s:
        if ch == "\n":
            lines.append(cur); cur = ""; continue
        if d.textlength(cur + ch, font=font) > maxw and cur:
            lines.append(cur); cur = ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return lines

def arrow(x1, y1, x2, y2, color=MUTED, width=3, dash=False):
    if dash:
        dx, dy = x2 - x1, y2 - y1
        dist = math.hypot(dx, dy)
        n = max(1, int(dist // 14))
        for i in range(n):
            if i % 2 == 0:
                a = i / n; b = min(1, (i + 0.6) / n)
                d.line((x1 + dx * a, y1 + dy * a, x1 + dx * b, y1 + dy * b), fill=color, width=width)
    else:
        d.line((x1, y1, x2, y2), fill=color, width=width)
    ang = math.atan2(y2 - y1, x2 - x1)
    L = 12
    for s in (0.5, -0.5):
        d.line((x2, y2, x2 - L * math.cos(ang - s), y2 - L * math.sin(ang - s)), fill=color, width=width)

# header
d.text((70, 46), "慢记 · 外挂知识层", font=f_title, fill=INK)
d.text((72, 100), "不动模型、不改访谈主流程；只在开口前与成文前挂一层可检索、可追溯的知识", font=f_sub, fill=MUTED)
d.line((70, 136, W - 70, 136), fill=LINE, width=2)

MX, MW = 70, 820
RX, RW = 1050, 440
TOP = MX + MW          # main column right edge

# ---- 1 接入点
y1, h1 = 158, 112
card(MX, y1, MW, h1, RED)
d.text((MX + 28, y1 + 16), "接入点（现有代码改动很小）", font=f_h, fill=INK)
chips = ["开场：按话题检索", "每轮：仅词法补丁", "成文：核对旧故事"]
cx = MX + 28
for c in chips:
    tw = d.textlength(c, font=f_small) + 26
    d.rounded_rectangle((cx, y1 + 60, cx + tw, y1 + 92), radius=16, fill="#F7E9DF", outline="#E3C9B8", width=1)
    d.text((cx + 13, y1 + 65), c, font=f_small, fill=RED)
    cx += tw + 12

# ---- 2 gateway
y2, h2b = 340, 236
card(MX, y2, MW, h2b, OCHRE)
d.text((MX + 28, y2 + 16), "KnowledgeGateway", font=f_h, fill=INK)
sx = MX + 28 + d.textlength("KnowledgeGateway", font=f_h) + 18
d.text((sx, y2 + 24), "进程内 · 只读 · 有超时预算", font=f_small, fill=MUTED)
gw = [
    "① 由话题 / 画像 / 最近讲述构造 query，并带上 owner 过滤",
    "② 向量召回 top-k ＋ 中文二元词召回 top-k（两路并行）",
    "③ RRF 融合去重 → 每篇最多 2 块 → 按 token 预算裁剪",
    "④ 每条结果标注 authority：本人事实 / 第三方 / 年代常识 / 方法",
    "⑤ 超时或异常 → 返回空上下文，绝不阻塞访谈",
]
block(MX + 28, y2 + 66, MW - 56, gw, f_body, lh=32)

# ---- 3 database
y3, h3 = 646, 222
card(MX, y3, MW, h3, GREEN)
d.text((MX + 28, y3 + 16), "PostgreSQL + pgvector", font=f_h, fill=INK)
sx = MX + 28 + d.textlength("PostgreSQL + pgvector", font=f_h) + 18
d.text((sx, y3 + 24), "复用现有库，不新增服务", font=f_small, fill=MUTED)
tables = [("knowledge_document", "一篇故事 / 一张年代卡"), ("knowledge_chunk", "分块 + 向量 + 词法"), ("knowledge_index_job", "outbox，异步建索引")]
tx = MX + 26
for name, desc in tables:
    tw = 244
    d.rounded_rectangle((tx, y3 + 64, tx + tw, y3 + 166), radius=12, fill="#F1F4EF", outline="#CFD9CD", width=1)
    d.text((tx + 14, y3 + 78), name, font=f_tiny, fill=GREEN)
    block(tx + 14, y3 + 106, tw - 26, wrap(desc, f_tiny, tw - 28), f_tiny, MUTED, lh=22)
    tx += tw + 14
d.text((MX + 28, y3 + 184), "检索只查 status=indexed 且未删除；个人库 SQL 强制 owner_user_id = 当前用户", font=f_tiny, fill=MUTED)

# ---- 4 business writes
y4, h4 = 948, 104
card(MX, y4, MW, h4, OCHRE)
d.text((MX + 28, y4 + 14), "业务写入", font=f_h, fill=INK)
nx = MX + 28 + d.textlength("业务写入", font=f_h) + 18
d.text((nx, y4 + 22), "与业务同事务：INSERT knowledge_index_job（只存指针）", font=f_tiny, fill=MUTED)
chips2 = ["story", "story_revision", "life_event", "profile"]
cx = MX + 28
for c in chips2:
    tw = d.textlength(c, font=f_small) + 24
    d.rounded_rectangle((cx, y4 + 58, cx + tw, y4 + 88), radius=15, fill="#F5ECDD", outline="#E0D2BC", width=1)
    d.text((cx + 12, y4 + 63), c, font=f_small, fill=OCHRE)
    cx += tw + 10

# ---- right column
card(RX, y3, RW, h3, OCHRE)
d.text((RX + 24, y3 + 16), "IndexWorker", font=f_h, fill=INK)
sx = RX + 24 + d.textlength("IndexWorker", font=f_h) + 14
d.text((sx, y3 + 24), "后台线程 · 独立连接", font=f_small, fill=MUTED)
wk = [
    "取 job（FOR UPDATE SKIP LOCKED）",
    "读业务表最新内容，算内容指纹",
    "变了才分块 → 批量 embedding",
    "事务内替换 chunks，失败退避重试",
]
block(RX + 24, y3 + 70, RW - 44, wk, f_body, lh=34)

card(RX, y4, RW, h4, RED)
d.text((RX + 24, y4 + 14), "领域资料", font=f_h, fill=INK)
sx = RX + 24 + d.textlength("领域资料", font=f_h) + 14
d.text((sx, y4 + 22), "domain / editorial", font=f_small, fill=MUTED)
d.text((RX + 24, y4 + 64), "YAML → CLI ingest → 校验 → 入队", font=f_small, fill=MUTED)

# ---- arrows
mid = MX + MW / 2
arrow(mid, y1 + h1, mid, y2 - 2, RED)
d.text((mid + 14, (y1 + h1 + y2) / 2), "search(scope, query, budget)", font=f_tiny, fill=RED, anchor="lm")

arrow(mid, y2 + h2b, mid, y3 - 2, OCHRE)
d.text((mid + 14, (y2 + h2b + y3) / 2), "SQL：向量 + 词法，强制 owner 过滤", font=f_tiny, fill=OCHRE, anchor="lm")

arrow(mid, y4, mid, y3 + h3 + 2, OCHRE)
d.text((mid + 14, (y3 + h3 + y4) / 2), "outbox", font=f_tiny, fill=OCHRE, anchor="lm")

# db <-> worker
gapx = (TOP + RX) / 2
arrow(TOP + 6, y3 + 82, RX - 6, y3 + 82, GREEN, dash=True)
d.text((gapx, y3 + 60), "取 job", font=f_tiny, fill=GREEN, anchor="mm")
arrow(RX - 6, y3 + 158, TOP + 6, y3 + 158, GREEN, dash=True)
d.text((gapx, y3 + 180), "回写 chunks", font=f_tiny, fill=GREEN, anchor="mm")

# domain -> worker
wx = RX + RW / 2
arrow(wx, y4, wx, y3 + h3 + 4, RED, dash=True)
d.text((wx + 14, (y3 + h3 + y4) / 2), "CLI 入队", font=f_tiny, fill=RED, anchor="lm")

# footer
d.line((70, 1082, W - 70, 1082), fill=LINE, width=2)
d.text((70, 1096), "个人库按用户隔离  ·  年代常识只能影响提问，不能写进传记  ·  任何检索失败都不阻塞访谈", font=f_small, fill=MUTED)

img.save("docs/knowledge-base/architecture.png")
print("saved")
