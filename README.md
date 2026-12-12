# 研录

研录是一个用独立界面实现的本地科研工作台。项目、上传文件、文献和任务记录保存在本机 SQLite 数据库。

原版功能覆盖情况及验证范围见 [ClawsGO 1.1.5 功能验收](../artifacts/clawsgo-1.1.5-parity.html)。

## 启动

需要 Node.js 24 或更新版本。新检出目录先运行 `npm ci`。Windows 下双击 `Start.cmd`，或在项目目录运行 `node server.mjs`。打开 [本地工作台](http://127.0.0.1:8765)。关闭启动窗口会结束服务，重新打开可继续查看已保存的项目。

也可双击 `Desktop.cmd` 启动 Windows 托盘入口。托盘右键菜单显示工作台的就绪或端口状态。服务退出后可从菜单直接启动。托盘可在独立 Chrome 或 Edge 应用窗口中打开工作台，也可选择默认浏览器或打开数据目录。退出托盘后，工作台服务可继续运行。

通过 Windows 桌面入口启动后，工作台右上角的「桌面设置」可以隐藏或恢复托盘图标。这个设置会在重启后保留。隐藏图标时，工作台服务继续运行，浏览器内仍可恢复图标。

托盘的「登录 Windows 时启动」为当前用户登记启动快捷方式。启用后，下次登录会在后台启动服务和托盘，浏览器仍可手动打开。可从同一菜单取消登记，也可通过 Windows 的启动应用设置管理。 [Windows 启动应用](https://support.microsoft.com/zh-cn/windows/experience/startup-boot/configure-startup-applications-in-windows)

Windows x64 MSI 为当前用户安装研录。安装完成后从开始菜单打开「研录科研工作台」。应用使用随包提供的 Node.js 和 npm，项目数据位于 `%LOCALAPPDATA%\Yanlu\Workbench\desktop\data`。安装版更新和卸载保留该目录。要打开已有源码版的项目，可以让安装版使用同一个绝对 `YANLU_DATA_DIR`。

在 Windows x64 上可使用官方 Node.js 24.20.0 Windows ZIP 和 WiX 3.14.1 工具生成安装包。构建时校验 Node 文件并按锁文件安装运行依赖。

```powershell
node prepare-windows-install.mjs .\Yanlu-Workbench-x64.msi .\node-v24.20.0-win-x64.zip .\wix
```

## 使用 GPT

在「模型设置」填写 API 地址、模型 ID 和 API Key，并选择服务支持的 API 接口。地址通常以 `/v1` 结尾。OpenAI 的 GPT-5.4 及后续推理模型需要使用 Responses，将工具调用与非零推理等级同时启用。部署时可设置 `OPENAI_BASE_URL`、`OPENAI_MODEL`、`OPENAI_API_KEY` 和 `YANLU_MODEL_API=responses`。Docker Compose 也读取这四个环境变量。 [OpenAI Responses 迁移说明](https://developers.openai.com/api/docs/guides/migrate-to-responses)

模型地址、ID、API 接口和流式选项会保存在工作台数据库。Windows 本机版可选择使用当前 Windows 用户凭据加密保存 API Key。自托管团队版的 Key 可由宿主通过环境变量配置。任务重启后使用提交时的 API 接口。Responses 使用 `store: false`，工具往返所需的加密推理项通过本机检查点续传。调用模型时，提示和经调用读取的项目内容会发送给所配置的模型服务。文献检索词会发送给选定的公开来源。 [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/)

本地 GPT‑OSS 已用 20B GGUF 和 llama.cpp b12977 完成真实工具往返验收。启动 `llama-server` 时通过 `--jinja --chat-template-file <模板路径>` 加载 GPT‑OSS Harmony 模板，模型服务绑定本机回环地址。工作台的 API 地址填写 `http://127.0.0.1:<端口>/v1`，模型 ID 使用服务器配置的别名，例如 `gpt-oss-20b`。本机服务配置了 API Key 时，在工作台填写同一密钥。Responses 和 Chat Completions 均已实测读取 CSV 并保存带正确均值的草稿。独立复验还通过 Chat Completions 和 Responses 的流式主任务，以及 Responses 的非流式只读子任务。 [固定版本 Harmony 模板](https://github.com/ggml-org/llama.cpp/blob/1579b0254/models/templates/openai-gpt-oss-120b.jinja) · [llama.cpp 服务文档](https://github.com/ggml-org/llama.cpp/blob/1579b0254/tools/server/README.md)

### 本机 Codex

启动工作台前设置 `YANLU_CODEX_BIN`（Codex 可执行文件的绝对路径）、`YANLU_CODEX_BASE_URL`（本机 Responses 服务，例如 `http://127.0.0.1:9000/v1`）和 `YANLU_CODEX_MODEL`（本地服务的模型别名）。工作台任务设置会显示「使用本机 Codex」，使用本地模型即可，无需 ChatGPT 登录或 API Key。自托管时由宿主管理员启用和运行。选中的文件版本、目录摘要、参考任务和技能会作为研究资料提交，答复保存在任务记录中。原进程退出后如果结果未确认，任务会等待人工重试。工具执行仍使用工作台现有的本地 Python 或文档功能。 [Codex 非交互模式](https://learn.chatgpt.com/docs/non-interactive-mode)

「区域显示」可设置数字和日期格式及时区。偏好保存在当前浏览器，保存时保留正在编辑的任务草稿。

本机科研插图可在启动前设置 `YANLU_LOCAL_IMAGE_BASE_URL` 和 `YANLU_LOCAL_IMAGE_MODEL`。地址使用 `http://127.0.0.1:<端口>/v1`，服务应支持 `POST /v1/images/generations` 并返回 Base64 图像。工作台在科研插图中默认选择已配置的本机模型，经回环地址请求并将生成的文件保存到项目。

离线排版可在启动前把 `YANLU_TECTONIC_BUNDLE` 设置为本机 Tectonic ZIP 资源包的绝对路径。工作台使用该资源包和本机缓存，资源包须包含稿件用到的文档类、宏包和字体。 [Tectonic 编译选项](https://tectonic-typesetting.github.io/book/latest/v2cli/compile.html)

## 源码结构

项目根目录保留 Web、桌面托盘、桌面工作进程和发布命令的入口。`public/` 存放浏览器资源，`test/` 存放集成与回归测试。

| 目录 | 职责 |
| --- | --- |
| `src/server/` | 工作台启动配置、HTTP 路由、请求与响应、静态资源和浏览器内容策略 |
| `src/agent/`、`src/models/` | 研究任务、多智能体、技能、模型协议和本机推理 |
| `src/literature/`、`src/figures/` | 论文检索、引用、筛查、CSV 分析和图表复现 |
| `src/documents/`、`src/previews/`、`src/notebooks/` | 文档排版、文件预览、Notebook 和对应的后台处理 |
| `src/workspace/`、`src/compute/`、`src/desktop/` | 工作区、终端、计算和桌面集成 |
| `src/accounts/`、`src/storage/`、`src/shared/` | 身份认证、SQLite 持久化、路径定位和通用底层逻辑 |

HTTP 层负责认证、项目授权和请求编排。文献、绘图和排版模块分别提供业务逻辑，后台线程由调用方使用模块相对 URL 定位。运行目录及依赖资源以安装根目录为准，所以从其他目录启动也能找到浏览器资源和工具。

签名发布使用第 2 版清单收录 `src/`。新版更新器可以继续校验第 1 版平铺发布。当前只识别第 1 版清单的桌面程序，需要通过包含新版更新器的 MSI 完成一次升级。

## 工作台功能

- **研究任务**支持续问、归档、流式文本与工具记录。输入 `/` 可选择模板和项目技能。最多可引用三个同项目已完成任务并保留来源，每项提供最多 8,000 个字符。时间线可下载当次生成的文件，对文本显示保存时的差异。主任务可选复核模型与最多三个并行子任务，用量计入当前项目。执行位满后，科研任务和可恢复的本机 Python 作业会排队，可在开始前取消。关闭网页后，任务仍由工作台执行。工作台重启后，SQLite 中已有检查点或正在排队的任务可恢复。需确认的外部工具调用会进入等待。明确停止的任务会保持停止状态。
- **任务排序**可用任务旁的上移和下移按钮调整同组顺序。置顶、普通及归档任务的顺序保存在项目中。其它客户端刷新后会读取最新顺序。
- **运行中的补充消息**由任务创建者提交或在交付前撤回。工作台在下一次模型请求前按顺序交付。若当前有模型请求，可选择立即交付，工作台会中断该请求并以更新后的上下文继续原任务。工具调用结束后再交付等待中的消息。成功结束时，尚待交付的消息会合成一条续问，原答复保留。任务停止或失败后，等待中的消息结束交付。刷新或重启后仍可查阅消息状态和已创建的续问。
- **任务引用**在输入框键入 `@` 可搜索项目文件、目录或已完成任务。选中文件时固定其版本，任务详情可打开该版本。同名文件后来更新时，已提交任务仍可读取当时选择的版本。选中目录后，模型可分页查看其子目录和当前文件版本。
- **任务回放**可逐步查看已结束任务的记录，使用滑块跳转或按记录顺序自动播放。回放可还原当时已收到的流式文字，并在文件产生的步骤提供当时的版本。回放只读取已保存记录。
- **执行环境**任务启动和恢复的记录包括工作台版本、本机平台、Node 版本和所选模型。Python 执行还记录计算环境、提交时的文件版本和脚本、输入文件的 SHA-256。
- **目录管理**可在「管理文件与回收站」内移动或重命名整个项目目录。文件版本和回收站记录保留原有文件 ID，并随目录更新位置。选择目录行的「下载 ZIP」可下载其中各文件的当前版本及子目录。归档限未压缩内容 48 MiB、共 2,000 个文件及目录。
- **三维预览**可查看 OBJ、STL、PLY、3MF、DAE 网格、PCD 点云和带嵌入纹理的 GLB。支持拖动视角、滚轮缩放、自动旋转和重置。3MF 支持复合材质混色、嵌套组件和跨部件装配。3MF 多属性可分层采样包内纹理和顶点颜色，支持透明度、混合和相乘。DAE 可读取项目内的 PNG、JPEG、WebP 纹理。宿主可通过 `YANLU_MESH_TEXTURE_ORIGINS` 填写受信任的 HTTPS 来源，以逗号分隔，本机也可配置 HTTP 环回地址。打开模型后点「加载外部纹理」即可获取已配置来源的图像，下载仍提供原件。GLB 的 Meshopt 和 Draco 几何在本机解码。图形视图需要浏览器支持 WebGL。
- **NumPy 预览**可在 NPY 和 NPZ 中切换数组、二维平面与数值页，支持有符号或无符号 64 位整数、浮点数、布尔值、复数和定长文本。支持 C 与 Fortran 存储顺序及不同字节序。结构化记录显示字段名、对齐后的值、嵌套记录和固定长度子数组。字段中间的空字符显示为 ␀。长记录及子数组的预览以省略号标识。对象数组不可预览。
- **NIfTI 预览**可打开 NIfTI-1 和 NIfTI-2 的 `.nii` 或同目录、同名的 `.hdr` 与 `.img` 配对文件，支持 gzip。可切换切面、图层和帧，查看精确的 64 位整数采样。有效的空间变换提供 RAS+ 解剖视图。轴对齐数据可直接重排，斜切数据以最近邻重采样，原图像范围外留空。 [NIfTI 参考实现](https://github.com/NIFTI-Imaging/nifti_clib)
- **Word 正文编辑**可修改普通 DOCX 正文及表格内的文字片段。每次保存生成新版本，保持原有段落和片段样式，未修改的 ZIP 部件保持原字节。「审阅 Word 修订」可接受或拒绝受支持的正文插入、删除、文字与段落格式、表格行插入或删除。移除行会检查跨行范围、未决表属性和纵向合并。已签名、受编辑保护或包含宏的文件可继续预览和下载。 [Word 编辑保护](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.wordprocessing.documentprotection)
- **NRRD 预览**可打开使用 raw、gzip、bzip2、ASCII 或 hex 的 NRRD。分离的 `.nhdr` 文件及其体素文件可一起导入项目，压缩数据可使用 `.raw.bz2`，预览按头文件中的相对路径读取当前项目文件。支持单文件、`LIST` 清单和 `%d`、`%i` 编号，以及行数和字节跳过。可切换体素切面和数据帧，读取采样数值、体素间距和坐标空间，显示 8 位 RGB 与 RGBA。 [NRRD 格式定义](https://teem.sourceforge.net/nrrd/format.html)
- **文献库**查询 Crossref、PubMed、Europe PMC、ClinicalTrials.gov 和 arXiv，合并重复 DOI。可通过 Europe PMC 单独按关键词、DOI 和年份检索 bioRxiv 预印本。arXiv 可用关键词或编号查询，收藏和 BibTeX 保留预印本版本。可导入 Europe PMC 开放全文 XML，或批量导入 UTF-8 编码的 BibTeX 和 RIS，支持没有 DOI 的图书。BibTeX 导出保留有效引用键。文献可在标题与摘要、全文两个阶段分别批量筛查，理由与记录人可导出 CSV。文字版 PDF 可提取文本，扫描 PDF、PNG、JPEG 可离线识别简体中文和英文，每次最多选择六页。识别结果可保存到项目或交给科研任务分析。 [Europe PMC API](https://dev.europepmc.org/RestfulWebService) · [Europe PMC 预印本说明](https://plus.europepmc.org/user-guide/preprintfaqs) · [PubMed E-utilities](https://www.ncbi.nlm.nih.gov/books/NBK25499/) · [arXiv API](https://info.arxiv.org/help/api/user-manual.html) · [Citation.js](https://citation.js.org/) · [Tesseract.js 离线说明](https://github.com/naptha/tesseract.js/blob/master/docs/local-installation.md)
- **项目文件**支持多层目录、导入本机目录、移入回收站并恢复。文本文件可查阅和比较历史版本。Markdown 可实时预览编辑中的文稿，保存时校验编辑起点以保留并发版本。预览可导出 TXT、PDF 和 Word。PDF 使用宿主的 Chrome 或 Chromium，Word 可内嵌项目 PNG、JPEG，并为上下标、分数、根式、普通矩阵及分段函数生成原生公式。带表格分隔线、显式标号或自定义行距的公式在 Word 中保留 TeX 源文。内嵌 Mermaid 和独立 `.mmd` 文件可以离线渲染。ZIP 交付包包含版本号、项目文件、引用、筛查记录和可选任务记录。浏览器可绑定本机目录后手动双向同步，并保留冲突两侧的文档。 [Office Open XML 矩阵](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.math.matrix?view=openxml-3.0.1) · [Mermaid 文档](https://mermaid.js.org/intro/syntax-reference) · [浏览器目录权限](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)
- **数据绘图**支持 CSV 折线、柱状、散点图和森林图。森林图使用组名、估计值和区间上下界，支持线性或对数横轴及可调整的参考线。图表可画框标注。交给助手修订时，任务会锁定原图和 CSV 版本，并保存画框坐标及标注。复现包包含当前版本的 PNG 和 PDF、图表配置、绘制代码、版本索引及可用的原始 CSV。解压后可断网打开 `reproduce.html` 重绘。Docker 镜像包含 DejaVu 与文泉驿微米黑，用于绘制图表标签并保留 PDF 文字层。
- **LaTeX**支持多文件稿件、项目样式和引用库，以及双栏预览、手动或自动编译。编译可解析常见的大括号资源引用和 `\\graphicspath`。稿件可通过 `fontspec` 的相对路径引用同项目的 OpenType、TrueType 和 TrueType Collection 文件，也可指定常规及粗体等字形。原稿和子稿快照都支持与 PDF 双向定位。重开 PDF 可回看对应源码，子稿快照可读取和定位。编译器可使用项目中的 `tools/tectonic.exe` 或 `YANLU_TECTONIC` 指定的程序。首次编译可能需要下载 TeX 资源。自托管模式下，本机编译由管理员运行。Linux Docker 部署可通过只读挂载提供与镜像兼容的编译器二进制，并为容器运行账号提供独立可写的 Tectonic 缓存目录。 [Tectonic 编译说明](https://tectonic-typesetting.github.io/book/latest/v2cli/compile.html)
- **Typst**在同一稿件编辑器中编译 `.typ`，可引用项目内子稿、数据、图片及 `references.bib`。重开输出 PDF 可找回编译时的主稿源码。可使用项目中的 `tools/typst.exe` 或环境变量 `YANLU_TYPST` 指定的程序。 [Typst 项目路径文档](https://typst.app/docs/reference/foundations/path/)
- **专用预览**支持 Jupyter Notebook 4 的 Markdown、代码与已保存输出，Word 的正文与表格，以及 PowerPoint 的页序、文字和嵌图。Notebook 修改单元会建立新版本，保留其它 JSON 字节及已保存的输出。Excel 使用公式缓存，Excel 和 Parquet 均可另存 CSV。TIFF 可翻页、缩放及查看预览像素对应的坐标和数值，支持未压缩、LZW、Deflate、PackBits 和 Compression 7 的 8 位单扫描 JPEG 条带及图块。FITS 和 MRC 支持文件头和部分科学图像的灰度层切换，FITS 支持常见的 GZIP、Rice、PLIO 和 HCOMPRESS 图块，以及 HCOMPRESS 的可选平滑预览。FITS 的 ASCII 与二进制表可按行列分页，显示单位、缩放、缺失值及 P/Q 变长列的预览。FASTA、FASTQ 可分页查看记录标识、长度及内容开头。 [FITS 标准](https://science.data.nasa.gov/fits/documentation/standard) · [MRC2014 规范](https://www.ccpem.ac.uk/mrc-format/mrc2014/)
- **研究浏览器**使用本机 Chrome 或 Chromium，支持页面快照、人工接管及任务内读取。可用 `YANLU_BROWSER_BIN` 指定浏览器，`YANLU_BROWSER_ORIGINS` 指定逗号分隔的研究站点，`YANLU_BROWSER=0` 关闭研究浏览器。会话按项目隔离。默认站点是常用科研来源。脱敏后的地址轨迹可跨重启保留，打开旧页面须手动选择。若宿主通过 `YANLU_BROWSER_FORM_ORIGINS` 登记其中的站点，用户可在人工控制时提交同站 POST 表单。
- **项目技能**可预览并安装内置的文献证据核对、数据与图表复现、稿件与交付核对，也可导入 Markdown。安装后可编辑项目副本，发起任务时选择要应用的技能及授权的 MCP 工具。
- **科研插图与用量**支持配置服务上的 `/images/generations` 和 Base64 图像结果。模型请求按项目记录，项目所有者可设月度请求上限。token 计数来自模型响应。 [图像服务接口](https://developers.openai.com/api/reference/resources/images)

## 自托管

Windows 源码目录可双击 `Hosted.cmd`，默认使用 [8766 自托管实例](http://127.0.0.1:8766) 和独立的 `data-hosted` 数据目录。Windows 安装版可从开始菜单打开「研录科研工作台 自托管」，默认使用 [localhost 自托管实例](http://localhost:8766)，工作台数据保存在当前 Windows 用户目录。首次启动时在启动窗口设置管理员，再次启动会读取已有账号。

Linux 可用 Docker Compose 启动。在首次部署的环境变量或本地 `.env` 中设置至少 12 字符的 `YANLU_ADMIN_PASSWORD`。管理员名默认是 `admin`，可用 `YANLU_ADMIN_USER` 自定义。

```sh
docker compose up -d --build
docker compose ps
```

Compose 默认在 `127.0.0.1:8766` 提供服务，项目和账号持久化到 `workbench-data` 卷。`YANLU_HOST_PORT` 可更改本机端口。独立宿主可将 HTTPS 反向代理接到这个本机端口，并用 `YANLU_ORIGIN` 配置外部站点地址。

Linux 原生托管可以使用系统安装的 Chromium。使用 Node.js 24 或更新的版本运行 `npm ci --omit=dev`，再用下文的自托管环境变量启动 `npm start`。由具备 Chromium 沙箱支持的普通服务账户运行，可设置 `YANLU_BROWSER_BIN=/usr/bin/chromium` 指定浏览器。默认 Compose 镜像中研究浏览器关闭。 [Chromium Linux 沙箱](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/sandboxing.md)

自托管模式提供登录、项目所有者/编辑者/查看者角色、账号管理、任务结果分享及撤销、工单、公告和审计记录。所有者可在项目成员窗口给现有账号生成 24 小时有效的单次邀请。接收人登录并接受后加入项目。如部署到独立宿主，设置 `YANLU_HOSTED=1`、初始账号 `YANLU_ADMIN_USER`、初始密码 `YANLU_ADMIN_PASSWORD` 和数据目录 `YANLU_DATA_DIR`。使用 HTTPS 反向代理时，将 `YANLU_ORIGIN` 设为外部 HTTPS 地址，保留请求的 Host 头。项目附有 `Dockerfile`，容器内数据目录为 `/data`。外部绑定由部署者配置。

侧栏的「登录设备」显示当前账号的有效会话和登录方式。退出另一会话会停止其新请求，并断开该会话正在使用的工作台连接。独立宿主可通过固定的 HTTPS 域名启用通行密钥，并将该地址写入 `YANLU_ORIGIN`。本机测试可将 `YANLU_ORIGIN` 设为 `http://localhost:8766` 后启动 `Hosted.cmd`，并使用相同地址访问。如需继续启用 Windows 本机离线 Python，同时设置 `YANLU_EMBEDDED=1`。登录后在「登录设备」输入当前密码并登记通行密钥。移除密钥会注销经它建立的会话。 [WebAuthn 服务端文档](https://simplewebauthn.dev/docs/packages/server)

### 桌面工作进程

在配置了 `YANLU_ORIGIN` 的自托管站点，打开侧栏「桌面工作进程」，用当前密码生成一次性配对码。在 Windows 上进入源码目录后运行下列命令。配对码从标准输入传给进程。

```powershell
$deviceFile = Join-Path $env:LOCALAPPDATA 'YanluDesktopDevice.json'
Read-Host '粘贴配对码' | node .\desktop-worker.mjs pair $deviceFile http://localhost:8766 '分析工作站'
node .\desktop-worker.mjs run $deviceFile
```

将示例地址换成宿主实际配置的源。Windows 凭据绑定到完成配对的本机用户。设备登记后，可从当前项目选择一个不超过 256 KiB 的 UTF-8 CSV 并提交汇总。任务会绑定提交时的文件版本，结果保存到该项目的「桌面成果」。设备断线时，待执行任务可在设备连接后恢复。撤销设备会断开该设备并使其凭据失效。

要在桌面工作进程上运行离线 Python，请在已配对的 Windows 设备安装 Chromium 兼容浏览器，再用 `node .\desktop-worker.mjs run $deviceFile --python` 启动。回到「桌面工作进程」展开「离线 Python 作业」，选择设备和项目文件并提交代码。浏览器沙箱离线运行，最多带入 16 个文件，合计 8 MiB。脚本和结果保存在项目的「桌面成果」下对应任务目录。

Notebook 预览中的「运行 Python Notebook」也可选择已启用离线 Python 的桌面进程。运行完成后会保存带单元输出的新版本，保留原本的文件版本。有更新版本时，旧作业会报告冲突并保留新编辑。

同一个项目可绑定多台已配对的桌面进程。每台设备选择自己的目录，在进程参数中填写页面显示的项目 ID。以下示例绑定名为 `research` 的项目。

```powershell
node .\desktop-worker.mjs run $deviceFile --sync research 'C:\Data\研究项目'
```

同步范围是所选目录中的受支持项目文件，单文件最多 12 MiB。项目和本地同时修改同一路径时保留两侧并报告冲突。一侧删除文件时保留另一侧并报告冲突。设备需要项目编辑权限。

配对到上述 `YanluDesktopDevice.json` 后，也可在 Windows 托盘菜单启动桌面工作进程。托盘分别显示工作台服务和本地工作进程的状态。工作进程退出时，可从菜单重新启动并沿用原设备身份。关闭托盘会结束由该托盘启动的工作进程。

如需在打开托盘时启动桌面工作进程，在当前用户的 `%LOCALAPPDATA%` 保存 `YanluDesktopWorker.json`。使用 `{}` 启用默认 CSV 处理。以下设置另启用离线 Python 和项目目录同步，两个选项均可按需省略。

```json
{
  "python": true,
  "sync": { "project": "research", "directory": "C:\\Data\\研究项目" }
}
```

如需通过 OpenID Connect 登录，在宿主设置 `YANLU_OIDC_ISSUER`、`YANLU_OIDC_CLIENT_ID` 和提供方要求的 `YANLU_OIDC_CLIENT_SECRET`。在提供方登记工作台的 `/api/auth/oidc/callback` 完整回调地址。`YANLU_OIDC_ACCOUNTS` 使用 `{"provider-subject":"reader"}` 形式，将提供方的稳定 `sub` 对应到已经开户的研录用户名。项目权限继续从研录现有的成员关系读取。 [OpenID Connect 规范](https://www.openid.net/specs/openid-connect-core-1_0.html)

研究浏览器进入第三方站点登录时，在浏览器宿主设置 `YANLU_BROWSER_SIGN_IN`。例如配置 `[{"site":"https://library.example.org","identity":"https://login.example.org","callback":"/signin/callback"}]`。将 `site` 加入 `YANLU_BROWSER_ORIGINS`，在人工接管时从研究站点进入登录。身份站点的标准同站表单可用「提交表单」按钮提交。浏览器沿登记回调返回研究站点，登录过程不会写入项目浏览轨迹。到达研究页面后可把浏览器交给助手。 [Playwright 路由说明](https://playwright.dev/docs/api/class-page#page-route)

如需检索 Web of Science Core Collection，在宿主或 Compose 的部署环境中提供具备 Starter API 权限的 `YANLU_WOS_API_KEY`，再启动工作台。在文献库选择 Web of Science，按主题、DOI、入藏号或字段式检索。已配置密钥的团队成员均可使用该数据库，查询共享部署订阅的配额。联合检索「全部公开来源」查询公开数据库。Starter API 提供题名、作者、出处与标识等书目信息，收藏后可导出 BibTeX。 [Clarivate Starter API](https://developer.clarivate.com/apis/wos-starter)

Embase 使用具备 Elsevier API 权限的 `YANLU_EMBASE_API_KEY`。如果机构另外提供机构令牌，在部署环境中一并设置 `YANLU_EMBASE_INST_TOKEN`。重启工作台后，在文献库选择 Embase，可按主题、Embase 字段语法、DOI、LUI（例如 `L27050526`）或带 `embase:` 前缀的入藏号查询，阅读可用摘要，收藏并导出 BibTeX。部署凭据仅用于向 Elsevier 发出的请求。 [Elsevier Embase API](https://dev.elsevier.com/embase_apis.html) · [检索字段](https://www.elsevier.support/embase/answer/what-field-codes-can-i-use-in-embase)

### 计算主机

Windows 本机版可设置 `YANLU_TERMINAL=1` 后启动。在「计算主机」打开 Windows 终端，使用 ConPTY 连接本机命令解释器。终端的默认起始目录是工作台数据目录下的 `terminals/<项目 ID>`，命令以运行研录的 Windows 用户身份执行。此终端只接受已启用的本机工作台页面连接，自托管团队模式使用隔离作业环境。 [Microsoft node-pty](https://github.com/microsoft/node-pty)

在同一页启用终端目录同步后，工作台会镜像支持的项目文件，并监听该目录中的变化。终端或本机编辑器写出的资料会进入项目，网页关闭后同步继续运行。两侧同时修改时保留双方文件并显示冲突路径。任一侧删除也会列为冲突，暂停按钮可停止监听。

在本机工作台的计算页，关闭项目终端并暂停同步后，点「选择本机目录」可通过 Windows 对话框选择或新建目录。绑定按项目保存，终端和后台同步共用。点「恢复默认目录」可重新使用工作台管理的项目目录，原目录文件会保留。目录须与数据目录和其它映射目录独立，换绑后两侧内容不同的同名文件会保留并列为冲突。

也可在启动时用 `YANLU_SYNC_DIRECTORIES` 管理目录，例如 `{"research":"D:/Projects/My Research"}`。已有项目的配置目录优先于该项目在工作台中保存的绑定，须由启动配置更新。

计算页的「打开项目目录」在 Windows 资源管理器中打开当前绑定。侧栏文件旁的「在资源管理器中显示」会选中项目目录中与该版本内容一致的文件。

侧栏和预览中的下载入口也提供 Chromium 文件拖动。拖动请求与普通下载使用同一个项目文件版本及访问权限。

在 Chromium 或 Edge 中，可从工作台顶部的「下载位置」选择当前账号的下载目录。同一浏览器的标签页共享设置。遇到同名文件时添加编号，浏览器支持的原文件、导出和交付包可直接保存到所选目录。可随时恢复浏览器默认位置。浏览器写入失败时，所选目录可能留下空文件，可在确认后手动清理。 [浏览器目录权限](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)

本机安装 Chrome、Edge 或 Chromium 时，工作台可通过 Pyodide 离线运行 Python 标准库任务，并提供交互式 Python。直接提交的离线作业在进程重启后使用原任务 ID 和原输入重跑，完成时一次保存脚本和成果。原输入进入回收站时，恢复原文件并点击「恢复任务」即可继续。交互会话按项目和账号隔离，闲置十分钟后释放。作业可停止，单次执行限时 45 秒。在「交互式 Python」勾选导入选项可把 `results/` 写入项目。Windows 本机 `Hosted.cmd` 联调默认启用，独立自托管部署用 `YANLU_EMBEDDED=1` 启用。 [Pyodide](https://pyodide.org/en/stable/usage/index.html)

`YANLU_COMPUTE=1` 登记本机 Docker，默认镜像为 `python:3.12-slim`，可通过 `YANLU_PYTHON_IMAGE` 更换。镜像须先由宿主准备。管理员可以在「计算主机」登记已由系统 OpenSSH 配置及确认主机密钥的别名。宿主可通过 `YANLU_SSH_CONFIG` 指定独立配置文件路径。也可在启动时用下面的数组登记。

```json
[{"alias":"lab-gpu","name":"实验室 GPU","gpu":true,"image":"lab-research:2026","seconds":3600}]
```

把数组设为 `YANLU_SSH_HOSTS`。Python 在无外网、只读容器根文件系统和受限资源的环境中运行，项目输入位于 `data/`，导入项目的成果来自 `results/`。运行时标准输出和错误会写入任务时间线。勾选「运行时同步小文件检查点」可保留最多六批中间成果，每批最多 1 MiB；文件可从时间线按次下载。GPU 宿主需自行配置兼容的 Docker 运行时和驱动。点击「检测宿主」可读取配置的 NVIDIA GPU 型号、驱动、显存和使用率。 [Docker 运行选项](https://docs.docker.com/reference/cli/docker/container/run/) · [NVIDIA 状态命令](https://docs.nvidia.com/deploy/nvidia-smi/)

要在项目预览中使用 Jupyter 内核，先在计算镜像里安装 NBClient 和相应的内核，使容器中的非特权账号能找到这些内核。可用 `jupyter kernelspec list` 核对名称。在「登记计算宿主」填写这些名称，或为 `YANLU_SSH_HOSTS` 中的对应条目设置 `"notebookKernels":["python3","bash"]`。本机 Docker 使用 `YANLU_JUPYTER_KERNELS` 设置同样的 JSON 数组。运行时会自动建议与 Notebook 元数据相符的已登记内核，也可在对话框中手动选择。一次作业使用一个新内核按顺序运行整本笔记本，保存文本、静态图片和运行错误。 [NBClient 文档](https://nbclient.readthedocs.io/en/latest/client.html)

在「编辑 Notebook 单元」中，可选已登记的 Jupyter 内核和项目输入文件，保存源码后点击「运行此代码单元」。同一账号和项目中的这份 Notebook 会保留内核变量，单元输出和相关显示更新会写入文件新版本。点击「关闭内核」可停止当前计算并释放会话。会话闲置十分钟后释放。工作台重新启动时清理先前的交互内核，用户可从已保存的 Notebook 版本开启新内核。

如需在「项目文件管理」中打开「远程文件」，用 `YANLU_SSH_FILE_ROOTS` 为项目指定已经登记的 SSH 宿主 ID 及该账号可以访问的目录。远端需要提供 POSIX Python 3。

```json
[{"project":"research","host":"ssh-lab-gpu","root":"/srv/research/project"}]
```

项目查看者可以浏览和下载。编辑者可以将远程文件导入项目内对应目录，也可将选中的项目文件上传到当前远程目录。同名上传会提示冲突，可另填文件名保存。文件操作只在已登记的目录内进行，支持单个文件最多 12 MiB。

管理员可将 `YANLU_SSH_TERMINAL_HOSTS` 设为已允许交互登录的宿主别名数组，例如 `["lab-gpu"]`。兼有项目编辑权限的管理员可从宿主卡片打开 SSH 终端。终端使用工作台宿主上已有的 SSH 主机密钥和身份配置，支持窗口尺寸调整、关闭以及重新建立会话。 [OpenSSH 终端选项](https://man.openbsd.org/ssh)

直接提交的容器作业在执行位满时排队。工作台重启后，未派发的作业按提交时的宿主配置和文件版本继续。设置 `YANLU_COMPUTE_RECOVERY=1` 后，新提交的直接容器作业可在重启或 SSH 断开后接回原容器。运行中保存的日志和检查点会按进度接续，结果写入项目后会移除容器。停止请求在原 Docker 宿主确认后生效。

启动确认丢失且原容器仍处于创建状态时，任务保留检查点并等待宿主核对。确认启动指令尚未送达时，工作台可重新向原容器发送启动指令。开启前已派发的作业和研究任务中的模型工具调用沿用原有的未确认结果处理。

### MCP 扩展

在宿主环境变量 `YANLU_MCP_SERVERS` 登记 Streamable HTTP 服务和允许的工具。任务发起时由用户选择要使用的扩展。以下是本机联调示例。

```json
[{"id":"catalog","name":"文献目录","url":"http://127.0.0.1:3000/mcp","allow":["search"],"tokenEnv":"YANLU_MCP_CATALOG_TOKEN"}]
```

## 验收

运行 `npm test`。测试包含本机 HTTP 协议、数据库、真实 Chrome/Pyodide 和 Tectonic、签名更新，以及模拟模型、容器和 SSH 协议。独立主机、GPU 实算、付费模型和商业支付属于单独的运行验收项。

## 桌面更新

配置 `YANLU_UPDATE_MANIFEST` 为自己的 HTTPS 发布清单地址，`YANLU_UPDATE_PUBLIC_KEY` 为可信 Ed25519 公钥的本机路径。通过 `Start.cmd` 或 `Desktop.cmd` 启动后，会在后台验证签名和文件摘要、安装依赖，并在下次启动应用完整的新版本。首次发布可用 `node prepare-release.mjs 发布目录 Ed25519私钥路径` 生成文件，将该目录发布到清单地址所在位置。私钥由发布方保管。更新目录与项目数据库分开存储，可继续打开已有数据。

Windows 发布包包含签名的托盘脚本。主安装目录的 `Desktop.cmd` 通过 `desktop-launcher.mjs` 选择缓存中的已验证脚本，并以主安装目录为工作台根目录。较早的托盘启动脚本需要从当前版本更新一次，随后可切换到签名缓存中的托盘脚本。
