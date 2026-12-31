# Penguin Mail

基于 Tauri 2 + React + TypeScript 的桌面邮件客户端，通过标准 IMAP / SMTP 收发邮件。预置 QQ、163、126、Gmail、Outlook 的服务器配置，也可以手动填写任意 IMAP 服务器，或接入自己部署的 [Cloud Mail](https://github.com/maillab/cloud-mail)（走 HTTP 接口）。目前只支持 Windows 10 / 11 x64，仍是测试版。

需求清单在 `docs/design-spec.md`；`docs/design/` 里是早期设计稿，当前界面没有按它实现。

## 下载

到 [Releases](https://github.com/wisemonkey1990/penguin-mail/releases/latest) 下载安装包。安装包没有代码签名，Windows 可能会弹出 SmartScreen 提示，可以先核对发布页上的 SHA256。

## 登录方式

QQ、163、126 邮箱不能用登录密码，要用**授权码**：在网页版邮箱的「设置 → 账号 / POP3·SMTP·IMAP」里开启 IMAP/SMTP 服务并生成授权码。授权码保存在 Windows 凭据管理器，不写入任何文件。

Cloud Mail 用网页版的邮箱地址和登录密码。它没有回收站，删除 5 秒后无法恢复；草稿和“标为未读”只保存在本机。

## 已实现

| 模块 | 内容 |
|---|---|
| 账号 | 多账号、服务商预设、测试连接（IMAP + SMTP 都通过才保存）、统一收件箱 |
| 收信 | 六个文件夹（按 SPECIAL-USE / 常见名称映射）、IMAP IDLE 实时推送（断线 30 秒重连，另有 60 秒轮询兜底） |
| 阅读 | HTML 邮件在沙箱 iframe 中渲染，脚本不执行，远程图片默认拦截；附件可直接打开、下载或另存为；往来邮件按 Message-ID 合并成会话；外文邮件可用自备的兼容 OpenAI 格式的大模型接口翻译 |
| 写信 | 收件人 chip + 历史联系人补全、抄送/密送、富文本（加粗/斜体/下划线/列表/链接/图片/字号）与纯文本切换、附件（拖拽或选择，≤25MB）、签名 |
| 回复转发 | 回复、全部回复、转发（转发会带上原附件）、带 In-Reply-To 头保持会话线程 |
| 草稿 | 停止输入 3 秒自动保存到服务器草稿箱，发送后自动清理；草稿箱里可继续编辑 |
| 同步 | 已读、星标、删除（移入“已删除”，已在“已删除”里才永久删除）双向同步到服务器 |
| 本地缓存 | SQLite，启动秒开、离线可读；FTS5 trigram 全文搜索（≥3 字走索引，更短的走 LIKE），可筛“有附件” |
| 桌面 | 系统托盘、开机自启、任务栏和账号头像的未读角标；新邮件在桌面右下角弹出卡片，点开直达邮件（自己的窗口，不受 Windows 通知开关影响） |
| 通讯录 | 从往来邮件里找出联系人和落款信息，由用户确认后才加入 |
| 撤销 | 发送、删除、移动后几秒内可以撤销 |
| 界面 | 侧栏加浮动面板的布局，邮件按日期分组；窗口够宽时右侧显示发件人资料、最近往来和附件 |
| 设置 | 12 套配色（各有浅色和深色版）、浅色/深色/跟随系统、密度、字号、列表头像、通知、签名、远程图片、快捷键说明 |
| 快捷键 | `C` 写信 · `R` 回复 · `Shift+R` 全部回复 · `F` 转发 · `S` 星标 · `Delete` 删除 · `/` 搜索 · `F5` 同步 |

## 没有做（以及原因）

- **Gmail / Outlook 的 OAuth2 一键登录**：需要在 Google / Microsoft 注册应用并拿到 client id，属于发布方的配置，不能由代码代劳。目前这两家只能用“应用专用密码”。
- **自动更新**：Tauri 更新器需要自己生成签名密钥并托管更新清单，没有地方托管就没法验证，所以没有接入。
- **搜索只覆盖已同步到本地的邮件**：每个文件夹默认同步最近 100 封，更早的邮件点“加载更早的邮件”后才能搜到。
- **附件发送没有真实进度条**：一次 SMTP 提交，界面只显示“发送中”。
- **发送后“已发送”副本**：QQ/163/126/Gmail/Outlook 的服务器会自动保存，客户端不重复保存；只有“其他 IMAP”账号才由客户端追加，避免出现两份。

## 开发

需要 Node.js、Rust（MSVC 工具链）和 WebView2（Windows 10/11 自带）。

```powershell
npm install
npx tauri dev      # 开发模式（热更新）
npx tauri build    # 打安装包，产物在 src-tauri/target/release/bundle/nsis/
node scripts/gen-themes.mjs  # 改配色后重新生成 src/themes.json 并检查对比度
```

测试：

```powershell
cd src-tauri
cargo test --lib   # 缓存与全文搜索、MIME 组装与解析往返、密送不泄露
```

浏览器里直接打开 `http://localhost:1420`（`npm run dev`）会进入示例数据模式，方便调界面；收发邮件只在桌面应用里可用。

## 目录

```
src/                前端（React）：components/ 界面，store.ts 状态，api.ts 调用后端
src-tauri/src/
  mail.rs           IMAP/SMTP、MIME 组装解析、IDLE、草稿
  cloud.rs          Cloud Mail 的 HTTP 接口
  notice.rs         桌面右下角的新邮件卡片
  translate.rs      调用大模型接口翻译
  store.rs          SQLite 缓存、全文搜索、本机草稿
  lib.rs            Tauri 命令、托盘、IDLE 监听线程
docs/               设计图与需求清单
```

## 许可证

[MIT](LICENSE)
