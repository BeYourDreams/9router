// 9router slim bootstrapper. Compiled by packaging/build-exe.mjs with the built-in csc.exe.
// ponytail: no Node/bun bundled — downloads on first run via mirrors. Ceiling: console window; .NET Framework 4.x required (ships with Windows 10).
using System;
using System.Reflection;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Threading;

// Baked by build-exe.mjs --slim so Explorer's Properties shows the release version.
[assembly: AssemblyTitle("9Router __APP_TAG__")]
[assembly: AssemblyProduct("9Router")]
[assembly: AssemblyDescription("9Router Windows launcher __APP_TAG__")]
[assembly: AssemblyCompany("9Router")]
[assembly: AssemblyCopyright("9Router")]
[assembly: AssemblyVersion("__APP_VERSION__")]
[assembly: AssemblyFileVersion("__APP_VERSION__")]
[assembly: AssemblyInformationalVersion("__APP_TAG__")]

class App {
  static string Root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
  static string NodeExe = Path.Combine(Root, "runtime", "node.exe");
  static string BunExe = Path.Combine(Root, "runtime", "bun.exe");
  static string MihomoExe = Path.Combine(Root, "runtime", "mihomo.exe");
  static string LauncherScript = Path.Combine(Root, "scripts", "update-and-start.mjs");
  const string RunKey = @"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
  const string RunName = "9Router";
  // Baked by build-exe.mjs --slim
  const string NODE_VERSION = "__NODE_VERSION__";
  const string BUN_VERSION = "__BUN_VERSION__"; // "" means latest
  // Baked by build-exe.mjs from src/lib/network/clashCore.js so the exe and the
  // app always fetch the same upstream mihomo release.
  const string MIHOMO_VERSION = "__MIHOMO_VERSION__";

  static void Main(string[] args) {
    try { MainCore(args); }
    catch (Exception ex) { Die(ex.Message); }
  }

  static void MainCore(string[] args) {
    try { ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; } catch {} // TLS 1.2
    for (int i = 0; i < args.Length; i++) {
      string a = args[i];
      if (a == "--enable-autostart" || a == "--install-autostart") { Autostart(true); return; }
      if (a == "--disable-autostart" || a == "--remove-autostart" || a == "--uninstall-autostart") { Autostart(false); return; }
      if (a == "--autostart-status") { AutostartStatus(); return; }
    }
    if (!File.Exists(LauncherScript)) Die("scripts/update-and-start.mjs is missing beside 9router.exe — re-extract the zip");
    EnsureNode();
    EnsureBun();
    EnsureMihomo();

    int port = GetPort(args);
    // 9router.config.json beside the exe (hot reloaded by update-and-start.mjs).
    bool cfgUpdate = ConfigBool("autoUpdate", true);
    bool cfgBrowser = ConfigBool("openBrowser", true);
    bool noUpdate = Has(args, "--no-update") || Env("NINEROUTER_NO_AUTO_UPDATE") == "1" || !cfgUpdate;
    bool noBrowser = Has(args, "--no-browser") || Env("NINEROUTER_NO_BROWSER") == "1" || !cfgBrowser;

    // Build child args: node <launcher> [--skip-pull|--background-update] <passthrough...>
    var list = new System.Collections.Generic.List<string>();
    list.Add(Q(LauncherScript));
    list.Add(noUpdate ? "--skip-pull" : "--background-update");
    for (int i = 0; i < args.Length; i++) if (args[i] != "--no-update" && args[i] != "--no-browser") list.Add(Q(args[i]));

    var psi = new ProcessStartInfo();
    psi.FileName = NodeExe;
    psi.Arguments = string.Join(" ", list.ToArray());
    psi.WorkingDirectory = Root;
    psi.UseShellExecute = false;
    psi.EnvironmentVariables["NINEROUTER_LAUNCHER_PID"] = Process.GetCurrentProcess().Id.ToString();
    // Windows: trust the OS certificate store (corporate/MITM root CAs) for Node and undici.
    psi.EnvironmentVariables["NODE_OPTIONS"] = EnvOr("NODE_OPTIONS", "--use-system-ca");
    if (File.Exists(BunExe)) psi.EnvironmentVariables["OPENCODE_BUN_BIN"] = EnvOr("OPENCODE_BUN_BIN", BunExe);
    // clashCore.js copies this into <DATA_DIR>/clash/mihomo.exe on demand,
    // so the app never needs to download a core at runtime.
    if (File.Exists(MihomoExe)) psi.EnvironmentVariables["NINEROUTER_MIHOMO_BIN"] = EnvOr("NINEROUTER_MIHOMO_BIN", MihomoExe);
    var child = Process.Start(psi);
    if (child == null) Die("failed to start node");

    if (!noBrowser) {
      var t = new Thread(delegate() { OpenWhenReady(child, port); });
      t.IsBackground = true;
      t.Start();
    }
    child.WaitForExit();
    Environment.ExitCode = child.ExitCode;
    if (child.ExitCode != 0) Die("server exited (code " + child.ExitCode + ")");
  }

