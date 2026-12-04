# 仅样式对照（reskin）

目的：验证「只换界面和排版」能做到什么程度。**不改页面结构、不改 DOM、不改文案、不改导航。**

## 打开

```bash
cd src/web
npm run dev:prototype
```

打开：

```
http://localhost:5200/html/index.html?prototype=1&reskin=1
```

右上角「样式」胶囊可以在三档之间切换，选择会记住，原型里点进任意页面都会继续生效。
点「退出对照」回到原版。

阅读页可以直接看这一篇：

```
http://localhost:5200/html/story.html?prototype=1&chapter_id=L1&content_id=MJ2-L1-01&story_id=demo-life-MJ2-L1-01&session_id=demo-life-session-MJ2-L1-01&reskin=1&skin=book
```

## 三档

| 档位 | 改了什么 | 没改什么 |
| --- | --- | --- |
| 原始 | 什么都不改，回到当前线上样式 | — |
| 克制 | 颜色对比、字号（-1～-2px）、行高、圆角、状态色 | 字体家族、布局、层级 |
| 书籍感 | 在「克制」基础上，标题与正文换成宋体，正文 19px / 1.86 / 首行缩进 2 字，朱砂做强调 | 布局、栅格、卡片尺寸、导航结构 |

## 实现

- `src/styles/reskin.css`：所有覆盖都写在 `html[data-skin="calm"]` / `html[data-skin="book"]` 下，只碰颜色、字号、行高、字距、圆角、边框、阴影。
- `src/reskin/skin.js`：注入右上角胶囊，读写 `localStorage`；不参与页面渲染。
- `src/static-main.js`：只有访问时带 `?reskin=1`（或已记住）才动态加载上面两个文件。正常打开原型完全不受影响。

## 判断标准

如果「书籍感」这一档的方向对，下一步才是把它固化成 `base.css` 里的设计令牌（字号阶梯、行高、圆角、色板），再逐页替换现在的硬编码 px——那一步仍然不需要动结构。
