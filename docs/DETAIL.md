# Model2 服务重启协议 (v2)

本地 model2 服务（Strata 引擎，`E:\Strata\model2`，OpenAI 兼容端点 `http://127.0.0.1:8080/v1`）的专用重启工具 `model2_restart`。

## 协议（take-effect-first + 配置回退）

1. **存档**：每次重启前自动把 `runtime/config.template.json` + `config.json` + `config-128k.*` 存档到 `runtime/config-archive/`（带时间戳）。
2. **快照**：记录当前 `server.py` / `strata.exe` / `strata-vision.exe` 的 pid 与启动时间，以及 8080 的监听 pid。
3. **先触发新服务**：清除 `STRATA_API_KEY` 环境变量后以 `cmd /c 启动.bat` 派生新服务（detached），此刻旧服务仍存活。
4. **保持旧服务 30-60 秒**（`leadSec`，默认 30）。
5. **精确关停旧服务**：只杀快照里的 pid。
6. **健康检查**：每 5 秒轮询 `/v1/models`，直到 200 或超时。
7. **失败自动回退**：若 round1 超时，自动恢复最近一份存档的 `config.template.json`，重跑 `make_config.py`，再试一次（round2）。仍失败则输出日志尾部。

## --kv 覆盖

传 `kv` 参数时先存档当前模板，再 patch 所有 `--kv` 值，用新配置启动。

## 强制回退

传 `rollback: true` 时跳过 round1，直接恢复最近存档配置并重启。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `batPath` | `E:\Strata\model2\启动.bat` | 新服务启动脚本 |
| `workDir` | `E:\Strata\model2` | 启动工作目录 |
| `port` | `8080` | 服务端口 |
| `leadSec` | `30` | 旧服务保持秒数（5-120） |
| `readyTimeoutSec` | `240` | 就绪轮询超时秒数 |
| `serverPattern` | `model2\terminal\serve\server.py` | server.py 命令行匹配模式 |
| `engineNames` | `strata.exe`, `strata-vision.exe` | 引擎进程名 |