  static void EnsureNode() {
    if (File.Exists(NodeExe)) return;
    string channel = EnvOr("NINEROUTER_NODE_CHANNEL", NODE_VERSION); // e.g. v22.14.0 or latest-v22.x
    string ver = channel;
    // ponytail: resolve "latest-*" channel to exact version via SHASUMS256.txt (no JSON parser needed).
    if (channel.IndexOf("latest") >= 0 || channel.IndexOf('x') >= 0) {
      ver = ResolveNodeVersion(channel);
    }
    string name = "node-" + ver + "-win-x64";
    string[] urls = new string[] {
      "https://npmmirror.com/mirrors/node/" + ver + "/" + name + ".zip",
      "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/" + ver + "/" + name + ".zip",
      "https://nodejs.org/dist/" + ver + "/" + name + ".zip"
    };
    Console.WriteLine("[9router] node runtime missing, downloading " + ver + " ...");
    DownloadAndExtract(urls, "node.exe", NodeExe, name + "/node.exe");
  }

  static string ResolveNodeVersion(string channel) {
    string[] bases = new string[] {
      "https://npmmirror.com/mirrors/node/" + channel + "/SHASUMS256.txt",
      "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/" + channel + "/SHASUMS256.txt",
      "https://nodejs.org/dist/" + channel + "/SHASUMS256.txt"
    };
    for (int i = 0; i < bases.Length; i++) {
      try {
        string text = DownloadText(bases[i]);
        // line: "<sha256>  node-v22.14.0-win-x64.zip"
        int idx = text.IndexOf("-win-x64.zip");
        while (idx > 0) {
          // walk back to "node-"
          int start = text.LastIndexOf("node-v", idx);
          if (start >= 0) {
            string candidate = text.Substring(start + 5, idx - (start + 5)); // "v22.14.0"
            if (candidate.Length > 1 && candidate[0] == 'v') return candidate;
          }
          idx = text.IndexOf("-win-x64.zip", idx + 1);
        }
      } catch (Exception e) { Console.Error.WriteLine("[9router] version resolve failed (" + bases[i] + "): " + e.Message); }
    }
    throw new Exception("cannot resolve node version from channel " + channel);
  }

  static string DownloadText(string url) {
    using (var wc = new WebClient()) {
      wc.Headers[HttpRequestHeader.UserAgent] = "9router-installer";
      wc.Encoding = Encoding.UTF8;
      return wc.DownloadString(url);
    }
  }

  static void EnsureBun() {
    if (File.Exists(BunExe)) return;
    string name = "bun-windows-x64";
    string ver = BUN_VERSION; // "" => latest
    string path = ver != "" ? "bun-v" + ver + "/" + name + ".zip" : "latest/download/" + name + ".zip";
    string[] bases = new string[] {
      "https://gh-proxy.com/https://github.com/oven-sh/bun/releases/",
      "https://ghproxy.net/https://github.com/oven-sh/bun/releases/",
      "https://github.com/oven-sh/bun/releases/"
    };
    string[] urls = new string[bases.Length];
    for (int i = 0; i < bases.Length; i++) urls[i] = bases[i] + path;
    Console.WriteLine("[9router] bun runtime missing, downloading ...");
    try { DownloadAndExtract(urls, "bun.exe", BunExe, name + "/bun.exe"); }
    catch (Exception e) { Console.Error.WriteLine("[9router] bun download failed (optional): " + e.Message); }
  }

