# patches

**这里没有补丁，这是有意的。**

清单里这一项要求的是"对原项目的改动，一个补丁一件事"。本项目对 yt-dlp 的源码**零改动**：

- yt-dlp 是命令行程序，它的能力（解析、下载、合并、转码）全部由它自己的可执行文件提供；我们以 Linux x86_64 单文件的形式把它随包带上（`vendor/linux-x64/yt-dlp`，2026.12.06），由后端起子进程调用。
- 我们需要的三件事——取格式列表、跟随下载进度、决定输出位置——都在 yt-dlp 的公开命令行里：`-J`、`--progress-template`、`-o`。不需要改源码就能拿到。
- 界面是本仓库新写的（`index.html`、`src/`），不涉及上游。

改上游源码在两点上是负收益：一是每个新版本都要重新 rebase，二是审核时"到底改了哪些行为"反而更难看清。所以这里换成了"上游原样 + 薄适配层"，改动全部落在下面这些本仓库文件里，逐条在 README 的"改了什么"一节列了"文件 → 做了什么 → 为什么"。

| 本仓库文件 | 承担的原项目职责 |
| --- | --- |
| `server.ts` | 调用 yt-dlp / ffmpeg、把 `-J` 结果归并成格式列表、把 `--progress-template` 的行翻成进度事件、把产物流回页面 |
| `src/store.js` | 原项目"直接落盘"的那一步：这里改成经 `acde:fs` 写进用户的 `downloads` |
| `src/main.js` 等 | 原项目没有的界面 |
| `scripts/fetch-vendor.mjs` | 把上游 Release 的二进制取下来并校验，替代"编译随包程序"这一步（上游已提供静态 x86_64 可执行文件，自己编译只会引入差异） |

## 上游与随包内容的对应

| 项目 | 值 |
| --- | --- |
| 上游仓库 | <https://github.com/yt-dlp/yt-dlp> |
| 固定版本 | 标签 `2026.12.06`，commit `8e2116f51251506f0f041f089695a375b528ed4b` |
| 子模块 | `upstream/`（见仓库根的 `.gitmodules`） |
| 随包二进制 | `vendor/linux-x64/yt-dlp`（41,146,552 B，SHA-256 `babeaad74de6d6457ea026b3934fff8de57e0d65a353d93895957af07c427046`） |
| 随包 ffmpeg | `vendor/linux-x64/ffmpeg`（79,826,272 B，SHA-256 `e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99`） |

两者都能用 `npm run vendor` 重新拉取，脚本会按上游的 `SHA2-256SUMS` 校验，并把结果写回 `vendor/manifest.json`。
