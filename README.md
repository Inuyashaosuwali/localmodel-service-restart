# localmodel-service-restart

DSH 插件：本地模型服务的"**先生效后关停**"重启协议，带配置存档/自动回退。

- 工具名：`localmodel_restart`
- 协议：先触发新服务（旧服务仍存活）→ 保持 `leadSec` 秒 → 按启动前快照的 pid 精确关停旧服务 → 轮询就绪 URL 直到新服务接管
- 每次重启前自动存档配置文件到 `runtime/config-archive/`（带时间戳，永不删除）
- 新服务启动失败（超时未就绪）→ 自动回退到**改动前**的存档配置，重新生成 config 再试一次
- `kv` 参数直接覆盖模板里的 `--kv`（int8/q4_0/k8v4/fp16/fp8）；`rollback: true` 强制回退重启
- 详细协议与参数见 [docs/DETAIL.md](docs/DETAIL.md)

**平台要求**：Windows（依赖 `taskkill`/PowerShell/`cmd /c *.bat`），DSH `>=0.3.0-rc.4`，本地服务暴露 OpenAI 兼容的 `/v1/models` 端点。

默认配置面向作者的 Strata 整合包环境（`E:\Strata\model2`，`strata.exe` 引擎，端口 8080）。**其他环境不用改代码**，在插件 config 里覆盖键即可（见下）。

## 他人安装指南

### 方式一：直装（最简单）

**DSH 设置页**（需装有 dsh-plugin-install 类"按包名安装"入口）或 **agent 的 `install_bundle`**，填以下任一 spec：

```
github:Inuyashaosuwali/localmodel-service-restart
git+https://github.com/Inuyashaosuwali/localmodel-service-restart.git
```

装完在 **Plugins** 页确认 `localmodel-service-restart` 行已启用，再到插件 config 里覆盖环境键（见下）。

### 方式二：本地 clone + 目录安装（适合二次开发，link 模式改代码即时生效）

```
git clone https://github.com/Inuyashaosuwali/localmodel-service-restart.git
```

然后 **Plugins → 添加插件** 选中该目录。

### 方式三：手改 profile package.json（agent 无 install_bundle 工具时）

```jsonc
{
  "dependencies": {
    "@local/localmodel-service-restart": "github:Inuyashaosuwali/localmodel-service-restart"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@local/localmodel-service-restart"]
    }
  }
}
```

然后 `pnpm install`（或 DSH 的插件安装流程）并重启 DSH。

### 配置覆盖（非 Strata 环境示例）

在 `cordis.patch.yml`（或 profile 的插件配置段）里给插件传 `config`：

```yaml
- insert:
    - id: localmodel-service-restart
      name: '@local/localmodel-service-restart'
      config:
        workDir: D:\llama\myservice
        batPath: D:\llama\myservice\start-server.bat
        port: 8081
        serverPattern: "myservice\\server.py"
        engineNames: ["llama-server.exe"]
        expectModel: "qwen2.5-32b"
        templateName: config.template.json
        makeConfigScript: runtime\gen_config.py
        newServerPattern: "llama"
        logRelPath: terminal\server.log
```

## 配置键说明

| 键 | 默认值 | 说明 |
|---|---|---|
| `workDir` | `E:\Strata\model2` | 服务根目录；`runtime/`、存档目录、日志、make_config 脚本都相对它解析 |
| `batPath` | `E:\Strata\model2\启动.bat` | 启动脚本，用 `cmd /c` 以 detached 方式触发 |
| `port` | `8080` | 服务监听端口；快照按它找监听 pid，就绪 URL 默认 `http://127.0.0.1:<port>/v1/models` |
| `leadSec` | `30` | 新服务触发后旧服务保持存活的秒数（工具参数 `lead_sec` 可临时覆盖，5–120） |
| `readyTimeoutSec` | `240` | 轮询就绪的最长秒数（工具参数 `ready_timeout_sec` 可覆盖，>=30）。首次加载大模型建议 >=240 |
| `serverPattern` | `model2\terminal\serve\server.py` | 旧服务进程的命令行匹配串（快照用） |
| `engineNames` | `["strata.exe", "strata-vision.exe"]` | 引擎进程名列表（快照用） |
| `expectModel` | `"heretic"` | 就绪探测时要求 `/v1/models` 返回的模型 id 包含此串（换模型部署必改；留空 `""` 则只查 HTTP 200） |
| `configFiles` | `["config.template.json", "config.json", "config-128k.template.json", "config-128k.json"]` | 每次重启前存档到 `runtime/config-archive/` 的文件名列表 |
| `templateName` | `config.template.json` | 主模板名：`--kv` patch 的目标、回退恢复的写入目标 |
| `logRelPath` | `terminal\strata-qwen4-35b-a3b-heretic-q4_k-pure.log` | 失败时读取尾部 20 行报错的日志（相对 `workDir`） |
| `clearEnvVars` | `["STRATA_API_KEY"]` | 触发新服务前从环境变量里删除的键 |
| `newServerPattern` | `"python"` | leadSec 窗口内识别"新服务进程"的正则（匹配进程名） |
| `readyUrl` | `""`（空=按 port 自动生成） | 就绪探测 URL，可指向任意健康检查端点 |
| `pythonExe` | `""`（空=`<workDir>\runtime\python\python.exe`） | 回退时重新生成 config 用的 Python 解释器 |
| `makeConfigScript` | `runtime\make_config.py` | 回退后调用的配置生成脚本（相对 `workDir`；设为 `""` 跳过） |

## 工具参数（调用时传）

| 参数 | 类型 | 说明 |
|---|---|---|
| `lead_sec` | number | 覆盖配置 `leadSec`（5–120） |
| `ready_timeout_sec` | number | 覆盖配置 `readyTimeoutSec`（>=30） |
| `kv` | string | `int8`/`q4_0`/`k8v4`/`fp16`/`fp8`，先存档再 patch 模板里的 `--kv` |
| `rollback` | boolean | 强制回退到最近一份存档配置后重启，不先试当前配置 |

## 历史

`dsh-localmodel-restar`（旧仓库 localmodel-restart）→ `model2-service-restart` → `localmodel-service-restart`（v2.1 改名+回退修复；v2.2 通用化）。