  // ponytail: like bun, stage the Windows mihomo core at exe startup so proxy pools
  // never hit an upstream 404 during a request. Optional: failure only warns, the app
  // still starts and falls back to its own runtime download.
  static void EnsureMihomo() {
    if (File.Exists(MihomoExe)) return;
    string ver = MIHOMO_VERSION;
    string name = "mihomo-windows-amd64-v" + ver + ".zip";
    string[] bases = new string[] {
      "https://gh-proxy.com/https://github.com/MetaCubeX/mihomo/releases/download/v" + ver + "/",
      "https://ghproxy.net/https://github.com/MetaCubeX/mihomo/releases/download/v" + ver + "/",
      "https://github.com/MetaCubeX/mihomo/releases/download/v" + ver + "/"
    };
    string[] urls = new string[bases.Length];
    for (int i = 0; i < bases.Length; i++) urls[i] = bases[i] + name;
    Console.WriteLine("[9router] mihomo core missing, downloading " + ver + " ...");
    try {
      DownloadAndExtract(urls, "mihomo.exe", MihomoExe, name + "/mihomo.exe",
        new string[] { "mihomo-windows-amd64.exe", "mihomo.exe" });
    } catch (Exception e) { Console.Error.WriteLine("[9router] mihomo download failed (optional): " + e.Message); }
  }

  static void DownloadAndExtract(string[] urls, string exeName, string dest, string innerPath, string[] aliases = null) {
    Directory.CreateDirectory(Path.GetDirectoryName(dest));
    string tmp = Path.Combine(Path.GetTempPath(), "9router-dl-" + Guid.NewGuid().ToString("n") + ".zip");
    Exception last = null;
    bool ok = false;
    for (int i = 0; i < urls.Length; i++) {
      try {
        Console.WriteLine("[9router] downloading: " + urls[i]);
        DownloadFile(urls[i], tmp);
        ok = true; break;
      } catch (Exception e) { last = e; Console.Error.WriteLine("[9router] failed: " + e.Message); TryDelete(tmp); }
    }
    if (!ok) throw new Exception("all download mirrors failed: " + (last != null ? last.Message : "unknown"));

    string unpack = Path.Combine(Path.GetTempPath(), "9router-unpack-" + Guid.NewGuid().ToString("n"));
    Directory.CreateDirectory(unpack);
    try {
      ZipFile.ExtractToDirectory(tmp, unpack);
      string found = FindFile(unpack, exeName, aliases);
      if (found == null) throw new Exception(exeName + " not found in archive");
      if (exeName == "mihomo.exe" && new FileInfo(found).Length < 10000000) throw new Exception("downloaded mihomo.exe too small");
      if (File.Exists(dest)) File.Delete(dest);
      File.Move(found, dest);
      Console.WriteLine("[9router] ready: " + dest);
    } finally {
      TryDelete(tmp);
      TryDeleteDir(unpack);
    }
  }

  static void DownloadFile(string url, string dest) {
    // WebClient follows redirects and shows no auth prompts; simple for our use.
    using (var wc = new WebClient()) {
      wc.Headers[HttpRequestHeader.UserAgent] = "9router-installer";
      wc.DownloadFile(url, dest);
    }
    var fi = new FileInfo(dest);
    if (!fi.Exists || fi.Length < 1024) throw new Exception("downloaded file too small");
  }

  static string FindFile(string dir, string name, string[] aliases = null) {
    string[] files = Directory.GetFiles(dir, "*", SearchOption.AllDirectories);
    foreach (string f in files) {
      string baseName = Path.GetFileName(f);
      if (string.Equals(baseName, name, StringComparison.OrdinalIgnoreCase)) return f;
    }
    if (aliases != null) {
      foreach (string f in files) {
        string baseName = Path.GetFileName(f);
        foreach (string alias in aliases) {
          if (string.Equals(baseName, alias, StringComparison.OrdinalIgnoreCase)) return f;
        }
      }
    }
    return null;
  }

  static void OpenWhenReady(Process child, int port) {
    for (int i = 0; i < 240 && !child.HasExited; i++) {
      try {
        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/health");
        req.Timeout = 1000; req.ReadWriteTimeout = 1000;
        using (var resp = (HttpWebResponse)req.GetResponse()) { if ((int)resp.StatusCode == 200) break; }
      } catch { }
      Thread.Sleep(500);
    }
    if (child.HasExited) return;
    try {
      Process.Start(new ProcessStartInfo("cmd.exe", "/c start \"\" \"http://localhost:" + port + "/dashboard\"") { CreateNoWindow = true, UseShellExecute = false });
    } catch {}
  }

  static void Autostart(bool enable) {
    string exe = Process.GetCurrentProcess().MainModule.FileName;
    if (enable) {
      RegAdd(RunName, "\"" + exe + "\" --no-browser");
      Console.WriteLine("[9router] autostart enabled: \"" + exe + "\" --no-browser");
    } else {
      RegDelete(RunName);
      Console.WriteLine("[9router] autostart disabled");
    }
  }

