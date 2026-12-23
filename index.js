/**
 * localmodel-service-restart — 本地 model2 服务（E:\Strata\model2，端口 8080）的重启协议插件。
 *
 * 协议：先触发新服务（旧服务仍存活）→ 保持 leadSec 秒让新服务生效
 * → 关停旧服务（按启动前快照的 pid 精确杀）→ 轮询 /v1/models 直到新服务接管。
 *
 * v2 新增：配置存档/回退。
 * - 每次重启前自动把 runtime/config.template.json + config.json 存档到 runtime/config-archive/。
 * - 新服务启动失败（超时未就绪）时，自动回退到改动前的存档配置，重新生成 config.json 并再试一次。
 * - 回退后仍失败则报告错误日志尾部，不再盲试。
 * - 支持 --kv 参数直接覆盖（int8/q4_0/k8v4/fp16/fp8），改模板前自动存档。
 *
 * v2.1 修复：
 * - 回退目标优先选本次改动前(step 0)的存档，排除失败轮里 make_config.py 自打的坏配置存档。
 * - rollback=true 时先恢复旧配置再启动，不再先试当前配置。
 * - 返回值 killed 为真实杀进程结果（原恒为空数组）。
 *
 * v2.2 通用化：
 * - 配置文件名列表(configFiles)、模板名(templateName)、日志相对路径(logRelPath)、
 *   启动时清除的环境变量(clearEnvVars)、新服务进程匹配(newServerPattern)、
 *   就绪探测 URL(readyUrl)、python 解释器(pythonExe)、配置生成脚本(makeConfigScript)
 *   全部可通过插件 config 覆盖；默认值仍是 E:\Strata\model2 那套。
 * - description/guidance 文本随 workDir/port 动态生成，不再写死 model2。
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
	import { join, dirname } from "node:path";

export const inject = ["tools"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runPs(script, timeoutMs = 30000) {
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		} catch (e) {
			resolve({ out: "", err: String(e) });
			return;
		}
		let out = "";
		let err = "";
		const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
		child.stdout.on("data", (d) => { out += d; });
		child.stderr.on("data", (d) => { err += d; });
		child.on("close", () => { clearTimeout(timer); resolve({ out: out.trim(), err: err.trim() }); });
		child.on("error", (e) => { clearTimeout(timer); resolve({ out, err: String(e) }); });
	});
}

function snapshotScript(cfg) {
	const engines = cfg.engineNames.map((n) => `$_.Name -eq '${n.replace(/'/g, "''")}'`).join(" -or ");
	return [
		`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${cfg.serverPattern}*' -or ${engines} } | ForEach-Object { "PROC|$($_.ProcessId)|$($_.Name)|$($_.CreationDate.ToString('o'))" }`,
		`$own = Get-NetTCPConnection -LocalPort ${cfg.port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique`,
		`if ($own) { "LISTEN|$($own -join ',')" }`
	].join("\n");
}

function parseSnapshot(out) {
	const procs = [];
	let listeners = [];
	for (const line of out.split(/\r?\n/)) {
		const parts = line.split("|");
		if (parts[0] === "PROC" && parts.length >= 4) {
			procs.push({ pid: Number(parts[1]), name: parts[2], created: Date.parse(parts[3]) });
		} else if (parts[0] === "LISTEN" && parts.length >= 2) {
			listeners = parts[1].split(",").map((s) => Number(s)).filter((n) => Number.isFinite(n));
		}
	}
	return { procs, listeners };
}

async function probe(url, expectModel) {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
		if (!res.ok) return false;
		if (!expectModel) return true;
		let body;
		try { body = await res.json(); } catch { return true; }
		const ids = Array.isArray(body && body.data)
			? body.data.map((m) => String((m && m.id) || "")).join(" ")
			: "";
		return ids.toLowerCase().includes(String(expectModel).toLowerCase());
	} catch {
		return false;
	}
}

function listArchives(archiveDir, templateName) {
	if (!existsSync(archiveDir)) return [];
	return readdirSync(archiveDir)
		.filter((f) => f.endsWith(".template.json") || f.startsWith(`${templateName}.`))
		.map((f) => {
			const p = join(archiveDir, f);
			return { path: p, name: f, mtime: statSync(p).mtimeMs };
		})
		.sort((a, b) => b.mtime - a.mtime);
}

function archiveConfigs(workDir, configFiles) {
	const runtimeDir = join(workDir, "runtime");
	const archiveDir = join(runtimeDir, "config-archive");
	if (!existsSync(archiveDir)) mkdirSync(archiveDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const saved = [];
	for (const name of configFiles) {
		const src = join(runtimeDir, name);
		if (existsSync(src)) {
			const dest = join(archiveDir, `${name}.${stamp}`);
			copyFileSync(src, dest);
			saved.push(name);
		}
	}
	return { archiveDir, stamp, saved };
}

function restoreFromArchive(archiveDir, archiveName, templateName) {
	const src = join(archiveDir, archiveName);
	const dest = join(archiveDir, "..", templateName);
	if (!existsSync(src)) return false;
	copyFileSync(src, dest);
	return true;
}

function readLogTail(workDir, relPath, lines = 30) {
	const logPath = join(workDir, relPath);
	if (!existsSync(logPath)) return "(日志文件不存在)";
	try {
		const content = readFileSync(logPath, "utf-8");
		const all = content.split(/\r?\n/);
		return all.slice(-lines).join("\n");
	} catch {
		return "(日志读取失败)";
	}
}

export function apply(ctx, config) {
	const cfg = {
		batPath: config.batPath ?? "E:\\Strata\\model2\\启动.bat",
		workDir: config.workDir ?? "E:\\Strata\\model2",
		port: config.port ?? 8080,
		leadSec: config.leadSec ?? 30,
		readyTimeoutSec: config.readyTimeoutSec ?? 240,
		serverPattern: config.serverPattern ?? "model2\\terminal\\serve\\server.py",
		engineNames: config.engineNames ?? ["strata.exe", "strata-vision.exe"],
		expectModel: config.expectModel ?? "heretic",
		// v2.2 通用化配置键（默认值 = 原作者的 Strata model2 环境）
		configFiles: config.configFiles ?? ["config.template.json", "config.json", "config-128k.template.json", "config-128k.json"],
		templateName: config.templateName ?? "config.template.json",
		logRelPath: config.logRelPath ?? "terminal\\strata-qwen4-35b-a3b-heretic-q4_k-pure.log",
		clearEnvVars: config.clearEnvVars ?? ["STRATA_API_KEY"],
		newServerPattern: config.newServerPattern ?? "python",
		readyUrl: config.readyUrl ?? "",
		pythonExe: config.pythonExe ?? "",
		makeConfigScript: config.makeConfigScript ?? "runtime\\make_config.py",
		// v2.3: 启动器 stdout/stderr 落盘位置（相对 workDir），用于诊断"秒退"死因
		launchLog: config.launchLog ?? "runtime\\temp\\last-launch.log"
	};
	const readyUrl = cfg.readyUrl || `http://127.0.0.1:${cfg.port}/v1/models`;
	const pyExe = () => cfg.pythonExe || join(cfg.workDir, "runtime", "python", "python.exe");

	ctx.tools.register({
		name: "localmodel_restart",
		host: "independent",
		timeoutMs: 600000,
		description: `Restart the local model service (${cfg.workDir}, port ${cfg.port}) with the take-effect-first protocol + config archive/rollback. Triggers the new service while the old one is still alive, keeps the old service for leadSec seconds, then stops the old service by its pre-start snapshot pids and polls ${readyUrl}. On failure, auto-rolls back to the last archived ${cfg.templateName} and retries once. Supports --kv override (int8/q4_0/k8v4/fp16/fp8) which archives the template before patching.`,
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				lead_sec: { type: "number", description: "Seconds to keep the old service alive after the new service is triggered (5-120). Defaults to plugin config leadSec." },
				ready_timeout_sec: { type: "number", description: "Max seconds to poll the new service until it answers (>=30). Defaults to plugin config readyTimeoutSec." },
				kv: { type: "string", enum: ["int8", "q4_0", "k8v4", "fp16", "fp8"], description: "Override --kv in config.template.json before restarting. Archives the current template first. Omit to keep current value." },
				rollback: { type: "boolean", description: "Force rollback to the most recent archived config.template.json and restart, without trying the current config first." }
			}
		},
		guidance: {
			section: "model2 restart protocol",
			order: "TOOL_PWSH",
			text: `To stop or restart the local model service (${cfg.workDir}, ${readyUrl}), call localmodel_restart instead of ad-hoc kill+start commands. It archives configs before every change, triggers the new service first, keeps the old one alive for leadSec seconds, then stops the old service and polls ${readyUrl}. On failure it auto-rolls back to the pre-change archived config and retries. Pass kv=int8 or kv=q4_0 to change KV precision.`
		},
		output: {
			schema: {
				type: "object",
				properties: {
					ready: { type: "boolean" },
					elapsedSec: { type: "number" },
					killed: { type: "array", items: { type: "string" } },
					listenerPid: { type: "number" },
					rolledBack: { type: "boolean" },
					kvUsed: { type: "string" },
					detail: { type: "string" }
				},
				required: ["ready", "elapsedSec", "killed", "detail"]
			},
			render: (_args, value) => [{ type: "text", text: value.detail }]
		},
		async execute(args, exec) {
			const leadSec = Number.isFinite(args.lead_sec) && args.lead_sec >= 5 && args.lead_sec <= 120 ? args.lead_sec : cfg.leadSec;
			// v2.3.1 窗口钳制：工具 timeoutMs=600000（600s），完整流程 = round1(leadSec+readyTimeout) + 回退(~30s) + round2(readyTimeout)，
			// 两轮总时长必须塞进 600s 窗口，否则调用方必收超时报错而插件还在后台跑（12:55 事故：传 ready_timeout_sec=600，
			// round1 吃满整窗，回退重试变孤儿）。每轮上限 = (600 - leadSec - 30) / 2。
			const TOOL_WINDOW_SEC = 600;
			const readyTimeoutCap = Math.max(60, Math.floor((TOOL_WINDOW_SEC - leadSec - 30) / 2));
			const readyTimeoutReq = Number.isFinite(args.ready_timeout_sec) && args.ready_timeout_sec >= 30 ? args.ready_timeout_sec : cfg.readyTimeoutSec;
			const readyTimeoutSec = Math.min(readyTimeoutReq, readyTimeoutCap);
			const t0 = Date.now();
			const steps = [];
			if (readyTimeoutSec < readyTimeoutReq) steps.push(`[钳制] ready_timeout_sec ${readyTimeoutReq}s 超出两轮窗口预算，压至 ${readyTimeoutSec}s（600s 工具窗 − leadSec ${leadSec}s − 回退 ~30s，两轮均分）`);
			let rolledBack = false;
			let kvUsed = args.kv ?? "(current)";
			let killedOut = [];

			// 0. 存档当前配置
			const { archiveDir, stamp, saved } = archiveConfigs(cfg.workDir, cfg.configFiles);
			steps.push(`[存档] ${saved.join(", ")} -> config-archive/*.${stamp}`);

			// 0b. 如果指定了 --kv，patch 模板
			if (args.kv) {
				const tplPath = join(cfg.workDir, "runtime", cfg.templateName);
				if (existsSync(tplPath)) {
					try {
						const raw = readFileSync(tplPath, "utf-8");
						const tpl = JSON.parse(raw);
						const patchKv = (obj) => {
							if (Array.isArray(obj)) {
								for (let i = 0; i < obj.length; i++) {
									if (obj[i] === "--kv" && i + 1 < obj.length) obj[i + 1] = args.kv;
									else patchKv(obj[i]);
								}
							} else if (obj && typeof obj === "object") {
								for (const v of Object.values(obj)) patchKv(v);
							}
						};
						patchKv(tpl);
						writeFileSync(tplPath, JSON.stringify(tpl, null, 1), "utf-8");
						steps.push(`[kv] config.template.json --kv -> ${args.kv}`);
						kvUsed = args.kv;
					} catch (e) {
						steps.push(`[kv] patch 失败: ${e}`);
					}
				}
			}

			// 1. 快照旧服务进程
			const before = parseSnapshot((await runPs(snapshotScript(cfg))).out);
			const oldPids = before.procs.map((p) => p.pid);
			steps.push(`[快照] 旧进程 [${oldPids.join(", ") || "无"}], ${cfg.port} 监听 pid [${before.listeners.join(", ") || "无"}]`);

			const triggerAndWait = async (label) => {
				const env = { ...process.env };
				for (const k of cfg.clearEnvVars) delete env[k];
			const launchLog = join(cfg.workDir, cfg.launchLog);
				let spawnCmd = cfg.batPath;
				let teed = false;
				try {
					// v2.3.2: 用包装 .cmd 做重定向。直接拼 `"bat" >> "log"` 会被 node 的 Windows
					// 参数转义弄成 \"bat\" >> \"log\"，cmd 拿到的程序名带字面反斜杠引号 → bat 根本不执行
					// （13:29 实测）。包装文件内部引号原样保留，cmd /c 只剥外层一对引号，通用于含空格路径。
					// v2.3.5: wrapper 必须用 GBK(代码页936) 写盘。cmd.exe 默认代码页 936 能正确解码中文
					// bat 路径并执行；UTF-8+chcp65001 会让 cmd 把路径解码正确（日志里"启动.bat"字样无误）
					// 但 CreateProcess 执行非 ASCII 路径仍失败（17:41 实测："不是内部或外部命令"）。node 无
					// 内置 GBK 编码器，借 powershell -EncodedCommand（UTF-16LE base64，中文零损耗）写盘。
					const wrapperPath = join(cfg.workDir, "runtime", "temp", "launch-wrapper.cmd");
					mkdirSync(dirname(wrapperPath), { recursive: true });
					const sq = (s) => `'${String(s).replace(/'/g, "''")}'`;
					const psWrite = [
						`$c = '@echo off' + [char]13 + [char]10 + 'set PYTHONUNBUFFERED=1' + [char]13 + [char]10 + '"' + ${sq(cfg.batPath)} + '"' + ' >> ' + '"' + ${sq(launchLog)} + '"' + ' 2>&1' + [char]13 + [char]10`,
						`[IO.File]::WriteAllText(${sq(wrapperPath)}, $c, [Text.Encoding]::GetEncoding(936))`
					].join(" ; ");
					const enc = Buffer.from(psWrite, "utf16le").toString("base64");
					const wr = await new Promise((resolve) => {
						let child;
						try {
							child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
						} catch (e) { resolve({ err: String(e) }); return; }
						let err = "";
						const t = setTimeout(() => { try { child.kill(); } catch {} }, 15000);
						child.stderr.on("data", (d) => { err += d; });
						child.on("close", () => { clearTimeout(t); resolve({ err: err.trim() }); });
						child.on("error", (e) => { clearTimeout(t); resolve({ err: String(e) }); });
					});
					if (wr.err) throw new Error(wr.err);
					spawnCmd = wrapperPath;
					teed = true;
				} catch (e) {
					steps.push(`[落盘失败] ${e && e.message ? e.message : e}，本轮裸跑启动器（无日志）`);
				}
				try {
					const child = spawn("cmd.exe", ["/c", spawnCmd], { cwd: cfg.workDir, detached: true, stdio: "ignore", env, windowsHide: true });
					child.unref();
					steps.push(`[${label}] 新服务已触发 (cmd /c ${cfg.batPath}${teed ? `，输出→${cfg.launchLog}` : ""})`);
				} catch (e) {
					steps.push(`[${label}] 触发失败: ${e}`);
					return false;
				}

				const leadEnd = Date.now() + leadSec * 1000;
				let newServerPid = null;
				while (Date.now() < leadEnd) {
					if (newServerPid === null) {
						const mid = parseSnapshot((await runPs(snapshotScript(cfg), 15000)).out);
						const newPy = mid.procs.find((p) => p.created >= t0 - 2000 && new RegExp(cfg.newServerPattern, "i").test(p.name));
						if (newPy) newServerPid = newPy.pid;
					}
					await sleep(Math.min(5000, Math.max(0, leadEnd - Date.now())));
				}
				steps.push(`[${label}] 旧服务保持 ${leadSec}s，新 server.py pid=${newServerPid ?? "未检出"}`);

				// v2.3 快速失败：leadSec 窗口内新 server.py 都没出现，说明启动器秒退
				// （实测：旧服务栈还活着时新 server.py 会在引擎启动前安静退出）。
				// 此时轮询 readyUrl 整个 readyTimeoutSec 都是白费——杀掉旧服务直接回退重试。
				if (newServerPid === null) {
					const killedFast = [];
					for (const pid of oldPids) {
						const r = await runPs(`try { Stop-Process -Id ${pid} -Force -ErrorAction Stop; "ok" } catch { "fail: $($_.Exception.Message)" }`, 15000);
						killedFast.push(`${pid}=${r.out || r.err || "gone"}`);
					}
					killedOut = killedFast;
					steps.push(`[${label}] 新 server.py 秒退（leadSec ${leadSec}s 内未检出），跳过就绪轮询；旧服务已关停: ${killedFast.join(", ") || "无"}`);
					if (cfg.launchLog) steps.push(`[${label}] 启动器输出见 ${cfg.launchLog}`);
					return false;
				}

				const killed = [];
				for (const pid of oldPids) {
					if (newServerPid !== null && pid === newServerPid) continue;
					const r = await runPs(`try { Stop-Process -Id ${pid} -Force -ErrorAction Stop; "ok" } catch { "fail: $($_.Exception.Message)" }`, 15000);
					killed.push(`${pid}=${r.out || r.err || "gone"}`);
				}
				killedOut = killed;
				steps.push(`[${label}] 旧服务已关停: ${killed.join(", ") || "无"}`);
				await sleep(4000);

				const deadline = Date.now() + readyTimeoutSec * 1000;
				while (Date.now() < deadline && !exec.signal.aborted) {
					if (await probe(readyUrl, cfg.expectModel)) return true;
					await sleep(5000);
				}
				return false;
			};

			// 2. 回滚目标选择：优先用本次改动前(step 0)打的存档——它保证是"已知良好"的旧配置；
			//    其次用本次执行开始前已存在的最近一份存档。排除失败轮里 make_config.py 自己打的
			//    存档（mtime 比 step 0 新、内容是刚打补丁的坏配置，v2 原版就是栽在这）。
			const pickRollbackArchive = () => {
				const archives = listArchives(archiveDir, cfg.templateName);
				const preChange = saved.includes(cfg.templateName) ? `${cfg.templateName}.${stamp}` : null;
				if (preChange && archives.some((a) => a.name === preChange)) return preChange;
				const prior = archives.filter((a) => a.mtime < t0);
				if (prior.length > 0) return prior[0].name;
				return archives.length > 0 ? archives[0].name : null;
			};
			const regenConfig = async (label) => {
				const mk = cfg.makeConfigScript ? join(cfg.workDir, cfg.makeConfigScript) : "";
				if (!mk || !existsSync(mk)) {
					steps.push(`[${label}] make_config 脚本不存在(${mk || "未配置"})，跳过重新生成`);
					return;
				}
				const genResult = await runPs(`& "${pyExe()}" "${mk}" 2>&1 | Select-Object -Last 3`, 30000);
				steps.push(`[${label}] make_config: ${genResult.out || genResult.err}`);
			};

			// 2a. 强制回退：先恢复旧配置再启动，不先试当前配置
			if (args.rollback) {
				const best = pickRollbackArchive();
				if (best && restoreFromArchive(archiveDir, best, cfg.templateName)) {
					steps.push(`[强制回退] 已恢复: ${best}`);
					rolledBack = true;
					kvUsed = "(forced-rollback)";
					await regenConfig("强制回退");
				} else {
					steps.push(`[强制回退] 无存档可恢复，按当前配置启动`);
				}
			}

			// 2b. 第一轮
			let ready = await triggerAndWait("round1");

			// 2c. 自动回退：round1 失败且非强制回退 → 恢复改动前存档，重新生成 config 再试一次
			if (!ready && !args.rollback) {
				steps.push(`[回退] round1 超时 ${readyTimeoutSec}s 未就绪，回退到改动前存档...`);
				const best = pickRollbackArchive();
				if (best && restoreFromArchive(archiveDir, best, cfg.templateName)) {
					steps.push(`[回退] 已恢复模板: ${best}`);
					rolledBack = true;
					kvUsed = "(rolled-back)";
					await regenConfig("回退");
					ready = await triggerAndWait("round2-rollback");
				} else {
					steps.push(`[回退] 无存档可用`);
				}
			}

			const elapsedSec = Math.round((Date.now() - t0) / 1000);
			const after = parseSnapshot((await runPs(snapshotScript(cfg), 15000)).out);
			// v2.3.4: schema 要求 listenerPid 为 number；无监听时给 0 而不是 null（14:23 实测 null 触发
			// "value.listenerPid must be a number" 校验错误，整个返回值被吞）。
			const listenerPid = Number.isFinite(after.listeners[0]) ? after.listeners[0] : 0;

			if (ready) {
				steps.push(`[成功] 服务已接管，${elapsedSec}s 就绪，${cfg.port} 监听 pid=${listenerPid ?? "?"}，kv=${kvUsed}${rolledBack ? "（回退配置）" : ""}`);
			} else {
				steps.push(`[失败] 超时 ${readyTimeoutSec}s 未就绪（${cfg.port} 监听 pid=${listenerPid ?? "无"}），kv=${kvUsed}${rolledBack ? "（已回退仍失败）" : ""}`);
				steps.push(`[日志尾部]\n${readLogTail(cfg.workDir, cfg.logRelPath, 20)}`);
			}

			return {
				ready,
				elapsedSec,
				killed: killedOut,
				listenerPid,
				rolledBack,
				kvUsed,
				detail: steps.join("\n")
			};
		}
	});
}
