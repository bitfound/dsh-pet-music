# dsh-pet-music 🎵

[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-blue)](https://github.com/topics/dsh-plugin)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

给 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 的桌宠鲸鱼娘加一个**本地音乐播放器**：
在 DSH 对话里说"给鲸鱼娘放首歌"就能点歌，桌宠会弹气泡、跳舞，歌曲在 DSH 窗口里播放。

![桌宠联动：点歌气泡 + 舞蹈](docs/screenshot-pet.png)

![迷你播放器条](docs/screenshot-player.png)

## 功能

- **对话点歌**：`pet_music` 工具（`play` / `sing` / `pause` / `resume` / `next` / `prev` / `stop` / `list` / `status` / `set_dirs` / `rescan`）。
- **桌宠右键菜单**：在 dsh-pet 的「更多」子菜单里注册「点歌 / 下一首 / 暂停/继续」，用鼠标也能点。
- **迷你播放器条**：挂在输入框下方（`conversation.composer.dock`）：播放/暂停、上一首/下一首、进度拖动（media fragment seek，拖到哪播到哪）、音量、歌单、音乐目录设置。
- **桌宠联动**：切换曲目时，桌宠会投喂一句气泡并表演一段舞蹈（`轻快摇摆舞` → `可爱宅舞` → `悠闲哼歌` 依次尝试）；睡着/被锁定时不打扰。
- **本地音乐库**：递归扫描（最多 4 层子文件夹），按文件名识别 `歌手 - 歌名.ext`。

## 安装与依赖

- 需要 **Node.js ≥ 20** 的 DSH 环境。
- **可选依赖 dsh-pet**：装了 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 才有桌宠联动（气泡、舞蹈、右键菜单）。
  没装 dsh-pet 也能用：本插件会优雅降级为一个纯本地音乐播放器（播放器条 + 对话点歌照常工作）。
- 安装方式与其他 DSH 插件一致：仓库克隆/下载后放入 DSH 插件目录（或 `pnpm add github:bitfound/dsh-pet-music`），重启 DSH 即可。插件通过 `dsh.bundle.patch` 自行挂载，无需手动改配置。

## 快速上手（音乐目录）

1. 首次运行会自动创建默认音乐目录：
   - Windows：`C:\Users\<你>\.dsh\dsh-pet-music\music`
   - macOS/Linux：`~/.dsh/dsh-pet-music/music`
   并放入一个《把歌曲放这里.txt》说明文件和一段约 31 秒的原创试听小样（`试听小样 - 鲸鱼娘的音乐盒.wav`），方便确认整条链路，随时可删。
2. 把 `mp3 / m4a / aac / flac / ogg / opus / wav / webm` 歌曲放进去（支持子文件夹），或在播放器条里点「音乐目录」改成你已有的文件夹（每行一个绝对路径，`~` 开头也可以），保存后点「重新扫描」。
3. 在 DSH 对话里说：「给鲸鱼娘放首歌」「唱首周杰伦的歌」「下一首」。也可以直接对桌宠右键 →「更多」→「点歌」。
4. 播放器条会显示当前歌曲与进度；拖动进度条即可 seek。

也可以用部署级配置追加目录：在 `cordis.patch.yml` 的插件行里写 `config.dirs`（数组）。

## 限制（请先看）

- **不是 AI 人声演唱**：它播放你音乐目录里的本地歌曲。要真正的"让鲸鱼娘唱一首新歌"，需要另接音乐生成服务（例如带人声的 Suno / MiniMax / ACE-Step 之类），那是另一个功能。
- 音频在 **DSH 页面**里播放（同一台机器的浏览器/桌面窗口）；不是桌宠那个透明小窗自己发出来的。桌宠只负责气泡与动作联动。DSH 页面关闭，播放就停。
- 浏览器/系统可能拦截自动播放：如果播放器条显示"浏览器拦截了自动播放"，点一下播放键即可（在 DSH 桌面应用里一般不受影响）。
- 歌词 / 在线歌单 / 网易云等平台接口没有做。
- 播放状态在 Host 进程内存里，DSH 重启后从头来过（歌单与目录设置会保留）。

## 配置

`~/.dsh/dsh-pet-music/settings.json`（播放器里改即可，无需手编）：

| 字段 | 说明 | 默认 |
|---|---|---|
| `dirs` | 音乐目录数组（绝对路径或 `~` 开头） | `[~/.dsh/dsh-pet-music/music, ~/Music]` |
| `volume` | 初始音量 0–1 | `0.8` |
| `petId` | 联动的桌宠 id（dsh-pet 多宠时用） | `main` |

## 架构与音频流

- 宿主半侧（`index.js`）扫描曲库、维护播放状态，并在 DSH Web 认证之后挂载 `/dsh-pet-music`；同时另起一个只绑 `127.0.0.1` 的独立音频端口，绕开 DSH 聚合层的 gzip 包装，保证 `Range/206` 交互可靠——这是进度条 seek 在各种环境下都能稳定工作的关键。
- 浏览器半侧（`client.js`）轮询期望状态、驱动单个 `<audio>` 元素渲染播放器条；切歌时通过 dsh-pet 的 HTTP 接口（`/anim`、`/broadcast`、`/state`、`/menu/*`）联动桌宠，不修改 dsh-pet 的任何文件。
- seek 采用 media fragment 重载（`src#t=秒`），拖到哪就从哪解码出声。

宿主路由一览：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/list` | 曲库列表（不含绝对路径） |
| GET | `/stream?id=` | 音频流，支持单段 Range / HEAD |
| GET | `/state` | 期望播放状态 + 客户端最近一次上报 |
| POST | `/control` | `{action, query?, trackId?, index?, volume?}` |
| POST | `/report` | 浏览器半侧上报实际播放状态 |
| POST | `/reaction` | 浏览器半侧上报桌宠联动结果（诊断用） |
| GET/POST | `/settings` | 读取 / 修改 `dirs`、`volume`、`petId` |
| POST | `/rescan` | 强制重新扫描曲库 |

## 安全

- 只读取配置目录内的音频文件，不提供任意路径下载；`/stream` 只接受扫描得到的曲目 id。
- 音频端口只绑 `127.0.0.1`，不对局域网开放。

## 开发

```bash
node --check index.js
node --check client.js
node --test test/*.test.mjs   # 单元测试 + smoke test
```

## License

代码 MIT；图标与试听小样为本插件原创。