  static void AutostartStatus() {
    try {
      var psi = new ProcessStartInfo("reg.exe", "query \"" + RunKey + "\" /v " + RunName);
      psi.UseShellExecute = false; psi.RedirectStandardOutput = true; psi.RedirectStandardError = true; psi.CreateNoWindow = true;
      var p = Process.Start(psi); string o = p.StandardOutput.ReadToEnd(); p.WaitForExit();
      Console.Write(p.ExitCode == 0 && o.Trim().Length > 0 ? o.Trim() : "[9router] autostart: disabled");
      Console.WriteLine();
    } catch { Console.WriteLine("[9router] autostart: disabled"); }
  }

  static void RegAdd(string name, string value) {
    RunReg("add \"" + RunKey + "\" /v " + name + " /t REG_SZ /d \"" + value.Replace("\"", "\\\"") + "\" /f");
  }
  static void RegDelete(string name) {
    try { RunReg("delete \"" + RunKey + "\" /v " + name + " /f"); } catch { }
  }
  static void RunReg(string arguments) {
    var psi = new ProcessStartInfo("reg.exe", arguments);
    psi.UseShellExecute = false; psi.RedirectStandardOutput = true; psi.RedirectStandardError = true; psi.CreateNoWindow = true;
    var p = Process.Start(psi); p.WaitForExit();
    if (p.ExitCode != 0) throw new Exception("reg.exe exited " + p.ExitCode);
  }

  static int GetPort(string[] args) {
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--port" && i + 1 < args.Length) { int p; if (int.TryParse(args[i + 1], out p) && p > 0) return p; }
      if (args[i].StartsWith("--port=")) { int p; if (int.TryParse(args[i].Substring(7), out p) && p > 0) return p; }
    }
    int pe; if (int.TryParse(Env("PORT"), out pe) && pe > 0) return pe;
    return 20128;
  }
  static bool Has(string[] args, string flag) { for (int i = 0; i < args.Length; i++) if (args[i] == flag) return true; return false; }
  static string Env(string k) { return Environment.GetEnvironmentVariable(k) ?? ""; }
  // Minimal JSONC read: strip // and /* */ comments, then look for "key": true|false.
  // ponytail: no JSON library in .NET Framework 4 without a reference; this covers the
  // flat boolean config. Ceiling: no nested objects. Upgrade: full parser if the schema grows.
  static string ConfigText() {
    string path = Path.Combine(Root, "9router.config.json");
    if (!File.Exists(path)) return "";
    string raw = File.ReadAllText(path);
    var sb = new StringBuilder();
    bool str = false, line = false, block = false;
    for (int i = 0; i < raw.Length; i++) {
      char c = raw[i];
      char n = i + 1 < raw.Length ? raw[i + 1] : ' ';
      if (line) { if (c == '\n') { line = false; sb.Append(c); } continue; }
      if (block) { if (c == '*' && n == '/') { block = false; i++; } continue; }
      if (str) { sb.Append(c); if (c == 92 && i + 1 < raw.Length) sb.Append(raw[++i]); else if (c == '"') str = false; continue; }
      if (c == '"') { str = true; sb.Append(c); continue; }
      if (c == '/' && n == '/') { line = true; i++; continue; }
      if (c == '/' && n == '*') { block = true; i++; continue; }
      sb.Append(c);
    }
    return sb.ToString();
  }
  static bool ConfigBool(string key, bool fallback) {
    string text = ConfigText();
    if (text.Length == 0) return fallback;
    var m = System.Text.RegularExpressions.Regex.Match(text, "\"" + key + "\"[ ]?:[ ]*(true|false)");
    if (!m.Success) return fallback;
    return m.Groups[1].Value == "true";
  }
  static string EnvOr(string k, string fb) { string v = Env(k); return v.Length > 0 ? v : fb; }
  static string Q(string s) { return s.IndexOf(' ') >= 0 ? "\"" + s + "\"" : s; }
  static void TryDelete(string p) { try { if (File.Exists(p)) File.Delete(p); } catch {} }
  static void TryDeleteDir(string p) { try { if (Directory.Exists(p)) Directory.Delete(p, true); } catch {} }
  static void Die(string msg) {
    Console.Error.WriteLine("[9router] " + msg);
    // ponytail: keep window readable on error; 30s timeout avoids hanging automation. Ceiling: dead window after Enter; upgrade: log file.
    Console.Error.WriteLine("[9router] press Enter to close");
    var t = new Thread(delegate() { try { Thread.Sleep(30000); Environment.Exit(1); } catch {} });
    t.IsBackground = true;
    t.Start();
    try { Console.ReadLine(); } catch {}
    Environment.Exit(1);
  }
}
