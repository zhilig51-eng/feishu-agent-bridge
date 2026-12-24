use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, RunEvent, WindowEvent,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConnection {
    pub port: u16,
    pub token: String,
    pub base_url: String,
}

struct SidecarManager {
    child: Mutex<Option<Child>>,
    connection: Mutex<Option<BridgeConnection>>,
}

impl SidecarManager {
    fn new() -> Self {
        Self {
            child: Mutex::new(None),
            connection: Mutex::new(None),
        }
    }

    fn kill(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn enriched_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_default();
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut parts: Vec<String> = existing
        .split(sep)
        .map(|s| s.trim().trim_matches('"'))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();

    if cfg!(windows) {
        let mut extras: Vec<String> = Vec::new();
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.is_empty() {
                extras.push(format!("{}\\npm", appdata));
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if !local.is_empty() {
                extras.push(format!("{}\\pnpm", local));
                extras.push(format!("{}\\Volta\\bin", local));
                extras.push(format!("{}\\Microsoft\\WinGet\\Links", local));
                extras.push(format!("{}\\Programs\\Paseo\\resources\\bin", local));
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.is_empty() {
                extras.push(format!("{}\\.bun\\bin", profile));
                extras.push(format!("{}\\.local\\bin", profile));
                extras.push(format!("{}\\.opencode\\bin", profile));
                extras.push(format!("{}\\scoop\\shims", profile));
            }
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            if !pf.is_empty() {
                extras.push(format!("{}\\nodejs", pf));
                extras.push(format!("{}\\Paseo\\resources\\bin", pf));
            }
        }
        for dir in extras {
            if !parts.iter().any(|p| p.eq_ignore_ascii_case(&dir)) {
                parts.push(dir);
            }
        }
    } else {
        let mut extras = vec![
            "/opt/homebrew/bin".to_string(),
            "/usr/local/bin".to_string(),
            "/Applications/Paseo.app/Contents/Resources/bin".to_string(),
        ];
        if !home.is_empty() {
            extras.push(format!("{}/.bun/bin", home));
            extras.push(format!("{}/.local/bin", home));
            // Include latest nvm node bin if present so `npx` / `codex` work when launched from Finder.
            let nvm_dir = PathBuf::from(&home).join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok().map(|entry| entry.path()))
                    .filter(|p| p.is_dir())
                    .collect();
                versions.sort();
                if let Some(latest) = versions.last() {
                    let bin = latest.join("bin");
                    if bin.is_dir() {
                        extras.push(bin.to_string_lossy().to_string());
                    }
                }
            }
        }
        for dir in extras {
            if !parts.contains(&dir) {
                parts.push(dir);
            }
        }
    }

    parts.join(sep)
}

fn locate_bundled_sidecar() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let bin_name = if cfg!(windows) {
        "feishu-bridge-sidecar.exe"
    } else {
        "feishu-bridge-sidecar"
    };
    let candidate = dir.join(bin_name);
    if candidate.is_file() {
        return Some(candidate);
    }
    None
}

fn locate_dev_control_server() -> Option<PathBuf> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dev_entry = manifest_dir
        .parent()?
        .parent()?
        .join("cli-daemon/src/control-server.ts");
    if dev_entry.is_file() {
        Some(dev_entry)
    } else {
        None
    }
}

fn spawn_sidecar() -> Result<(Child, BridgeConnection), String> {
    let path_env = enriched_path();
    let mut cmd = if let Some(sidecar) = locate_bundled_sidecar() {
        Command::new(sidecar)
    } else if let Some(dev_entry) = locate_dev_control_server() {
        let mut c = Command::new("bun");
        c.arg("run").arg(dev_entry);
        c
    } else {
        return Err("Unable to locate feishu-bridge-sidecar binary".to_string());
    };

    cmd.env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch bridge sidecar: {}", e))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Sidecar stdout unavailable".to_string())?;
    let stderr = child.stderr.take();

    if let Some(err_pipe) = stderr {
        thread::spawn(move || {
            let reader = BufReader::new(err_pipe);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[bridge-sidecar] {}", line);
            }
        });
    }

    let mut reader = BufReader::new(stdout);
    let mut handshake = String::new();
    let bytes = reader
        .read_line(&mut handshake)
        .map_err(|e| format!("Failed reading sidecar handshake: {}", e))?;
    if bytes == 0 {
        let _ = child.kill();
        return Err("Bridge sidecar exited before reporting ready".to_string());
    }

    let conn: BridgeConnection = serde_json::from_str(handshake.trim())
        .map_err(|e| format!("Invalid sidecar handshake JSON ({}): {}", handshake.trim(), e))?;

    // Drain remaining stdout so sidecar never blocks on pipe buffer.
    thread::spawn(move || {
        for _ in reader.lines() {}
    });

    Ok((child, conn))
}

#[tauri::command]
fn get_bridge_connection(
    state: tauri::State<'_, SidecarManager>,
) -> Result<BridgeConnection, String> {
    if let Ok(guard) = state.connection.lock() {
        if let Some(conn) = guard.clone() {
            return Ok(conn);
        }
    }
    let (child, conn) = spawn_sidecar()?;
    if let Ok(mut c) = state.child.lock() {
        *c = Some(child);
    }
    if let Ok(mut g) = state.connection.lock() {
        *g = Some(conn.clone());
    }
    Ok(conn)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(SidecarManager::new())
        .invoke_handler(tauri::generate_handler![get_bridge_connection])
        .setup(|app| {
            // Pre-warm sidecar on startup so UI loads immediately.
            let mgr = app.state::<SidecarManager>();
            if let Ok((child, conn)) = spawn_sidecar() {
                if let Ok(mut c) = mgr.child.lock() {
                    *c = Some(child);
                }
                if let Ok(mut g) = mgr.connection.lock() {
                    *g = Some(conn);
                }
            }

            let show_item = MenuItem::with_id(app, "show", "打开 Feishu Agent Bridge", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Feishu Agent Bridge")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => {
                        app.state::<SidecarManager>().kill();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            // Hide to menu bar / tray instead of terminating the background bridge.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Feishu Agent Bridge desktop app");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            app_handle.state::<SidecarManager>().kill();
        }
    });
}
