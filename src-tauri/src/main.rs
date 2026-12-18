#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use serde_json::{json, Value};
mod credentials;
mod hex;
use std::{
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::Duration,
};
use tauri::Manager;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

struct Worker {
    child: Child,
    input: ChildStdin,
    output: mpsc::Receiver<String>,
    seq: u64,
    persisted_profile: Option<String>,
}

impl Worker {
    fn launch(runtime: &Path, state: &Path) -> Result<Self, String> {
        let node = runtime.join("node.exe");
        let script = runtime.join("engine").join("main.mjs");
        if !node.is_file() || !script.is_file() {
            return Err("安装缺少 Pi 引擎组件，请使用完整安装包重新安装。".into());
        }
        let mut cmd = Command::new(node);
        cmd.arg(script)
            .arg("--state").arg(state)
            .current_dir(runtime)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("NODE_V8_COVERAGE")
            .env_remove("NODE_DEBUG")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let mut child = cmd.spawn().map_err(|_| "无法启动 Pi 引擎。")?;
        let input = child.stdin.take().expect("piped stdin");
        let out = child.stdout.take().expect("piped stdout");
        let (tx, output) = mpsc::sync_channel(16);
        thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() { break; }
            }
        });
        Ok(Self { child, input, output, seq: 0, persisted_profile: None })
    }

    fn request(&mut self, action: &str, payload: Value) -> Result<Result<Value, String>, String> {
        self.seq += 1;
        let id = self.seq;
        let mut request = serde_json::to_vec(&json!({"id":id,"action":action,"payload":payload}))
            .map_err(|_| "无法编码请求。")?;
        request.push(b'\n');
        self.input.write_all(&request).and_then(|_| self.input.flush())
            .map_err(|_| "引擎已断开，工作记录将在重新打开后恢复。")?;
        let line = self.output.recv_timeout(Duration::from_secs(90))
            .map_err(|_| "引擎未按时响应，工作记录将在重新打开后恢复。")?;
        let reply: Value = serde_json::from_str(&line).map_err(|_| "引擎返回格式错误。")?;
        if reply.get("id").and_then(Value::as_u64) != Some(id) {
            return Err("收到无法对应的引擎响应。".into());
        }
        if let Some(message) = reply.get("error").and_then(Value::as_str) {
            return Ok(Err(message.to_owned()));
        }
        reply.get("result").cloned().map(Ok).ok_or_else(|| "引擎响应缺少结果。".into())
    }
}

fn profile_id(value: &Value) -> Option<&str> {
    value.get("connection")?.get("id")?.as_str()
}

impl Worker {
    fn restore(&mut self, scope: &str) -> Result<(), String> {
        let status = self.request("info", json!({}))??;
        if let Some(id) = profile_id(&status) {
            if let Some(secret) = credentials::target(scope,id).and_then(|name| credentials::read(&name)) {
                self.request("restore_key", json!({"id":id,"apiKey":secret}))??;
                self.persisted_profile = Some(id.to_owned());
            }
        }
        Ok(())
    }

    fn guarded(&mut self, scope: &str, action: &str, mut payload: Value) -> Result<Result<Value, String>, String> {
        let configure = action == "configure";
        let probe = action == "probe_connection";
        let mut target = None;
        let remember = configure && payload.get("remember").and_then(Value::as_bool).unwrap_or(false);
        if configure || probe {
            let identity = match self.request("profile_identity", payload.clone())? {
                Ok(x) => x,
                Err(e) => return Ok(Err(e)),
            };
            target = identity.get("id").and_then(Value::as_str).and_then(|id| credentials::target(scope,id));
            if payload.get("apiKey").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
                if let Some(secret) = target.as_deref().and_then(credentials::read) {
                    payload["apiKey"] = json!(secret);
                }
            }
            if remember && payload.get("apiKey").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
                return Ok(Err("请重新填写密钥，再选择记住。".into()));
            }
        }
        if action == "forget_credential" {
            let mut status = match self.request("info",json!({}))? { Ok(x)=>x,Err(e)=>return Ok(Err(e)) };
            if let Some(name) = profile_id(&status).and_then(|id| credentials::target(scope,id)) {
                if !credentials::forget(&name) {
                    return Ok(Err("Windows 未能清除保存的密钥。".into()));
                }
                self.persisted_profile = None;
            }
            status["remembered"] = json!(false);
            return Ok(Ok(status));
        }
        let key = if remember { payload.get("apiKey").and_then(Value::as_str).map(str::trim).map(str::to_owned) } else { None };
        let mut result = match self.request(action,payload)? { Ok(x)=>x,Err(e)=>return Ok(Err(e)) };
        if configure {
            self.persisted_profile = None;
            if let Some(name) = target.as_deref() {
                if let Some(secret) = key {
                    if credentials::save(name,&secret) {
                        self.persisted_profile = profile_id(&result).map(str::to_owned);
                    } else {
                        result["credentialNotice"] = json!("Windows 未能记住这个密钥，本次会话仍可使用。");
                        if credentials::read(name).is_some() {
                            result["credentialNotice"] = json!("Windows 未能更新已保存密钥。请清除旧密钥后再保存。");
                            self.persisted_profile = profile_id(&result).map(str::to_owned);
                        }
                    }
                } else if credentials::read(name).is_some() {
                    self.persisted_profile = profile_id(&result).map(str::to_owned);
                }
            }
        }
        if result.get("task").is_some() {
            result["remembered"] = json!(profile_id(&result).is_some_and(|id| self.persisted_profile.as_deref()==Some(id)));
        }
        Ok(Ok(result))
    }
}

