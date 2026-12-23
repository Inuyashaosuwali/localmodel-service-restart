# localmodel-service-restart

DSH 插件：本地模型服务（`E:\Strata\model2`，Strata 引擎，端口 8080）的"先生效后关停"重启协议，带配置存档/自动回退。

- 工具名：`localmodel_restart`
- 每次重启前自动存档 `config.template.json` / `config.json` / `config-128k.*` 到 `runtime/config-archive/`
- 新服务启动失败（超时未就绪）→ 自动回退到**改动前**的存档配置，重新生成 config 再试一次
- `kv` 参数直接覆盖 `--kv`（int8/q4_0/k8v4/fp16/fp8）；`rollback: true` 强制回退重启
- 详细协议与参数见 [docs/DETAIL.md](docs/DETAIL.md)

## 安装

```
# profile package.json dependencies:
"@local/localmodel-service-restart": "link:<本地路径>/localmodel-service-restart"
# bundles 里加 "@local/localmodel-service-restart"
```

## 历史

`dsh-localmodel-restar`（旧仓库 localmodel-restart）→ `model2-service-restart` → `localmodel-service-restart`（v2.1）。
