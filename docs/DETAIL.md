# localmodel-service-restart（v2.1）

本地 model2 服务（Strata 引擎，`E:\Strata\model2`，OpenAI 兼容端点 `http://127.0.0.1:8080/v1`）的专用重启工具 `localmodel_restart`。

前身：`dsh-localmodel-restar`（旧仓库 `Inuyashaosuwali/localmodel-restart`）→ `model2-service-restart` → 现名 `localmodel-service-restart`（仓库 [Inuyashaosuwali/localmodel-service-restart](https://github.com/Inuyashaosuwali/localmodel-service-restart)）。

## 协议（take-effect-first + 配置回退）

1. **存档**：每次重启前自动把 `runtime/config.template.json` + `config.json` + `config-128k.*` 存档到 `runtime/config-archive/`（带时间戳）。这份 step-0 存档就是"改动前已知良好"的配置，回退时优先使用。
2. **快照**：记录当前 `server.py` / `strata.exe` / `strata-vision.exe` 的 pid 与启动时间，以及 8080 的监听 pid。
3. **先触发新服务**：清除 `STRATA_API_KEY` 环境变量后以 `cmd /c 启动.bat` 派生新服务（detached），此刻旧服务仍存活。
4. **保持旧服务 leadSec 秒**（默认 30）。
5. **精确关停旧服务**：只杀快照里的 pid。
6. **健康检查**：每 5 秒轮询 `/v1/models`（校验返回的模型 id 含 `expectModel`，默认 `heretic`），直到就绪或超时（默认 240s）。
7. **失败自动回退**：若 round1 超时，自动恢复**改动前**的存档模板（排除失败轮里 `make_config.py` 自打的存档），重跑 `make_config.py`，再试一次（round2）。仍失败则输出日志尾部，不再盲试。

## 参数

| 参数 | 类型 | 说明 |
|---|---|---|
| `kv` | string | 覆盖模板中所有 `--kv` 值（`int8`/`q4_0`/`k8v4`/`fp16`/`fp8`），改动前自动存档 |
| `rollback` | bool | 强制回退：先恢复改动前存档配置再启动，不先试当前配置 |
| `lead_sec` | number | 旧服务保持秒数（5-120），默认取插件配置 `leadSec`（30） |
| `ready_timeout_sec` | number | 就绪轮询超时秒数（≥30），默认取插件配置 `readyTimeoutSec`（240） |

## 使用要求

- Windows + DSH（cordis）profile，插件以 `link:` 方式装入 `node_modules/@local/localmodel-service-restart`。
- 目标机存在 `E:\Strata\model2`（或经插件配置改路径），`启动.bat` 与 `runtime/make_config.py` 可用。
- 换 KV 精度后首次加载可能需要重量化，`ready_timeout_sec` 建议 ≥240。
- 插件文件改动后 DSH 监听自动重载；`package.json`/符号链接级改动需重启 DSH 生效。

## 插件配置键

| 键 | 默认 | 说明 |
|---|---|---|
| `batPath` | `E:\Strata\model2\启动.bat` | 新服务启动脚本 |
| `workDir` | `E:\Strata\model2` | 启动工作目录 |
| `port` | `8080` | 服务端口 |
| `leadSec` | `30` | 旧服务保持秒数（5-120） |
| `readyTimeoutSec` | `240` | 就绪轮询超时秒数 |
| `serverPattern` | `model2\terminal\serve\server.py` | server.py 命令行匹配模式 |
| `engineNames` | `strata.exe`, `strata-vision.exe` | 引擎进程名 |
| `expectModel` | `heretic` | /v1/models 就绪校验的模型 id 子串（换模型部署务必改） |

## 返回值

`ready` / `elapsedSec` / `killed`（真实杀进程结果）/ `listenerPid` / `rolledBack` / `kvUsed` / `detail`（分步日志）。
