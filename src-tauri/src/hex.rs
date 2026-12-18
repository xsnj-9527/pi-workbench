//! 仅打开已安装、签名有效的 Windows Hex；听写由用户现有快捷键控制。
use serde_json::{json, Value};

#[cfg(not(windows))]
pub fn open() -> Result<Value, String> {
    Err("此版本只支持 Windows 上已安装的 Hex。".into())
}

#[cfg(windows)]
mod windows {
    use super::{json, Value};
    use std::ffi::OsString;
    use std::fs::{self, OpenOptions};
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::process::CommandExt;
    use std::path::{Component, Path, PathBuf, Prefix};
    use std::process::{Command, Output, Stdio};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    const NO_WINDOW: u32 = 0x0800_0000;
    const REPARSE_POINT: u32 = 0x400;
    const SHARE_READ: u32 = 0x1;
    static LAUNCH: Mutex<()> = Mutex::new(());

    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }

    fn system_powershell() -> Result<PathBuf, String> {
        let mut buffer = [0u16; 1024];
        // Windows 返回的长度不含结尾空字符；不采用可改写的 PATH。
        let n = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        if n == 0 || n >= buffer.len() {
            return Err("找不到 Windows 签名验证工具。".into());
        }
        Ok(PathBuf::from(OsString::from_wide(&buffer[..n]))
            .join(r"WindowsPowerShell\v1.0\powershell.exe"))
    }

    fn encode_ps_script(script: &str) -> String {
        const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for c in bytes.chunks(3) {
            let a = c[0];
            let b = c.get(1).copied().unwrap_or_default();
            let d = c.get(2).copied().unwrap_or_default();
            encoded.push(BASE64[(a >> 2) as usize] as char);
            encoded.push(BASE64[(((a & 3) << 4) | (b >> 4)) as usize] as char);
            encoded.push(if c.len() > 1 { BASE64[(((b & 15) << 2) | (d >> 6)) as usize] as char } else { '=' });
            encoded.push(if c.len() > 2 { BASE64[(d & 63) as usize] as char } else { '=' });
        }
        encoded
    }

    fn plain(path: &Path, directory: bool) -> bool {
        fs::symlink_metadata(path).is_ok_and(|m| {
            m.file_attributes() & REPARSE_POINT == 0
                && if directory { m.is_dir() } else { m.is_file() }
        })
    }

    fn stable_version(name: &str) -> Option<[u32; 3]> {
        let mut parts = name.split('.');
        let mut version = [0; 3];
        for part in &mut version {
            let text = parts.next()?;
            if text.is_empty() || !text.bytes().all(|x| x.is_ascii_digit()) {
                return None;
            }
            *part = text.parse().ok()?;
        }
        parts.next().is_none().then_some(version)
    }

    fn installed() -> Result<PathBuf, String> {
        let missing = || "未找到官方安装的 Hex。请从开始菜单打开 Hex，或使用它已有的全局快捷键。".to_string();
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from).ok_or_else(missing)?;
        if !appdata.is_absolute()
            || !matches!(appdata.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        {
            return Err(missing());
        }
        let home = appdata.join("hex");
        let versions = home.join("versions");
        if !plain(&home, true) || !plain(&versions, true) {
            return Err(missing());
        }
        let exe = fs::read_dir(&versions)
            .map_err(|_| missing())?
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let version = stable_version(entry.file_name().to_str()?)?;
                let folder = entry.path();
                let exe = folder.join("hex.exe");
                (plain(&folder, true) && plain(&exe, false)).then_some((version, exe))
            })
            .max_by_key(|(version, _)| *version)
            .map(|(_, exe)| exe)
            .ok_or_else(missing)?;
        if !fs::canonicalize(&exe)
            .ok()
            .zip(fs::canonicalize(&versions).ok())
            .is_some_and(|(exe, versions)| exe.starts_with(versions))
        {
            return Err("Hex 安装路径异常。请从开始菜单手动打开。".into());
        }
        Ok(exe)
    }

    fn bounded(mut command: Command) -> Result<Output, String> {
        let mut child = command.spawn().map_err(|_| "无法验证 Hex 的 Windows 签名。")?;
        let limit = Instant::now() + Duration::from_secs(12);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return child.wait_with_output()
                    .map_err(|_| "无法读取 Hex 签名验证结果。".into()),
                Ok(None) if Instant::now() < limit => std::thread::sleep(Duration::from_millis(50)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("Hex 签名验证超时。请从开始菜单手动打开。".into());
                }
            }
        }
    }

    pub fn open() -> Result<Value, String> {
        let _guard = LAUNCH.lock().map_err(|_| "Hex 启动状态不可用。")?;
        let exe = installed()?;
        // 保持文件打开，验证和启动之间不允许其他进程改写或替换它。
        let _locked = OpenOptions::new().read(true).share_mode(SHARE_READ).open(&exe)
            .map_err(|_| "Hex 正在更新或安装文件不可读，请稍后重试。")?;
        let powershell = system_powershell()?;
        let modules = powershell.parent().ok_or("找不到 Windows 签名模块。")?.join("Modules");
        let script = r#"
$ErrorActionPreference='Stop'
# 只使用系统自带模块；避免从 PowerShell 7 或用户插件继承其他版本的 PSModulePath。
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
Import-Module ([IO.Path]::Combine($env:PSModulePath,'Microsoft.PowerShell.Security','Microsoft.PowerShell.Security.psd1'))
Import-Module ([IO.Path]::Combine($env:PSModulePath,'Microsoft.PowerShell.Management','Microsoft.PowerShell.Management.psd1'))
$target=$env:PI_WORKBENCH_HEX_SIGNED_EXE
$s=Get-AuthenticodeSignature -LiteralPath $target
if($s.Status -ne 'Valid' -or !$s.SignerCertificate){exit 21}
$signer=$s.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false)
if($signer -cne 'Anomaly Innovations, Inc https://anoma.ly/'){exit 22}
if((Get-Item -LiteralPath $target).VersionInfo.ProductName -cne 'Hex'){exit 23}
foreach($p in @(Get-Process -Name 'hex' -ErrorAction SilentlyContinue)){
  if([StringComparer]::OrdinalIgnoreCase.Equals($p.Path,$target)){[Console]::WriteLine('running');exit 0}
}
[Console]::WriteLine('stopped')
"#;
        let mut verify = Command::new(&powershell);
        verify.creation_flags(NO_WINDOW)
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"])
            .arg(encode_ps_script(script))
            // 数据单独传入环境变量，从不拼进 PowerShell 脚本。
            .env("PI_WORKBENCH_HEX_SIGNED_EXE", &exe)
            .env("PSModulePath", modules);
        let outcome = bounded(verify)?;
        if !outcome.status.success() {
            return Err(match outcome.status.code() {
                Some(21) => "Hex 签名无效。请从开始菜单手动打开。",
                Some(22) => "Hex 的签名发布者不是已知的 Anomaly。请从开始菜单手动打开。",
                Some(23) => "这个签名文件不是 Hex 桌面应用。请从开始菜单手动打开。",
                _ => "暂时无法用 Windows 验证 Hex。请从开始菜单手动打开。",
            }.into());
        }
        match String::from_utf8_lossy(&outcome.stdout).trim() {
            "running" => Ok(json!({"status":"running"})),
            "stopped" => {
                Command::new(&exe).arg("app").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
                    .spawn().map_err(|_| "无法启动 Hex。请从开始菜单手动打开。")?;
                Ok(json!({"status":"launching"}))
            }
            _ => Err("无法确认 Hex 的启动状态。请从开始菜单手动打开。".into()),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::stable_version;

        #[test]
        fn restricts_to_stable_managed_version_directory_names() {
            assert_eq!(stable_version("3.8.1"), Some([3, 8, 1]));
            assert_eq!(stable_version("3.10.0"), Some([3, 10, 0]));
            for invalid in ["../3.8.1", "3.8.1-preview", "3..1", "+3.8.1", "3.8.1.0"] {
                assert_eq!(stable_version(invalid), None);
            }
        }
    }
}

#[cfg(windows)]
pub use windows::open;
