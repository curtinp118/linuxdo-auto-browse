# LinuxDo Auto Browse

![Version](https://img.shields.io/badge/version-v1.0.1-14b8a6)
![Userscript](https://img.shields.io/badge/Tampermonkey-Userscript-2563eb)
![License](https://img.shields.io/badge/license-CC--BY--NC--4.0-green)

Linux.do 论坛自动浏览行为模拟器。它以浏览器用户脚本的形式运行，在页面右上角提供控制面板，用于模拟更自然的帖子阅读、滚动停顿、列表切换和可控点赞行为。

## Linux.do 友链

> **访问社区：[https://linux.do](https://linux.do)**  
> 新的理想型社区。欢迎通过 Linux.do 发现技术讨论、资源分享、开发调优、AI 实践和更多有趣内容。

本项目不是 Linux.do 官方项目，仅作为社区用户自用工具开源。使用时请尊重社区规则、访问频率和他人体验。

## 预览

![LinuxDo Auto Browse overview](https://cdn.jsdelivr.net/gh/curtinp118/linuxdo-auto-browse@main/png/preview-overview.png)

| 浏览策略 | 行为设置 |
| --- | --- |
| ![Browse panel](https://cdn.jsdelivr.net/gh/curtinp118/linuxdo-auto-browse@main/png/panel-browse.png) | ![Behavior panel](https://cdn.jsdelivr.net/gh/curtinp118/linuxdo-auto-browse@main/png/panel-behavior.png) |

## 功能特性

- 自动浏览 Linux.do 帖子列表，支持顺序、随机、固定帖子三种模式
- 支持最新、新帖、热门、未读等列表入口
- 模拟真实阅读节奏：滚动、停顿、到底检测和评论区滚读
- 可配置阅读速度、浏览强度、每帖阅读时间和总运行时长
- 自动下一帖，可按当前列表持续浏览
- 自动点赞默认关闭，开启后支持概率、冷却时间、单帖/小时/每日上限
- 白名单/黑名单过滤，减少不想浏览内容的干扰
- 悬浮玻璃面板，支持收起、拖拽、状态统计和配置持久化
- 多标签页运行保护，降低多个页面同时执行的风险
- DEBUG 模式，便于排查页面结构变化或脚本异常

## 安装

### 一键安装

安装 Tampermonkey 或兼容用户脚本管理器后，打开：

```text
https://raw.githubusercontent.com/curtinp118/linuxdo-auto-browse/main/linuxdo-auto-browse.user.js
```

脚本管理器会自动识别并进入安装页面。

### 手动安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 或 Violentmonkey。
2. 新建用户脚本。
3. 复制 [linuxdo-auto-browse.user.js](./linuxdo-auto-browse.user.js) 的完整内容并保存。
4. 打开 [linux.do](https://linux.do)，登录后右上角会出现 `LinuxDo Auto Browse` 面板。

## 使用说明

1. 打开 Linux.do 任意页面。
2. 在右上角面板选择浏览模式：
   - `顺序浏览`：按列表顺序进入帖子。
   - `随机浏览`：从当前列表随机选择帖子。
   - `固定帖子`：按填写的帖子 URL 浏览。
3. 选择浏览列表：最新、新帖、热门或未读。
4. 调整阅读速度、浏览强度、每帖阅读时间和运行时长。
5. 点击 `开始浏览`。
6. 需要停止时点击 `停止`，或关闭脚本管理器中的脚本开关。

## 配置建议

- 首次使用建议保持默认配置，先观察脚本行为是否符合预期。
- 自动点赞建议谨慎开启，并设置较低概率与合理冷却时间。
- 阅读速度和浏览强度不宜过高，避免给站点造成不必要压力。
- 固定帖子模式中每行填写一个完整帖子 URL：

```text
https://linux.do/t/topic-slug/12345
https://linux.do/t/another-topic/67890
```

## 项目结构

```text
.
├── linuxdo-auto-browse.user.js  # 正式用户脚本入口
├── png/                         # README 预览图片素材
├── docs/
│   └── SECURITY.md              # 安全与合规说明
├── LICENSE
└── README.md
```

## 兼容性

- Chrome / Edge / Firefox + Tampermonkey
- Chrome / Edge / Firefox + Violentmonkey
- Safari/WebKit 环境做了兼容处理，但推荐优先使用 Chromium 或 Firefox

## 隐私与安全

脚本不依赖外部服务，不主动上传浏览记录、配置或账号信息。配置和统计主要保存在用户脚本管理器存储或浏览器 `localStorage` 中。

请不要公开提交包含 Cookie、Token、账号信息或完整本地存储导出的日志。更多说明见 [docs/SECURITY.md](./docs/SECURITY.md)。

## 开源说明

本项目仅供学习研究和个人效率用途。请勿用于刷量、批量互动、规避风控、骚扰用户或任何违反 Linux.do 社区规则的行为。

本项目采用署名-非商业授权：转载、修改或分发时需保留作者署名，不得用于商业用途。

## License

[CC BY-NC 4.0](./LICENSE)