fn choose_repo() -> Result<Value, String> {
    let root = std::env::var_os("SystemRoot").ok_or("无法找到 Windows 系统目录。")?;
    let powershell = PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let script = r#"
        $ErrorActionPreference='Stop'
        Add-Type -AssemblyName System.Windows.Forms
        [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
        $d=New-Object System.Windows.Forms.FolderBrowserDialog
        $d.Description='请选择本机 Git 项目根目录'
        $d.ShowNewFolderButton=$false
        $owner=New-Object System.Windows.Forms.Form
        $owner.ShowInTaskbar=$false
        $owner.Opacity=0
        $owner.TopMost=$true
        try {
            $owner.Show()
            if($d.ShowDialog($owner) -eq 'OK'){[Console]::Write($d.SelectedPath)}
        } finally { $d.Dispose(); $owner.Dispose() }
    "#;
    let output = Command::new(powershell)
        .args(["-NoProfile","-NonInteractive","-STA","-Command",script])
        .creation_flags(0x08000000)
        .output().map_err(|_| "无法打开本机目录选择器。")?;
    if !output.status.success(){return Err("无法打开本机目录选择器，可以手动输入路径。".into());}
    let selected=String::from_utf8(output.stdout).map_err(|_| "目录名称格式无效。")?;
    Ok(json!({"path":selected.trim()}))
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
struct Engine(Mutex<Option<Worker>>);

#[tauri::command]
async fn bridge(app: tauri::AppHandle, action: String, payload: Option<Value>) -> Result<Value, String> {
    if !matches!(
        action.as_str(),
        "status" | "info" | "configure" | "probe_connection" | "forget_credential" | "pick_project" |
        "inspect_project" | "select_task" | "start" | "resume" | "complete_review" | "diff" |
        "test" | "open_workspace" | "export_patch" | "open_exports" | "preview_files" | "preview_page" | "plugin_config" | "schedule_create" | "schedule_remove" | "export_recipe" | "hex_open"
    ) {
        return Err("不支持此操作。".into());
    }
    let payload = payload.unwrap_or_else(|| json!({}));
    if !payload.is_object() || payload.to_string().len() > 32 * 1024 {
        return Err("请求格式错误或太长。".into());
    }
    if action == "hex_open" {
        if !payload.as_object().is_some_and(|object| object.is_empty()) {
            return Err("听写入口不接受参数。".into());
        }
        return tauri::async_runtime::spawn_blocking(hex::open).await.map_err(|_| "无法打开 HEX。")?;
    }
    if action == "pick_project" {
        return tauri::async_runtime::spawn_blocking(choose_repo).await.map_err(|_| "目录选择器异常。")?;
    }
    let scope = app.config().identifier.clone();
    let runtime = app.path().resource_dir().map_err(|_| "无法定位应用资源。")?.join("runtime");
    let state: PathBuf = app.path().app_local_data_dir().map_err(|_| "无法定位工作记录。")?;
    tauri::async_runtime::spawn_blocking(move || {
        let engine = app.state::<Engine>();
        let mut slot = engine.0.lock().map_err(|_| "引擎状态异常，请重启应用。")?;
        if slot.is_none() {
            let mut worker=Worker::launch(&runtime, &state)?;
            worker.restore(&scope)?;
            *slot=Some(worker);
        }
        match slot.as_mut().expect("worker created").guarded(&scope, &action, payload) {
            Ok(reply) => reply,
            Err(error) => { *slot = None; Err(error) }
        }
    }).await.map_err(|_| "引擎请求异常。")?
}

fn main() {
    let app = tauri::Builder::default()
        .manage(Engine::default())
        .invoke_handler(tauri::generate_handler![bridge])
        .build(tauri::generate_context!())
        .expect("启动 Pi Workbench 失败");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Ok(mut slot) = handle.state::<Engine>().0.try_lock() {
                *slot = None;
            }
        }
    });
}
